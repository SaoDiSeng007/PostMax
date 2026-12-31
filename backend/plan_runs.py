"""方案运行记录：存在 SQLite 的 plan_runs 表（与主存档同库，见 db.py）。

一次运行一行，主键 (plan_id, at)（同一 at 视为同一次，覆盖）；每个方案最多
MAX_PLAN_RUNS 条、新的在前。落盘的 run 先过 slim_run（只留 STEP_KEEP 字段），
字段口径与前端 state.planRuns 一致，报告页 / 导出代码不用改字段。
"""
from __future__ import annotations

import copy
import json
import math

from . import db
from .repo import common

# 每个方案留多少次运行。再多也没人往回翻
MAX_PLAN_RUNS = 10

# 落盘时留给每一步的字段。没列在这儿的一律丢掉（对应 planRunner.js 的 STEP_KEEP）
STEP_KEEP = (
    'stepId', 'no', 'loop', 'name', 'method', 'url', 'usedVars',
    'status', 'httpStatus', 'time', 'attempts',
    'assertions', 'extracted', 'error',
    # 这一步的脚本改过哪些变量（续跑 / 重跑依赖链时需要）
    'scriptVars',
)

_INSERT = (
    'INSERT INTO plan_runs(plan_id, at, project_id, job_id, run_json) '
    'VALUES(:plan_id, :at, :project_id, :job_id, :run_json) '
    'ON CONFLICT(plan_id, at) DO UPDATE SET project_id = excluded.project_id, '
    'job_id = excluded.job_id, run_json = excluded.run_json'
)

# 导入用：已有（同 plan_id + at）优先，冲突就跳过，不覆盖
_INSERT_IGNORE = (
    'INSERT OR IGNORE INTO plan_runs(plan_id, at, project_id, job_id, run_json) '
    'VALUES(:plan_id, :at, :project_id, :job_id, :run_json)'
)

_TRIM = (
    'DELETE FROM plan_runs WHERE plan_id = ? AND at NOT IN '
    '(SELECT at FROM plan_runs WHERE plan_id = ? ORDER BY at DESC LIMIT ?)'
)


def slim_step(step):
    if not isinstance(step, dict):
        return step
    slim = {}
    for key in STEP_KEEP:
        if key in step:
            slim[key] = step[key]
    # 只为「复现」留请求：没成功的步骤才带 response.request
    if step.get('status') != 'ok':
        response = step.get('response')
        if isinstance(response, dict) and response.get('request') is not None:
            slim['response'] = json_clone({'request': response['request']})
    return json_clone(slim)


def _slim_once(part):
    if not isinstance(part, dict):
        return None
    steps = part.get('steps')
    return {
        'status': part.get('status'),
        'steps': [slim_step(s) for s in (steps if isinstance(steps, list) else [])],
    }


def json_clone(value):
    """深拷贝并保证结果是能直接 json.dump 的纯数据（去掉内部哨兵 / 不可序列化值）。"""
    try:
        return json.loads(json.dumps(value, ensure_ascii=False, default=str))
    except (TypeError, ValueError):
        return copy.deepcopy(value)


def slim_run(run: dict) -> dict:
    """落盘前的精简：等价 planRunner.js 的 slimRun。"""
    if not isinstance(run, dict):
        return run
    # 先跳过 setup/shared/rows 这些挂着大量步骤 response.body 的重字段，
    # 只对轻量顶层字段做克隆 —— 以前先 json_clone(run) 全量深拷一遍再精简，
    # 大响应被白白深拷了两次（一次内存/耗时翻倍，另一次才丢弃）。
    out = {
        k: json_clone(v)
        for k, v in run.items()
        if k not in ('setup', 'teardown', 'shared', 'rows')
    }
    if run.get('setup'):
        out['setup'] = _slim_once(run['setup'])
    else:
        out.pop('setup', None)
    if run.get('teardown'):
        out['teardown'] = _slim_once(run['teardown'])
    else:
        out.pop('teardown', None)
    shared = run.get('shared')
    out['shared'] = [
        slim_step(s) if s is not None else s
        for s in (shared if isinstance(shared, list) else [])
    ]
    rows = run.get('rows')
    new_rows = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        row2 = dict(row)
        steps = row.get('steps')
        row2['steps'] = [
            slim_step(s) if s is not None else s
            for s in (steps if isinstance(steps, list) else [])
        ]
        new_rows.append(row2)
    out['rows'] = new_rows
    return out


