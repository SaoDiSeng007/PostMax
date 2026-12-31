"""方案引擎（plan_runner）的单元测试：重试策略、缺失变量口径、重跑行状态。

不经过 Flask / 网络：直接调 _send_step / _missing_vars / run_job，
proxy.forward 用 mock 替换。端到端流程在 test_engine_api.py。
"""
from __future__ import annotations

import threading
import unittest
from types import SimpleNamespace
from unittest import mock

from backend import proxy
from backend.engine import plan_runner


def make_request(**over):
    req = {
        'id': 'r1',
        'name': '请求',
        'method': 'GET',
        'url': 'http://up.test/x',
        'headers': [],
        'params': [],
        'pathParams': [],
        'bodyType': 'json',
        'body': '',
        'bodyForm': [],
        'assertions': [{'target': 'status', 'op': 'eq', 'expect': '200'}],
        'extracts': [],
        'script': '',
        'afterScript': '',
    }
    req.update(over)
    return req


def make_result(status=200):
    return {
        'status': status,
        'statusText': 'OK' if status < 400 else 'ERR',
        'headers': [],
        'body': '',
        'time': 1,
        'size': 0,
        'request': {'url': 'http://up.test/x', 'method': 'GET'},
    }


class FakeJob:
    """_send_step / run_job 用到的最小 Job 接口。"""

    def __init__(self):
        self.lock = threading.RLock()
        self.cancelled = False
        self.cancel_event = threading.Event()
        self.seq = 0
        self.sleeps = []

    def is_cancelled(self):
        return self.cancelled

    def wait_gate(self):
        return not self.cancelled

    def sleep(self, ms):
        self.sleeps.append(ms)
        return not self.cancelled

    def acquire_slot(self):
        pass

    def release_slot(self):
        pass

    def mark_in_flight(self):
        pass

    def mark_finished(self):
        pass


class TestSendStepRetry(unittest.TestCase):
    def run_send(self, responses, retry_times=2):
        job = FakeJob()
        ctx = SimpleNamespace(retry_times=retry_times, run_settings={}, public_scripts=[])
        calls = []

        def fake_forward(payload, **kwargs):
            calls.append(payload)
            item = responses[min(len(calls) - 1, len(responses) - 1)]
            if isinstance(item, Exception):
                raise item
            return item

        attempt = {'count': 0}
        with mock.patch.object(proxy, 'forward', side_effect=fake_forward):
            result, assertions = plan_runner._send_step(
                job, ctx, make_request(), lambda: {}, attempt
            )
        return result, assertions, attempt['count'], job.sleeps

    def test_4xx_is_not_retried(self):
        result, _, count, sleeps = self.run_send([make_result(400), make_result(200)])
        self.assertEqual(result['status'], 400)
        self.assertEqual(count, 1)
        self.assertEqual(sleeps, [])

    def test_5xx_is_retried(self):
        result, _, count, sleeps = self.run_send([
            make_result(500), make_result(503), make_result(200),
        ])
        self.assertEqual(result['status'], 200)
        self.assertEqual(count, 3)
        self.assertEqual(sleeps, [plan_runner.RETRY_GAP_MS, plan_runner.RETRY_GAP_MS])

    def test_429_is_retried(self):
        result, _, count, _ = self.run_send([make_result(429), make_result(200)])
        self.assertEqual(result['status'], 200)
        self.assertEqual(count, 2)

    def test_5xx_stops_after_retry_budget(self):
        result, _, count, _ = self.run_send([make_result(500)], retry_times=1)
        self.assertEqual(result['status'], 500)
        self.assertEqual(count, 2)

    def test_assertion_failure_on_2xx_is_not_retried(self):
        # 200 但断言期望 201：请求已经成功到达，不该再发一遍（写接口会重复产生副作用）
        job = FakeJob()
        ctx = SimpleNamespace(retry_times=2, run_settings={}, public_scripts=[])
        attempt = {'count': 0}
        req = make_request(assertions=[{'target': 'status', 'op': 'eq', 'expect': '201'}])
        with mock.patch.object(proxy, 'forward', return_value=make_result(200)) as forward:
            result, assertions = plan_runner._send_step(job, ctx, req, lambda: {}, attempt)
        self.assertEqual(forward.call_count, 1)
        self.assertEqual(attempt['count'], 1)
        self.assertFalse(assertions[0]['ok'])

    def test_network_error_is_retried(self):
        result, _, count, _ = self.run_send([
            proxy.ProxyError('连不上'), proxy.ProxyError('连不上'), make_result(200),
        ])
        self.assertEqual(result['status'], 200)
        self.assertEqual(count, 3)

    def test_network_error_raises_after_budget(self):
        job = FakeJob()
        ctx = SimpleNamespace(retry_times=1, run_settings={}, public_scripts=[])
        attempt = {'count': 0}
        with mock.patch.object(proxy, 'forward', side_effect=proxy.ProxyError('连不上')):
            with self.assertRaises(proxy.ProxyError):
                plan_runner._send_step(job, ctx, make_request(), lambda: {}, attempt)
        self.assertEqual(attempt['count'], 2)


