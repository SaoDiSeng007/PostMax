"""变更流查询：GET /api/changes?since=<seq>&projectId=。"""
from __future__ import annotations

from .. import db


def list_changes(since=0, project_id=None, limit: int = 500) -> dict:
    try:
        since = int(since or 0)
    except (TypeError, ValueError):
        since = 0
    limit = max(1, min(int(limit or 500), 5000))
    with db.reading() as conn:
        latest = db.meta_get_int(conn, 'change_seq', 0)
        # 多取 1 条判断是否还有本过滤条件下的后续变更（不能用全局 latest 比，
        # 否则按 projectId 过滤时别的项目变更会让 hasMore 误报 True）
        if project_id:
            rows = conn.execute(
                'SELECT seq, entity, entity_id, project_id, op, at FROM changes '
                'WHERE seq > ? AND project_id = ? ORDER BY seq LIMIT ?',
                (since, str(project_id), limit + 1),
            ).fetchall()
        else:
            rows = conn.execute(
                'SELECT seq, entity, entity_id, project_id, op, at FROM changes '
                'WHERE seq > ? ORDER BY seq LIMIT ?',
                (since, limit + 1),
            ).fetchall()
    has_more = len(rows) > limit
    changes = [
        {
            'seq': int(r['seq']),
            'entity': r['entity'],
            'entityId': r['entity_id'],
            'projectId': r['project_id'],
            'op': r['op'],
            'at': int(r['at'] or 0),
        }
        for r in rows[:limit]
    ]
    return {'changes': changes, 'latestSeq': latest, 'hasMore': has_more}
