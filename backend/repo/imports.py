"""整包导入 / 替换：一个事务里把项目树与环境写进库。

只给「导入项目包 / 导入 OpenAPI 文档」这类批量入口用；日常编辑一律走各实体接口。
按 id 做差量 upsert：已有方案的行保留下来，`plan_runs` 不会被误级联删掉。
`prune=True`（整包替换）才删载荷里没提到的行；`prune=False`（`merge: true`）只增改不删，
避免前端基于过期快照合并后把别人刚加的目录 / 请求 / 环境抹掉。
"""
from __future__ import annotations

import uuid

from .. import db
from . import common, envs as envs_repo, plans as plans_repo, projects as projects_repo
from .common import ApiError


def _new_id(prefix: str) -> str:
    return f'{prefix}-{uuid.uuid4().hex[:10]}'


def _doc_of(obj: dict, drop=('rev',)) -> dict:
    return {k: v for k, v in obj.items() if k not in drop}


def _check_existing_rev(row, item: dict, entity: str, current: dict | None = None) -> None:
    """批量导入/合并里对已存在行做乐观锁：显式传了 baseRev 或 rev 才校验（避免旧快照静默覆盖）。"""
    if not isinstance(item, dict):
        return
    base = None
    if 'baseRev' in item and item.get('baseRev') is not None:
        base = item.get('baseRev')
    elif isinstance(item.get('rev'), int) and not isinstance(item.get('rev'), bool):
        base = item.get('rev')
    common.check_rev(row, base, entity, current)


def _sort_of(value, fallback: int) -> int:
    s = common.finite_sort(value)
    return fallback if s is None else s


# ---------------------------------------------------------------------------
# 环境
# ---------------------------------------------------------------------------

def _apply_environments(conn, pid: str, environments, *, prune: bool = True) -> None:
    """把 environments 合并进项目环境；仅 prune=True 时删除列表外的旧环境。"""
    rows = {r['id']: dict(r) for r in conn.execute('SELECT id, name, doc_json, rev FROM environments WHERE project_id = ?', (pid,))}
    keep = set()
    changed = []
    for env in environments or []:
        if not isinstance(env, dict) or not env.get('id'):
            continue
        eid = str(env['id'])
        # 不允许借导入把别的项目的环境改挂到本项目名下
        row = rows.get(eid)
        keep.add(eid)
        doc = _doc_of(env, drop=('rev', 'baseRev'))
        doc['id'] = eid
        doc['projectId'] = pid
        name = str(env.get('name') or '')
        doc['name'] = name
        at = common.now_ms()
        if row is not None:
            _check_existing_rev(row, env, 'env')
            if row['name'] != name or db.loads(row['doc_json'], {}) != doc:
                conn.execute(
                    'UPDATE environments SET name = ?, doc_json = ?, rev = rev + 1, updated_at = ? WHERE id = ?',
                    (name, db.dumps(doc), at, eid),
                )
                common.log_change(conn, 'env', eid, pid, 'upsert')
        else:
            conn.execute(
                'INSERT INTO environments(id, project_id, name, doc_json, rev, updated_at) '
                'VALUES(?, ?, ?, ?, 1, ?)',
                (eid, pid, name, db.dumps(doc), at),
            )
            common.log_change(conn, 'env', eid, pid, 'upsert')
    removed = (rows.keys() - keep) if prune else set()
    for eid in removed:
        conn.execute('DELETE FROM environments WHERE id = ?', (eid,))
        common.log_change(conn, 'env', eid, pid, 'delete')
    if removed:
        active_row = conn.execute("SELECT value FROM prefs WHERE key = 'activeEnvId'").fetchone()
        active = db.loads(active_row['value'], '') if active_row is not None else ''
        if active in removed:
            for key in ('activeEnvId', 'activeUserId'):
                conn.execute(
                    'INSERT INTO prefs(key, value, updated_at) VALUES(?, ?, ?) '
                    'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
                    (key, db.dumps(''), common.now_ms()),
                )
            common.log_change(conn, 'prefs', 'prefs', '', 'upsert')


# ---------------------------------------------------------------------------
# 项目树（按 id 差量同步）
# ---------------------------------------------------------------------------