class TestMissingVars(unittest.TestCase):
    def test_disabled_rows_are_ignored(self):
        req = make_request(
            url='http://up.test/{{uid}}',
            headers=[
                {'enabled': False, 'key': 'X-Off', 'value': '{{offVar}}'},
                {'enabled': True, 'key': 'X-On', 'value': '{{onVar}}'},
            ],
            params=[{'enabled': False, 'key': 'q', 'value': '{{offParam}}'}],
            bodyForm=[{'enabled': False, 'key': 'f', 'value': '{{offForm}}'}],
        )
        self.assertEqual(plan_runner._missing_vars(req, {'uid': 'a', 'onVar': 'b'}), [])
        # 真正会发出去的变量缺了才报
        self.assertEqual(plan_runner._missing_vars(req, {'uid': 'a'}), ['onVar'])

    def test_builtin_vars_are_not_missing(self):
        req = make_request(url='http://up.test/{{$timestamp}}/{{uid}}')
        self.assertEqual(plan_runner._missing_vars(req, {'uid': 'a'}), [])


class TestRerunRowStatus(unittest.TestCase):
    """重跑失败项：整行只跑了目标步骤，全部通过后行状态应该是 ok 而不是卡在 running。"""

    def make_job(self, only):
        steps = [
            {'id': 's1', 'name': '一', 'enabled': True, 'request': make_request(url='http://up.test/a')},
            {'id': 's2', 'name': '二', 'enabled': True, 'request': make_request(url='http://up.test/b')},
        ]
        ctx = plan_runner.RunContext(
            steps=steps,
            columns=['uid'],
            data_rows=[['r1']],
            data_scope='step',
            schedule={'shared': [], 'perRow': [0, 1]},
            env_vars={},
            plan_vars={},
            public_scripts=[],
            interval_ms=0,
            concurrency=1,
            stop_on_error=True,
            retry_times=0,
            run_settings={},
            only=only,
        )
        run = {
            'jobId': 'run-test',
            'projectId': 'p1',
            'planId': 'plan-1',
            'planName': '方案',
            'at': 1,
            'status': 'running',
            'rows': [{'no': 1, 'label': 'uid=r1', 'status': 'pending', 'steps': [None, None]}],
            'shared': [None, None],
        }
        job = FakeJob()
        job.ctx = ctx
        job.run = run
        job.project_id = 'p1'
        job.plan_id = 'plan-1'
        job.no_persist = True
        job.mark_finished = lambda: None
        return job

    def test_rerun_failed_marks_row_ok(self):
        job = self.make_job({'0:1': 'target'})
        seen = []

        def fake_forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        with mock.patch.object(proxy, 'forward', side_effect=fake_forward):
            plan_runner.run_job(job)
        self.assertEqual(seen, ['http://up.test/b'])
        row = job.run['rows'][0]
        self.assertEqual(row['status'], 'ok')
        self.assertEqual(row['steps'][0], None)
        self.assertEqual(row['steps'][1]['status'], 'ok')
        self.assertEqual(row['steps'][1]['rerun'], 'target')
        self.assertEqual(job.run['status'], 'done')


