"""自动化方案：方案 / 步骤 / 方案目录。"""
from __future__ import annotations

import uuid

from .. import db
from . import common
from .common import ApiError, NotFound


def _new_id(prefix: str) -> str:
    return f'{prefix}-{uuid.uuid4().hex[:10]}'


def _config_of(plan: dict) -> dict:
    cfg = {}
    for key, value in plan.items():
        if key in ('id', 'name', 'groupId', 'sort', 'steps', 'data', 'rev'):
            continue
        cfg[key] = value
    return cfg


def _check_group(conn, pid: str, group_id):
    if not group_id:
        return None
    row = conn.execute('SELECT project_id FROM plan_groups WHERE id = ?', (str(group_id),)).fetchone()
    if row is None or row['project_id'] != pid:
        return None
    return str(group_id)


def _replace_steps(conn, plan_id: str, steps: list) -> None:
    conn.execute('DELETE FROM plan_steps WHERE plan_id = ?', (plan_id,))
    seen = set()
    for i, step in enumerate(steps if isinstance(steps, list) else []):
        if not isinstance(step, dict):
            continue
        sid = str(step.get('id') or '').strip() or _new_id('step')
        while sid in seen:
            sid = _new_id('step')
        seen.add(sid)
        doc = dict(step)
        doc['id'] = sid
        conn.execute(
            'INSERT INTO plan_steps(plan_id, id, sort, step_json) VALUES(?, ?, ?, ?)',
            (plan_id, sid, i, db.dumps(doc)),
        )


def _plan_out(conn, plan_id: str) -> dict:
    row = conn.execute('SELECT * FROM plans WHERE id = ?', (plan_id,)).fetchone()
    if row is None:
        raise NotFound('方案不存在，可能已被删除')
    return common.plan_from_row(conn, row)


def get_plan(plan_id: str) -> dict:
    """单方案读取（多窗口局部同步测试数据等轻量场景用）。"""
    with db.reading() as conn:
        return _plan_out(conn, plan_id)