def _sync_dirs(conn, pid: str, dirs, *, prune: bool = True) -> set[str]:
    orig = {r['id']: dict(r) for r in conn.execute('SELECT * FROM dirs WHERE project_id = ?', (pid,))}
    valid = [d for d in (dirs or []) if isinstance(d, dict) and d.get('id')]
    keep = {str(d['id']) for d in valid}
    surviving = keep | (set(orig) if not prune else set())

    # 解析并校验 parent：非本项目 / 已删除目录的 parent 退回根；自指或成环直接 400
    parent_map: dict[str, str | None] = {}
    for i, d in enumerate(valid):
        did = str(d['id'])
        p = str(d.get('parentId') or '') or None
        if p and p not in surviving:
            p = None
        parent_map[did] = p

    def parent_of(did: str) -> str | None:
        if did in parent_map:
            return parent_map[did]
        return orig[did].get('parent_id') if did in orig else None

    for did in keep:
        seen = set()
        cur = parent_of(did)
        while cur:
            if cur == did or cur in seen:
                raise ApiError(400, f'目录层级成环（目录 {did}）')
            seen.add(cur)
            cur = parent_of(cur)

    name_sort: dict[str, tuple[str, int]] = {}
    for i, d in enumerate(valid):
        did = str(d['id'])
        name_sort[did] = (str(d.get('name') or ''), _sort_of(d.get('sort'), i))
        name, sort = name_sort[did]
        if did in orig:
            conn.execute('UPDATE dirs SET name = ?, sort = ? WHERE id = ?', (name, sort, did))
        else:
            conn.execute(
                'INSERT INTO dirs(id, project_id, parent_id, name, sort, rev) VALUES(?, ?, NULL, ?, ?, 1)',
                (did, pid, name, sort),
            )
    # 先挂好全部保留目录的新父级（父级此时都在 surviving 内），再删多余目录
    for did in sorted(keep):
        conn.execute('UPDATE dirs SET parent_id = ? WHERE id = ? AND project_id = ?', (parent_map[did], did, pid))
    removed = set(orig) - keep if prune else set()
    for did in removed:
        conn.execute('DELETE FROM dirs WHERE id = ?', (did,))

    final = {r['id']: dict(r) for r in conn.execute('SELECT id, parent_id, name, sort FROM dirs WHERE project_id = ?', (pid,))}
    for did in sorted(keep):
        f = final.get(did)
        if f is None:
            continue
        o = orig.get(did)
        if o is None or o['name'] != f['name'] or int(o['sort'] or 0) != int(f['sort'] or 0) or (o.get('parent_id') or None) != (f.get('parent_id') or None):
            if o is not None:
                conn.execute('UPDATE dirs SET rev = rev + 1 WHERE id = ?', (did,))
            common.log_change(conn, 'dir', did, pid, 'upsert')
    for did in sorted(removed):
        common.log_change(conn, 'dir', did, pid, 'delete')
    return set(final.keys())