def _normalize(raw) -> dict:
    """把任意形状整理成 {planId: [run, ...]}：过滤、按 at 倒序、每方案截到上限。"""
    if isinstance(raw, dict) and isinstance(raw.get('runs'), dict):
        runs = raw['runs']
    elif isinstance(raw, dict):
        # 兼容直接就是 {planId: [...]} 的老形状
        runs = raw
    else:
        return {}
    out = {}
    for plan_id, items in runs.items():
        if not isinstance(plan_id, str) or not isinstance(items, list):
            continue
        clean = [r for r in items if isinstance(r, dict)]
        clean.sort(key=lambda r: _sort_at(r.get('at')), reverse=True)
        out[plan_id] = clean[:MAX_PLAN_RUNS]
    return out


def _at_of(value) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    if isinstance(value, float) and not math.isfinite(value):
        return 0
    try:
        out = int(value)
    except (OverflowError, ValueError):
        return 0
    return max(-(2 ** 63), min(2 ** 63 - 1, out))


def _sort_at(value) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    if isinstance(value, float) and not math.isfinite(value):
        return 0
    return value


def _row_of(plan_id: str, run: dict, project_id=None) -> dict:
    pid = str(project_id) if project_id is not None else str(run.get('projectId') or '')
    payload = dict(run, projectId=pid) if run.get('projectId') != pid else run
    return {
        'plan_id': str(plan_id),
        'at': _at_of(run.get('at')),
        'project_id': pid,
        'job_id': str(run.get('jobId') or ''),
        'run_json': json.dumps(payload, ensure_ascii=False, separators=(',', ':')),
    }


def load_all() -> dict:
    with db.reading() as conn:
        rows = conn.execute(
            'SELECT plan_id, run_json FROM plan_runs ORDER BY plan_id, at DESC'
        ).fetchall()
    out: dict[str, list] = {}
    for row in rows:
        run = db.loads(row['run_json'])
        if isinstance(run, dict):
            out.setdefault(row['plan_id'], []).append(run)
    return out


def _project_plan_ids(project_id: str) -> set:
    """某个项目下所有方案 id（老记录里没有 projectId 字段，只能靠方案归属判断）。"""
    with db.reading() as conn:
        return {
            str(r['id'])
            for r in conn.execute('SELECT id FROM plans WHERE project_id = ?', (str(project_id),))
        }


def list_runs(project_id=None, plan_id=None) -> dict:
    if plan_id is not None:
        with db.reading() as conn:
            rows = conn.execute(
                'SELECT run_json FROM plan_runs WHERE plan_id = ? ORDER BY at DESC',
                (str(plan_id),),
            ).fetchall()
        if project_id is not None and str(plan_id) not in _project_plan_ids(project_id):
            return {}
        items = [run for run in (db.loads(r['run_json']) for r in rows) if isinstance(run, dict)]
        return {str(plan_id): items}

    if project_id is None:
        return load_all()

    pids = _project_plan_ids(project_id)
    pid = str(project_id)
    with db.reading() as conn:
        if pids:
            marks = ','.join('?' * len(pids))
            rows = conn.execute(
                f'SELECT plan_id, run_json FROM plan_runs '
                f'WHERE project_id = ? OR plan_id IN ({marks}) '
                f'ORDER BY plan_id, at DESC',
                (pid, *sorted(pids)),
            ).fetchall()
        else:
            rows = conn.execute(
                'SELECT plan_id, run_json FROM plan_runs WHERE project_id = ? '
                'ORDER BY plan_id, at DESC',
                (pid,),
            ).fetchall()
    out: dict[str, list] = {}
    for row in rows:
        run = db.loads(row['run_json'])
        if isinstance(run, dict):
            out.setdefault(row['plan_id'], []).append(run)
    return out


