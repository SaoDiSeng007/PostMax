"""接口树：目录与接口的增删改、移动排序、批量删除。"""
from __future__ import annotations

import uuid

from .. import db
from . import common
from .common import ApiError, NotFound


def _new_id(prefix: str) -> str:
    return f'{prefix}-{uuid.uuid4().hex[:10]}'


def _project_id_of_request(conn, rid: str) -> str:
    row = conn.execute('SELECT project_id FROM requests WHERE id = ?', (str(rid),)).fetchone()
    if row is None:
        raise NotFound('接口不存在，可能已被删除')
    return row['project_id']


def _project_id_of_dir(conn, did: str) -> str:
    row = conn.execute('SELECT project_id FROM dirs WHERE id = ?', (str(did),)).fetchone()
    if row is None:
        raise NotFound('目录不存在，可能已被删除')
    return row['project_id']


def _check_parent(conn, project_id: str, parent_id, self_id: str | None = None):
    if not parent_id:
        return None
    parent_id = str(parent_id)
    if self_id and parent_id == str(self_id):
        raise ApiError(400, '不能把目录移到它自己下面', code='cycle')
    row = conn.execute('SELECT project_id FROM dirs WHERE id = ?', (parent_id,)).fetchone()
    if row is None or row['project_id'] != project_id:
        raise ApiError(400, '目标目录不存在', code='bad-parent')
    if self_id:
        # 不能移到自己的子孙下面
        cursor = parent_id
        seen = set()
        while cursor:
            if cursor == str(self_id):
                raise ApiError(400, '不能把目录移到它的子目录下面', code='cycle')
            if cursor in seen:
                break
            seen.add(cursor)
            r = conn.execute('SELECT parent_id FROM dirs WHERE id = ?', (cursor,)).fetchone()
            cursor = (r['parent_id'] if r is not None else None) or ''
    return parent_id


def _next_sort(conn, table: str, project_id: str, column: str, value) -> int:
    if column == 'parent_id':
        row = conn.execute(
            'SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM dirs WHERE project_id = ? AND parent_id IS ?',
            (project_id, value),
        ).fetchone()
    else:
        row = conn.execute(
            'SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM requests WHERE project_id = ? AND dir_id IS ?',
            (project_id, value),
        ).fetchone()
    return int(row['s'] or 0)


# ---------------------------------------------------------------------------
# 目录
# ---------------------------------------------------------------------------