def _sync_requests(conn, pid: str, requests, surviving_dir_ids: set[str], *, prune: bool = True) -> None:
    orig = {r['id']: dict(r) for r in conn.execute('SELECT * FROM requests WHERE project_id = ?', (pid,))}
    keep = set()
    dirty = set()
    inserted = set()
    for i, r in enumerate(requests or []):
        if not isinstance(r, dict) or not r.get('id'):
            continue
        rid = str(r['id'])
        keep.add(rid)
        sort = _sort_of(r.get('sort'), i)
        doc = _doc_of(r, drop=('rev', 'baseRev', 'sort'))
        doc['id'] = rid
        # dirId 必须落在本项目存活目录里，防止跨项目挂载或悬空外键
        raw_dir = str(r.get('dirId') or '')
        dir_id = raw_dir if raw_dir in surviving_dir_ids else ''
        doc['dirId'] = dir_id
        doc['sort'] = sort
        name = str(r.get('name') or '')
        method = str(r.get('method') or 'GET')
        url = str(r.get('url') or '')
        at = common.now_ms()
        row = orig.get(rid)
        if row is None:
            conn.execute(
                'INSERT INTO requests(id, project_id, dir_id, sort, name, method, url, doc_json, rev, updated_at) '
                'VALUES(?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
                (rid, pid, dir_id or None, sort, name, method, url, db.dumps(doc), at),
            )
            inserted.add(rid)
        else:
            _check_existing_rev(row, r, 'request')
            # 先不改 rev，统一在下面跟旧快照对比决定是否 bump
            conn.execute(
                'UPDATE requests SET dir_id = ?, sort = ?, name = ?, method = ?, url = ?, doc_json = ? WHERE id = ?',
                (dir_id or None, sort, name, method, url, db.dumps(doc), rid),
            )
            old_doc = db.loads(row['doc_json'], {})
            if (
                (row.get('dir_id') or '') != dir_id
                or int(row['sort'] or 0) != sort
                or row['name'] != name
                or row['method'] != method
                or row['url'] != url
                or old_doc != doc
            ):
                dirty.add(rid)
    removed = (set(orig) - keep) if prune else set()
    for rid in removed:
        conn.execute('DELETE FROM requests WHERE id = ?', (rid,))
    for rid in sorted(dirty | inserted):
        if rid in inserted:
            common.log_change(conn, 'request', rid, pid, 'upsert')
        else:
            conn.execute('UPDATE requests SET rev = rev + 1, updated_at = ? WHERE id = ?', (common.now_ms(), rid))
            common.log_change(conn, 'request', rid, pid, 'upsert')
    for rid in sorted(removed):
        common.log_change(conn, 'request', rid, pid, 'delete')


def _sync_plan_groups(conn, pid: str, groups, *, prune: bool = True) -> None:
    orig = {r['id']: dict(r) for r in conn.execute('SELECT * FROM plan_groups WHERE project_id = ?', (pid,))}
    keep = set()
    for i, g in enumerate(groups or []):
        if not isinstance(g, dict) or not g.get('id'):
            continue
        gid = str(g['id'])
        keep.add(gid)
        sort = _sort_of(g.get('sort'), i)
        name = str(g.get('name') or '')
        row = orig.get(gid)
        if row is None:
            conn.execute(
                'INSERT INTO plan_groups(id, project_id, name, sort, rev) VALUES(?, ?, ?, ?, 1)',
                (gid, pid, name, sort),
            )
            common.log_change(conn, 'plan_group', gid, pid, 'upsert')
        elif row['name'] != name or int(row['sort'] or 0) != sort:
            conn.execute('UPDATE plan_groups SET name = ?, sort = ?, rev = rev + 1 WHERE id = ?', (name, sort, gid))
            common.log_change(conn, 'plan_group', gid, pid, 'upsert')
    removed = (set(orig) - keep) if prune else set()
    for gid in removed:
        conn.execute('DELETE FROM plan_groups WHERE id = ?', (gid,))
        common.log_change(conn, 'plan_group', gid, pid, 'delete')


def _steps_match(conn, plan_id: str, steps: list) -> bool:
    if not isinstance(steps, list):
        steps = []
    if any(not isinstance(s, dict) or not str(s.get('id') or '').strip() for s in steps):
        # 有步骤缺 id 时 _replace_steps 会生成新 id，保守按有变化处理
        expected_len = len([s for s in steps if isinstance(s, dict)])
        return False
    expected = [(i, {**s, 'id': str(s['id'])}) for i, s in enumerate(steps)]
    actual = [
        (int(r['sort']), db.loads(r['step_json'], {}))
        for r in conn.execute('SELECT sort, step_json FROM plan_steps WHERE plan_id = ? ORDER BY sort, id', (plan_id,))
    ]
    return actual == expected


