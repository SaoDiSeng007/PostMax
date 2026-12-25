"""抓包保存记录：校验 / 命名 / 摘要 + SQLite capture_records 表的读写。

从 capture.py 拆出来：那一层只管浏览器会话与 CDP 事件（内存状态机），
这里只管落库的保存记录（校验、命名、每项目上限、CRUD），两边通过
CaptureManager 的薄封装衔接 —— 不互相依赖对方的内部字段。
"""
from __future__ import annotations

import copy
import os
import re
import threading
import time

from . import config, db
from .capture_parse import (
    MAX_BODY_BYTES,
    MAX_SAVED_PER_PROJECT,
    MAX_SAVED_RESPONSE_BYTES,
    now_ms,
    truncate_utf8,
)


class CaptureError(Exception):
    def __init__(self, status: int, message: str, code: str = ''):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


# ---------------------------------------------------------------------------
# 记录形状：captured 快照
# ---------------------------------------------------------------------------

def _blank_captured() -> dict:
    return {
        'status': None,
        'statusText': '',
        'mimeType': '',
        'headers': [],
        'body': '',
        'bodyBytes': 0,
        'truncated': False,
        'bodyMissing': True,
        'bodyMissingReason': '',
        'binary': False,
        'sizeBytes': 0,
        'timeMs': 0,
        'fromCache': False,
    }


def _captured_from_item(item) -> dict:
    cap = _blank_captured()
    if not isinstance(item, dict):
        return cap
    cap['status'] = item.get('status')
    cap['statusText'] = item.get('statusText') or ''
    cap['mimeType'] = item.get('mimeType') or ''
    cap['headers'] = copy.deepcopy(item.get('responseHeaders') or [])
    cap['sizeBytes'] = item.get('sizeBytes') or 0
    cap['timeMs'] = item.get('timeMs') or 0
    cap['fromCache'] = bool(item.get('fromCache'))
    resp = item.get('responseBody') if isinstance(item.get('responseBody'), dict) else None
    if resp is None:
        cap['bodyMissing'] = True
        cap['bodyMissingReason'] = ''
        return cap
    cap['bodyBytes'] = int(resp.get('bytes') or 0)
    cap['truncated'] = bool(resp.get('truncated'))
    cap['binary'] = bool(resp.get('binary'))
    if resp.get('missing'):
        cap['bodyMissing'] = True
        cap['bodyMissingReason'] = resp.get('missingReason') or ''
        cap['body'] = ''
        return cap
    if resp.get('binary'):
        cap['bodyMissing'] = True
        cap['bodyMissingReason'] = 'binary'
        cap['body'] = ''
        return cap
    text = resp.get('text') or ''
    cut, cut_off, total = truncate_utf8(text, MAX_SAVED_RESPONSE_BYTES)
    cap['body'] = cut
    cap['bodyMissing'] = False
    cap['bodyMissingReason'] = ''
    cap['truncated'] = bool(cap['truncated'] or cut_off)
    if not cap['bodyBytes']:
        cap['bodyBytes'] = int(resp.get('bytes') or total)
    return cap


def _normalize_loaded_captured(value) -> dict:
    cap = _blank_captured()
    if not isinstance(value, dict):
        return cap
    for key in cap:
        if key in value:
            cap[key] = copy.deepcopy(value[key])
    if not isinstance(cap.get('headers'), list):
        cap['headers'] = []
    if not isinstance(cap.get('body'), str):
        cap['body'] = ''
    for key in ('bodyBytes', 'sizeBytes', 'timeMs'):
        if not isinstance(cap.get(key), int):
            cap[key] = 0
    for key in ('truncated', 'bodyMissing', 'binary', 'fromCache'):
        cap[key] = bool(cap.get(key))
    cap['statusText'] = str(cap.get('statusText') or '')
    cap['mimeType'] = str(cap.get('mimeType') or '')
    cap['bodyMissingReason'] = str(cap.get('bodyMissingReason') or '')
    return cap


