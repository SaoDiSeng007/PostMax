"""环境（变量 / 账号 / 运行时数据）按行存取，以及变量写回。"""
from __future__ import annotations

import uuid

from .. import db, var_store
from . import common
from .common import ApiError, NotFound


def _new_id(prefix: str) -> str:
    return f'{prefix}-{uuid.uuid4().hex[:10]}'


def _default_env(pid: str, name: str, eid: str | None = None) -> dict:
    return {
        'id': eid or _new_id('env'),
        'projectId': pid,
        'name': name,
        'groups': [
            {
                'id': 'g-base',
                'name': '基础配置',
                'vars': [{'enabled': True, 'key': 'baseUrl', 'value': ''}],
            }
        ],
        'users': [],
    }


def _env_out(conn, eid: str) -> dict:
    row = conn.execute('SELECT * FROM environments WHERE id = ?', (eid,)).fetchone()
    if row is None:
        raise NotFound('环境不存在，可能已被删除')
    return common.env_from_row(row)


def list_environments(pid: str) -> list[dict]:
    with db.reading() as conn:
        return [
            common.env_from_row(r)
            for r in conn.execute('SELECT * FROM environments WHERE project_id = ? ORDER BY id', (str(pid),))
        ]


def create_environment(pid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    env = payload.get('env') if isinstance(payload.get('env'), dict) else payload
    eid = str(env.get('id') or '').strip() or _new_id('env')
    name = str(env.get('name') or '').strip() or '新环境'
    with db.tx() as conn:
        common.require_project(conn, pid)
        if env.get('groups') is None and env.get('users') is None:
            doc = _default_env(pid, name, eid)
        else:
            doc = {k: v for k, v in env.items() if k not in ('rev', 'baseRev')}
            doc['id'] = eid
            doc['projectId'] = pid
            doc['name'] = name
        conn.execute(
            'INSERT INTO environments(id, project_id, name, doc_json, rev, updated_at) VALUES(?, ?, ?, ?, 1, ?)',
            (eid, pid, name, db.dumps(doc), common.now_ms()),
        )
        seq = common.log_change(conn, 'env', eid, pid, 'upsert')
        out = _env_out(conn, eid)
    return {'environment': out, 'env': out, 'seq': seq}


def save_environment(eid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    env = payload.get('env') if isinstance(payload.get('env'), dict) else payload
    if not isinstance(env, dict) or not env:
        raise ApiError(400, '缺少环境对象')
    with db.tx() as conn:
        row = common.require_row(conn, 'environments', eid, '环境不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, common.rev_arg(payload, env), 'env', common.env_from_row(row))
        doc = {k: v for k, v in env.items() if k not in ('rev', 'baseRev')}
        doc['id'] = eid
        doc['projectId'] = pid
        name = str(env.get('name') or row['name'] or '').strip() or row['name']
        doc['name'] = name
        conn.execute(
            'UPDATE environments SET name = ?, doc_json = ?, rev = rev + 1, updated_at = ? '
            'WHERE id = ? AND rev = ?',
            (name, db.dumps(doc), common.now_ms(), eid, row['rev']),
        )
        seq = common.log_change(conn, 'env', eid, pid, 'upsert')
        out = _env_out(conn, eid)
    return {'environment': out, 'env': out, 'seq': seq}


def delete_environment(eid: str, base_rev=None) -> dict:
    with db.tx() as conn:
        row = common.require_row(conn, 'environments', eid, '环境不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, base_rev, 'env', common.env_from_row(row))
        conn.execute('DELETE FROM environments WHERE id = ?', (eid,))
        prefs = {}
        active_row = conn.execute("SELECT value FROM prefs WHERE key = 'activeEnvId'").fetchone()
        active = db.loads(active_row['value'], '') if active_row is not None else ''
        if active == eid:
            nxt = conn.execute(
                'SELECT id FROM environments WHERE project_id = ? ORDER BY id LIMIT 1', (pid,)
            ).fetchone()
            new_active = nxt['id'] if nxt is not None else ''
            conn.execute(
                "INSERT INTO prefs(key, value, updated_at) VALUES('activeEnvId', ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                (db.dumps(new_active), common.now_ms()),
            )
            conn.execute(
                "INSERT INTO prefs(key, value, updated_at) VALUES('activeUserId', ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                (db.dumps(''), common.now_ms()),
            )
            prefs = {'activeEnvId': new_active, 'activeUserId': ''}
            common.log_change(conn, 'prefs', 'prefs', '', 'upsert')
        seq = common.log_change(conn, 'env', eid, pid, 'delete')
    return {'ok': True, 'seq': seq, 'prefs': prefs}


def apply_var_ops(project_id: str, ops, env_id=None, user_id=None):
    """把一次执行产生的变量操作写回 environments 行；只更新发生变化的环境行。"""
    if not project_id or not ops:
        return [], None
    with db.tx() as conn:
        rows = list(conn.execute('SELECT * FROM environments WHERE project_id = ? ORDER BY id', (project_id,)))
        envs = [common.env_from_row(r) for r in rows]
        known_env_ids = {str(e.get('id') or '') for e in envs}
        active_row = conn.execute("SELECT value FROM prefs WHERE key = 'activeEnvId'").fetchone()
        user_row = conn.execute("SELECT value FROM prefs WHERE key = 'activeUserId'").fetchone()
        active_env = env_id if env_id is not None else (
            db.loads(active_row['value'], '') if active_row is not None else ''
        )
        active_user = user_id if user_id is not None else (
            db.loads(user_row['value'], '') if user_row is not None else ''
        )
        # 「改了哪些环境」由 var_store 报出来（它知道哪儿动了）。
        # 以前是把全部环境深拷贝一份再逐个比对 —— 一次写回要拷两遍整个项目的环境。
        touched: set = set()
        new_envs, new_env, new_user, writes, _changed = var_store.apply_ops(
            envs, active_env, active_user, project_id, ops, db.now_ms(),
            strict_target=True, touched=touched,
        )
        # 只有真实改到环境行（touched 非空）才写库、出补丁。
        # apply_ops 的 changed 还包含 activeEnvId/activeUserId 解析值的变化（内存态，
        # 本函数不落 prefs）：那种情况碰了 touched 为空的行去写会空推 rev，
        # 出的 patch.seq 还会指着一条不属于本次写回的旧变更号。
        if not touched:
            return writes, None
        for env in new_envs:
            eid = str(env.get('id') or '')
            if not eid or eid not in touched:
                continue
            if eid not in known_env_ids:
                # 变量写回时按需建的默认环境
                doc = {k: v for k, v in env.items() if k not in ('rev', 'baseRev')}
                doc['id'] = eid
                doc['projectId'] = project_id
                conn.execute(
                    'INSERT INTO environments(id, project_id, name, doc_json, rev, updated_at) '
                    'VALUES(?, ?, ?, ?, 1, ?)',
                    (eid, project_id, str(doc.get('name') or ''), db.dumps(doc), common.now_ms()),
                )
                common.log_change(conn, 'env', eid, project_id, 'upsert')
            else:
                doc = {k: v for k, v in env.items() if k not in ('rev', 'baseRev')}
                conn.execute(
                    'UPDATE environments SET name = ?, doc_json = ?, rev = rev + 1, updated_at = ? WHERE id = ?',
                    (str(doc.get('name') or ''), db.dumps(doc), common.now_ms(), eid),
                )
                common.log_change(conn, 'env', eid, project_id, 'upsert')
        # 变量写回只改 environments 行，绝不顺带改写全局 prefs（activeEnvId/activeUserId）。
        # 用户在界面上的环境/账号切换由 /api/prefs 显式保存，不能因一次脚本执行被顶掉。
        envs_after = _env_list_after(conn, new_envs, touched)
        seq = db.meta_get_int(conn, 'change_seq', 0)
    patch = {
        'environments': envs_after,
        'activeEnvId': new_env,
        'activeUserId': new_user,
        'seq': seq,
    }
    return writes, patch


def _env_list_after(conn, envs: list, touched) -> list[dict]:
    """写回之后的环境列表（给前端当补丁用）。

    改动过的那几行按库里的读回来（rev 刚自增过，得给前端新的 rev）；
    没改动的直接用内存里那份 —— 它们本来就等于库里的内容，不必再查一遍。
    """
    fresh: dict = {}
    for eid in touched or ():
        if not eid:
            continue
        row = conn.execute('SELECT * FROM environments WHERE id = ?', (str(eid),)).fetchone()
        if row is not None:
            fresh[str(eid)] = common.env_from_row(row)
    return [fresh.get(str(e.get('id') or ''), e) for e in (envs or [])]