class TestRoundScopeRerun(unittest.TestCase):
    """dataScope=round 时只重跑部分行：跳过没有目标的行要继续取下一行，不能直接退出线程。"""

    def make_job(self, only):
        steps = [{'id': 's1', 'name': '一', 'enabled': True, 'request': make_request(url='http://up.test/{{uid}}')}]
        ctx = plan_runner.RunContext(
            steps=steps,
            columns=['uid'],
            data_rows=[['a'], ['b']],
            data_scope='round',
            schedule={'shared': [], 'perRow': [0]},
            env_vars={},
            plan_vars={},
            public_scripts=[],
            interval_ms=0,
            concurrency=1,
            stop_on_error=True,
            retry_times=0,
            run_settings={},
            only=only,
        )
        run = {
            'jobId': 'run-round',
            'projectId': 'p1',
            'planId': 'plan-1',
            'planName': '方案',
            'at': 1,
            'status': 'running',
            'rows': [
                {'no': 1, 'label': 'uid=a', 'status': 'pending', 'steps': [None]},
                {'no': 2, 'label': 'uid=b', 'status': 'pending', 'steps': [None]},
            ],
            'shared': [None],
        }
        job = FakeJob()
        job.ctx = ctx
        job.run = run
        job.project_id = 'p1'
        job.plan_id = 'plan-1'
        job.no_persist = True
        job.mark_finished = lambda: None
        return job

    def test_skips_rows_without_targets_and_runs_later_rows(self):
        job = self.make_job({'1:0': 'target'})
        seen = []

        def fake_forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        with mock.patch.object(proxy, 'forward', side_effect=fake_forward):
            plan_runner.run_job(job)
        self.assertEqual(seen, ['http://up.test/b'])
        self.assertEqual(job.run['rows'][0]['status'], 'pending')
        self.assertEqual(job.run['rows'][1]['status'], 'ok')