def normalize_stored_record(project_id: str, record) -> dict | None:
    """把一条保存记录补成落库形状（迁移旧 capture.json 时也用）。

    没有 request 的记录丢弃（返回 None）；缺 id 按旧规则生成；缺省字段补默认值。
    """
    if not isinstance(record, dict):
        return None
    request = record.get('request')
    if not isinstance(request, dict):
        return None
    item = copy.deepcopy(record)
    rec_id = item.get('id') if isinstance(item.get('id'), str) and item.get('id') else ''
    if not rec_id:
        rec_id = f'cap-s-{int(now_ms())}-{os.urandom(2).hex()}'
        item['id'] = rec_id
    item['projectId'] = project_id
    item['sourceItemId'] = item.get('sourceItemId') if isinstance(item.get('sourceItemId'), str) else ''
    item['name'] = item.get('name') if isinstance(item.get('name'), str) else ''
    item['type'] = item.get('type') if isinstance(item.get('type'), str) else 'other'
    item['preflight'] = bool(item.get('preflight'))
    item['savedAt'] = item.get('savedAt') if isinstance(item.get('savedAt'), int) else 0
    item['updatedAt'] = item.get('updatedAt') if isinstance(item.get('updatedAt'), int) else 0
    item['request'] = request
    item['captured'] = _normalize_loaded_captured(item.get('captured'))
    item['request']['id'] = rec_id
    if not isinstance(item['request'].get('name'), str):
        item['request']['name'] = item['name']
    return item


# ---------------------------------------------------------------------------
# 请求校验 / 命名 / 摘要
# ---------------------------------------------------------------------------

def _norm_rows(value, field: str, with_enabled: bool = True) -> list:
    if value is None:
        return []
    if not isinstance(value, list):
        raise CaptureError(400, f'request 不合法：{field} 必须是数组')
    out = []
    for index, row in enumerate(value):
        where = f'{field} 第 {index + 1} 行'
        if not isinstance(row, dict):
            raise CaptureError(400, f'request 不合法：{where}必须是对象')
        key = row.get('key')
        val = row.get('value')
        if not isinstance(key, str) or not isinstance(val, str):
            raise CaptureError(400, f'request 不合法：{where}的 key / value 必须是字符串')
        if with_enabled:
            enabled = row.get('enabled')
            if not isinstance(enabled, bool):
                raise CaptureError(400, f'request 不合法：{where}的 enabled 必须是布尔值')
            out.append({'key': key, 'value': val, 'enabled': enabled})
        else:
            out.append({'key': key, 'value': val})
    return out


def normalize_request(raw) -> dict:
    """白名单校验并清洗保存的 request；不合法抛 CaptureError(400)。"""
    if not isinstance(raw, dict):
        raise CaptureError(400, 'request 不合法：request 必须是对象')
    method = raw.get('method')
    if not isinstance(method, str) or not re.fullmatch(r'[A-Z]+', method):
        raise CaptureError(400, 'request 不合法：method 必须是大写字母')
    url = raw.get('url')
    if not isinstance(url, str) or not url.strip():
        raise CaptureError(400, 'request 不合法：url 必须是字符串')
    low_url = url.lower()
    if not (low_url.startswith('http://') or low_url.startswith('https://') or '{{' in url):
        raise CaptureError(400, 'request 不合法：url 必须以 http:// 或 https:// 开头')
    headers = _norm_rows(raw.get('headers'), 'headers')
    params = _norm_rows(raw.get('params'), 'params')
    body_form = _norm_rows(raw.get('bodyForm'), 'bodyForm')
    path_params = _norm_rows(raw.get('pathParams'), 'pathParams', with_enabled=False)
    body = raw.get('body')
    if body is None:
        body = ''
    if not isinstance(body, str):
        raise CaptureError(400, 'request 不合法：body 必须是字符串')
    if len(body.encode('utf-8')) > MAX_BODY_BYTES:
        raise CaptureError(400, f'request 不合法：body 超过 {MAX_BODY_BYTES // 1024} KB')
    body_type = raw.get('bodyType')
    if body_type is None or body_type == '':
        body_type = 'text'
    if not isinstance(body_type, str) or body_type not in ('json', 'text', 'xml', 'form'):
        raise CaptureError(400, 'request 不合法：bodyType 只能是 json / text / xml / form')
    req_id = raw.get('id') if isinstance(raw.get('id'), str) else ''
    name = raw.get('name') if isinstance(raw.get('name'), str) else ''
    return {
        'id': req_id,
        'name': name,
        'dirId': '',
        'method': method,
        'url': url,
        'params': params,
        'pathParams': path_params,
        'headers': headers,
        'bodyType': body_type,
        'body': body,
        'bodyForm': body_form,
        'preScriptId': '',
        'postScriptId': '',
        'scriptDrafts': {},
        'script': '',
        'afterScript': '',
        'assertions': [],
        'extracts': [],
    }


