"""方案调度（对应 frontend/js/store/planRunner.js 的 runPlan / runOnce / sendStep）。

由 jobs.Job 的 worker 线程驱动：

    run_job(job)  ──  快照（数据行、步骤、变量层）→ 按 step / round 拓扑并发执行
                     每步：前置脚本 → 缺失变量检查 → 发送（含重试）→ 断言 → 提取 → 后置脚本
                     全部状态改动都在 job.lock 下并递增 job.seq（供轮询 sinceSeq 去重）

规则逐条对齐原 JS，不凭印象改写。
"""
from __future__ import annotations

import logging
import math
import threading
import time

logger = logging.getLogger(__name__)

from .. import plan_runs, proxy
from ..script_source import script_of
from . import assertions as assertions_mod
from . import scripts as scripts_mod
from .executor import build_payload
from .jsutil import UNDEFINED, js_number, js_str, json_clean
from .plan_steps import request_var_names, rerun_targets, run_schedule, step_repeat, step_verdict
from .vars import final_url, interpolate_script, is_builtin_var, request_info, vars_of_state

# 一轮超过这么多数据行，启动任务前要先确认（force=true 跳过）
BIG_RUN_ROWS = 1000

# 方案并发数上限（后端任务不再受浏览器 6 连接限制）
MAX_CONCURRENCY = 20

# 重试次数上限 / 重试间隔（毫秒）
MAX_RETRY = 5
RETRY_GAP_MS = 400


class StopRun(Exception):
    """任务被叫停（或暂停中取消）时用来中止当前 worker 的哨兵。"""


# ---------------------------------------------------------------------------
# 方案字段读取（对齐 store.js 的 plan* 帮助函数）
# ---------------------------------------------------------------------------


def plan_data_limit(plan) -> int:
    try:
        n = math.floor(float((plan or {}).get('dataLimit')))
    except (TypeError, ValueError):
        return 0
    if math.isfinite(n) and n > 0:
        return int(n)
    return 0


def plan_data_rows(plan) -> list:
    rows = ((plan or {}).get('data') or {}).get('rows') or []
    if not isinstance(rows, list):
        return []
    limit = plan_data_limit(plan)
    return rows[:limit] if limit else rows


def plan_data_scope(plan) -> str:
    return 'round' if (plan or {}).get('dataScope') == 'round' else 'step'


def plan_concurrency(plan) -> int:
    raw = (plan or {}).get('concurrency')
    try:
        n = math.floor(float(raw))
    except (TypeError, ValueError):
        return 1
    if not math.isfinite(n) or n < 1:
        return 1
    return int(min(MAX_CONCURRENCY, n))


def concurrency_error(plan):
    """方案里显式写了并发数但越界时返回错误文案（不在 1..20 之间）。"""
    raw = (plan or {}).get('concurrency')
    if raw is None or raw == '':
        return ''
    try:
        n = float(raw)
    except (TypeError, ValueError):
        return '并发数应在 1~20 之间'
    if not math.isfinite(n):
        return '并发数应在 1~20 之间'
    if n < 1 or n > MAX_CONCURRENCY:
        return '并发数应在 1~20 之间'
    return ''


def plan_interval(plan) -> int:
    try:
        ms = math.floor(float((plan or {}).get('intervalMs')))
    except (TypeError, ValueError):
        return 0
    return int(ms) if math.isfinite(ms) and ms > 0 else 0


def plan_retry(plan) -> int:
    raw = (plan or {}).get('retry')
    if raw is None:
        return 2
    try:
        n = math.floor(float(raw))
    except (TypeError, ValueError):
        return 2
    if not math.isfinite(n) or n < 0:
        return 2
    return int(min(MAX_RETRY, n))


def plan_timeout_ms(plan) -> int:
    try:
        ms = math.floor(float((plan or {}).get('timeoutMs')))
    except (TypeError, ValueError):
        return 0
    return int(min(600000, ms)) if math.isfinite(ms) and ms > 0 else 0


