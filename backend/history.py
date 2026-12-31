"""接口请求历史：存在 SQLite 的 history 表（与主存档同库，见 db.py）。

一条历史一行：索引列（project_id / at / method / url / status …）只用于查询排序和排障，
回填内容以 entry_json（去掉 detail 的完整条目）与 detail_z（zlib 压缩的 detail）为准。
每个项目各留最近 MAX_HISTORY 条，每次写入后按 at 裁剪（前端 state.history 也是按当前项目 200 条封顶，两边口径一致）。
"""
from __future__ import annotations

import copy
import json
import math
import uuid
import zlib

from . import db
from .engine import assertions as assertions_mod
from .repo import common

# 一共只留最近这么多条，防止表无限膨胀
MAX_HISTORY = 200

# 历史详情里响应正文的上限；超出的截断并标 bodyClipped（对应 store.js 的 clipHistory）
HISTORY_BODY_LIMIT = 256 * 1024

_COLUMNS = ('id', 'project_id', 'at', 'request_id', 'name', 'method', 'url',
            'status', 'time_ms', 'body_clipped', 'entry_json', 'detail_z')

_INSERT = (
    f"INSERT OR REPLACE INTO history({', '.join(_COLUMNS)}) "
    f"VALUES({', '.join(':' + c for c in _COLUMNS)})"
)

# 按项目裁剪：各项目互不挤占（project_id 为 '' 的历史单独算一组）
_TRIM = (
    'DELETE FROM history WHERE project_id = ? AND id NOT IN '
    '(SELECT id FROM history WHERE project_id = ? ORDER BY at DESC, id DESC LIMIT ?)'
)


def _clip_text(value, limit: int = HISTORY_BODY_LIMIT):
    return value[:limit] if isinstance(value, str) and len(value) > limit else value


def clip_request_doc(doc):
    """请求定义里的 body 也按 256KB 截断，避免一份请求体在 entry.request 与 detail.request 各存一份全文。"""
    if not isinstance(doc, dict):
        return doc
    body = doc.get('body')
    if isinstance(body, str) and len(body) > HISTORY_BODY_LIMIT:
        out = dict(doc)
        out['body'] = body[:HISTORY_BODY_LIMIT]
        return out
    return doc


def clip_result(result):
    """响应正文超过 256KB 时截断并标 bodyClipped（内部嵌套的 detail.request.body 同样截断）。

    按字符数截断（不是字节），和前端 clipHistory 的 `body.length > HISTORY_BODY_LIMIT`
    保持同一口径，免得两边对「多长算超」的判断不一致。
    """
    if not isinstance(result, dict):
        return result
    clipped = result
    body = result.get('body')
    if body is None:
        body = ''
    if not isinstance(body, str):
        body = str(body)
    if len(body) > HISTORY_BODY_LIMIT:
        clipped = dict(result)
        clipped['body'] = body[:HISTORY_BODY_LIMIT]
        clipped['bodyClipped'] = True
    req = result.get('request')
    if isinstance(req, dict):
        clipped_req = clip_request_doc(req)
        if clipped_req is not req:
            if clipped is result:
                clipped = dict(result)
            clipped['request'] = clipped_req
    return clipped


_INT64_MIN = -(2 ** 63)
_INT64_MAX = 2 ** 63 - 1


def _at_of(value) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    if isinstance(value, float) and not math.isfinite(value):
        return 0
    try:
        out = int(value)
    except (OverflowError, ValueError):
        return 0
    # SQLite INTEGER 是 64 位：超出范围会导致绑定抛 OverflowError
    return max(_INT64_MIN, min(_INT64_MAX, out))


def _finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        f = float(value)
    except OverflowError:
        return None
    return f if math.isfinite(f) else None