def default_record_name(now_ms_value=None) -> str:
    """留空时的默认名：保存时刻的 `YYYY-MM-DD HH:mm:ss`（服务器本地时间）。"""
    if now_ms_value is None:
        return time.strftime('%Y-%m-%d %H:%M:%S', time.localtime())
    return time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(now_ms_value / 1000.0))


def normalize_record_name(value, now_ms_value=None) -> str:
    """保存记录名：给了名字去首尾空白；留空按保存时刻命名；最长 120 字。"""
    name = value.strip() if isinstance(value, str) else ''
    if not name:
        name = default_record_name(now_ms_value)
    if len(name) > 120:
        name = name[:120]
    return name


def _unique_record_name(base: str, existing_names: set) -> str:
    if base not in existing_names:
        return base
    index = 2
    while True:
        suffix = f' ({index})'
        trimmed = base[:max(0, 120 - len(suffix))]
        candidate = trimmed + suffix
        if candidate not in existing_names:
            return candidate
        index += 1


def summary_of(record: dict) -> dict:
    request = record.get('request') if isinstance(record.get('request'), dict) else {}
    captured = record.get('captured') if isinstance(record.get('captured'), dict) else {}
    body = captured.get('body') if isinstance(captured.get('body'), str) else ''
    return {
        'id': record.get('id') or '',
        'projectId': record.get('projectId') or '',
        'sourceItemId': record.get('sourceItemId') or '',
        'name': record.get('name') or '',
        'type': record.get('type') or 'other',
        'preflight': bool(record.get('preflight')),
        'savedAt': int(record.get('savedAt') or 0),
        'updatedAt': int(record.get('updatedAt') or 0),
        'method': request.get('method') or '',
        'url': request.get('url') or '',
        'status': captured.get('status'),
        'timeMs': int(captured.get('timeMs') or 0),
        'sizeBytes': int(captured.get('sizeBytes') or 0),
        'mimeType': captured.get('mimeType') or '',
        'bodyType': request.get('bodyType') or 'text',
        'hasCaptured': bool(isinstance(record.get('captured'), dict)),
        'hasResponseBody': bool(body) and not bool(captured.get('bodyMissing')),
        'truncated': bool(captured.get('truncated')),
    }


# ---------------------------------------------------------------------------
# SQLite capture_records 表
# ---------------------------------------------------------------------------

def _record_row(project_id: str, record: dict) -> dict:
    """一条记录 → capture_records 的一行。"""
    return {
        'project_id': str(project_id),
        'id': record['id'],
        'saved_at': int(record.get('savedAt') or 0),
        'updated_at': int(record.get('updatedAt') or 0),
        'source_item_id': str(record.get('sourceItemId') or ''),
        'name': str(record.get('name') or ''),
        'record_json': db.dumps(record),
    }


_RECORD_COLUMNS = ('project_id', 'id', 'saved_at', 'updated_at', 'source_item_id', 'name', 'record_json')

_UPSERT_RECORD = (
    f"INSERT INTO capture_records({', '.join(_RECORD_COLUMNS)}) "
    f"VALUES({', '.join(':' + c for c in _RECORD_COLUMNS)}) "
    'ON CONFLICT(project_id, id) DO UPDATE SET saved_at = excluded.saved_at, '
    'updated_at = excluded.updated_at, source_item_id = excluded.source_item_id, '
    'name = excluded.name, record_json = excluded.record_json'
)

_SELECT_RECORD = 'SELECT record_json FROM capture_records'


def _records(conn, project_id) -> list:
    """某项目的全部保存记录，新的在前。"""
    rows = conn.execute(
        _SELECT_RECORD + ' WHERE project_id = ? ORDER BY saved_at DESC, id DESC',
        (str(project_id),),
    ).fetchall()
    out = []
    for row in rows:
        record = db.loads(row['record_json'])
        if isinstance(record, dict):
            out.append(record)
    return out


