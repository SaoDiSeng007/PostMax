"""方案运行记录：单独存 data/plan-runs.json（后端独占写入）。

结构：{"version": 1, "runs": {"<planId>": [slimRun, ...]}}，每个方案最多
MAX_PLAN_RUNS 条、新的在前。字段口径与前端原来的 state.planRuns 一致，
报告页 / 导出代码不用改字段。
"""
from __future__ import annotations

import copy
import os
import threading

from . import storage

# 每个方案留多少次运行。再多也没人往回翻
MAX_PLAN_RUNS = 10

# 落盘时留给每一步的字段。没列在这儿的一律丢掉（对应 planRunner.js 的 STEP_KEEP）
STEP_KEEP = (
    'stepId', 'no', 'name', 'method', 'url', 'usedVars',
    'status', 'httpStatus', 'time', 'attempts',
    'assertions', 'extracted', 'error',
    # 这一步的脚本改过哪些变量（续跑 / 重跑依赖链时需要）
    'scriptVars',
)

_lock = threading.RLock()


def plan_runs_file() -> str:
    return os.path.join(storage.base_dir(), 'data', 'plan-runs.json')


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
    import json

    try:
        return json.loads(json.dumps(value, ensure_ascii=False, default=str))
    except (TypeError, ValueError):
        return copy.deepcopy(value)


def slim_run(run: dict) -> dict:
    """落盘前的精简：等价 planRunner.js 的 slimRun。"""
    if not isinstance(run, dict):
        return run
    out = json_clone(run)
    if out.get('setup'):
        out['setup'] = _slim_once(out['setup'])
    else:
        out.pop('setup', None)
    if out.get('teardown'):
        out['teardown'] = _slim_once(out['teardown'])
    else:
        out.pop('teardown', None)
    shared = out.get('shared')
    out['shared'] = [
        slim_step(s) if s is not None else s
        for s in (shared if isinstance(shared, list) else [])
    ]
    rows = out.get('rows')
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
        clean.sort(key=lambda r: r.get('at') if isinstance(r.get('at'), (int, float)) else 0, reverse=True)
        out[plan_id] = clean[:MAX_PLAN_RUNS]
    return out


def load_all() -> dict:
    return _normalize(storage._read_raw(plan_runs_file()))


def _write(runs: dict) -> None:
    storage.atomic_write_json(plan_runs_file(), {'version': 1, 'runs': runs})


def _project_plan_ids(project_id: str) -> set:
    """从 data.json 找某个项目下所有方案 id（老记录里没有 projectId 字段，只能靠方案归属判断）。"""
    data = storage.load()
    ids = set()
    for project in data.get('projects') or []:
        if isinstance(project, dict) and project.get('id') == project_id:
            for plan in project.get('plans') or []:
                if isinstance(plan, dict) and plan.get('id'):
                    ids.add(str(plan['id']))
    return ids


def list_runs(project_id=None, plan_id=None) -> dict:
    runs = load_all()
    if plan_id is not None:
        items = runs.get(str(plan_id)) or []
        if project_id is not None:
            pids = _project_plan_ids(project_id)
            if str(plan_id) not in pids:
                return {}
        return {str(plan_id): json_clone(items)}
    if project_id is None:
        return json_clone(runs)
    pids = _project_plan_ids(project_id)
    pid = str(project_id)
    out = {}
    for key, items in runs.items():
        if key in pids or any(str(r.get('projectId') or '') == pid for r in items):
            out[key] = json_clone(items)
    return out


def record_run(run: dict) -> dict:
    """记一次运行（内部先 slim）；同一 at 视为同一次，去重后放到最前，每方案留最新 10 条。"""
    if not isinstance(run, dict) or not run.get('planId'):
        return run
    slim = slim_run(run)
    plan_id = str(slim['planId'])
    with _lock:
        runs = load_all()
        previous = [r for r in (runs.get(plan_id) or []) if r.get('at') != slim.get('at')]
        runs[plan_id] = [slim, *previous][:MAX_PLAN_RUNS]
        _write(runs)
    return slim


def delete(plan_id=None, project_id=None) -> int:
    """删除某个方案 / 某个项目（或全部）的落盘运行记录。返回删除条数。"""
    with _lock:
        runs = load_all()
        removed = 0
        if plan_id is not None:
            pid = str(plan_id)
            removed += len(runs.pop(pid, []) or [])
        if project_id is not None:
            proj = str(project_id)
            pids = _project_plan_ids(proj)
            for key in list(runs.keys()):
                items = runs.get(key) or []
                kept = [
                    r for r in items
                    if not (str(r.get('projectId') or '') == proj or (key in pids and not r.get('projectId')))
                ]
                removed += len(items) - len(kept)
                if kept:
                    runs[key] = kept
                else:
                    runs.pop(key, None)
        if removed:
            _write(runs)
        return removed


def merge_import(incoming) -> int:
    """合并一批运行记录（迁移 / 项目包导入）：按 at 去重，已有优先，新的在前，每方案 10 条。"""
    if not isinstance(incoming, dict):
        return 0
    cleaned = _normalize({'runs': incoming})
    with _lock:
        runs = load_all()
        added = 0
        for plan_id, items in cleaned.items():
            existing = runs.get(plan_id) or []
            seen_at = {r.get('at') for r in existing}
            new_items = [r for r in items if r.get('at') not in seen_at]
            added += len(new_items)
            merged = existing + new_items
            merged.sort(key=lambda r: r.get('at') if isinstance(r.get('at'), (int, float)) else 0, reverse=True)
            merged = merged[:MAX_PLAN_RUNS]
            if merged:
                runs[plan_id] = merged
            else:
                runs.pop(plan_id, None)
        if added:
            _write(runs)
        return added


def find_by_job(run_id: str, plan_id=None):
    """按 jobId 在一份已落盘的记录里找（前端重连已结束任务、rerunOf 用）。"""
    runs = load_all()
    keys = [str(plan_id)] if plan_id is not None else list(runs.keys())
    for key in keys:
        for run in runs.get(key) or []:
            if run.get('jobId') == run_id:
                return json_clone(run)
    return None
