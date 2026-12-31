"""方案运行任务管理：内存任务表、状态机、暂停 / 取消、轮询快照。

任务只活在进程里：页面刷新 / 关闭不影响它继续跑，进程退出（或重启）就没了
—— 已完成的结果写在 SQLite 的 plan_runs 表里保留（见 plan_runs.py），未完成的不会自动续跑。
"""
from __future__ import annotations

import atexit
import random
import threading
import time

from . import plan_runs
from .engine import plan_runner
from .engine.plan_runner import RunContext, StopRun
from .repo import common as repo_common
from .repo import envs as envs_repo
from .repo import projects as projects_repo

# 同时最多跑几个方案任务（v1 不排队，超出直接 409 busy）
MAX_ACTIVE_JOBS = 2

# 内存里最多保留几个已结束任务的完整结果（含响应体），超了丢最旧的
MAX_KEPT_FINISHED = 5

# 已结束任务留在内存里的响应体总上限（字节）。超了从最老的那次开始丢响应体
# （只留摘要与请求）。以前一次跑出几十 MB 的响应时，这几份会各留一份，
# 内存直接翻好几倍；报告页对「没有响应体」有明确的降级显示，丢得起。
MAX_RESIDENT_BODY_BYTES = 64 * 1024 * 1024

# 全局同时在途的上游请求数上限（两个任务各开 20 并发也不至于把本机打满）
MAX_GLOBAL_INFLIGHT = 32

_MISSING_RUN = '这次运行已经不在了（后端重启过或记录被清理）'


class JobError(Exception):
    """带 HTTP 状态码与附加字段的业务错误，由 app.py 转成 JSON 响应。"""

    def __init__(self, status: int, message: str, extra: dict | None = None):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra or {}