def create_plan(pid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    plan = payload.get('plan') if isinstance(payload.get('plan'), dict) else payload
    name = str(plan.get('name') or '').strip() or '新方案'
    plan_id = str(plan.get('id') or payload.get('id') or '').strip() or _new_id('plan')
    with db.tx() as conn:
        common.require_project(conn, pid)
        group_id = _check_group(conn, pid, plan.get('groupId'))
        sort_row = conn.execute(
            'SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM plans WHERE project_id = ?', (pid,)
        ).fetchone()
        plan_sort = common.finite_sort(plan.get('sort'))
        sort = plan_sort if plan_sort is not None else int(sort_row['s'] or 0)
        cfg = _config_of(plan)
        cfg.setdefault('envId', '')
        cfg.setdefault('userId', '')
        cfg.setdefault('onError', 'continue')
        cfg.setdefault('concurrency', 1)
        cfg.setdefault('intervalMs', 0)
        cfg.setdefault('retry', 2)
        cfg.setdefault('timeoutMs', 0)
        cfg.setdefault('vars', [])
        cfg.setdefault('dataLimit', 0)
        cfg.setdefault('dataScope', 'step')
        data = plan.get('data')
        at = common.now_ms()
        conn.execute(
            'INSERT INTO plans(id, project_id, group_id, sort, name, config_json, data_json, rev, created_at, updated_at) '
            'VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
            (plan_id, pid, group_id, sort, name, db.dumps(cfg),
             None if data is None else db.dumps(data), at, at),
        )
        _replace_steps(conn, plan_id, plan.get('steps') or [])
        seq = common.log_change(conn, 'plan', plan_id, pid, 'upsert')
        out = _plan_out(conn, plan_id)
    return {'plan': out, 'seq': seq}


def save_plan(plan_id: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    plan = payload.get('plan')
    if not isinstance(plan, dict):
        raise ApiError(400, '缺少 plan 对象')
    with db.tx() as conn:
        row = common.require_row(conn, 'plans', plan_id, '方案不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, common.rev_arg(payload, plan), 'plan', _plan_out(conn, plan_id))
        group_id = row['group_id']
        if 'groupId' in plan:
            group_id = _check_group(conn, pid, plan.get('groupId'))
        raw_sort = common.finite_sort(plan.get('sort', row['sort']))
        sort = raw_sort if raw_sort is not None else int(row['sort'] or 0)
        name = str(plan.get('name') or row['name'] or '未命名方案')
        cfg = _config_of(plan)
        data_json = row['data_json']
        if 'data' in plan:
            data = plan.get('data')
            data_json = None if data is None else db.dumps(data)
        conn.execute(
            'UPDATE plans SET group_id = ?, sort = ?, name = ?, config_json = ?, data_json = ?, '
            'rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?',
            (group_id, sort, name, db.dumps(cfg), data_json, common.now_ms(), plan_id, row['rev']),
        )
        # 只更新正文且显式带了 steps 才替换步骤；缺 steps 的部分更新不能把步骤清空
        if 'steps' in plan:
            _replace_steps(conn, plan_id, plan.get('steps') or [])
        seq = common.log_change(conn, 'plan', plan_id, pid, 'upsert')
        out = _plan_out(conn, plan_id)
    return {'plan': out, 'seq': seq}


def update_plan_meta(plan_id: str, payload: dict) -> dict:
    """只改名称 / 分组（左栏重命名、拖进分组），不碰步骤与草稿。"""
    payload = payload if isinstance(payload, dict) else {}
    with db.tx() as conn:
        row = common.require_row(conn, 'plans', plan_id, '方案不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, common.rev_arg(payload), 'plan', _plan_out(conn, plan_id))
        name = row['name']
        if 'name' in payload:
            trimmed = str(payload.get('name') or '').strip()
            if trimmed:
                name = trimmed
        group_id = row['group_id']
        if 'groupId' in payload:
            group_id = _check_group(conn, pid, payload.get('groupId'))
        conn.execute(
            'UPDATE plans SET name = ?, group_id = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?',
            (name, group_id, common.now_ms(), plan_id, row['rev']),
        )
        seq = common.log_change(conn, 'plan', plan_id, pid, 'upsert')
        out = _plan_out(conn, plan_id)
    return {'plan': out, 'seq': seq}


def save_plan_data(plan_id: str, payload: dict) -> dict:
    """测试数据自动保存：只动 data_json（dataLimit 属于配置，一起更新 config_json）。

    不推升方案正文的 rev：否则 250ms 自动落盘测试数据会跟用户编辑正文互相制造 409。
    """
    payload = payload if isinstance(payload, dict) else {}
    with db.tx() as conn:
        row = common.require_row(conn, 'plans', plan_id, '方案不存在，可能已被删除')
        pid = row['project_id']
        data = payload.get('data')
        data_json = None if data is None else db.dumps(data)
        cfg = db.loads(row['config_json'], {})
        if not isinstance(cfg, dict):
            cfg = {}
        if 'dataLimit' in payload:
            cfg['dataLimit'] = payload.get('dataLimit')
        rev = int(row['rev'] or 0)
        if row['data_json'] != data_json or db.dumps(cfg) != (row['config_json'] or '{}'):
            conn.execute(
                'UPDATE plans SET config_json = ?, data_json = ?, updated_at = ? WHERE id = ?',
                (db.dumps(cfg), data_json, common.now_ms(), plan_id),
            )
            # 单独用 plan_data 实体：前端只局部同步该方案测试数据，不触发整包重拉与环境覆盖
            seq = common.log_change(conn, 'plan_data', plan_id, pid, 'upsert')
        else:
            seq = db.meta_get_int(conn, 'change_seq', 0)
    return {'rev': rev, 'seq': seq}


def delete_plan(plan_id: str, base_rev=None) -> dict:
    with db.tx() as conn:
        row = common.require_row(conn, 'plans', plan_id, '方案不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, base_rev, 'plan', _plan_out(conn, plan_id))
        runs = int(conn.execute('SELECT COUNT(*) AS n FROM plan_runs WHERE plan_id = ?', (plan_id,)).fetchone()['n'] or 0)
        steps = int(conn.execute('SELECT COUNT(*) AS n FROM plan_steps WHERE plan_id = ?', (plan_id,)).fetchone()['n'] or 0)
        conn.execute('DELETE FROM plans WHERE id = ?', (plan_id,))
        seq = common.log_change(conn, 'plan', plan_id, pid, 'delete')
    return {'ok': True, 'removed': {'planRuns': runs, 'planSteps': steps}, 'seq': seq}


# ---------------------------------------------------------------------------
# 方案目录
# ---------------------------------------------------------------------------

def create_plan_group(pid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    name = str(payload.get('name') or '').strip()
    if not name:
        raise ApiError(400, '目录名不能为空')
    gid = str(payload.get('id') or '').strip() or _new_id('pg')
    with db.tx() as conn:
        common.require_project(conn, pid)
        row = conn.execute(
            'SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM plan_groups WHERE project_id = ?', (pid,)
        ).fetchone()
        conn.execute(
            'INSERT INTO plan_groups(id, project_id, name, sort, rev) VALUES(?, ?, ?, ?, 1)',
            (gid, pid, name, int(row['s'] or 0)),
        )
        seq = common.log_change(conn, 'plan_group', gid, pid, 'upsert')
        g = conn.execute('SELECT * FROM plan_groups WHERE id = ?', (gid,)).fetchone()
        out = common.plan_group_from_row(g)
    return {'planGroup': out, 'seq': seq}


def update_plan_group(gid: str, payload: dict) -> dict:
    payload = payload if isinstance(payload, dict) else {}
    with db.tx() as conn:
        row = common.require_row(conn, 'plan_groups', gid, '方案目录不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, payload.get('baseRev'), 'plan_group', common.plan_group_from_row(row))
        name = row['name']
        if 'name' in payload:
            trimmed = str(payload.get('name') or '').strip()
            if trimmed:
                name = trimmed
        conn.execute(
            'UPDATE plan_groups SET name = ?, rev = rev + 1 WHERE id = ? AND rev = ?',
            (name, gid, row['rev']),
        )
        seq = common.log_change(conn, 'plan_group', gid, pid, 'upsert')
        g = conn.execute('SELECT * FROM plan_groups WHERE id = ?', (gid,)).fetchone()
        out = common.plan_group_from_row(g)
    return {'planGroup': out, 'seq': seq}


def delete_plan_group(gid: str, base_rev=None) -> dict:
    with db.tx() as conn:
        row = common.require_row(conn, 'plan_groups', gid, '方案目录不存在，可能已被删除')
        pid = row['project_id']
        common.check_rev(row, base_rev, 'plan_group', common.plan_group_from_row(row))
        moved = [r['id'] for r in conn.execute('SELECT id FROM plans WHERE group_id = ?', (gid,))]
        conn.execute('UPDATE plans SET group_id = NULL, rev = rev + 1 WHERE group_id = ?', (gid,))
        conn.execute('DELETE FROM plan_groups WHERE id = ?', (gid,))
        common.log_change(conn, 'plan_group', gid, pid, 'delete')
        for pid_plan in moved:
            common.log_change(conn, 'plan', pid_plan, pid, 'upsert')
        seq = db.meta_get_int(conn, 'change_seq', 0)
    return {'ok': True, 'ungrouped': len(moved), 'seq': seq}
