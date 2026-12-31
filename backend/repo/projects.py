"""项目实体：摘要、整包读取、增删改、复制、级联删除。"""
from __future__ import annotations

import uuid

from .. import db
from . import common
from .common import ApiError, Conflict, NotFound


def _new_id(prefix: str) -> str:
    return f'{prefix}-{uuid.uuid4().hex[:10]}'


def project_summary(row, counts: dict | None = None) -> dict:
    out = common.project_row(row)
    if counts is not None:
        out['counts'] = counts
    return out


def bootstrap() -> dict:
    """启动摘要：项目列表（带计数）、环境摘要、偏好、当前变更号。"""
    with db.reading() as conn:
        projects = []
        counts = {}
        for row in conn.execute('SELECT project_id, COUNT(*) AS n FROM dirs GROUP BY project_id'):
            counts.setdefault(row['project_id'], {})['dirs'] = int(row['n'] or 0)
        for row in conn.execute('SELECT project_id, COUNT(*) AS n FROM requests GROUP BY project_id'):
            counts.setdefault(row['project_id'], {})['requests'] = int(row['n'] or 0)
        for row in conn.execute('SELECT project_id, COUNT(*) AS n FROM plans GROUP BY project_id'):
            counts.setdefault(row['project_id'], {})['plans'] = int(row['n'] or 0)
        default_counts = {'dirs': 0, 'requests': 0, 'plans': 0}
        for row in conn.execute('SELECT * FROM projects ORDER BY sort, created_at, id'):
            projects.append(
                project_summary(row, {**default_counts, **counts.get(row['id'], {})})
            )
        environments = [
            {
                'id': row['id'],
                'projectId': row['project_id'],
                'name': row['name'] or '',
                'rev': int(row['rev'] or 0),
            }
            for row in conn.execute('SELECT id, project_id, name, rev FROM environments ORDER BY project_id, id')
        ]
        prefs = _read_prefs(conn)
        seq = db.meta_get_int(conn, 'change_seq', 0)
    return {
        'projects': projects,
        'environments': environments,
        'activeEnvId': prefs.get('activeEnvId', ''),
        'activeUserId': prefs.get('activeUserId', ''),
        'settings': prefs.get('settings', {}),
        'prefs': prefs,
        'seq': seq,
    }


def _read_prefs(conn) -> dict:
    out = {'activeEnvId': '', 'activeUserId': '', 'settings': {}}
    for row in conn.execute('SELECT key, value FROM prefs'):
        out[row['key']] = db.loads(row['value'], None)
    if not isinstance(out.get('activeEnvId'), str):
        out['activeEnvId'] = ''
    if not isinstance(out.get('activeUserId'), str):
        out['activeUserId'] = ''
    if not isinstance(out.get('settings'), dict):
        out['settings'] = {}
    return out


def get_prefs() -> dict:
    with db.reading() as conn:
        return _read_prefs(conn)


def save_prefs(payload: dict) -> dict:
    """保存 activeEnvId / activeUserId / settings（只覆盖带上来的键）。"""
    if not isinstance(payload, dict):
        raise ApiError(400, '请求体必须是 JSON 对象')
    allowed = ('activeEnvId', 'activeUserId', 'settings')
    with db.tx() as conn:
        for key in allowed:
            if key not in payload:
                continue
            value = payload[key]
            if key == 'settings' and not isinstance(value, dict):
                raise ApiError(400, 'settings 必须是对象')
            if key in ('activeEnvId', 'activeUserId') and not isinstance(value, str):
                raise ApiError(400, f'{key} 必须是字符串')
            conn.execute(
                'INSERT INTO prefs(key, value, updated_at) VALUES(?, ?, ?) '
                'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
                (key, db.dumps(value), db.now_ms()),
            )
        seq = common.log_change(conn, 'prefs', 'prefs', '', 'upsert')
    out = get_prefs()
    out['seq'] = seq
    return out


def get_project_bundle(pid: str) -> dict:
    with db.reading() as conn:
        row = common.require_project(conn, pid)
        out = common.project_row(row)
        out['dirs'] = [
            common.dir_from_row(r)
            for r in conn.execute('SELECT * FROM dirs WHERE project_id = ? ORDER BY sort, id', (row['id'],))
        ]
        out['requests'] = [
            common.request_from_row(r)
            for r in conn.execute('SELECT * FROM requests WHERE project_id = ? ORDER BY sort, id', (row['id'],))
        ]
        out['planGroups'] = [
            common.plan_group_from_row(r)
            for r in conn.execute('SELECT * FROM plan_groups WHERE project_id = ? ORDER BY sort, id', (row['id'],))
        ]
        out['plans'] = common.plans_with_steps(
            conn,
            conn.execute('SELECT * FROM plans WHERE project_id = ? ORDER BY sort, id', (row['id'],)).fetchall(),
        )
        out['publicScripts'] = [
            common.script_from_row(r)
            for r in conn.execute(
                'SELECT * FROM public_scripts WHERE project_id = ? ORDER BY sort, id', (row['id'],)
            )
        ]
        seq = db.meta_get_int(conn, 'change_seq', 0)
    return {'project': out, 'seq': seq}


