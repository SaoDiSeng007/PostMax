"""方案步骤的纯判断（对应 frontend/js/planSteps.js）。"""
from __future__ import annotations

import math

from .jsutil import js_number, js_str
from .var_catalog import script_text_of, step_produces
from .vartoken import collect_var_names

# 步骤循环次数上限。填 999 也不会真有人等，夹住免得一个输入框把任务拖死
MAX_REPEAT = 999


def step_repeat(step) -> int:
    """步骤的循环次数：1~999 的整数，缺失 / 非法按 1。

    界面保存时会拦非法值；这里只兜底（老方案没有 repeat 字段、手改数据写坏了），
    对应 frontend/js/planSteps.js 的 stepRepeat。
    """
    if not isinstance(step, dict):
        return 1
    raw = step.get('repeat')
    if raw is None or raw == '' or isinstance(raw, bool):
        return 1
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return 1
    if not math.isfinite(val) or val < 1:
        return 1
    return int(min(MAX_REPEAT, math.floor(val)))


def _rows(rows, enabled_only: bool) -> list:
    out = []
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        if enabled_only and not row.get('enabled'):
            continue
        out.append(row)
    return out


def request_var_texts(request, enabled_only: bool = False, public_scripts=None) -> list:
    r = request or {}

    def flat(rows):
        out = []
        for row in _rows(rows, enabled_only):
            out.append(row.get('key'))
            out.append(row.get('value'))
        return out

    texts = [
        r.get('url'),
        *flat(r.get('pathParams')),
        *flat(r.get('params')),
        *flat(r.get('headers')),
        r.get('body'),
        *flat(r.get('bodyForm')),
        script_text_of(r, 'pre', public_scripts),
        script_text_of(r, 'post', public_scripts),
    ]
    return [v for v in texts if v is not None]


def request_var_names(request, enabled_only: bool = False, public_scripts=None) -> list:
    joined = '\n'.join(
        js_str(v) if not isinstance(v, str) else v
        for v in request_var_texts(request, enabled_only, public_scripts)
    )
    return collect_var_names(joined)


def uses_data(step, columns, public_scripts=None) -> bool:
    cols = columns or []
    if not cols:
        return False
    return any(v in cols for v in request_var_names((step or {}).get('request'), False, public_scripts))


def uses_test_data(step, columns, public_scripts=None) -> bool:
    cols = columns or []
    if not cols:
        return False
    return any(v in cols for v in request_var_names((step or {}).get('request'), False, public_scripts))


def step_verdict(result, assertions) -> dict:
    status = 0
    if isinstance(result, dict):
        raw = result.get('status')
        if raw is not None:
            num = js_number(raw)
            if num == num and num not in (float('inf'), float('-inf')):
                status = num
    if status >= 400:
        return {'ok': False, 'error': f'HTTP {js_str(status)}'}
    if any(isinstance(a, dict) and not a.get('ok') for a in (assertions or [])):
        return {'ok': False, 'error': '断言未通过'}
    return {'ok': True, 'error': ''}


def step_scopes(steps, columns, public_scripts=None) -> list:
    items = steps or []
    cols = set(columns or [])
    names = [request_var_names((s or {}).get('request'), False, public_scripts) for s in items]
    makes = [step_produces(s, public_scripts) for s in items]

    def pinned(step) -> bool:
        scope = (step or {}).get('scope')
        return scope in ('each', 'once')

    scope = []
    for i, s in enumerate(items):
        if pinned(s):
            scope.append(s.get('scope'))
        elif any(v in cols for v in names[i]):
            scope.append('each')
        else:
            scope.append('once')

    for _round in range(len(items)):
        changed = False
        for i, s in enumerate(items):
            if pinned(s) or scope[i] == 'each':
                continue
            hit = any(
                any(scope[j] == 'each' and v in makes[j] for j in range(i))
                for v in names[i]
            )
            if hit:
                scope[i] = 'each'
                changed = True
        if not changed:
            break
    return scope


