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


if __name__ == '__main__':
    unittest.main()