def create_project(payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ApiError(400, '请求体必须是 JSON 对象')
    name = str(payload.get('name') or '').strip() or '未命名项目'
    description = str(payload.get('description') or '')
    pid = str(payload.get('id') or '').strip() or _new_id('prj')
    with db.tx() as conn:
        if conn.execute('SELECT 1 FROM projects WHERE id = ?', (pid,)).fetchone() is not None:
            raise ApiError(409, '项目 id 已存在', code='exists')
        sort_row = conn.execute('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM projects').fetchone()
        sort = int(sort_row['s'] or 0)
        at = common.now_ms()
        conn.execute(
            'INSERT INTO projects(id, name, description, sort, rev, created_at, updated_at) '
            'VALUES(?, ?, ?, ?, 1, ?, ?)',
            (pid, name, description, sort, at, at),
        )
        seq = common.log_change(conn, 'project', pid, pid, 'upsert')
        row = conn.execute('SELECT * FROM projects WHERE id = ?', (pid,)).fetchone()
        out = common.project_row(row)
        out.update({'dirs': [], 'requests': [], 'planGroups': [], 'plans': [], 'publicScripts': []})
    return {'project': out, 'seq': seq}


def update_project(pid: str, payload: dict) -> dict:
    if not isinstance(payload, dict):
        raise ApiError(400, '请求体必须是 JSON 对象')
    with db.tx() as conn:
        row = common.require_project(conn, pid)
        common.check_rev(row, payload.get('baseRev'), 'project', common.project_row(row))
        name = payload.get('name')
        description = payload.get('description')
        new_name = row['name'] if name is None else (str(name).strip() or row['name'])
        new_desc = row['description'] if description is None else str(description)
        conn.execute(
            'UPDATE projects SET name = ?, description = ?, rev = rev + 1, updated_at = ? '
            'WHERE id = ? AND rev = ?',
            (new_name, new_desc, common.now_ms(), pid, row['rev']),
        )
        seq = common.log_change(conn, 'project', pid, pid, 'upsert')
        row = conn.execute('SELECT * FROM projects WHERE id = ?', (pid,)).fetchone()
        out = common.project_row(row)
    return {'project': out, 'seq': seq}


def _remove_counts(conn, pid: str) -> dict:
    def count(table: str) -> int:
        row = conn.execute(f'SELECT COUNT(*) AS n FROM {table} WHERE project_id = ?', (pid,)).fetchone()
        return int(row['n'] or 0)

    plan_ids = [r['id'] for r in conn.execute('SELECT id FROM plans WHERE project_id = ?', (pid,))]
    step_count = 0
    if plan_ids:
        marks = ','.join('?' * len(plan_ids))
        step_count = int(
            conn.execute(f'SELECT COUNT(*) AS n FROM plan_steps WHERE plan_id IN ({marks})', plan_ids)
            .fetchone()['n']
            or 0
        )
    return {
        'requests': count('requests'),
        'dirs': count('dirs'),
        'plans': len(plan_ids),
        'planSteps': step_count,
        'planRuns': count('plan_runs'),
        'history': count('history'),
        'captureRecords': count('capture_records'),
        'environments': count('environments'),
    }


def delete_project(pid: str, base_rev=None) -> dict:
    """一个事务级联删掉项目及其全部附属数据；返回各表删除条数。"""
    with db.tx() as conn:
        row = common.require_project(conn, pid)
        common.check_rev(row, base_rev, 'project', common.project_row(row))
        removed = _remove_counts(conn, pid)
        env_ids = {r['id'] for r in conn.execute('SELECT id FROM environments WHERE project_id = ?', (pid,))}
        conn.execute('DELETE FROM projects WHERE id = ?', (pid,))
        # 当前选中的环境属于被删项目：偏好里一起清掉，别留悬空 id
        active_row = conn.execute("SELECT value FROM prefs WHERE key = 'activeEnvId'").fetchone()
        active = db.loads(active_row['value'], '') if active_row is not None else ''
        if active and active in env_ids:
            for key in ('activeEnvId', 'activeUserId'):
                conn.execute(
                    'INSERT INTO prefs(key, value, updated_at) VALUES(?, ?, ?) '
                    'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
                    (key, db.dumps(''), common.now_ms()),
                )
        seq = common.log_change(conn, 'project', pid, pid, 'delete')
    return {'ok': True, 'removed': removed, 'seq': seq}


def duplicate_project(pid: str, payload: dict | None = None) -> dict:
    """复制项目：实体全部换新 id（接口、目录、方案、步骤、脚本、环境），运行记录不带。"""
    payload = payload if isinstance(payload, dict) else {}
    bundle = get_project_bundle(pid)['project']
    new_pid = _new_id('prj')
    new_name = str(payload.get('name') or '').strip() or f'{bundle.get("name") or "未命名项目"} copy'
    id_map: dict[str, str] = {}

    def mapped(old):
        if not old:
            return ''
        if old not in id_map:
            id_map[old] = _new_id('x')
        return id_map[old]

    dir_map = {d['id']: mapped(d['id']) for d in bundle['dirs']}
    req_map = {r['id']: mapped(r['id']) for r in bundle['requests']}
    plan_map = {p['id']: mapped(p['id']) for p in bundle['plans']}
    group_map = {g['id']: mapped(g['id']) for g in bundle['planGroups']}
    script_map = {s['id']: mapped(s['id']) for s in bundle['publicScripts']}
    # 只读一次环境列表并复用同一份：避免 env_map 与下面 tx 里第二次读取之间并发增删环境导致 KeyError，
    # 也避免在写事务里再开一条新读连接（嵌套事务连接）
    source_envs = _project_environments(pid)
    env_map = {e['id']: mapped(e['id']) for e in source_envs}

    def remap_request(r: dict) -> dict:
        doc = dict(r)
        # 孤儿方案步骤（源头接口已删、步骤副本保留）不在 req_map 里，原样保留其副本 id 不报错
        if r.get('id') in req_map:
            doc['id'] = req_map[r['id']]
        doc['dirId'] = dir_map.get(r.get('dirId') or '', '')
        if doc.get('preScriptId') in script_map:
            doc['preScriptId'] = script_map[doc['preScriptId']]
        if doc.get('postScriptId') in script_map:
            doc['postScriptId'] = script_map[doc['postScriptId']]
        if isinstance(doc.get('scriptDrafts'), dict):
            doc['scriptDrafts'] = {
                script_map.get(k, k): v for k, v in doc['scriptDrafts'].items()
            }
        doc.pop('rev', None)
        return doc

    project = {
        'id': new_pid,
        'name': new_name,
        'description': bundle.get('description') or '',
        'dirs': [
            {
                'id': dir_map[d['id']],
                'name': d['name'],
                'parentId': dir_map.get(d.get('parentId') or '', ''),
                'sort': d.get('sort', 0),
            }
            for d in bundle['dirs']
        ],
        'requests': [remap_request(r) for r in bundle['requests']],
        'planGroups': [
            {'id': group_map[g['id']], 'name': g['name'], 'sort': g.get('sort', 0)}
            for g in bundle['planGroups']
        ],
        'plans': [],
        'publicScripts': [
            {
                'id': script_map[s['id']],
                'name': s['name'],
                'scope': s.get('scope') or 'both',
                'script': s.get('script') or '',
                'sort': s.get('sort', 0),
            }
            for s in bundle['publicScripts']
        ],
    }
    for p in bundle['plans']:
        cfg = dict(p)
        cfg['id'] = plan_map[p['id']]
        cfg['groupId'] = group_map.get(p.get('groupId') or '', '')
        if cfg.get('envId') in env_map:
            cfg['envId'] = env_map[cfg['envId']]
        if cfg.get('userId'):
            # 用户 id 在复制环境时会换新；旧 id 落空也没关系，运行时回落默认
            pass
        steps = []
        for s in p.get('steps') or []:
            step = dict(s)
            step['id'] = _new_id('step')
            if step.get('sourceId') in req_map:
                step['sourceId'] = req_map[step['sourceId']]
            if isinstance(step.get('request'), dict):
                step['request'] = remap_request(step['request'])
            steps.append(step)
        cfg['steps'] = steps
        cfg.pop('rev', None)
        project['plans'].append(cfg)

    with db.tx() as conn:
        common.insert_project_tree(conn, project)
        seq = common.log_change(conn, 'project', new_pid, new_pid, 'upsert')
        for env in source_envs:
            copy = dict(env)
            old_eid = copy['id']
            copy['id'] = env_map[old_eid]
            copy['projectId'] = new_pid
            copy.pop('rev', None)
            user_map = {}
            users = copy.get('users') if isinstance(copy.get('users'), list) else []
            new_users = []
            for u in users:
                if not isinstance(u, dict):
                    continue
                u2 = dict(u)
                old_uid = u2.get('id')
                u2['id'] = _new_id('u')
                if old_uid:
                    user_map[old_uid] = u2['id']
                new_users.append(u2)
            copy['users'] = new_users
            common.insert_environment(conn, copy, emit_changes=True)
            # 方案里记的账号 id 跟着换
            for p in project['plans']:
                if p.get('envId') == copy['id'] and p.get('userId') in user_map:
                    conn.execute(
                        'UPDATE plans SET config_json = json_set(config_json, "$.userId", ?) WHERE id = ?',
                        (user_map[p['userId']], p['id']),
                    )
        seq = db.meta_get_int(conn, 'change_seq', seq)
    bundle_out = get_project_bundle(new_pid)['project']
    return {'project': bundle_out, 'seq': seq}


def _project_environments(pid: str) -> list[dict]:
    with db.reading() as conn:
        return [
            common.env_from_row(r)
            for r in conn.execute('SELECT * FROM environments WHERE project_id = ? ORDER BY id', (pid,))
        ]