def plan_var_map(plan) -> dict:
    out = {}
    for v in (plan or {}).get('vars') or []:
        if not isinstance(v, dict):
            continue
        if v.get('enabled') is False:
            continue
        key = str(v.get('key') or '').strip()
        if key:
            out[key] = '' if v.get('value') is None else v.get('value')
    return out


def row_label(row, columns) -> str:
    if row is None:
        return '默认数据'
    parts = []
    for i, name in enumerate(list(columns or [])[:2]):
        value = row[i] if isinstance(row, list) and i < len(row) else ''
        if value is None:
            value = ''
        if value == '':
            continue
        parts.append(f'{name}={js_str(value)}')
    return ' · '.join(parts) if parts else '空行'


# ---------------------------------------------------------------------------
# 脚本解析在 script_source.script_of（与单次发送 / 单独运行脚本同一处实现）
# ---------------------------------------------------------------------------


def step_source_missing(step, project_requests) -> bool:
    """这一步的来源请求还在不在（照 store.js 的 stepSourceMissing / findStepSource）。"""
    if not isinstance(step, dict) or not step.get('sourceId'):
        return False
    reqs = [r for r in (project_requests or []) if isinstance(r, dict)]
    request = step.get('request') if isinstance(step.get('request'), dict) else {}
    direct = next((r for r in reqs if r.get('id') == step.get('sourceId')), None)
    if direct is None and request.get('id'):
        direct = next((r for r in reqs if r.get('id') == request.get('id')), None)
    if direct is not None:
        return False
    name = request.get('name')
    method = request.get('method')
    if not name:
        return True
    hits = [r for r in reqs if r.get('name') == name and r.get('method') == method]
    return len(hits) != 1


def usable_steps(plan, project) -> list:
    reqs = (project or {}).get('requests') or []
    out = []
    for step in (plan or {}).get('steps') or []:
        if not isinstance(step, dict) or not step.get('enabled'):
            continue
        if step_source_missing(step, reqs):
            continue
        out.append(step)
    return out


# ---------------------------------------------------------------------------
# 脚本执行
# ---------------------------------------------------------------------------


def _empty_script_run() -> dict:
    return {'ok': True, 'error': '', 'logs': [], 'droppedLogs': 0, 'changes': {}, 'removals': []}


def run_script_now(code, vars_table, response, request_info_obj) -> dict:
    """对应前端脚本引擎的 runScript：先做 {{变量}} 替换（缺值报错不进沙箱），再进 QuickJS。"""
    prepared = interpolate_script(code, vars_table or {})
    if prepared['missing']:
        return {
            **_empty_script_run(),
            'ok': False,
            'error': scripts_mod.missing_vars_error(prepared['missing']),
        }
    return scripts_mod.run_script(
        prepared['code'],
        vars_table or {},
        response if response is not None else None,
        request_info_obj,
    )


def _attach_script(entry: dict, phase: str, run: dict) -> None:
    if not isinstance(entry.get('scripts'), dict):
        entry['scripts'] = {'pre': None, 'post': None}
    entry['scripts'][phase] = scripts_mod.pick_run(run)


def _error_message(e: Exception) -> str:
    return str(e) if str(e) else e.__class__.__name__


def _status_number(result):
    value = (result or {}).get('status')
    if value is None or value is UNDEFINED:
        return math.nan
    num = js_number(value)
    return num


# ---------------------------------------------------------------------------
# 多线程等待辅助（都在 Job 上实现锁 / 条件变量，这里只调用）
# ---------------------------------------------------------------------------


class RunContext:
    """一次方案运行的只读快照：运行中改方案 / 环境 / 测试数据都不影响这一轮。"""

    def __init__(
        self,
        *,
        steps,
        columns,
        data_rows,
        data_scope,
        schedule,
        env_vars,
        plan_vars,
        public_scripts,
        interval_ms,
        concurrency,
        stop_on_error,
        retry_times,
        run_settings,
        only=None,
        loops=None,
    ):
        self.steps = steps
        self.columns = columns
        self.data_rows = data_rows
        self.data_scope = data_scope
        self.schedule = schedule
        self.env_vars = env_vars
        self.plan_vars = plan_vars
        self.public_scripts = public_scripts
        self.interval_ms = interval_ms
        self.concurrency = concurrency
        self.stop_on_error = stop_on_error
        self.retry_times = retry_times
        self.run_settings = run_settings
        self.only = only
        # 每一步的循环次数（与 steps 对齐）；老调用方不传时全部按 1
        self.loops = list(loops) if loops is not None else [1] * len(steps)
        if len(self.loops) < len(steps):
            self.loops += [1] * (len(steps) - len(self.loops))
        # 每行要跑的槽位数 = 按行步骤的循环次数之和（重跑时再看 only）
        self.each_count = sum(
            self.loops[i] for i in (schedule.get('perRow') or []) if 0 <= i < len(self.loops)
        )