class TestLoopCount(unittest.TestCase):
    """步骤循环次数：任务队列按「行 × 次」展开，记录带 loop，槽位按前缀和排。"""

    def make_job(self, steps, data_rows, columns, schedule, *, loops=None,
                 data_scope='step', concurrency=1, stop_on_error=False,
                 retry_times=0, only=None):
        ctx = plan_runner.RunContext(
            steps=steps,
            columns=columns,
            data_rows=data_rows,
            data_scope=data_scope,
            schedule=schedule,
            env_vars={},
            plan_vars={},
            public_scripts=[],
            interval_ms=0,
            concurrency=concurrency,
            stop_on_error=stop_on_error,
            retry_times=retry_times,
            run_settings={},
            only=only,
            loops=loops,
        )
        n_loops = ctx.loops
        total_slots = sum(n_loops)
        per_row = schedule.get('perRow') or []
        shared = schedule.get('shared') or []
        total_steps = (
            sum(n_loops[s] for s in per_row) * len(data_rows)
            + sum(n_loops[s] for s in shared)
        )
        run = {
            'jobId': 'run-loop',
            'projectId': 'p1',
            'planId': 'plan-1',
            'planName': '方案',
            'at': 1,
            'finishedAt': 0,
            'status': 'running',
            'dataScope': data_scope,
            'schedule': schedule,
            'stepIds': [s.get('id') for s in steps],
            'loops': list(n_loops),
            'rows': [
                {'no': i + 1, 'label': '', 'status': 'pending', 'steps': [None] * total_slots}
                for i in range(len(data_rows))
            ],
            'shared': [None] * total_slots,
            'totals': {'rows': len(data_rows), 'steps': len(only) if only else total_steps},
        }
        job = FakeJob()
        job.ctx = ctx
        job.run = run
        job.project_id = 'p1'
        job.plan_id = 'plan-1'
        job.no_persist = True
        return job

    def run_with(self, job, forward):
        with mock.patch.object(proxy, 'forward', side_effect=forward):
            plan_runner.run_job(job)
        return job.run

    # ---- 场景 1：无数据（整轮步骤）循环 N ----
    def test_no_data_loop_n_runs_n_requests_in_order(self):
        steps = [{'id': 'w', 'name': '天气', 'enabled': True, 'repeat': 10,
                  'request': make_request(url='http://up.test/w')}]
        job = self.make_job(steps, [None], [], {'shared': [0], 'perRow': []}, loops=[10])
        seen = []

        def forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(len(seen), 10, '无数据循环 10 次要真发 10 次')
        self.assertEqual(run['status'], 'done')
        self.assertEqual([c['loop'] for c in run['shared']], list(range(1, 11)))
        self.assertTrue(all(c['status'] == 'ok' for c in run['shared']))
        # 整轮步骤不占数据行的格子：行里 10 格全是空位
        self.assertEqual(run['rows'][0]['steps'], [None] * 10)

    # ---- 场景 2：整轮步骤循环 N 不乘数据行数 ----
    def test_shared_step_loop_not_multiplied_by_rows(self):
        steps = [
            {'id': 'login', 'name': '登录', 'enabled': True, 'repeat': 3,
             'request': make_request(url='http://up.test/login')},
            {'id': 'u', 'name': '取用户', 'enabled': True,
             'request': make_request(url='http://up.test/u?i={{uid}}')},
        ]
        job = self.make_job(
            steps, [['a'], ['b'], ['c']], ['uid'],
            {'shared': [0], 'perRow': [1]}, loops=[3, 1],
        )
        seen = []

        def forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(seen.count('http://up.test/login'), 3, '整轮步骤只跑 N 次，不乘 3 行')
        self.assertEqual(seen.count('http://up.test/u?i=a'), 1)
        self.assertEqual(seen.count('http://up.test/u?i=b'), 1)
        self.assertEqual(seen.count('http://up.test/u?i=c'), 1)
        self.assertEqual(run['status'], 'done')
        # 槽位按前缀和：登录 3 格（0..2），取用户 1 格（3）
        self.assertEqual([c['loop'] for c in run['shared'][:3]], [1, 2, 3])
        self.assertIsNone(run['shared'][3])
        for row in run['rows']:
            self.assertEqual(len(row['steps']), 4)
            self.assertEqual([c for c in row['steps'][:3]], [None, None, None])
            self.assertEqual(row['steps'][3]['stepId'], 'u')
            self.assertEqual(row['steps'][3]['loop'], 1)

    # ---- 场景 3：按行步骤 3 行 × 循环 2 = 6 次，顺序为 行→次 ----
    def test_per_row_loop_runs_rows_times_loops(self):
        steps = [{'id': 'u', 'name': '取用户', 'enabled': True, 'repeat': 2,
                  'request': make_request(url='http://up.test/u?i={{uid}}')}]
        job = self.make_job(
            steps, [['a'], ['b'], ['c']], ['uid'],
            {'shared': [], 'perRow': [0]}, loops=[2],
        )
        seen = []

        def forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(seen, [
            'http://up.test/u?i=a', 'http://up.test/u?i=a',
            'http://up.test/u?i=b', 'http://up.test/u?i=b',
            'http://up.test/u?i=c', 'http://up.test/u?i=c',
        ])
        self.assertEqual(run['status'], 'done')
        for row in run['rows']:
            self.assertEqual([c['loop'] for c in row['steps']], [1, 2])
            self.assertEqual(row['status'], 'ok')

    # ---- 场景 4：round 模式每行每步各循环 N 次 ----
    def test_round_scope_runs_each_step_loops_per_row(self):
        steps = [
            {'id': 'a', 'name': 'a', 'enabled': True, 'repeat': 2,
             'request': make_request(url='http://up.test/a?i={{uid}}')},
            {'id': 'b', 'name': 'b', 'enabled': True, 'repeat': 3,
             'request': make_request(url='http://up.test/b')},
        ]
        job = self.make_job(
            steps, [['x'], ['y']], ['uid'],
            {'shared': [], 'perRow': [0, 1]}, loops=[2, 3], data_scope='round',
        )
        seen = []

        def forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(seen, [
            'http://up.test/a?i=x', 'http://up.test/a?i=x',
            'http://up.test/b', 'http://up.test/b', 'http://up.test/b',
            'http://up.test/a?i=y', 'http://up.test/a?i=y',
            'http://up.test/b', 'http://up.test/b', 'http://up.test/b',
        ])
        self.assertEqual(run['status'], 'done')
        for row in run['rows']:
            # 槽位：a 占 0..1，b 占 2..4
            self.assertEqual([c['stepId'] for c in row['steps']], ['a', 'a', 'b', 'b', 'b'])
            self.assertEqual([c['loop'] for c in row['steps']], [1, 2, 1, 2, 3])
            self.assertEqual(row['status'], 'ok')

    # ---- 场景 5：并发上限（在途 ≤ 并发数）----
    def test_concurrency_caps_in_flight_for_shared_loop(self):
        steps = [{'id': 'w', 'name': '天气', 'enabled': True, 'repeat': 6,
                  'request': make_request(url='http://up.test/w')}]
        job = self.make_job(steps, [None], [], {'shared': [0], 'perRow': []},
                            loops=[6], concurrency=2)
        state = {'active': 0, 'max': 0}
        lock = threading.Lock()
        both = threading.Event()

        def forward(payload, **kwargs):
            with lock:
                state['active'] += 1
                state['max'] = max(state['max'], state['active'])
                if state['active'] >= 2:
                    both.set()
            both.wait(1.0)
            with lock:
                state['active'] -= 1
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(state['max'], 2, '并发 2 时最多 2 个在途，且确实并发起来了')
        self.assertEqual(run['status'], 'done')
        self.assertTrue(all(c['status'] == 'ok' for c in run['shared']))

    # ---- 场景 6：循环里失败的重试 / 继续 / 停下 ----
    def test_loop_failure_retries_then_marks_ok(self):
        steps = [{'id': 'w', 'name': '天气', 'enabled': True, 'repeat': 4,
                  'request': make_request(url='http://up.test/w')}]
        job = self.make_job(steps, [None], [], {'shared': [0], 'perRow': []},
                            loops=[4], retry_times=2)
        calls = {'n': 0}

        def forward(payload, **kwargs):
            calls['n'] += 1
            # 第 3 次调用（循环 3 的首发）返回 500，重试那次成功
            return make_result(500) if calls['n'] == 3 else make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(calls['n'], 5, '4 次循环 + 1 次重试')
        self.assertEqual(run['status'], 'done')
        self.assertEqual(run['shared'][2]['status'], 'ok')
        self.assertEqual(run['shared'][2]['attempts'], 2)

    def test_loop_failure_continue_keeps_running_rest(self):
        steps = [{'id': 'w', 'name': '天气', 'enabled': True, 'repeat': 5,
                  'request': make_request(url='http://up.test/w')}]
        job = self.make_job(steps, [None], [], {'shared': [0], 'perRow': []},
                            loops=[5], stop_on_error=False)
        calls = {'n': 0}

        def forward(payload, **kwargs):
            calls['n'] += 1
            return make_result(500) if calls['n'] == 3 else make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(calls['n'], 5, 'continue：第 3 次失败后第 4、5 次照发')
        self.assertEqual(run['status'], 'failed')
        self.assertEqual([c['status'] for c in run['shared']],
                         ['ok', 'ok', 'failed', 'ok', 'ok'])

    def test_loop_failure_stop_halts_remaining_loops(self):
        steps = [{'id': 'w', 'name': '天气', 'enabled': True, 'repeat': 5,
                  'request': make_request(url='http://up.test/w')}]
        job = self.make_job(steps, [None], [], {'shared': [0], 'perRow': []},
                            loops=[5], stop_on_error=True)
        calls = {'n': 0}

        def forward(payload, **kwargs):
            calls['n'] += 1
            return make_result(500) if calls['n'] == 3 else make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(calls['n'], 3, 'stop：第 3 次失败后不再发第 4、5 次')
        self.assertEqual(run['status'], 'failed')
        self.assertEqual([c['status'] for c in run['shared'][:3]], ['ok', 'ok', 'failed'])
        self.assertEqual(run['shared'][3:], [None, None])

    # ---- 场景 7：缺变量记 missing 不发 ----
    def test_missing_vars_mark_every_loop_missing(self):
        steps = [{'id': 'w', 'name': '天气', 'enabled': True, 'repeat': 3,
                  'request': make_request(url='http://up.test/{{nope}}')}]
        job = self.make_job(steps, [None], [], {'shared': [0], 'perRow': []},
                            loops=[3], stop_on_error=False)
        calls = {'n': 0}

        def forward(payload, **kwargs):
            calls['n'] += 1
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(calls['n'], 0, '缺变量一个都不发')
        self.assertEqual(run['status'], 'failed')
        self.assertEqual([c['status'] for c in run['shared']], ['missing'] * 3)

    # ---- 场景 8：暂停 / 停止在任务边界生效 ----
    def test_cancel_before_start_sends_nothing(self):
        steps = [{'id': 'w', 'name': '天气', 'enabled': True, 'repeat': 5,
                  'request': make_request(url='http://up.test/w')}]
        job = self.make_job(steps, [None], [], {'shared': [0], 'perRow': []}, loops=[5])
        job.cancelled = True
        calls = {'n': 0}

        def forward(payload, **kwargs):
            calls['n'] += 1
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(calls['n'], 0)
        self.assertEqual(run['status'], 'stopped')

    # ---- 重跑：只重发失败的次数；行状态按 only 的预期格数算 ----
    def test_rerun_only_failed_loops_of_shared_step(self):
        steps = [{'id': 'w', 'name': '天气', 'enabled': True, 'repeat': 5,
                  'request': make_request(url='http://up.test/w')}]
        job = self.make_job(steps, [None], [], {'shared': [0], 'perRow': []},
                            loops=[5], only={'-1:0:2': 'target', '-1:0:4': 'target'})
        seen = []

        def forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(len(seen), 2, '10 次里挂了第 2、4 次：只重发这 2 次')
        self.assertEqual(run['status'], 'done')
        self.assertEqual(run['shared'][1]['status'], 'ok')
        self.assertEqual(run['shared'][1]['rerun'], 'target')
        self.assertEqual(run['shared'][3]['status'], 'ok')
        self.assertEqual(run['shared'][3]['rerun'], 'target')
        for i in (0, 2, 4):
            self.assertIsNone(run['shared'][i])

    def test_rerun_only_failed_loop_of_per_row_step_marks_row_ok(self):
        steps = [{'id': 'u', 'name': '取用户', 'enabled': True, 'repeat': 5,
                  'request': make_request(url='http://up.test/u?i={{uid}}')}]
        job = self.make_job(steps, [['a']], ['uid'], {'shared': [], 'perRow': [0]},
                            loops=[5], only={'0:0:3': 'target'})
        seen = []

        def forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(seen, ['http://up.test/u?i=a'])
        row = run['rows'][0]
        self.assertEqual(row['status'], 'ok', '预期 1 格（only 命中 1 个），不能卡在 running')
        self.assertEqual(row['steps'][2]['status'], 'ok')
        self.assertEqual(row['steps'][2]['loop'], 3)
        self.assertEqual(row['steps'][2]['rerun'], 'target')

    def test_old_context_without_loops_defaults_to_one(self):
        steps = [{'id': 'u', 'name': '取用户', 'enabled': True,
                  'request': make_request(url='http://up.test/u?i={{uid}}')}]
        job = self.make_job(steps, [['a']], ['uid'], {'shared': [], 'perRow': [0]})
        self.assertEqual(job.ctx.loops, [1], '老调用方不传 loops → 全部按 1')
        seen = []

        def forward(payload, **kwargs):
            seen.append(payload['url'])
            return make_result(200)

        run = self.run_with(job, forward)
        self.assertEqual(len(seen), 1)
        self.assertEqual(run['rows'][0]['steps'][0]['loop'], 1)
        self.assertEqual(run['status'], 'done')


if __name__ == '__main__':
    unittest.main()