class Job:
    def __init__(self, manager: 'JobManager', job_id: str, project_id: str, plan_id: str,
                 plan_name: str, run: dict, ctx: RunContext):
        self.manager = manager
        self.id = job_id
        self.project_id = project_id
        self.plan_id = plan_id
        self.plan_name = plan_name
        self.run = run
        self.ctx = ctx

        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.seq = 0
        self.paused = False
        self.cancelled = False
        self.cancel_event = threading.Event()
        self.finished = False
        self.finished_event = threading.Event()
        self.finished_at = 0
        self.thread: threading.Thread | None = None
        self.no_persist = False

    # -- 等待 / 同步原语 -------------------------------------------------

    def is_cancelled(self) -> bool:
        with self.cond:
            return self.cancelled

    def wait_gate(self) -> bool:
        """暂停时阻塞在这里；返回 False 表示被取消（不该继续）。"""
        with self.cond:
            while self.paused and not self.cancelled:
                self.cond.wait()
            return not self.cancelled

    def sleep(self, ms: int) -> bool:
        """可被取消 / 恢复立刻唤醒的等待；返回 False 表示已取消。"""
        if ms <= 0:
            return not self.is_cancelled()
        deadline = time.monotonic() + ms / 1000.0
        with self.cond:
            while not self.cancelled:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return True
                self.cond.wait(remaining)
            return False

    def acquire_slot(self) -> None:
        sem = self.manager.inflight_sem
        while True:
            if self.is_cancelled():
                raise StopRun()
            if sem.acquire(timeout=0.05):
                if self.is_cancelled():
                    sem.release()
                    raise StopRun()
                return

    def release_slot(self) -> None:
        self.manager.inflight_sem.release()

    # -- 控制 --------------------------------------------------------------

    def pause(self) -> None:
        with self.cond:
            if self.finished or self.paused:
                return
            self.paused = True
            self.seq += 1

    def resume(self) -> None:
        with self.cond:
            if not self.paused:
                return
            self.paused = False
            self.seq += 1
            self.cond.notify_all()

    def _mark_in_flight_locked(self) -> bool:
        """记下「停下来时还有几行在跑」（只记第一次）。调用方持锁；返回是否写入。"""
        if 'inFlightWhenHalted' in self.run:
            return False
        count = sum(
            1
            for row in self.run.get('rows') or []
            if isinstance(row, dict) and row.get('status') == 'running'
        )
        if count:
            self.run['inFlightWhenHalted'] = count
            return True
        return False

    def mark_in_flight(self) -> None:
        """引擎 halt 时调用：记下在途行数并推进 seq（暂停/取消时轮询端能看到变化）。"""
        with self.lock:
            if self._mark_in_flight_locked():
                self.seq += 1

    def request_cancel(self) -> None:
        with self.cond:
            if self.finished:
                # 已经停下来的那轮（失败 / 跑完）：点停止只是把它标成已停止
                if self.run.get('status') != 'stopped':
                    self.run['status'] = 'stopped'
                    self.seq += 1
                return
            if self.cancelled:
                return
            self.cancelled = True
            self.paused = False
            self.cancel_event.set()
            self._mark_in_flight_locked()
            self.seq += 1
            self.cond.notify_all()

    # -- 快照 --------------------------------------------------------------

    def snapshot(self, include_responses: bool = False) -> dict:
        with self.lock:
            if include_responses:
                return plan_runs.json_clone(self.run)
            return _snapshot_without_responses(self.run)

    def mark_finished(self) -> None:
        self.finished_at = int(time.time() * 1000)
        with self.cond:
            self.finished = True
            self.paused = False
            self.cond.notify_all()
            self.finished_event.set()
        self.manager._on_finished(self)

    # -- 响应体的内存占用 -----------------------------------------------

    def response_body_bytes(self) -> int:
        """这次运行留在内存里的响应体总字节数。"""
        with self.lock:
            return _sum_body_bytes(self.run)

    def release_response_bodies(self) -> int:
        """丢掉这次运行的响应体（摘要、状态、请求都留着），返回释放掉的字节数。

        报告页本来就处理得了「这一步没有响应体」（见前端 PlanRunResult 的
        hasResp），所以这是可接受的取舍：内存有上限，代价是更早那次的响应体看不到了。
        """
        freed = 0
        with self.lock:
            for step in _iter_steps(self.run):
                if not isinstance(step, dict):
                    continue
                response = step.get('response')
                if not isinstance(response, dict) or 'body' not in response:
                    continue
                body = response.get('body')
                if isinstance(body, str):
                    freed += len(body)
                step['response'] = {k: v for k, v in response.items() if k != 'body'}
        return freed


def _iter_steps(run):
    """一次运行里所有步骤对象（行内步骤、共享步骤、前置 / 后置段）。"""
    if not isinstance(run, dict):
        return
    rows = run.get('rows')
    if isinstance(rows, list):
        for row in rows:
            if not isinstance(row, dict):
                continue
            steps = row.get('steps')
            if isinstance(steps, list):
                for step in steps:
                    yield step
    shared = run.get('shared')
    if isinstance(shared, list):
        for step in shared:
            yield step
    for key in ('setup', 'teardown'):
        part = run.get(key)
        if not isinstance(part, dict):
            continue
        steps = part.get('steps')
        if isinstance(steps, list):
            for step in steps:
                yield step


def _sum_body_bytes(run) -> int:
    total = 0
    for step in _iter_steps(run):
        if not isinstance(step, dict):
            continue
        response = step.get('response')
        if isinstance(response, dict):
            body = response.get('body')
            if isinstance(body, str):
                total += len(body)
    return total


def _strip_step_responses(step) -> None:
    if not isinstance(step, dict):
        return
    response = step.get('response')
    if step.get('status') == 'ok':
        step.pop('response', None)
        return
    if isinstance(response, dict) and response.get('request') is not None:
        step['response'] = {'request': response['request']}
    else:
        step.pop('response', None)


def _strip_steps(steps) -> None:
    if not isinstance(steps, list):
        return
    for step in steps:
        _strip_step_responses(step)