def _row_of(entry: dict) -> dict:
    """条目 → 一行（detail 单独 zlib 压缩）。"""
    body = copy.deepcopy(entry)
    detail = body.pop('detail', None)
    detail_z = None
    if detail is not None:
        raw = json.dumps(detail, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        detail_z = zlib.compress(raw, 6)
    status_num = _finite_number(entry.get('status'))
    time_num = _finite_number(entry.get('time'))
    return {
        'id': entry['id'],
        'project_id': str(entry.get('projectId') or ''),
        'at': _at_of(entry.get('at')),
        'request_id': str(entry.get('requestId') or ''),
        'name': str(entry.get('name') or ''),
        'method': str(entry.get('method') or ''),
        'url': str(entry.get('url') or ''),
        'status': max(_INT64_MIN, min(_INT64_MAX, int(status_num))) if status_num is not None else None,
        'time_ms': time_num,
        'body_clipped': 1 if isinstance(detail, dict) and detail.get('bodyClipped') else 0,
        'entry_json': json.dumps(body, ensure_ascii=False, separators=(',', ':')),
        'detail_z': detail_z,
    }


def _hydrate(row) -> dict:
    entry = json.loads(row['entry_json'])
    if row['detail_z'] is not None:
        entry['detail'] = json.loads(zlib.decompress(row['detail_z']).decode('utf-8'))
    return entry


def add(entry: dict) -> str:
    """追加一条历史（最新的在最前），返回条目 id。"""
    entry_id, _seq = add_with_seq(entry)
    return entry_id


def add_with_seq(entry: dict) -> tuple:
    """追加一条历史，返回 (条目 id, 变更序号)。

    变更序号给前端认「这一条是我自己写的」：多窗口同步时自己的回声只推游标，
    不触发重拉（见 frontend/js/store/persist.js 的 ownSeqs）。
    """
    if not isinstance(entry, dict):
        raise ValueError('历史条目必须是对象')
    item = copy.deepcopy(entry)
    if not item.get('id'):
        item['id'] = 'h-' + uuid.uuid4().hex[:12]
    if 'detail' in item:
        item['detail'] = clip_result(item['detail'])
    if isinstance(item.get('request'), dict):
        item['request'] = clip_request_doc(item['request'])
    row = _row_of(item)
    with db.tx() as conn:
        conn.execute(_INSERT, row)
        conn.execute(_TRIM, (row['project_id'], row['project_id'], MAX_HISTORY))
        seq = common.log_change(conn, 'history', item['id'], row['project_id'], 'upsert')
    return item['id'], seq


def with_checks(entry: dict) -> dict:
    """补齐旧历史里缺失的断言 / 提取结果（对应原前端 historyChecks 的补算部分）。

    新记录发送当刻就把 assertions / extracts 存下来了（空数组也是有效结果）；
    老记录只有 request + detail —— 按当时留存的响应和请求上的规则重算一份，
    不拿现在的环境、不重发请求。补算过的条目标 checksRebuilt=True，界面据此提示。
    """
    if not isinstance(entry, dict):
        return entry
    saved_a = entry.get('assertions') if isinstance(entry.get('assertions'), list) else None
    saved_e = entry.get('extracts') if isinstance(entry.get('extracts'), list) else None
    if saved_a is not None and saved_e is not None:
        entry['checksRebuilt'] = False
        return entry

    rules = entry.get('request') if isinstance(entry.get('request'), dict) else {}
    detail = entry.get('detail')
    need_a = saved_a is None and bool(rules.get('assertions'))
    need_e = saved_e is None and bool(rules.get('extracts'))
    if not isinstance(detail, dict) or not (need_a or need_e):
        entry['assertions'] = saved_a or []
        entry['extracts'] = saved_e or []
        entry['checksRebuilt'] = False
        return entry

    if saved_a is None:
        entry['assertions'] = assertions_mod.run_assertions(rules.get('assertions') or [], detail)
    if saved_e is None:
        entry['extracts'] = assertions_mod.extract_results_for_view(
            assertions_mod.run_extracts(rules.get('extracts') or [], detail)
        )
    entry['checksRebuilt'] = True
    return entry


def list_entries(project_id=None) -> list:
    sql = 'SELECT entry_json, detail_z FROM history'
    args: tuple = ()
    if project_id is not None:
        sql += ' WHERE project_id = ?'
        args = (str(project_id),)
    sql += ' ORDER BY at DESC, id DESC'
    with db.reading() as conn:
        rows = conn.execute(sql, args).fetchall()
    return [with_checks(_hydrate(row)) for row in rows]


def list_summaries(project_id=None) -> list:
    """只回索引列的摘要列表（列表页要的就是「发生过哪些调用」）。

    完整条目带着响应体（每条最大 256KB），200 条就是几十 MB —— 列表页一个字节
    都用不上，却每次都要整包传一遍。这里只读索引列，正文留到点开那一条时按 id 取。
    """
    sql = (
        'SELECT id, at, project_id, request_id, name, method, url, status, '
        'time_ms, body_clipped FROM history'
    )
    args: tuple = ()
    if project_id is not None:
        sql += ' WHERE project_id = ?'
        args = (str(project_id),)
    sql += ' ORDER BY at DESC, id DESC'
    with db.reading() as conn:
        rows = conn.execute(sql, args).fetchall()
    return [
        {
            'id': r['id'],
            'at': int(r['at'] or 0),
            'projectId': r['project_id'] or '',
            'requestId': r['request_id'] or '',
            'name': r['name'] or '',
            'method': r['method'] or '',
            'url': r['url'] or '',
            'status': r['status'],
            'time': r['time_ms'],
            'bodyClipped': bool(r['body_clipped']),
        }
        for r in rows
    ]


def get_entry(entry_id) -> dict | None:
    """按 id 取一条完整历史（含响应体、断言与提取结果）。没有就返回 None。"""
    if not entry_id:
        return None
    with db.reading() as conn:
        row = conn.execute(
            'SELECT entry_json, detail_z FROM history WHERE id = ?', (str(entry_id),)
        ).fetchone()
    if row is None:
        return None
    return with_checks(_hydrate(row))


def clear(project_id=None) -> int:
    """清空全部，或只清某个项目的历史。返回删除条数。"""
    with db.tx() as conn:
        if project_id is None:
            cur = conn.execute('DELETE FROM history')
        else:
            cur = conn.execute('DELETE FROM history WHERE project_id = ?', (str(project_id),))
        removed = int(cur.rowcount or 0)
        if removed:
            # 清空也是一次变化：别的窗口得知道历史没了（不然还摆着一屏旧记录）
            common.log_change(conn, 'history', str(project_id or ''), str(project_id or ''), 'delete')
    return removed


def remove_project(project_id) -> int:
    return clear(project_id)


def merge_import_in_tx(conn, entries) -> int:
    """在调用方事务内合并历史（供整包原子导入一起提交 / 回滚）。"""
    if not isinstance(entries, list):
        return 0
    incoming = []
    for raw in entries:
        if not isinstance(raw, dict):
            continue
        item = copy.deepcopy(raw)
        had_id = bool(item.get('id'))
        if not had_id:
            item['id'] = 'h-' + uuid.uuid4().hex[:12]
        if 'detail' in item:
            item['detail'] = clip_result(item['detail'])
        if isinstance(item.get('request'), dict):
            item['request'] = clip_request_doc(item['request'])
        incoming.append((item, had_id))

    added = 0
    touched = set()
    known_projects = {r['id'] for r in conn.execute('SELECT id FROM projects')}
    for item, had_id in incoming:
        row = _row_of(item)
        if row['project_id'] not in known_projects:
            continue  # 项目不存在（外键挡着）：跳过这一条
        # 内容幂等：同一项目、同一时刻、同一请求、同一 URL 视为同一条历史；
        # 前端换 id 重导同一个包也不会翻倍。
        dup = conn.execute(
            'SELECT 1 FROM history WHERE project_id = ? AND at = ? AND request_id = ? AND url = ?',
            (row['project_id'], row['at'], row['request_id'], row['url']),
        ).fetchone()
        if dup is None and had_id:
            dup = conn.execute('SELECT 1 FROM history WHERE id = ?', (row['id'],)).fetchone()
        if dup:
            continue
        cur = conn.execute(_INSERT, row)
        added += int(cur.rowcount or 0)
        touched.add(row['project_id'])
    if added:
        for project_id in touched:
            conn.execute(_TRIM, (project_id, project_id, MAX_HISTORY))
            # 整包导入后历史变了：别的窗口据此重拉（一次一条，不必逐条记）
            common.log_change(conn, 'history', project_id, project_id, 'upsert')
    return added


def merge_import(entries) -> int:
    """把一批历史合并进来（项目包导入）：已有的优先，按 at 倒序裁剪到 MAX_HISTORY。

    去重口径：按 id 或按 (projectId, at, requestId, url) 内容幂等。返回新增条数。
    """
    with db.tx() as conn:
        return merge_import_in_tx(conn, entries)