def _merge_vars(removed, *layers) -> dict:
    out = {}
    for layer in layers:
        if layer:
            out.update(layer)
    if removed:
        for key in list(removed):
            out.pop(key, None)
    return out


def _run_script_phase(
    job,
    ctx,
    request,
    phase: str,
    vars_now,
    sink,
    removed,
    entry,
    response=None,
) -> dict:
    """跑一段脚本并把 changes/removals 写入 sink；返回 script_run。"""
    code = script_of(request, phase, ctx.public_scripts)
    if not code:
        return _empty_script_run()
    info = request_info(request, vars_now())
    script_run = run_script_now(code, vars_now(), response, info)

    changes = script_run.get('changes') or {}
    removals = script_run.get('removals') or []
    # 失败即无副作用：脚本报错前 env.set 过的那些是半成品状态。
    # 写进 sink 会继续影响同一行的后续步骤（脚本变量本该只在成功时才生效）。
    if not script_run.get('ok'):
        changes = {}
        removals = []
    for key, value in changes.items():
        sink[key] = value
        if removed is not None:
            removed.discard(key)
    for key in removals:
        sink.pop(key, None)
        if removed is not None:
            removed.add(key)

    with job.lock:
        if phase == 'pre':
            entry['scriptVars'] = {'changes': plan_runs.json_clone(changes), 'removals': list(removals)}
        else:
            prev = entry.get('scriptVars') or {}
            merged_changes = {**(prev.get('changes') or {}), **plan_runs.json_clone(changes)}
            seen = set()
            merged_removals = []
            for key in list(prev.get('removals') or []) + list(removals):
                # 后段又重新 set 的 key 不能还留在 removals 里，否则按 scriptVars 回放会把后段的写入删掉
                if key not in seen and key not in merged_changes:
                    seen.add(key)
                    merged_removals.append(key)
            entry['scriptVars'] = {'changes': merged_changes, 'removals': merged_removals}
        _attach_script(entry, phase, script_run)
        if not script_run.get('ok'):
            entry['status'] = 'failed'
            entry['error'] = ('前置脚本执行失败：' if phase == 'pre' else '后置脚本执行失败：') + (
                script_run.get('error') or ''
            )
        job.seq += 1
    return script_run


def _send_step(job, ctx, request, vars_now, attempt: dict):
    """发一步的请求；网络错误与 5xx / 429 按 retry 次数重发。"""
    attempt['count'] = 0
    while True:
        if job.is_cancelled():
            raise StopRun()
        if not job.wait_gate():
            raise StopRun()
        if job.is_cancelled():
            raise StopRun()

        attempt['count'] += 1
        snapshot = vars_now()
        payload = build_payload(request, snapshot, ctx.run_settings)
        job.acquire_slot()
        slot_held = True
        try:
            result = proxy.forward(payload, cancel_event=job.cancel_event)
        except proxy.RunCancelled:
            raise StopRun()
        except proxy.ProxyError:
            # 退避等待前先释放全局在途槽位：网络故障风暴时不能把 32 个全局槽都占着空等
            job.release_slot()
            slot_held = False
            if attempt['count'] > ctx.retry_times:
                raise
            if not job.sleep(RETRY_GAP_MS):
                raise StopRun()
            continue
        finally:
            if slot_held:
                job.release_slot()

        assertions = assertions_mod.run_assertions(request.get('assertions') or [], result)
        status = _status_number(result)
        # 只重试「服务端临时故障」：5xx / 429。4xx（参数错、未授权、冲突）和
        # 断言未通过都说明请求已经按原样到达并得到了明确答复 —— 再发一遍不会变好，
        # 对写接口（下单 / 扣款）还会重复产生副作用。
        retryable_http = isinstance(status, (int, float)) and (status >= 500 or status == 429)
        if not retryable_http or attempt['count'] > ctx.retry_times:
            return result, assertions
        if not job.sleep(RETRY_GAP_MS):
            raise StopRun()