def _sync_plans(conn, pid: str, plans, group_ids: set[str], *, prune: bool = True) -> None:
    orig = {r['id']: dict(r) for r in conn.execute('SELECT * FROM plans WHERE project_id = ?', (pid,))}
    keep = set()
    for i, plan in enumerate(plans or []):
        if not isinstance(plan, dict) or not plan.get('id'):
            continue
        plan_id = str(plan['id'])
        keep.add(plan_id)
        cfg, steps, data = common._split_plan(plan)
        sort = _sort_of(plan.get('sort'), i)
        name = str(plan.get('name') or '未命名方案')
        group_id = str(plan.get('groupId') or '')
        if group_id not in group_ids:
            group_id = None
        data_json = None if data is None else db.dumps(data)
        at = common.now_ms()
        row = orig.get(plan_id)
        if row is None:
            conn.execute(
                'INSERT INTO plans(id, project_id, group_id, sort, name, config_json, data_json, rev, created_at, updated_at) '
                'VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
                (plan_id, pid, group_id, sort, name, db.dumps(cfg), data_json, at, at),
            )
            plans_repo._replace_steps(conn, plan_id, steps)
            common.log_change(conn, 'plan', plan_id, pid, 'upsert')
        else:
            _check_existing_rev(row, plan, 'plan')
            old_data = db.loads(row['data_json'], None) if row['data_json'] is not None else None
            same = (
                (row['group_id'] or None) == group_id
                and int(row['sort'] or 0) == sort
                and row['name'] == name
                and db.loads(row['config_json'], {}) == cfg
                and old_data == data
                and _steps_match(conn, plan_id, steps)
            )
            if not same:
                conn.execute(
                    'UPDATE plans SET group_id = ?, sort = ?, name = ?, config_json = ?, data_json = ?, '
                    'rev = rev + 1, updated_at = ? WHERE id = ?',
                    (group_id, sort, name, db.dumps(cfg), data_json, at, plan_id),
                )
                plans_repo._replace_steps(conn, plan_id, steps)
                common.log_change(conn, 'plan', plan_id, pid, 'upsert')
    removed = (set(orig) - keep) if prune else set()
    for plan_id in removed:
        conn.execute('DELETE FROM plans WHERE id = ?', (plan_id,))
        common.log_change(conn, 'plan', plan_id, pid, 'delete')


def _sync_scripts(conn, pid: str, scripts, *, prune: bool = True) -> None:
    orig = {r['id']: dict(r) for r in conn.execute('SELECT * FROM public_scripts WHERE project_id = ?', (pid,))}
    keep = set()
    for i, s in enumerate(scripts or []):
        if not isinstance(s, dict) or not s.get('id'):
            continue
        sid = str(s['id'])
        keep.add(sid)
        sort = _sort_of(s.get('sort'), i)
        name = str(s.get('name') or '未命名公共脚本')
        scope = str(s.get('scope') or 'both')
        script = str(s.get('script') or '')
        row = orig.get(sid)
        if row is None:
            conn.execute(
                'INSERT INTO public_scripts(id, project_id, name, scope, script, sort, rev) VALUES(?, ?, ?, ?, ?, ?, 1)',
                (sid, pid, name, scope, script, sort),
            )
            common.log_change(conn, 'script', sid, pid, 'upsert')
        elif row['name'] != name or row['scope'] != scope or row['script'] != script or int(row['sort'] or 0) != sort:
            _check_existing_rev(row, s, 'script')
            conn.execute(
                'UPDATE public_scripts SET name = ?, scope = ?, script = ?, sort = ?, rev = rev + 1 WHERE id = ?',
                (name, scope, script, sort, sid),
            )
            common.log_change(conn, 'script', sid, pid, 'upsert')
    removed = (set(orig) - keep) if prune else set()
    for sid in removed:
        conn.execute('DELETE FROM public_scripts WHERE id = ?', (sid,))
        common.log_change(conn, 'script', sid, pid, 'delete')


def _apply_tree(conn, pid: str, project: dict, *, prune: bool = True) -> None:
    _sync_plan_groups(conn, pid, project.get('planGroups') or [], prune=prune)
    group_ids = {r['id'] for r in conn.execute('SELECT id FROM plan_groups WHERE project_id = ?', (pid,))}
    dir_ids = _sync_dirs(conn, pid, project.get('dirs') or [], prune=prune)
    _sync_requests(conn, pid, project.get('requests') or [], dir_ids, prune=prune)
    _sync_plans(conn, pid, project.get('plans') or [], group_ids, prune=prune)
    _sync_scripts(conn, pid, project.get('publicScripts') or [], prune=prune)