def run_schedule(steps, columns, data_scope: str = 'step', public_scripts=None) -> dict:
    items = steps or []
    scopes = step_scopes(items, columns, public_scripts)
    is_round = data_scope == 'round'
    shared = []
    per_row = []
    for i, scope in enumerate(scopes):
        if is_round:
            is_shared = (items[i] or {}).get('scope') == 'once'
        else:
            is_shared = scope == 'once'
        (shared if is_shared else per_row).append(i)
    return {'shared': shared, 'perRow': per_row}


def rerun_targets(run, steps, columns, data_scope: str = 'step', public_scripts=None) -> dict:
    items = steps or []
    scopes = step_scopes(items, columns, public_scripts)
    makes = [step_produces(s, public_scripts) for s in items]
    is_round = data_scope == 'round'
    marks = {}

    def producer_of(name, s):
        for j in range(s - 1, -1, -1):
            if name in makes[j]:
                return j
        return -1

    def add(r, s, k, kind):
        shared = ((items[s] or {}).get('scope') == 'once') if is_round else (scopes[s] == 'once')
        row = -1 if shared else r
        # 循环次数 > 1 的步骤要认到「第几次」（r:s:k）；= 1 的保持两段 key（r:s），
        # 和旧记录 / 旧调用方同口径
        repeat = step_repeat(items[s])
        key = f'{row}:{s}:{k}' if repeat > 1 else f'{row}:{s}'
        known = marks.get(key)
        if known == 'target' or known == kind:
            return
        marks[key] = kind
        for name in request_var_names((items[s] or {}).get('request'), False, public_scripts):
            j = producer_of(name, s)
            if j >= 0:
                # 上游步骤整步全部次数陪跑：下游要的是它跑完后的最终值，只跑一次序列对不上
                for kk in range(1, step_repeat(items[j]) + 1):
                    add(row, j, kk, 'dep')

    # 上一次结果里的下标对应的是「上一次开跑时那批步骤」。跑完后用户可能插入、删除或停用了步骤，
    # 当前 steps 的下标会移位：优先按 stepId（或 run.stepIds 快照）认回当前下标；已不在当前
    # 可运行步骤里的失败记录直接跳过，不拿同位置的另一条步骤顶替。老记录没有 id 才退回旧下标。
    cur_id_map = {}
    for i, s in enumerate(items):
        if isinstance(s, dict) and s.get('id') not in (None, ''):
            sid = str(s.get('id'))
            if sid not in cur_id_map:
                cur_id_map[sid] = i
    prev_ids = run.get('stepIds') if isinstance(run, dict) and isinstance(run.get('stepIds'), list) else []

    def resolve_cur_s(old_s, rec):
        sid = None
        if isinstance(rec, dict) and rec.get('stepId') not in (None, ''):
            sid = str(rec.get('stepId'))
        elif 0 <= old_s < len(prev_ids) and prev_ids[old_s] not in (None, ''):
            sid = str(prev_ids[old_s])
        if sid is not None:
            return cur_id_map.get(sid)
        return old_s if 0 <= old_s < len(items) else None

    def loop_of(rec):
        """这一格是第几次循环。老记录没有 loop 字段，按 1。"""
        raw = rec.get('loop') if isinstance(rec, dict) else None
        try:
            val = float(raw)
        except (TypeError, ValueError):
            return 1
        if not math.isfinite(val) or val < 1:
            return 1
        return math.floor(val)

    for old_s, rec in enumerate((run or {}).get('shared') or []):
        if isinstance(rec, dict) and rec.get('status') in ('failed', 'missing'):
            cur_s = resolve_cur_s(old_s, rec)
            if cur_s is not None:
                add(-1, cur_s, loop_of(rec), 'target')
    for r, row in enumerate((run or {}).get('rows') or []):
        for old_s, rec in enumerate((row or {}).get('steps') or []):
            if isinstance(rec, dict) and rec.get('status') in ('failed', 'missing'):
                cur_s = resolve_cur_s(old_s, rec)
                if cur_s is not None:
                    add(r, cur_s, loop_of(rec), 'target')

    return marks
