"""方案步骤的纯判断（对应 frontend/js/planSteps.js）。"""
from __future__ import annotations

from .jsutil import js_number, js_str
from .var_catalog import script_text_of, step_produces
from .vartoken import collect_var_names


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

    def add(r, s, kind):
        shared = ((items[s] or {}).get('scope') == 'once') if is_round else (scopes[s] == 'once')
        row = -1 if shared else r
        key = f'{row}:{s}'
        known = marks.get(key)
        if known == 'target' or known == kind:
            return
        marks[key] = kind
        for name in request_var_names((items[s] or {}).get('request'), False, public_scripts):
            j = producer_of(name, s)
            if j >= 0:
                add(row, j, 'dep')

    for s, rec in enumerate((run or {}).get('shared') or []):
        if rec and rec.get('status') in ('failed', 'missing'):
            add(-1, s, 'target')
    for r, row in enumerate((run or {}).get('rows') or []):
        for s, rec in enumerate((row or {}).get('steps') or []):
            if rec and rec.get('status') in ('failed', 'missing'):
                add(r, s, 'target')

    return marks