# ---------------------------------------------------------------------------
# 对外入口
# ---------------------------------------------------------------------------

def _merge_records_in_tx(conn, payload: dict) -> dict:
    from .. import history as history_mod, plan_runs as plan_runs_mod

    h_added = 0
    r_added = 0
    if isinstance(payload.get('history'), list):
        h_added = history_mod.merge_import_in_tx(conn, payload['history'])
    if isinstance(payload.get('planRuns'), dict):
        r_added = plan_runs_mod.merge_import_in_tx(conn, payload['planRuns'])
    return {'historyAdded': h_added, 'runsAdded': r_added}


def create_project_with_content(payload: dict) -> dict:
    """导入成新项目：项目 + 树 + 环境 + 历史 + 方案运行记录在一个事务里建好。"""
    payload = payload if isinstance(payload, dict) else {}
    project = payload.get('project')
    if not isinstance(project, dict) or not project:
        raise ApiError(400, '缺少 project 对象')
    pid = str(project.get('id') or '').strip() or _new_id('prj')
    name = str(project.get('name') or '').strip() or '未命名项目'
    description = str(project.get('description') or '')
    with db.tx() as conn:
        if conn.execute('SELECT 1 FROM projects WHERE id = ?', (pid,)).fetchone() is not None:
            raise ApiError(409, '项目 id 已存在', code='exists')
        row = conn.execute('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM projects').fetchone()
        at = common.now_ms()
        conn.execute(
            'INSERT INTO projects(id, name, description, sort, rev, created_at, updated_at) '
            'VALUES(?, ?, ?, ?, 1, ?, ?)',
            (pid, name, description, int(row['s'] or 0), at, at),
        )
        _apply_tree(conn, pid, project, prune=True)
        _apply_environments(conn, pid, payload.get('environments') or [], prune=True)
        imported = _merge_records_in_tx(conn, payload)
        seq = common.log_change(conn, 'project', pid, pid, 'upsert')
    return {
        'project': projects_repo.get_project_bundle(pid)['project'],
        'environments': envs_repo.list_environments(pid),
        'imported': imported,
        'warnings': [],
        'seq': seq,
    }


def replace_project_content(pid: str, payload: dict) -> dict:
    """把项目树与环境同步成 payload（默认整包替换；payload.merge=True 时只合并不删除）。

    可随载荷带 history / planRuns：与项目树在同一事务写入（失败整体回滚），返回 imported 计数。
    """
    payload = payload if isinstance(payload, dict) else {}
    project = payload.get('project')
    if not isinstance(project, dict) or not project:
        raise ApiError(400, '缺少 project 对象')
    prune = not bool(payload.get('merge'))
    with db.tx() as conn:
        before_seq = db.meta_get_int(conn, 'change_seq', 0)
        row = common.require_project(conn, pid)
        rev_source = payload if payload.get('baseRev') is not None else project
        _check_existing_rev(row, rev_source, 'project', common.project_row(row))
        name = str(project.get('name') or '').strip() or row['name']
        description = project.get('description')
        new_desc = row['description'] if description is None else str(description)
        if row['name'] != name or row['description'] != new_desc:
            conn.execute(
                'UPDATE projects SET name = ?, description = ?, rev = rev + 1, updated_at = ? WHERE id = ?',
                (name, new_desc, common.now_ms(), pid),
            )
            common.log_change(conn, 'project', pid, pid, 'upsert')
        _apply_tree(conn, pid, project, prune=prune)
        _apply_environments(conn, pid, payload.get('environments') or [], prune=prune)
        imported = _merge_records_in_tx(conn, payload)
        # 本事务在 BEGIN IMMEDIATE 下独占写：只有真写了变更行才回传末尾 seq，
        # 没变化时回 0（前端别把别人的既有变更 seq 误记成本窗口回声）
        seq = db.meta_get_int(conn, 'change_seq', 0) if db.meta_get_int(conn, 'change_seq', 0) > before_seq else 0
    return {
        'project': projects_repo.get_project_bundle(pid)['project'],
        'environments': envs_repo.list_environments(pid),
        'imported': imported,
        'warnings': [],
        'seq': seq,
    }