def _missing_vars(request, table, public_scripts=None) -> list:
    """发送前还缺的变量名。

    只看真正会发出去的行（enabledOnly）——停用的 header / param / 表单行里的
    {{变量}} 不会被插值也不会被发送，和前端 unresolvedBeforeSend 同一口径。
    """
    missing = []
    for name in request_var_names(request, True, public_scripts):
        if is_builtin_var(name):
            continue
        value = table.get(name, UNDEFINED)
        if value is UNDEFINED or value is None or js_str(value) == '':
            missing.append(name)
    return missing


def run_once(job, ctx, step_list, vars_now, sink, entries, no_offset=0, at=-1, removed=None, loop=1) -> str:
    """跑一串步骤（一次）：一条数据行的那一段、整轮那一步、某一步的第 k 次循环都走它。

    @returns 'ok' | 'failed' | 'missing' | 'stopped'
    """
    ran_before = False
    any_failed = False
    for s, step in enumerate(step_list):
        if job.is_cancelled():
            return 'stopped'
        if not job.wait_gate():
            return 'stopped'
        if job.is_cancelled():
            return 'stopped'

        if ran_before and ctx.interval_ms:
            if not job.sleep(ctx.interval_ms):
                return 'stopped'
        ran_before = True

        request = step.get('request') if isinstance(step.get('request'), dict) else {}
        fresh = {
            'stepId': step.get('id'),
            'no': no_offset + s + 1,
            # 第几次循环（从 1 起）。循环次数 = 1 的步骤也写 1，旧报告没有这个字段按 1 读
            'loop': loop,
            'name': request.get('name'),
            'method': request.get('method'),
            'url': final_url(request, vars_now()),
            'usedVars': request_var_names(request, False, ctx.public_scripts),
            'status': 'running',
            'httpStatus': 0,
            'time': 0,
            'assertions': [],
            'extracted': [],
            'error': '',
            'response': None,
            'attempts': 0,
        }
        with job.lock:
            if at >= 0:
                while len(entries) <= at:
                    entries.append(None)
                entries[at] = fresh
            else:
                entries.append(fresh)
            entry = fresh
            job.seq += 1

        attempt = {'count': 0}
        try:
            pre_code = script_of(request, 'pre', ctx.public_scripts)
            if pre_code:
                script_run = _run_script_phase(
                    job, ctx, request, 'pre', vars_now, sink, removed, entry, response=None
                )
                if not script_run.get('ok'):
                    if ctx.stop_on_error:
                        return 'failed'
                    any_failed = True
                    continue

            if job.is_cancelled():
                with job.lock:
                    entry['status'] = 'stopped'
                    job.seq += 1
                return 'stopped'

            missing = _missing_vars(request, vars_now(), ctx.public_scripts)
            if missing:
                with job.lock:
                    entry['status'] = 'missing'
                    entry['error'] = '缺 ' + '、'.join(missing)
                    job.seq += 1
                if ctx.stop_on_error:
                    return 'missing'
                any_failed = True
                continue

            result, assertions = _send_step(job, ctx, request, vars_now, attempt)
            req_result = result.get('request') if isinstance(result.get('request'), dict) else {}
            extracts_raw = assertions_mod.run_extracts(request.get('extracts') or [], result)
            mapped = []
            for item in extracts_raw:
                ok = bool(item.get('ok'))
                value = assertions_mod.format_value(item.get('value')) if ok else ''
                if ok:
                    sink[item.get('key')] = value
                mapped.append(
                    json_clean(
                        {
                            'key': item.get('key'),
                            'path': item.get('path'),
                            'from': item.get('from'),
                            'value': value,
                            'ok': ok,
                            'reason': item.get('reason') or '',
                        }
                    )
                )

            with job.lock:
                entry['attempts'] = attempt['count']
                entry['httpStatus'] = result.get('status')
                entry['time'] = result.get('time')
                entry['url'] = req_result.get('url')
                entry['response'] = result
                entry['assertions'] = json_clean(assertions)
                entry['extracted'] = mapped
                job.seq += 1

            after_code = script_of(request, 'post', ctx.public_scripts)
            if after_code:
                after_run = _run_script_phase(
                    job, ctx, request, 'post', vars_now, sink, removed, entry, response=result
                )
                if not after_run.get('ok'):
                    if ctx.stop_on_error:
                        return 'failed'
                    any_failed = True
                    continue

            verdict = step_verdict(result, entry.get('assertions') or [])
            if not verdict.get('ok'):
                with job.lock:
                    entry['status'] = 'failed'
                    entry['error'] = verdict.get('error') or ''
                    job.seq += 1
                if ctx.stop_on_error:
                    return 'failed'
                any_failed = True
                continue

            with job.lock:
                entry['status'] = 'ok'
                job.seq += 1
        except (StopRun, proxy.RunCancelled):
            with job.lock:
                entry['attempts'] = attempt['count']
                entry['status'] = 'stopped'
                job.seq += 1
            return 'stopped'
        except Exception as e:  # noqa: BLE001 - 单步失败记在步骤上，不炸整轮
            with job.lock:
                entry['attempts'] = attempt['count']
                entry['status'] = 'failed'
                entry['error'] = _error_message(e)
                job.seq += 1
            if ctx.stop_on_error:
                return 'failed'
            any_failed = True
            continue
    return 'failed' if any_failed else 'ok'