def _strip_responses(run: dict) -> None:
    """不含 responses 的轮询快照：成功步骤不留响应；失败步骤只留 request（复现用）。"""
    if not isinstance(run, dict):
        return
    for row in run.get('rows') or []:
        if isinstance(row, dict):
            _strip_steps(row.get('steps'))
    _strip_steps(run.get('shared'))
    for key in ('setup', 'teardown'):
        part = run.get(key)
        if isinstance(part, dict):
            _strip_steps(part.get('steps'))


def _clone_step_no_resp(step):
    """直接克隆裁剪后的步骤，绝不先 json_clone 大 response.body 再丢弃。"""
    if not isinstance(step, dict):
        return plan_runs.json_clone(step)
    rest = {k: v for k, v in step.items() if k != 'response'}
    out = plan_runs.json_clone(rest)
    response = step.get('response')
    if step.get('status') != 'ok' and isinstance(response, dict) and response.get('request') is not None:
        out['response'] = plan_runs.json_clone({'request': response['request']})
    return out


def _clone_steps_list(steps):
    if not isinstance(steps, list):
        return plan_runs.json_clone(steps)
    return [_clone_step_no_resp(s) for s in steps]


def _clone_holder_no_resp(obj):
    if not isinstance(obj, dict):
        return plan_runs.json_clone(obj)
    rest = {k: v for k, v in obj.items() if k != 'steps'}
    out = plan_runs.json_clone(rest)
    if 'steps' in obj:
        out['steps'] = _clone_steps_list(obj['steps'])
    return out


def _snapshot_without_responses(run: dict) -> dict:
    """等价于 json_clone(run) 后 _strip_responses，但跳过大响应体的序列化/深拷贝。"""
    if not isinstance(run, dict):
        return plan_runs.json_clone(run)
    rest = {k: v for k, v in run.items() if k not in ('rows', 'shared', 'setup', 'teardown')}
    out = plan_runs.json_clone(rest)
    if 'rows' in run:
        rows = run['rows']
        out['rows'] = [_clone_holder_no_resp(r) for r in rows] if isinstance(rows, list) else plan_runs.json_clone(rows)
    if 'shared' in run:
        out['shared'] = _clone_steps_list(run['shared'])
    for key in ('setup', 'teardown'):
        if key in run:
            out[key] = _clone_holder_no_resp(run[key])
    return out


