"""方案运行任务管理：内存任务表、状态机、暂停 / 取消、轮询快照。

任务只活在进程里：页面刷新 / 关闭不影响它继续跑，进程退出（或重启）就没了
—— 已完成的结果写在 data/plan-runs.json 里保留，未完成的不会自动续跑。
"""
from __future__ import annotations

import atexit
import random
import threading
import time

from . import plan_runs, storage
from .engine import plan_runner
from .engine.plan_runner import RunContext, StopRun

# 同时最多跑几个方案任务（v1 不排队，超出直接 409 busy）
MAX_ACTIVE_JOBS = 2

# 内存里最多保留几个已结束任务的完整结果（含响应体），超了丢最旧的
MAX_KEPT_FINISHED = 5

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

    def _mark_in_flight_locked(self) -> None:
        if 'inFlightWhenHalted' in self.run:
            return
        count = sum(
            1
            for row in self.run.get('rows') or []
            if isinstance(row, dict) and row.get('status') == 'running'
        )
        if count:
            self.run['inFlightWhenHalted'] = count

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
            snap = plan_runs.json_clone(self.run)
        if not include_responses:
            _strip_responses(snap)
        return snap

    def mark_finished(self) -> None:
        self.finished_at = int(time.time() * 1000)
        with self.cond:
            self.finished = True
            self.paused = False
            self.cond.notify_all()
            self.finished_event.set()
        self.manager._on_finished(self)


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

        data = storage.load()
        project = next(
            (p for p in data.get('projects') or [] if isinstance(p, dict) and p.get('id') == project_id),
            None,
        )
        if project is None:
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

        environments = [
            e for e in data.get('environments') or []
            if isinstance(e, dict) and e.get('projectId') == project_id
        ]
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

        columns, data_scope, schedule = plan_runner.compute_schedule(plan, steps)
        data_rows = plan_runner.plan_data_rows(plan)
        if not data_rows:
            data_rows = [None]
        each_count = len(schedule.get('perRow') or [])
        total_calls = each_count * len(data_rows) + len(schedule.get('shared') or [])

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
                    previous_run = prev_job.snapshot(include_responses=False)
            if previous_run is None:
                previous_run = plan_runs.find_by_job(rerun_of, plan_id)
            if previous_run is None:
                raise JobError(404, _MISSING_RUN)
            only = plan_runner.rerun_marks(previous_run, steps, columns, data_scope)
            if not only:
                raise JobError(400, '上一轮没有需要重跑的步骤')

        job_id = f'run-{int(time.time() * 1000)}-{random.randrange(16 ** 4):04x}'
        now = int(time.time() * 1000)
        steps_snapshot = plan_runs.json_clone(steps)
        run = {
            'jobId': job_id,
            'projectId': project_id,
            'planId': plan_id,
            'planName': plan.get('name') or '未命名方案',
            'at': now,
            'finishedAt': 0,
            'status': 'running',
            'dataScope': data_scope,
            'envId': env_id,
            'userId': user_id,
            'rows': [
                {
                    'no': r + 1,
                    'label': plan_runner.row_label(row, columns),
                    'status': 'pending',
                    'steps': [None] * len(steps_snapshot),
                }
                for r, row in enumerate(data_rows)
            ],
            'shared': [None] * len(steps_snapshot),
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

        settings = data.get('settings') if isinstance(data.get('settings'), dict) else {}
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
            concurrency=min(plan_runner.plan_concurrency(plan), max(1, len(data_rows))),
            stop_on_error=plan.get('onError') != 'continue',
            retry_times=plan_runner.plan_retry(plan),
            run_settings=run_settings,
            only=only,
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
            snap = plan_runs.json_clone(job.run)
        _strip_responses(snap)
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
                snap = plan_runs.json_clone(job.run)
                paused = job.paused
            if not include_responses:
                _strip_responses(snap)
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
                    j for (pid, _plan), jid in self._latest.items()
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
            snap = plan_runs.json_clone(job.run)
        _strip_responses(snap)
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

    def delete_runs(self, plan_id=None, project_id=None, keep_active=False) -> int:
        if not plan_id and not project_id:
            raise JobError(400, '要指定 planId 或 projectId')
        if not keep_active:
            with self._lock:
                doomed = [
                    j for j in self._jobs.values()
                    if (plan_id and j.plan_id == plan_id)
                    or (project_id and j.project_id == project_id)
                ]
            for job in doomed:
                job.no_persist = True
                job.request_cancel()
            for job in doomed:
                job.finished_event.wait(timeout=1.0)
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