def record_run(run: dict) -> dict:
    """记一次运行（内部先 slim）；同一 at 视为同一次，覆盖后每方案留最新 10 条。

    同一个方案在同一毫秒内开跑两次时（at 相同、jobId 不同），把新记录顺延 1ms，
    不让后落盘的那条把前一条覆盖掉。
    """
    if not isinstance(run, dict) or not run.get('planId'):
        return run
    slim = slim_run(run)
    with db.tx() as conn:
        plan_row = conn.execute(
            'SELECT project_id FROM plans WHERE id = ?', (str(slim['planId']),)
        ).fetchone()
        if plan_row is None:
            # 方案已经被删了（外键会挡住写入）：不落盘，返回精简后的结果即可
            return slim
        # 以方案真实所属项目为准：不信任载荷里可能填错/串项目的冗余 projectId
        slim['projectId'] = str(plan_row['project_id'] or '')
        row = _row_of(slim['planId'], slim, slim['projectId'])
        existing = conn.execute(
            'SELECT job_id FROM plan_runs WHERE plan_id = ? AND at = ?',
            (row['plan_id'], row['at']),
        ).fetchone()
        if existing is not None and existing['job_id'] != row['job_id']:
            top = conn.execute(
                'SELECT MAX(at) AS m FROM plan_runs WHERE plan_id = ?', (row['plan_id'],)
            ).fetchone()
            max_at = int(top['m']) if top is not None and top['m'] is not None else 0
            bumped = max(max_at, row['at']) + 1
            row['at'] = bumped
            slim['at'] = bumped
        conn.execute(_INSERT, row)
        conn.execute(_TRIM, (row['plan_id'], row['plan_id'], MAX_PLAN_RUNS))
        # 运行记录进变更流：别的窗口据此重拉运行列表（以前只有发起窗口看得到）
        common.log_change(conn, 'plan_run', row['plan_id'], str(plan_row['project_id'] or ''), 'upsert')
    return slim


def delete(plan_id=None, project_id=None) -> int:
    """删除某个方案 / 某个项目（或全部）的运行记录。返回删除条数。"""
    pids = _project_plan_ids(project_id) if project_id is not None else set()
    removed = 0
    touched = set()
    with db.tx() as conn:
        if plan_id is not None:
            cur = conn.execute('DELETE FROM plan_runs WHERE plan_id = ?', (str(plan_id),))
            removed += int(cur.rowcount or 0)
            touched.add(str(plan_id))
        if project_id is not None:
            proj = str(project_id)
            if pids:
                marks = ','.join('?' * len(pids))
                cur = conn.execute(
                    f"DELETE FROM plan_runs WHERE project_id = ? OR (plan_id IN ({marks}) AND project_id = '')",
                    (proj, *sorted(pids)),
                )
            else:
                cur = conn.execute('DELETE FROM plan_runs WHERE project_id = ?', (proj,))
            removed += int(cur.rowcount or 0)
            touched.add(proj)
        if removed:
            for pid in touched:
                common.log_change(conn, 'plan_run', pid, str(project_id or ''), 'delete')
    return removed


def merge_import_in_tx(conn, incoming) -> int:
    """在调用方事务内合并运行记录（供整包原子导入一起提交 / 回滚）。"""
    if not isinstance(incoming, dict):
        return 0
    cleaned = _normalize({'runs': incoming})
    added = 0
    touched = set()
    for plan_id, items in cleaned.items():
        plan_row = conn.execute(
            'SELECT project_id FROM plans WHERE id = ?', (str(plan_id),)
        ).fetchone()
        if plan_row is None:
            continue  # 方案不在这个库里：跳过，别让外键把整批导入打回
        for run in items:
            slim = slim_run(run)
            row = _row_of(plan_id, slim, str(plan_row['project_id'] or ''))
            cur = conn.execute(_INSERT_IGNORE, row)
            added += int(cur.rowcount or 0)
        conn.execute(_TRIM, (str(plan_id), str(plan_id), MAX_PLAN_RUNS))
        touched.add((str(plan_id), str(plan_row['project_id'] or '')))
    for plan_id, pid in touched:
        common.log_change(conn, 'plan_run', plan_id, pid, 'upsert')
    return added


def merge_import(incoming) -> int:
    """合并一批运行记录（项目包导入）：按 at 去重，已有优先，新的在前，每方案 10 条。"""
    with db.tx() as conn:
        return merge_import_in_tx(conn, incoming)


def find_by_job(run_id: str, plan_id=None):
    """按 jobId 找一条落盘记录（前端重连已结束任务、rerunOf 用）。"""
    with db.reading() as conn:
        if plan_id is not None:
            rows = conn.execute(
                'SELECT run_json FROM plan_runs WHERE job_id = ? AND plan_id = ? ORDER BY at DESC',
                (str(run_id), str(plan_id)),
            ).fetchall()
        else:
            rows = conn.execute(
                'SELECT run_json FROM plan_runs WHERE job_id = ? ORDER BY at DESC',
                (str(run_id),),
            ).fetchall()
    for row in rows:
        run = db.loads(row['run_json'])
        if isinstance(run, dict) and run.get('jobId') == run_id:
            return run
    return None