def create_dir(pid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    name = str(payload.get('name') or '').strip()
    if not name:
        raise ApiError(400, '目录名不能为空')
    did = str(payload.get('id') or '').strip() or _new_id('dir')
    with db.tx() as conn:
        common.require_project(conn, pid)
        parent_id = _check_parent(conn, pid, payload.get('parentId'))
        sort = common.finite_sort(payload.get('sort'))
        if sort is None:
            sort = _next_sort(conn, 'dirs', pid, 'parent_id', parent_id)
        conn.execute(
            'INSERT INTO dirs(id, project_id, parent_id, name, sort, rev) VALUES(?, ?, ?, ?, ?, 1)',
            (did, pid, parent_id, name, sort),
        )
        seq = common.log_change(conn, 'dir', did, pid, 'upsert')
        row = conn.execute('SELECT * FROM dirs WHERE id = ?', (did,)).fetchone()
        out = common.dir_from_row(row)
    return {'dir': out, 'seq': seq}


def update_dir(did: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    with db.tx() as conn:
        row = common.require_row(conn, 'dirs', did, '目录不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, payload.get('baseRev'), 'dir', common.dir_from_row(row))
        name = row['name'] if payload.get('name') is None else (str(payload.get('name')).strip() or row['name'])
        parent_id = row['parent_id']
        if 'parentId' in payload:
            parent_id = _check_parent(conn, pid, payload.get('parentId'), did)
        raw_sort = payload.get('sort')
        if raw_sort is not None and (isinstance(raw_sort, bool) or common.finite_sort(raw_sort) is None):
            raise ApiError(400, 'sort 必须是整数')
        sort = row['sort'] if raw_sort is None else int(raw_sort)
        conn.execute(
            'UPDATE dirs SET parent_id = ?, name = ?, sort = ?, rev = rev + 1 WHERE id = ? AND rev = ?',
            (parent_id, name, sort, did, row['rev']),
        )
        seq = common.log_change(conn, 'dir', did, pid, 'upsert')
        row = conn.execute('SELECT * FROM dirs WHERE id = ?', (did,)).fetchone()
        out = common.dir_from_row(row)
    return {'dir': out, 'seq': seq}


def delete_dir(did: str, base_rev=None) -> dict:
    with db.tx() as conn:
        row = common.require_row(conn, 'dirs', did, '目录不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, base_rev, 'dir', common.dir_from_row(row))
        parent_id = row['parent_id'] or None
        moved_dirs = [r['id'] for r in conn.execute('SELECT id FROM dirs WHERE parent_id = ?', (did,))]
        moved_reqs = [r['id'] for r in conn.execute('SELECT id FROM requests WHERE dir_id = ?', (did,))]
        conn.execute('UPDATE dirs SET parent_id = ?, rev = rev + 1 WHERE parent_id = ?', (parent_id, did))
        conn.execute('UPDATE requests SET dir_id = ?, rev = rev + 1 WHERE dir_id = ?', (parent_id, did))
        conn.execute('DELETE FROM dirs WHERE id = ?', (did,))
        common.log_change(conn, 'dir', did, pid, 'delete')
        for x in moved_dirs:
            common.log_change(conn, 'dir', x, pid, 'upsert')
        for x in moved_reqs:
            common.log_change(conn, 'request', x, pid, 'upsert')
        seq = db.meta_get_int(conn, 'change_seq', 0)
    return {'ok': True, 'movedDirs': len(moved_dirs), 'movedRequests': len(moved_reqs), 'seq': seq}


# ---------------------------------------------------------------------------
# 接口
# ---------------------------------------------------------------------------

def create_request(pid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    request = payload.get('request')
    if not isinstance(request, dict):
        raise ApiError(400, '缺少 request 对象')
    rid = str(request.get('id') or payload.get('id') or '').strip() or _new_id('req')
    with db.tx() as conn:
        common.require_project(conn, pid)
        dir_id = payload.get('dirId', request.get('dirId'))
        dir_id = _check_parent(conn, pid, dir_id) if dir_id else None
        sort = common.finite_sort(request.get('sort', payload.get('sort')))
        if sort is None:
            sort = _next_sort(conn, 'requests', pid, 'dir_id', dir_id)
        doc = {k: v for k, v in request.items() if k not in ('rev', 'sort')}
        doc['id'] = rid
        doc['dirId'] = dir_id or ''
        doc['sort'] = sort
        at = common.now_ms()
        conn.execute(
            'INSERT INTO requests(id, project_id, dir_id, sort, name, method, url, doc_json, rev, updated_at) '
            'VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
            (
                rid, pid, dir_id, sort,
                str(request.get('name') or ''),
                str(request.get('method') or 'GET'),
                str(request.get('url') or ''),
                db.dumps(doc), at,
            ),
        )
        seq = common.log_change(conn, 'request', rid, pid, 'upsert')
        row = conn.execute('SELECT * FROM requests WHERE id = ?', (rid,)).fetchone()
        out = common.request_from_row(row)
    return {'request': out, 'seq': seq}


def update_request(rid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    request = payload.get('request')
    if not isinstance(request, dict):
        raise ApiError(400, '缺少 request 对象')
    with db.tx() as conn:
        row = common.require_row(conn, 'requests', rid, '接口不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, common.rev_arg(payload, request), 'request', common.request_from_row(row))
        dir_id = row['dir_id']
        if 'dirId' in request:
            dir_id = _check_parent(conn, pid, request.get('dirId')) if request.get('dirId') else None
        raw_sort = common.finite_sort(request.get('sort', row['sort']))
        sort = raw_sort if raw_sort is not None else int(row['sort'] or 0)
        doc = {k: v for k, v in request.items() if k != 'rev'}
        doc['id'] = rid
        doc['dirId'] = dir_id or ''
        doc['sort'] = sort
        conn.execute(
            'UPDATE requests SET dir_id = ?, sort = ?, name = ?, method = ?, url = ?, doc_json = ?, '
            'rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?',
            (
                dir_id, sort,
                str(request.get('name') or ''),
                str(request.get('method') or 'GET'),
                str(request.get('url') or ''),
                db.dumps(doc), common.now_ms(), rid, row['rev'],
            ),
        )
        seq = common.log_change(conn, 'request', rid, pid, 'upsert')
        row = conn.execute('SELECT * FROM requests WHERE id = ?', (rid,)).fetchone()
        out = common.request_from_row(row)
    return {'request': out, 'seq': seq}


def delete_request(rid: str, base_rev=None) -> dict:
    with db.tx() as conn:
        row = common.require_row(conn, 'requests', rid, '接口不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, base_rev, 'request', common.request_from_row(row))
        conn.execute('DELETE FROM requests WHERE id = ?', (rid,))
        seq = common.log_change(conn, 'request', rid, pid, 'delete')
    return {'ok': True, 'seq': seq}


# ---------------------------------------------------------------------------
# 移动 / 批量删除
# ---------------------------------------------------------------------------

def _subtree_dirs(dirs: dict, root: str) -> set[str]:
    out = {root}
    changed = True
    while changed:
        changed = False
        for did, d in dirs.items():
            parent = d.get('parentId') if 'parentId' in d else d.get('parent_id')
            if did not in out and (parent or '') in out:
                out.add(did)
                changed = True
    return out


def move_nodes(pid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    nodes = payload.get('nodes')
    if not isinstance(nodes, list):
        raise ApiError(400, 'nodes 必须是数组')
    target = str(payload.get('targetParentId') or '')
    before_id = str(payload.get('beforeId') or '')
    after_id = str(payload.get('afterId') or '')
    with db.tx() as conn:
        common.require_project(conn, pid)
        _check_parent(conn, pid, target)
        dir_rows = {r['id']: dict(r) for r in conn.execute('SELECT * FROM dirs WHERE project_id = ?', (pid,))}
        req_rows = {r['id']: dict(r) for r in conn.execute('SELECT * FROM requests WHERE project_id = ?', (pid,))}
        orig_dir = {k: ((v['parent_id'] or ''), int(v['sort'] or 0)) for k, v in dir_rows.items()}
        orig_req = {k: ((v['dir_id'] or ''), int(v['sort'] or 0)) for k, v in req_rows.items()}
        moved = []
        for node in nodes:
            if not isinstance(node, dict):
                continue
            kind = node.get('kind')
            nid = str(node.get('id') or '')
            if kind == 'dir':
                if nid not in dir_rows:
                    continue
                if target and (target == nid or target in _subtree_dirs(dir_rows, nid)):
                    continue
                dir_rows[nid]['parent_id'] = target or None
                moved.append(('dir', nid))
            elif kind == 'req':
                if nid not in req_rows:
                    continue
                req_rows[nid]['dir_id'] = target or None
                moved.append(('req', nid))
        if not moved:
            return {'ok': True, 'seq': db.meta_get_int(conn, 'change_seq', 0)}

        siblings = []
        for did, d in dir_rows.items():
            if (d.get('parent_id') or '') == target:
                siblings.append({'kind': 'dir', 'id': did, 'sort': int(d.get('sort') or 0)})
        for rid, r in req_rows.items():
            if (r.get('dir_id') or '') == target:
                siblings.append({'kind': 'req', 'id': rid, 'sort': int(r.get('sort') or 0)})
        siblings.sort(key=lambda x: (x['sort'], x['kind'], x['id']))
        moved_keys = {(k, i) for k, i in moved}
        rest = [s for s in siblings if (s['kind'], s['id']) not in moved_keys]
        moved_entries = [s for s in siblings if (s['kind'], s['id']) in moved_keys]
        order = {(n.get('kind'), str(n.get('id') or '')): i for i, n in enumerate(nodes) if isinstance(n, dict)}
        moved_entries.sort(key=lambda s: order.get((s['kind'], s['id']), 999))
        at = len(rest)
        if before_id:
            idx = next((i for i, s in enumerate(rest) if s['id'] == before_id), -1)
            if idx >= 0:
                at = idx
        elif after_id:
            idx = next((i for i, s in enumerate(rest) if s['id'] == after_id), -1)
            if idx >= 0:
                at = idx + 1
        final = rest[:at] + moved_entries + rest[at:]
        for i, s in enumerate(final):
            if s['kind'] == 'dir':
                d = dir_rows[s['id']]
                new_parent = d.get('parent_id') or None
                if orig_dir[s['id']] != ((new_parent or ''), i):
                    conn.execute(
                        'UPDATE dirs SET parent_id = ?, sort = ?, rev = rev + 1 WHERE id = ?',
                        (new_parent, i, s['id']),
                    )
                    common.log_change(conn, 'dir', s['id'], pid, 'upsert')
            else:
                r = req_rows[s['id']]
                new_dir = r.get('dir_id') or None
                if orig_req[s['id']] != ((new_dir or ''), i):
                    doc = db.loads(r['doc_json'], {})
                    if isinstance(doc, dict):
                        doc['dirId'] = new_dir or ''
                        doc['sort'] = i
                    conn.execute(
                        'UPDATE requests SET dir_id = ?, sort = ?, doc_json = ?, rev = rev + 1 WHERE id = ?',
                        (new_dir, i, db.dumps(doc), s['id']),
                    )
                    common.log_change(conn, 'request', s['id'], pid, 'upsert')
        seq = db.meta_get_int(conn, 'change_seq', 0)
    return {'ok': True, 'seq': seq}


def delete_tree(pid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    req_ids = [str(x) for x in (payload.get('requestIds') or []) if x]
    dir_ids = [str(x) for x in (payload.get('dirIds') or []) if x]
    if not req_ids and not dir_ids:
        with db.reading() as conn:
            seq = db.meta_get_int(conn, 'change_seq', 0)
        return {'ok': True, 'removed': {'requests': 0, 'dirs': 0}, 'seq': seq}
    with db.tx() as conn:
        common.require_project(conn, pid)
        dir_rows = {r['id']: dict(r) for r in conn.execute('SELECT * FROM dirs WHERE project_id = ?', (pid,))}
        req_rows = {r['id']: dict(r) for r in conn.execute('SELECT * FROM requests WHERE project_id = ?', (pid,))}
        doomed_dirs: set[str] = set()
        for did in dir_ids:
            if did in dir_rows:
                doomed_dirs |= _subtree_dirs(dir_rows, did)
        doomed_reqs = {rid for rid in req_ids if rid in req_rows}
        doomed_reqs |= {rid for rid, r in req_rows.items() if (r.get('dir_id') or '') in doomed_dirs}
        for rid in doomed_reqs:
            conn.execute('DELETE FROM requests WHERE id = ?', (rid,))
            common.log_change(conn, 'request', rid, pid, 'delete')
        # 只删选中的目录子树（连同里面请求），绝不连带清理项目里其他空目录或父目录
        dirs_to_delete = set(doomed_dirs) & set(dir_rows.keys())
        for did in dirs_to_delete:
            if did in dir_rows:
                conn.execute('DELETE FROM dirs WHERE id = ?', (did,))
                common.log_change(conn, 'dir', did, pid, 'delete')
        seq = db.meta_get_int(conn, 'change_seq', 0)
    return {'ok': True, 'removed': {'requests': len(doomed_reqs), 'dirs': len(dirs_to_delete)}, 'seq': seq}