class JobManager:
    def __init__(self, max_active_jobs: int = MAX_ACTIVE_JOBS,
                 max_global_inflight: int = MAX_GLOBAL_INFLIGHT):
        self.max_active_jobs = max_active_jobs
        self._lock = threading.RLock()
        self._jobs: dict[str, Job] = {}
        # (projectId, planId) -> jobId：该方案最近一次任务（含已结束但仍在内存里的）
        self._latest: dict[tuple, str] = {}
        self.inflight_sem = threading.BoundedSemaphore(max_global_inflight)
        self._shutdown = False

    # -- 启动 --------------------------------------------------------------

    def start_plan_run(self, payload) -> dict:
        if not isinstance(payload, dict):
            raise JobError(400, '请求体必须是 JSON 对象')
        project_id = str(payload.get('projectId') or '')
        plan_id = str(payload.get('planId') or '')
        if not project_id or not plan_id:
            raise JobError(400, '缺少 projectId 或 planId')
        mode = payload.get('mode') or 'full'
        if mode not in ('full', 'rerun-failed'):
            raise JobError(400, 'mode 只能是 full 或 rerun-failed')
        force = payload.get('force') is True

        try:
            project = projects_repo.get_project_bundle(project_id)['project']
        except repo_common.NotFound:
            raise JobError(404, '项目不存在，可能已被删除')
        plan = next(
            (p for p in project.get('plans') or [] if isinstance(p, dict) and p.get('id') == plan_id),
            None,
        )
        if plan is None:
            raise JobError(404, '方案不存在，可能已被删除')

        concurrency_msg = plan_runner.concurrency_error(plan)
        if concurrency_msg:
            raise JobError(400, concurrency_msg)

        steps = plan_runner.usable_steps(plan, project)
        if not steps:
            raise JobError(400, '方案里没有可运行的步骤（检查是否启用、来源请求是否还在）')

        environments = envs_repo.list_environments(project_id)
        prefs = projects_repo.get_prefs()
        data = {
            'environments': environments,
            'activeEnvId': prefs.get('activeEnvId', ''),
            'activeUserId': prefs.get('activeUserId', ''),
        }
        env_id = str(payload.get('envId') or plan.get('envId') or '')
        env = next((e for e in environments if e.get('id') == env_id), None)
        if env is None:
            env = next((e for e in environments if e.get('id') == data.get('activeEnvId')), None)
        if env is None and environments:
            env = environments[0]
        env_id = str(env.get('id') or '') if env else ''

        users = [u for u in (env or {}).get('users') or [] if isinstance(u, dict)]
        user_ids = {u.get('id') for u in users}
        user_id = str(payload.get('userId') or '')
        if not user_id or user_id not in user_ids:
            user_id = str(plan.get('userId') or '')
        if not user_id or user_id not in user_ids:
            user_id = str(users[0].get('id') or '') if users else ''

        columns, data_scope, schedule = plan_runner.compute_schedule(plan, steps, project)
        data_rows = plan_runner.plan_data_rows(plan)
        if not data_rows:
            data_rows = [None]
        # 每一步的循环次数（与 steps 对齐）。缺省 / 非法按 1，老方案行为不变
        loops = [plan_runner.step_repeat(s) for s in steps]
        each_count = len(schedule.get('perRow') or [])
        per_row_slots = sum(loops[s] for s in (schedule.get('perRow') or []))
        shared_slots = sum(loops[s] for s in (schedule.get('shared') or []))
        total_calls = per_row_slots * len(data_rows) + shared_slots

        if not force and total_calls > plan_runner.BIG_RUN_ROWS:
            raise JobError(
                409,
                f'这一轮要发很多请求（约 {total_calls} 个），确认后再运行',
                {
                    'code': 'too-many-requests',
                    'totalCalls': total_calls,
                    'eachCount': each_count,
                    'dataRows': len(data_rows),
                    'stepCount': len(steps),
                },
            )

        only = None
        previous_run = None
        if mode == 'rerun-failed':
            rerun_of = str(payload.get('rerunOf') or '')
            if not rerun_of:
                raise JobError(400, 'mode=rerun-failed 需要 rerunOf（上一轮运行的 jobId）')
            with self._lock:
                prev_job = self._jobs.get(rerun_of)
                if prev_job is not None and prev_job.plan_id == plan_id and not prev_job.no_persist:
                    if not prev_job.finished:
                        raise JobError(409, '上一轮还在运行中，等跑完再重跑失败项')
                    previous_run = prev_job.snapshot(include_responses=False)
            if previous_run is None:
                previous_run = plan_runs.find_by_job(rerun_of, plan_id)
            if previous_run is None:
                raise JobError(404, _MISSING_RUN)
            raw_only = plan_runner.rerun_marks(
                previous_run, steps, columns, data_scope, project.get('publicScripts') or []
            )
            only = plan_runner.sanitize_rerun_marks(raw_only, schedule, len(data_rows), loops)
            if not only:
                prev_cells = list(previous_run.get('shared') or []) + [
                    st for row in (previous_run.get('rows') or []) if isinstance(row, dict)
                    for st in (row.get('steps') or [])
                ]
                prev_has_bad = any(
                    isinstance(rec, dict) and rec.get('status') in ('failed', 'missing')
                    for rec in prev_cells
                )
                if prev_has_bad:
                    raise JobError(400, '上次失败的步骤已删除、停用或不在本次数据范围内')
                raise JobError(400, '上一轮没有需要重跑的步骤')

        job_id = f'run-{int(time.time() * 1000)}-{random.randrange(16 ** 4):04x}'
        now = int(time.time() * 1000)
        steps_snapshot = plan_runs.json_clone(steps)
        # 记录按「槽位」排：每步占 loops[s] 格（第 1..N 次相邻），总格数 = Σ loops
        total_slots = sum(loops)
        run = {
            'jobId': job_id,
            'projectId': project_id,
            'planId': plan_id,
            'planName': plan.get('name') or '未命名方案',
            'at': now,
            'finishedAt': 0,
            'status': 'running',
            'dataScope': data_scope,
            'schedule': plan_runs.json_clone(schedule),
            'stepIds': [s.get('id') for s in steps_snapshot],
            'loops': list(loops),
            'envId': env_id,
            'userId': user_id,
            'rows': [
                {
                    'no': r + 1,
                    'label': plan_runner.row_label(row, columns),
                    'status': 'pending',
                    'steps': [None] * total_slots,
                }
                for r, row in enumerate(data_rows)
            ],
            'shared': [None] * total_slots,
        }
        if only:
            kinds = list(only.values())
            run['only'] = {
                'targets': sum(1 for k in kinds if k == 'target'),
                'deps': sum(1 for k in kinds if k == 'dep'),
            }
        run['totals'] = {
            'rows': len(data_rows),
            'steps': len(only) if only else total_calls,
        }

        settings = prefs.get('settings') if isinstance(prefs.get('settings'), dict) else {}
        plan_timeout = plan_runner.plan_timeout_ms(plan)
        run_settings = {**settings, 'timeout': plan_timeout} if plan_timeout else dict(settings)

        ctx = RunContext(
            steps=steps_snapshot,
            columns=plan_runs.json_clone(columns),
            data_rows=plan_runs.json_clone(data_rows),
            data_scope=data_scope,
            schedule=schedule,
            env_vars=plan_runner.snapshot_env_vars(data, project_id, env_id, user_id),
            plan_vars=plan_runner.plan_var_map(plan),
            public_scripts=plan_runs.json_clone(project.get('publicScripts') or []),
            interval_ms=plan_runner.plan_interval(plan),
            # 并发上限不再按数据行数封顶：1 行数据循环 10 次、并发 6 也要能同时在途 6 个
            concurrency=min(
                plan_runner.plan_concurrency(plan),
                max(
                    1,
                    max(
                        [len(data_rows) * loops[s] for s in (schedule.get('perRow') or [])]
                        + [loops[s] for s in (schedule.get('shared') or [])]
                        or [1]
                    ),
                ),
            ),
            stop_on_error=plan.get('onError') != 'continue',
            retry_times=plan_runner.plan_retry(plan),
            run_settings=run_settings,
            only=only,
            loops=loops,
        )

        job = Job(self, job_id, project_id, plan_id, run['planName'], run, ctx)

        with self._lock:
            if self._shutdown:
                raise JobError(503, '后端正在退出，不能再启动新的运行')
            existing_id = self._latest.get((project_id, plan_id))
            existing = self._jobs.get(existing_id) if existing_id else None
            if existing is not None and not existing.finished:
                raise JobError(
                    409,
                    '这个方案已经在运行了',
                    {'code': 'already-running', 'jobId': existing.id},
                )
            active = sum(1 for j in self._jobs.values() if not j.finished)
            if active >= self.max_active_jobs:
                raise JobError(
                    409,
                    f'已有 {self.max_active_jobs} 个方案在运行，等一个跑完再启动',
                    {'code': 'busy', 'active': active},
                )
            self._jobs[job_id] = job
            self._latest[(project_id, plan_id)] = job_id

        job.thread = threading.Thread(target=plan_runner.run_job, args=(job,),
                                      name=f'postmax-{job_id}', daemon=True)
        job.thread.start()
        with job.lock:
            start_seq = job.seq
            snap = _snapshot_without_responses(job.run)
        return {
            'unchanged': False,
            'seq': start_seq,
            'paused': False,
            'run': snap,
        }

    # -- 查询 --------------------------------------------------------------

    def _find_job(self, job_id: str) -> Job | None:
        with self._lock:
            return self._jobs.get(job_id)

    def get_run(self, job_id: str, since_seq=None, include_responses: bool = False) -> dict:
        job = self._find_job(job_id)
        if job is not None:
            with job.lock:
                seq = job.seq
                if since_seq is not None and since_seq == seq:
                    return {
                        'unchanged': True,
                        'seq': seq,
                        'status': job.run.get('status') or 'running',
                        'paused': job.paused,
                    }
                snap = plan_runs.json_clone(job.run) if include_responses else _snapshot_without_responses(job.run)
                paused = job.paused
            return {'unchanged': False, 'seq': seq, 'paused': paused, 'run': snap}

        saved = plan_runs.find_by_job(job_id)
        if saved is None:
            raise JobError(404, _MISSING_RUN)
        return {
            'unchanged': False,
            'seq': saved.get('seq') or 0,
            'paused': False,
            'run': saved,
        }

    def active_for(self, project_id: str | None, plan_id: str | None) -> dict:
        job = None
        with self._lock:
            if project_id and plan_id:
                latest_id = self._latest.get((project_id, plan_id))
                job = self._jobs.get(latest_id) if latest_id else None
            elif project_id:
                candidates = [
                    jid for (pid, _plan), jid in self._latest.items()
                    if pid == project_id and jid in self._jobs
                ]
                if candidates:
                    job = max((self._jobs[jid] for jid in candidates),
                              key=lambda j: j.run.get('at') or 0)
            elif plan_id:
                candidates = [
                    jid for (_pid, pl), jid in self._latest.items()
                    if pl == plan_id and jid in self._jobs
                ]
                if candidates:
                    job = max((self._jobs[jid] for jid in candidates),
                              key=lambda j: j.run.get('at') or 0)
        if job is None:
            return {'job': None}
        with job.lock:
            seq = job.seq
            paused = job.paused
            status = job.run.get('status') or 'running'
            snap = _snapshot_without_responses(job.run)
        return {
            'job': {
                'jobId': job.id,
                'projectId': job.project_id,
                'planId': job.plan_id,
                'seq': seq,
                'status': status,
                'paused': paused,
                'at': job.run.get('at') or 0,
                'run': snap,
            }
        }

    def list_runs(self, project_id: str | None, plan_id: str | None = None) -> dict:
        saved = plan_runs.list_runs(project_id, plan_id)
        active = []
        with self._lock:
            jobs = list(self._jobs.values())
        for job in jobs:
            if project_id is not None and job.project_id != project_id:
                continue
            if plan_id is not None and job.plan_id != plan_id:
                continue
            if job.finished:
                continue
            with job.lock:
                active.append({
                    'jobId': job.id,
                    'projectId': job.project_id,
                    'planId': job.plan_id,
                    'seq': job.seq,
                    'status': job.run.get('status') or 'running',
                    'paused': job.paused,
                    'at': job.run.get('at') or 0,
                })
        active.sort(key=lambda x: x['at'], reverse=True)
        return {'runs': saved, 'active': active}

    # -- 控制 --------------------------------------------------------------

    def pause(self, job_id: str) -> dict:
        job = self._require_job(job_id)
        job.pause()
        return {'ok': True}

    def resume(self, job_id: str) -> dict:
        job = self._require_job(job_id)
        job.resume()
        return {'ok': True}

    def cancel(self, job_id: str) -> dict:
        job = self._require_job(job_id)
        job.request_cancel()
        return {'ok': True}

    def _require_job(self, job_id: str) -> Job:
        job = self._find_job(job_id)
        if job is None:
            raise JobError(404, _MISSING_RUN)
        return job

    # -- 删除 / 导入 ------------------------------------------------------

    def _cancel_matching(self, pred, timeout: float = 1.0) -> None:
        with self._lock:
            doomed = [j for j in self._jobs.values() if pred(j)]
        for job in doomed:
            job.no_persist = True
            job.request_cancel()
        for job in doomed:
            job.finished_event.wait(timeout=timeout)

    def cancel_plan(self, plan_id: str) -> None:
        """删方案之前叫停它的活动任务并置 no_persist（之后不会再落运行记录）。"""
        self._cancel_matching(lambda j: j.plan_id == str(plan_id))

    def cancel_project(self, project_id: str) -> None:
        """删项目之前叫停该项目的全部活动任务并置 no_persist。"""
        self._cancel_matching(lambda j: j.project_id == str(project_id))

    def delete_runs(self, plan_id=None, project_id=None, keep_active=False) -> int:
        if not plan_id and not project_id:
            raise JobError(400, '要指定 planId 或 projectId')
        if not keep_active:
            self._cancel_matching(
                lambda j: (plan_id and j.plan_id == plan_id) or (project_id and j.project_id == project_id)
            )
        return plan_runs.delete(plan_id=plan_id, project_id=project_id)

    def import_runs(self, runs) -> int:
        if not isinstance(runs, dict):
            raise JobError(400, 'runs 必须是 {planId: [run, ...]} 对象')
        return plan_runs.merge_import(runs)

    # -- 生命周期 ----------------------------------------------------------

    def _on_finished(self, job: Job) -> None:
        with self._lock:
            finished = sorted(
                (j for j in self._jobs.values() if j.finished),
                key=lambda j: j.finished_at,
            )
            while len(finished) > MAX_KEPT_FINISHED:
                oldest = finished.pop(0)
                self._jobs.pop(oldest.id, None)
                for key, jid in list(self._latest.items()):
                    if jid == oldest.id:
                        self._latest.pop(key, None)
        self._enforce_body_budget(keep_id=job.id)

    def _enforce_body_budget(self, keep_id: str | None = None) -> None:
        """已结束任务的响应体总占用有上限：超了从最老的那次开始丢。

        正在跑的任务不动（它的响应体还要送去前端）；keep_id（刚结束、前端还没来
        fetchFull 的那次）也不动——否则单次运行自身就超过预算时，会在用户打开报告前
        把它自己的响应体全删光。腾预算先清更老的运行，降到预算内即停。
        """
        with self._lock:
            finished = sorted(
                (j for j in self._jobs.values() if j.finished),
                key=lambda j: j.finished_at,
            )
        total = sum(job.response_body_bytes() for job in finished)
        if total <= MAX_RESIDENT_BODY_BYTES:
            return
        for job in finished:
            if total <= MAX_RESIDENT_BODY_BYTES:
                break
            if keep_id is not None and job.id == keep_id:
                continue
            total -= job.release_response_bodies()

    def shutdown(self, timeout: float = 2.0) -> None:
        with self._lock:
            self._shutdown = True
            jobs = [j for j in self._jobs.values() if not j.finished]
        for job in jobs:
            job.request_cancel()
        deadline = time.monotonic() + timeout
        for job in jobs:
            remaining = max(0.0, deadline - time.monotonic())
            job.finished_event.wait(timeout=remaining)


_manager: JobManager | None = None
_manager_lock = threading.Lock()


def get_manager() -> JobManager:
    """进程级单例（app.py 用它；测试可以自己 new JobManager）。"""
    global _manager
    with _manager_lock:
        if _manager is None:
            _manager = JobManager()
            atexit.register(_manager.shutdown)
        return _manager


def reset_manager() -> None:
    """测试用：丢掉单例（不影响已经起过的线程，它们会随取消退出）。"""
    global _manager
    with _manager_lock:
        if _manager is not None:
            _manager.shutdown()
        _manager = None