# ---------------------------------------------------------------------------
# 任务驱动
# ---------------------------------------------------------------------------


def _row_vars_of(ctx, r: int) -> dict:
    rows = ctx.data_rows
    if r >= len(rows):
        return {}
    row = rows[r]
    if row is None:
        return {}
    out = {}
    for i, col in enumerate(ctx.columns):
        value = row[i] if isinstance(row, list) and i < len(row) else None
        out[col] = '' if value is None else value
    return out


def _tracked_thread(job, errors, target):
    def wrapped():
        try:
            target()
        except (StopRun, proxy.RunCancelled):
            return  # 叫停不算引擎异常
        except BaseException as e:  # noqa: BLE001
            with job.lock:
                errors.append(e)

    t = threading.Thread(target=wrapped, daemon=True)
    t.start()
    return t


def run_job(job) -> None:
    ctx: RunContext = job.ctx
    run = job.run
    state = {'hit_failure': False, 'stop_issuing': False}
    errors = []

    env_vars = ctx.env_vars
    plan_vars = ctx.plan_vars
    data_rows = ctx.data_rows
    steps = ctx.steps
    only = ctx.only
    loops = ctx.loops

    # 每个步骤的槽位起点：步骤 s 的第 k 次循环落在 run['rows'][r]['steps'][slot_base[s] + k - 1]。
    # 不同步骤循环次数可以不同，所以不能按 s * N 算
    slot_base = []
    _acc = 0
    for _n in loops:
        slot_base.append(_acc)
        _acc += _n

    def task_key(r: int, s: int, k: int) -> str:
        # 循环次数 > 1 的步骤要认到第几次（r:s:k）；= 1 的保持两段 key（r:s），
        # 和旧记录 / 旧调用方同口径
        return f'{r}:{s}:{k}' if loops[s] > 1 else f'{r}:{s}'

    row_locals = [{} for _ in data_rows]
    shared_locals = {}
    row_removed = [set() for _ in data_rows]
    shared_removed = set()

    def should_stop() -> bool:
        with job.lock:
            return job.cancelled or state['stop_issuing']

    def mark_failed() -> None:
        with job.lock:
            state['hit_failure'] = True

    def halt() -> None:
        with job.lock:
            state['stop_issuing'] = True

    def expected_steps(r: int) -> int:
        """这一行这一轮「应该跑几步」——重跑失败项时只有目标与依赖链会跑。"""
        per_row = ctx.schedule.get('perRow') or []
        if not only:
            return sum(loops[s] for s in per_row if 0 <= s < len(loops))
        return sum(
            1
            for s in per_row
            if 0 <= s < len(loops)
            for k in range(1, loops[s] + 1)
            if task_key(r, s, k) in only
        )

    def run_one_step(step, s: int, r: int, k: int, row_vars) -> str:
        run_row = run['rows'][r]
        local = row_locals[r]
        removed = row_removed[r]
        slot = slot_base[s] + k - 1

        def vars_now():
            return _merge_vars(removed, env_vars, plan_vars, shared_locals, local, row_vars)

        with job.lock:
            run_row['status'] = 'running'
            job.seq += 1
        run_once(job, ctx, [step], vars_now, local, run_row['steps'], s, slot, removed, loop=k)
        with job.lock:
            rec = run_row['steps'][slot] if slot < len(run_row['steps']) else None
            if isinstance(rec, dict) and only:
                rec['rerun'] = only.get(task_key(r, s, k), '')
            recs = [x for x in (run_row.get('steps') or []) if isinstance(x, dict)]
            if any(x.get('status') == 'failed' for x in recs):
                run_row['status'] = 'failed'
            elif any(x.get('status') == 'missing' for x in recs):
                run_row['status'] = 'missing'
            elif any(x.get('status') == 'stopped' for x in recs):
                run_row['status'] = 'stopped'
            elif len(recs) == expected_steps(r) and all(x.get('status') == 'ok' for x in recs):
                run_row['status'] = 'ok'
            else:
                run_row['status'] = 'running'
            job.seq += 1
            return rec.get('status') if isinstance(rec, dict) else 'stopped'

    def run_shared_step(s: int) -> None:
        todo = []
        for k in range(1, loops[s] + 1):
            if only and task_key(-1, s, k) not in only:
                continue
            todo.append(k)
        if not todo:
            return

        def vars_now():
            return _merge_vars(shared_removed, env_vars, plan_vars, shared_locals)

        def run_one_shared(k: int) -> str:
            slot = slot_base[s] + k - 1
            outcome = run_once(
                job, ctx, [steps[s]], vars_now, shared_locals, run['shared'], s, slot, shared_removed, loop=k
            )
            with job.lock:
                rec = run['shared'][slot] if slot < len(run['shared']) else None
                if isinstance(rec, dict) and only:
                    rec['rerun'] = only.get(task_key(-1, s, k), '')
                    job.seq += 1
            return outcome

        next_idx = {'i': 0}
        pick_lock = threading.Lock()

        def worker():
            while True:
                if should_stop():
                    return
                if not job.wait_gate():
                    return
                if should_stop():
                    return
                with pick_lock:
                    i = next_idx['i']
                    next_idx['i'] += 1
                if i >= len(todo):
                    return
                outcome = run_one_shared(todo[i])
                # 缺变量未执行同样没完成这一步：不能让整轮状态落成 done（界面会显示「全部通过」）
                if outcome in ('failed', 'missing'):
                    mark_failed()
                    if ctx.stop_on_error:
                        halt()
                        return
                if outcome == 'stopped':
                    return
                if ctx.interval_ms:
                    if not job.sleep(ctx.interval_ms):
                        return

        # 循环次数 > 1 时和按行步骤一样走 worker 池：并发 6 循环 10 才能同时在途 6 个
        workers = [
            _tracked_thread(job, errors, worker)
            for _ in range(min(ctx.concurrency, len(todo)))
        ]
        for t in workers:
            t.join()

    def run_step(s: int) -> None:
        step = steps[s]
        todo = []
        for r in range(len(data_rows)):
            for k in range(1, loops[s] + 1):
                if only and task_key(r, s, k) not in only:
                    continue
                todo.append((r, k))
        if not todo:
            return
        next_idx = {'i': 0}
        pick_lock = threading.Lock()

        def worker():
            while True:
                if should_stop():
                    return
                if not job.wait_gate():
                    return
                if should_stop():
                    return
                with pick_lock:
                    i = next_idx['i']
                    next_idx['i'] += 1
                if i >= len(todo):
                    return
                r, k = todo[i]
                outcome = run_one_step(step, s, r, k, _row_vars_of(ctx, r))
                if outcome in ('failed', 'missing'):
                    mark_failed()
                    if ctx.stop_on_error:
                        halt()
                        job.mark_in_flight()
                        return
                if outcome == 'stopped':
                    return
                if ctx.interval_ms:
                    if not job.sleep(ctx.interval_ms):
                        return

        workers = [
            _tracked_thread(job, errors, worker)
            for _ in range(min(ctx.concurrency, len(todo)))
        ]
        for t in workers:
            t.join()

    def run_rounds() -> None:
        next_idx = {'i': 0}
        pick_lock = threading.Lock()
        per_row = ctx.schedule.get('perRow') or []

        def worker():
            while True:
                if should_stop():
                    return
                if not job.wait_gate():
                    return
                if should_stop():
                    return
                with pick_lock:
                    r = next_idx['i']
                    next_idx['i'] += 1
                if r >= len(data_rows):
                    return
                # 这一行没有要重跑的目标：跳过这一行接着取下一行。注意不能 return ——
                # 那会让这个 worker 线程直接退出，后面含目标的行就永远没人处理了
                if only and not any(
                    task_key(r, s, k) in only for s in per_row for k in range(1, loops[s] + 1)
                ):
                    continue
                ran_before = False
                for s in per_row:
                    for k in range(1, loops[s] + 1):
                        if should_stop():
                            return
                        if only and task_key(r, s, k) not in only:
                            continue
                        if not job.wait_gate():
                            return
                        if should_stop():
                            return
                        if ran_before and ctx.interval_ms:
                            if not job.sleep(ctx.interval_ms):
                                return
                        ran_before = True
                        outcome = run_one_step(steps[s], s, r, k, _row_vars_of(ctx, r))
                        if outcome in ('failed', 'missing'):
                            mark_failed()
                            if ctx.stop_on_error:
                                halt()
                                job.mark_in_flight()
                                return
                        if outcome == 'stopped':
                            return

        workers = [
            _tracked_thread(job, errors, worker)
            for _ in range(min(ctx.concurrency, len(data_rows)))
        ]
        for t in workers:
            t.join()

    engine_error = ''
    try:
        if ctx.data_scope == 'round':
            for s in ctx.schedule.get('shared') or []:
                if should_stop():
                    break
                if not job.wait_gate():
                    break
                if should_stop():
                    break
                run_shared_step(s)
            run_rounds()
        else:
            shared_set = set(ctx.schedule.get('shared') or [])
            for s in range(len(steps)):
                if should_stop():
                    break
                if not job.wait_gate():
                    break
                if should_stop():
                    break
                if s in shared_set:
                    run_shared_step(s)
                else:
                    run_step(s)

        if errors:
            raise errors[0]
    except (StopRun, proxy.RunCancelled):
        pass
    except BaseException as e:  # noqa: BLE001 - 引擎异常落到 engineError
        engine_error = _error_message(e)

    # 收尾：先落盘再暴露终态。否则前端一看到 done 就去查列表，可能比落盘早一步，
    # 刚跑完的这一条会「不见了」。
    now = int(time.time() * 1000)
    with job.lock:
        cancelled_now = job.cancelled
        hit = state['hit_failure']
        # 这里只是给 record_run 落盘用，直接生成精简快照，不在锁内全量深拷贝所有步骤响应体
        base_snapshot = plan_runs.slim_run(run)
    final_status = 'stopped' if cancelled_now else ('failed' if (hit or engine_error) else 'done')
    base_snapshot['finishedAt'] = now
    base_snapshot['status'] = final_status
    if engine_error:
        base_snapshot['engineError'] = engine_error

    persist_failed = False
    if not getattr(job, 'no_persist', False):
        try:
            if _plan_exists(job.project_id, job.plan_id):
                plan_runs.record_run(base_snapshot)
        except Exception as e:  # noqa: BLE001 - 落盘失败不掩盖结果，但必须标记并告知
            persist_failed = True
            logger.warning('方案运行记录落盘失败（project=%s, plan=%s）：%s', job.project_id, job.plan_id, e)

    with job.lock:
        run['finishedAt'] = now
        run['status'] = final_status
        if engine_error:
            run['engineError'] = engine_error
        if persist_failed:
            run['persistFailed'] = True
        job.seq += 1
    job.mark_finished()