class SavedRecordStore:
    """抓包保存记录表（capture_records）的读写。不碰浏览器 / CDP，也不持内存条目。

    create() 的 captured 快照与 sourceItemId 去重由调用方把「当前内存条目」传进来
    （raw_item），这里不反向依赖 CaptureManager。
    """

    def __init__(self):
        self.lock = threading.RLock()

    def _check_project(self, project_id) -> None:
        if not isinstance(project_id, str) or not project_id.strip():
            raise CaptureError(400, '缺少 projectId')
        try:
            with db.reading() as conn:
                row = conn.execute('SELECT 1 FROM projects WHERE id = ?', (project_id,)).fetchone()
        except Exception as e:  # noqa: BLE001
            raise CaptureError(500, f'读取项目数据失败：{e}') from e
        if row is None:
            raise CaptureError(404, '项目不存在，可能已被删除')

    def count(self, project_id) -> int:
        if not project_id:
            return 0
        try:
            with db.reading() as conn:
                row = conn.execute(
                    'SELECT COUNT(*) AS n FROM capture_records WHERE project_id = ?',
                    (str(project_id),),
                ).fetchone()
                return int(row['n'] or 0)
        except Exception:
            return 0

    def list(self, project_id) -> list:
        self._check_project(project_id)
        with self.lock, db.reading() as conn:
            return _records(conn, project_id)

    def get(self, record_id: str, project_id=None) -> dict:
        with self.lock, db.reading() as conn:
            if project_id is not None:
                self._check_project(project_id)
                row = conn.execute(
                    _SELECT_RECORD + ' WHERE project_id = ? AND id = ?',
                    (str(project_id), record_id),
                ).fetchone()
            else:
                row = conn.execute(
                    _SELECT_RECORD + ' WHERE id = ? ORDER BY saved_at DESC, id DESC LIMIT 1',
                    (record_id,),
                ).fetchone()
        if row is not None:
            record = db.loads(row['record_json'])
            if isinstance(record, dict):
                return copy.deepcopy(record)
        raise CaptureError(404, '保存记录不存在，可能已被删除')

    def create(self, payload: dict, *, raw_item=None, item_saved_id: str = '') -> dict:
        """保存一条记录（幂等：同 sourceItemId / savedId 已存在时不覆盖旧内容，直接复用返回旧记录 created=False）。"""
        if not isinstance(payload, dict):
            raise CaptureError(400, '请求体必须是 JSON 对象')
        project_id = payload.get('projectId')
        if not isinstance(project_id, str) or not project_id.strip():
            raise CaptureError(400, '缺少 projectId')
        self._check_project(project_id)
        request = normalize_request(payload.get('request'))
        source_item_id = payload.get('sourceItemId')
        if source_item_id is None:
            source_item_id = ''
        if not isinstance(source_item_id, str):
            raise CaptureError(400, 'sourceItemId 必须是字符串')

        item = copy.deepcopy(raw_item) if isinstance(raw_item, dict) else None
        created = False
        record = None
        existing_id = ''
        try:
            with self.lock, db.tx() as conn:
                existing = None
                if source_item_id or item_saved_id:
                    row = conn.execute(
                        _SELECT_RECORD
                        + " WHERE project_id = ? AND ((? <> '' AND source_item_id = ?) OR (? <> '' AND id = ?))"
                        + ' ORDER BY saved_at DESC, id DESC LIMIT 1',
                        (project_id, source_item_id, source_item_id, item_saved_id, item_saved_id),
                    ).fetchone()
                    if row is not None:
                        parsed = db.loads(row['record_json'])
                        if isinstance(parsed, dict):
                            existing = parsed
                if existing is not None:
                    record = copy.deepcopy(existing)
                    existing_id = existing.get('id') or ''
                else:
                    count = conn.execute(
                        'SELECT COUNT(*) AS n FROM capture_records WHERE project_id = ?',
                        (project_id,),
                    ).fetchone()['n']
                    if int(count or 0) >= MAX_SAVED_PER_PROJECT:
                        raise CaptureError(
                            409,
                            f'这个项目已保存 {MAX_SAVED_PER_PROJECT} 条抓包记录，先删掉几条再保存',
                            code='saved-limit',
                        )
                    rows = conn.execute(
                        'SELECT id, name FROM capture_records WHERE project_id = ?',
                        (project_id,),
                    ).fetchall()
                    existing_ids = {r['id'] for r in rows}
                    now = now_ms()
                    record_id = f'cap-s-{now}-{os.urandom(2).hex()}'
                    while record_id in existing_ids:
                        record_id = f'cap-s-{now}-{os.urandom(2).hex()}'
                    name = _unique_record_name(
                        normalize_record_name(payload.get('name'), now),
                        {r['name'] for r in rows if isinstance(r['name'], str)},
                    )
                    request['id'] = record_id
                    request['name'] = name
                    item_type = 'other'
                    preflight = bool(payload.get('preflight'))
                    captured = _blank_captured()
                    if isinstance(item, dict):
                        if isinstance(item.get('type'), str) and item['type']:
                            item_type = item['type']
                        preflight = bool(item.get('preflight'))
                        captured = _captured_from_item(item)
                    elif isinstance(payload.get('type'), str) and payload['type']:
                        item_type = payload['type']
                    record = {
                        'id': record_id,
                        'projectId': project_id,
                        'sourceItemId': source_item_id,
                        'name': name,
                        'type': item_type,
                        'preflight': preflight,
                        'savedAt': now,
                        'updatedAt': now,
                        'request': request,
                        'captured': captured,
                    }
                    conn.execute(_UPSERT_RECORD, _record_row(project_id, record))
                    record = copy.deepcopy(record)
                    created = True
                    existing_id = record_id
        except (CaptureError, db.ReadOnlyError):
            raise
        except Exception as e:  # noqa: BLE001
            raise CaptureError(500, f'写入抓包保存记录失败：{e}') from e

        return {'record': record, 'itemSavedId': existing_id, 'created': created}

    def update(self, record_id: str, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise CaptureError(400, '请求体必须是 JSON 对象')
        project_id = payload.get('projectId')
        if not isinstance(project_id, str) or not project_id.strip():
            raise CaptureError(400, '缺少 projectId')
        self._check_project(project_id)
        request = normalize_request(payload.get('request'))
        try:
            with self.lock, db.tx() as conn:
                row = conn.execute(
                    _SELECT_RECORD + ' WHERE project_id = ? AND id = ?',
                    (project_id, record_id),
                ).fetchone()
                updated = db.loads(row['record_json']) if row is not None else None
                if not isinstance(updated, dict):
                    raise CaptureError(404, '保存记录不存在，可能已被删除')
                updated = copy.deepcopy(updated)
                request['id'] = record_id
                request['name'] = updated.get('name') or request.get('name') or ''
                updated['request'] = request
                updated['updatedAt'] = now_ms()
                conn.execute(_UPSERT_RECORD, _record_row(project_id, updated))
                return {'record': copy.deepcopy(updated)}
        except (CaptureError, db.ReadOnlyError):
            raise
        except Exception as e:  # noqa: BLE001
            raise CaptureError(500, f'写入抓包保存记录失败：{e}') from e

    def delete(self, record_id: str, project_id: str) -> dict:
        """删一条。返回 {'removed': int, 'remainsElsewhere': bool}。"""
        if not isinstance(project_id, str) or not project_id.strip():
            raise CaptureError(400, '缺少 projectId')
        self._check_project(project_id)
        removed = 0
        remains_elsewhere = False
        try:
            with self.lock, db.tx() as conn:
                cur = conn.execute(
                    'DELETE FROM capture_records WHERE project_id = ? AND id = ?',
                    (project_id, record_id),
                )
                removed = int(cur.rowcount or 0)
                if not removed:
                    row = conn.execute(
                        'SELECT 1 FROM capture_records WHERE id = ? LIMIT 1', (record_id,)
                    ).fetchone()
                    remains_elsewhere = row is not None
        except (CaptureError, db.ReadOnlyError):
            raise
        except Exception as e:  # noqa: BLE001
            raise CaptureError(500, f'写入抓包保存记录失败：{e}') from e
        return {'removed': removed, 'remainsElsewhere': remains_elsewhere}

    def clear_project(self, project_id: str) -> list:
        """清空某项目全部保存记录；返回被删掉的记录（供调用方清内存条目的 savedId）。"""
        if not isinstance(project_id, str) or not project_id.strip():
            raise CaptureError(400, '缺少 projectId')
        try:
            with self.lock, db.tx() as conn:
                removed_records = _records(conn, project_id)
                conn.execute('DELETE FROM capture_records WHERE project_id = ?', (project_id,))
        except (CaptureError, db.ReadOnlyError):
            raise
        except Exception as e:  # noqa: BLE001
            raise CaptureError(500, f'写入抓包保存记录失败：{e}') from e
        return removed_records
