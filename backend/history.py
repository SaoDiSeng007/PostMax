"""接口请求历史：单独存 data/history.json（后端独占写入）。

不再挂在前端的 data.json 里：每发一次请求就整份保存历史的话，自动保存要
反复把几百条记录（含请求快照与响应摘要）整份 PUT 回来。独立的文件由后端
追加写入，前端按项目查询。
"""
from __future__ import annotations

import copy
import os
import threading
import uuid

from . import storage

# 一共只留最近这么多条，防止文件无限膨胀
MAX_HISTORY = 200

# 历史详情里响应正文的上限；超出的截断并标 bodyClipped（对应 store.js 的 clipHistory）
HISTORY_BODY_LIMIT = 256 * 1024

_lock = threading.RLock()


def history_file() -> str:
    return os.path.join(storage.base_dir(), 'data', 'history.json')


def _read() -> list:
    raw = storage._read_raw(history_file())
    if isinstance(raw, dict) and isinstance(raw.get('entries'), list):
        entries = raw['entries']
    elif isinstance(raw, list):
        entries = raw
    else:
        return []
    return [entry for entry in entries if isinstance(entry, dict)]


def _write(entries: list) -> None:
    storage.atomic_write_json(history_file(), {'version': 1, 'entries': entries})


def clip_result(result):
    """响应正文超过 256KB 时截断并标 bodyClipped。"""
    if not isinstance(result, dict):
        return result
    body = result.get('body')
    if body is None:
        body = ''
    if not isinstance(body, str):
        body = str(body)
    if len(body) <= HISTORY_BODY_LIMIT:
        return result
    clipped = dict(result)
    clipped['body'] = body[:HISTORY_BODY_LIMIT]
    clipped['bodyClipped'] = True
    return clipped


def _entry_key(entry: dict):
    if entry.get('id'):
        return ('id', entry['id'])
    return ('at', entry.get('at'), entry.get('requestId'), entry.get('url'))


def add(entry: dict) -> str:
    """追加一条历史（最新的在最前），返回条目 id。"""
    if not isinstance(entry, dict):
        raise ValueError('历史条目必须是对象')
    item = copy.deepcopy(entry)
    if not item.get('id'):
        item['id'] = 'h-' + uuid.uuid4().hex[:12]
    if 'detail' in item:
        item['detail'] = clip_result(item['detail'])
    with _lock:
        entries = [e for e in _read() if _entry_key(e) != _entry_key(item)]
        entries.insert(0, item)
        _write(entries[:MAX_HISTORY])
    return item['id']


def list_entries(project_id=None) -> list:
    entries = _read()
    if project_id is None:
        return entries
    return [e for e in entries if str(e.get('projectId') or '') == str(project_id)]


def clear(project_id=None) -> int:
    """清空全部，或只清某个项目的历史。返回删除条数。"""
    with _lock:
        entries = _read()
        if project_id is None:
            removed = len(entries)
            if removed:
                _write([])
            return removed
        pid = str(project_id)
        kept = [e for e in entries if str(e.get('projectId') or '') != pid]
        removed = len(entries) - len(kept)
        if removed:
            _write(kept)
        return removed


def remove_project(project_id) -> int:
    return clear(project_id)


def merge_import(entries) -> int:
    """把一批历史合并进来（迁移 / 项目包导入）：按 id（无 id 按 at+请求）去重，已有的优先。

    按 at 倒序排，总条数截到 MAX_HISTORY。返回新增条数。
    """
    if not isinstance(entries, list):
        return 0
    incoming = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        item = copy.deepcopy(entry)
        if not item.get('id'):
            item['id'] = 'h-' + uuid.uuid4().hex[:12]
        if 'detail' in item:
            item['detail'] = clip_result(item['detail'])
        incoming.append(item)

    with _lock:
        existing = _read()
        if not existing and not incoming:
            return 0
        seen = {_entry_key(e) for e in existing}
        added = []
        for item in incoming:
            key = _entry_key(item)
            if key in seen:
                continue
            seen.add(key)
            added.append(item)
        merged = existing + added
        merged.sort(key=lambda e: e.get('at') if isinstance(e.get('at'), (int, float)) else 0, reverse=True)
        merged = merged[:MAX_HISTORY]
        if added or len(merged) != len(existing):
            _write(merged)
        return len(added)