def _plan_exists(project_id: str, plan_id: str) -> bool:
    from .. import db

    try:
        with db.reading() as conn:
            row = conn.execute(
                'SELECT 1 FROM plans WHERE id = ? AND project_id = ?',
                (str(plan_id), str(project_id)),
            ).fetchone()
            return row is not None
    except Exception:  # noqa: BLE001
        return False


def snapshot_env_vars(data: dict, project_id: str, env_id: str, user_id: str) -> dict:
    """开跑时定死的环境 + 账号 + 用户运行时变量快照。"""
    return vars_of_state(data, project_id, env_id, user_id)


def compute_schedule(plan, steps, project=None):
    columns = list(((plan or {}).get('data') or {}).get('columns') or [])
    data_scope = plan_data_scope(plan)
    public_scripts = (project or {}).get('publicScripts') or []
    schedule = run_schedule(steps, columns, data_scope, public_scripts)
    return columns, data_scope, schedule


def rerun_marks(previous_run, steps, columns, data_scope, public_scripts=None) -> dict:
    return rerun_targets(previous_run or {}, steps, columns or [], data_scope, public_scripts)


def sanitize_rerun_marks(only, schedule, row_count: int, loops=None) -> dict:
    """把 rerun_targets 给出的格子标记整理成 run_job 实际会去执行的格子 key。

    - schedule['shared'] 里的步骤只从 run['shared'] 槽位按 `-1:s`（循环 > 1 时 `-1:s:k`）检查；
      其余步骤按 `{r}:s` 逐行检查。若步骤在两次运行之间从整轮变成了逐行（或反过来），
      这里统一换算到正确的槽位 key；从整轮变逐行的旧失败按当前所有数据行各补一个标记。
    - 超出当前数据行数的下标（上次跑完后删了数据行）直接丢掉，避免空占 totals.steps 分母。
    - 第 k 次超出当前循环次数的标记丢掉（上次跑完后把循环次数改小了）。
    - 同一格同时被标成 target 与 dep 时保留 target。
    """
    shared_set = set((schedule or {}).get('shared') or [])
    per_row_set = set((schedule or {}).get('perRow') or [])
    out = {}

    loop_of = None
    if isinstance(loops, (list, tuple)):
        loop_of = []
        for x in loops:
            try:
                val = float(x)
            except (TypeError, ValueError):
                val = 0
            if math.isfinite(val) and val >= 1:
                loop_of.append(math.floor(val))
            else:
                loop_of.append(1)

    def repeat_of(s: int) -> int:
        if loop_of is None or s < 0 or s >= len(loop_of):
            return 1
        return loop_of[s]

    def put(row: int, s: int, k: int, kind: str) -> None:
        # 循环次数 > 1 的步骤带第几次（r:s:k）；= 1 的保持两段 key（r:s）
        key = f'{row}:{s}:{k}' if repeat_of(s) > 1 else f'{row}:{s}'
        prev = out.get(key)
        if prev == 'target' or prev == kind:
            return
        out[key] = kind

    for key, kind in (only or {}).items():
        if kind not in ('target', 'dep'):
            continue
        parts = str(key).split(':')
        if len(parts) not in (2, 3):
            continue
        try:
            r, s = int(parts[0]), int(parts[1])
            k = int(parts[2]) if len(parts) == 3 else 1
        except (TypeError, ValueError):
            continue
        if k < 1 or k > repeat_of(s):
            continue
        if s in shared_set:
            put(-1, s, k, kind)
        elif s in per_row_set:
            if r == -1:
                for rr in range(max(0, int(row_count))):
                    put(rr, s, k, kind)
            elif 0 <= r < row_count:
                put(r, s, k, kind)
    return out
