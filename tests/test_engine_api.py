"""执行接口 / 脚本接口 / 方案任务接口的回归测试（Flask test_client，不联网）。"""
from __future__ import annotations

import shutil
import tempfile
import threading
import time
import unittest
from unittest import mock

from backend import config, jobs, plan_runs, proxy
from helpers_db import seed_state
from backend.app import create_app


def fake_response(payload, status=200, body='{"data":{"token":"T1"}}', **kwargs):
    return {
        'status': status,
        'statusText': 'OK' if status < 400 else 'ERR',
        'headers': [{'key': 'content-type', 'value': 'application/json'}],
        'body': body,
        'time': 5,
        'size': len(body),
        'request': {'url': payload.get('url'), 'method': payload.get('method')},
    }


def make_request(**over):
    req = {
        'id': 'r1',
        'name': '登录',
        'method': 'POST',
        'url': 'http://up.test/login',
        'headers': [{'enabled': True, 'key': 'X-Sig', 'value': '{{sig}}'}],
        'params': [],
        'pathParams': [],
        'bodyType': 'json',
        'body': '{"u":"{{user}}"}',
        'bodyForm': [],
        'assertions': [{'target': 'status', 'op': 'eq', 'expect': '200'}],
        'extracts': [{'from': 'body', 'path': 'data.token', 'to': 'token'}],
        'script': '',
        'afterScript': '',
    }
    req.update(over)
    return req


class ApiTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-api-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        jobs.reset_manager()
        self.addCleanup(jobs.reset_manager)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.client = create_app().test_client()
        # 历史 / 环境写回对项目有外键：先把测试用到的项目建出来
        seed_state({'projects': [
            {'id': 'p1', 'name': '项目一'},
            {'id': 'p2', 'name': '项目二'},
        ]})


class TestExecuteApi(ApiTestBase):
    def test_execute_runs_pipeline_and_records_history(self):
        seen = []

        def fake_forward(payload, **kwargs):
            seen.append(payload)
            return fake_response(payload)

        req = make_request()
        with mock.patch.object(proxy, 'forward', side_effect=fake_forward):
            res = self.client.post('/api/execute', json={
                'request': req,
                'scripts': {
                    'pre': "env.set('sig', 'SIG-' + env.get('user'))",
                    'post': "env.set('out', response.json().data.token)",
                },
                'vars': {'user': 'alice'},
                'settings': {'timeout': 5000},
                'meta': {
                    'projectId': 'p1',
                    'requestId': 'r1',
                    'name': '登录',
                    'requestSnapshot': req,
                },
            })
        self.assertEqual(res.status_code, 200)
        out = res.get_json()
        self.assertTrue(out['ok'])
        self.assertEqual(out['error'], '')
        # 前置脚本写入的 sig 参与了本次请求组装
        self.assertEqual(seen[0]['headers'][0]['value'], 'SIG-alice')
        self.assertEqual(seen[0]['body'], '{"u":"alice"}')
        # 提取写回值并返回给界面看
        self.assertEqual(out['extracts'][0]['key'], 'token')
        self.assertEqual(out['extracts'][0]['value'], 'T1')
        self.assertTrue(out['assertions'][0]['ok'])
        # 后置脚本拿到了响应
        self.assertEqual(out['post']['changes'], {'out': 'T1'})
        # 历史落盘，返回 historyId
        self.assertTrue(out['historyId'])
        entries = self.client.get('/api/history?projectId=p1').get_json()['entries']
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['id'], out['historyId'])
        self.assertEqual(entries[0]['status'], 200)
        self.assertNotIn('history', self.client.get('/api/bootstrap').get_json())

    def test_execute_pre_script_failure_returns_phase_pre(self):
        req = make_request()
        with mock.patch.object(proxy, 'forward') as forward:
            res = self.client.post('/api/execute', json={
                'request': req,
                'scripts': {'pre': "throw new Error('boom')"},
                'vars': {},
                'meta': {'projectId': 'p1', 'requestId': 'r1', 'name': '登录'},
            })
        out = res.get_json()
        self.assertFalse(out['ok'])
        self.assertEqual(out['phase'], 'pre')
        self.assertIn('前置脚本执行失败', out['error'])
        self.assertIsNone(out['response'])
        forward.assert_not_called()
        self.assertEqual(self.client.get('/api/history?projectId=p1').get_json()['entries'], [])

    def test_execute_requires_request(self):
        res = self.client.post('/api/execute', json={'scripts': {}})
        self.assertEqual(res.status_code, 400)

    def test_history_clear_and_import(self):
        req = make_request()
        with mock.patch.object(proxy, 'forward', side_effect=fake_response):
            self.client.post('/api/execute', json={
                'request': req, 'scripts': {}, 'vars': {},
                'meta': {'projectId': 'p1', 'requestId': 'r1', 'name': '登录'},
            })
        self.assertEqual(len(self.client.get('/api/history?projectId=p1').get_json()['entries']), 1)
        added = self.client.post('/api/history/import', json={'entries': [
            {'id': 'h-import', 'projectId': 'p2', 'at': 5, 'name': '导入'},
        ]}).get_json()
        self.assertEqual(added['added'], 1)
        res = self.client.delete('/api/history?projectId=p1').get_json()
        self.assertEqual(res['removed'], 1)
        self.assertEqual(
            [e['id'] for e in self.client.get('/api/history').get_json()['entries']],
            ['h-import'],
        )
        self.assertEqual(self.client.delete('/api/history?projectId=none').status_code, 200)


class TestScriptRunApi(ApiTestBase):
    def test_script_run_returns_logs_changes_and_removals(self):
        res = self.client.post('/api/script/run', json={
            'phase': 'pre',
            'code': "console.log('hi', 1); env.set('k', 'v'); env.unset('old');",
            'vars': {'old': 'x'},
            'request': {'method': 'GET', 'url': 'http://up.test/a?x=1'},
        })
        out = res.get_json()
        self.assertTrue(out['ok'])
        self.assertEqual(out['changes'], {'k': 'v'})
        self.assertEqual(out['removals'], ['old'])
        self.assertEqual(out['logs'][0]['args'], ['hi', 1])

    def test_script_run_post_reads_response(self):
        res = self.client.post('/api/script/run', json={
            'phase': 'post',
            'code': "env.set('t', response.json().data.token);",
            'vars': {},
            'response': {'status': 200, 'headers': [], 'body': '{"data":{"token":"T9"}}'},
        })
        out = res.get_json()
        self.assertTrue(out['ok'])
        self.assertEqual(out['changes'], {'t': 'T9'})

    def test_script_run_empty_or_bad_phase(self):
        empty = self.client.post('/api/script/run', json={'phase': 'pre', 'code': '  '}).get_json()
        self.assertTrue(empty['ok'])
        bad = self.client.post('/api/script/run', json={'phase': 'nope', 'code': '1'})
        self.assertEqual(bad.status_code, 400)

    def test_script_run_missing_vars_reported(self):
        out = self.client.post('/api/script/run', json={
            'phase': 'pre', 'code': "env.set('x', '{{missing}}')", 'vars': {},
        }).get_json()
        self.assertFalse(out['ok'])
        self.assertIn('missing', out['error'])


class TestPlanRunApi(ApiTestBase):
    def _seed_plan(self, steps=None, rows=None, **plan_over):
        plan = {
            'id': 'plan-1',
            'name': '方案一',
            'steps': steps or [
                {
                    'id': 's1',
                    'name': '步一',
                    'enabled': True,
                    'request': make_request(
                        id='req-1',
                        method='GET',
                        url='http://up.test/items/{{uid}}',
                        headers=[],
                        body='',
                        assertions=[{'target': 'status', 'op': 'eq', 'expect': '200'}],
                        extracts=[],
                    ),
                },
            ],
            'data': {'columns': ['uid'], 'rows': rows or [['a'], ['b']]},
            'concurrency': 2,
            'retry': 0,
        }
        plan.update(plan_over)
        projects = [
            {
                'id': 'p1',
                'name': '项目',
                'dirs': [],
                'requests': [],
                'plans': [plan],
                'publicScripts': [],
            }
        ]
        seed_state({'projects': projects, 'environments': []})

    def test_start_poll_and_record_runs(self):
        self._seed_plan()
        calls = []

        def fake_forward(payload, **kwargs):
            calls.append(payload['url'])
            return fake_response(payload)

        with mock.patch.object(proxy, 'forward', side_effect=fake_forward):
            res = self.client.post('/api/plan-runs', json={
                'projectId': 'p1', 'planId': 'plan-1', 'mode': 'full',
            })
            self.assertEqual(res.status_code, 201)
            body = res.get_json()
            job_id = body['run']['jobId']
            self.assertEqual(body['run']['status'], 'running')

            deadline = time.time() + 10
            snap = None
            while time.time() < deadline:
                poll = self.client.get(f'/api/plan-runs/{job_id}').get_json()
                snap = poll.get('run') or snap
                if snap and snap['status'] != 'running':
                    break
                time.sleep(0.03)
        self.assertIsNotNone(snap)
        self.assertEqual(snap['status'], 'done')
        self.assertEqual(sorted(calls), ['http://up.test/items/a', 'http://up.test/items/b'])
        self.assertTrue(all(row['status'] == 'ok' for row in snap['rows']))

        listed = self.client.get('/api/plan-runs?projectId=p1').get_json()
        self.assertIn('plan-1', listed['runs'])
        recorded = listed['runs']['plan-1'][0]
        self.assertEqual(recorded['status'], 'done')
        # 落盘记录不含响应体；带 include=responses 才回
        self.assertNotIn('response', recorded['rows'][0]['steps'][0])
        full = self.client.get(f'/api/plan-runs/{job_id}?include=responses').get_json()['run']
        self.assertIn('response', full['rows'][0]['steps'][0])

        # 删除运行记录（keepActive=1 不影响已结束的，也应能删）
        removed = self.client.delete('/api/plan-runs?projectId=p1').get_json()
        self.assertGreaterEqual(removed['removed'], 1)
        self.assertEqual(self.client.get('/api/plan-runs?projectId=p1').get_json()['runs'], {})
        self.assertEqual(plan_runs.load_all(), {})

    def test_too_many_requests_needs_force(self):
        self._seed_plan(rows=[['x']] * 1001)
        with mock.patch.object(proxy, 'forward', side_effect=fake_response):
            res = self.client.post('/api/plan-runs', json={
                'projectId': 'p1', 'planId': 'plan-1', 'mode': 'full',
            })
            self.assertEqual(res.status_code, 409)
            body = res.get_json()
            self.assertEqual(body['code'], 'too-many-requests')
            self.assertEqual(body['dataRows'], 1001)
            self.assertEqual(body['totalCalls'], 1001)
        jobs.reset_manager()

    def test_missing_plan_and_bad_mode(self):
        self._seed_plan()
        res = self.client.post('/api/plan-runs', json={'projectId': 'p1', 'planId': 'nope'})
        self.assertEqual(res.status_code, 404)
        res = self.client.post('/api/plan-runs', json={
            'projectId': 'p1', 'planId': 'plan-1', 'mode': 'weird',
        })
        self.assertEqual(res.status_code, 400)

    def test_already_running_and_cancel(self):
        self._seed_plan()
        gate = threading.Event()
        started = threading.Event()

        def slow_forward(payload, **kwargs):
            started.set()
            gate.wait(2)
            return fake_response(payload)

        with mock.patch.object(proxy, 'forward', side_effect=slow_forward):
            res = self.client.post('/api/plan-runs', json={
                'projectId': 'p1', 'planId': 'plan-1', 'mode': 'full',
            })
            self.assertEqual(res.status_code, 201)
            job_id = res.get_json()['run']['jobId']
            self.assertTrue(started.wait(2))
            again = self.client.post('/api/plan-runs', json={
                'projectId': 'p1', 'planId': 'plan-1', 'mode': 'full',
            })
            self.assertEqual(again.status_code, 409)
            self.assertEqual(again.get_json()['code'], 'already-running')

            paused = self.client.post(f'/api/plan-runs/{job_id}/pause').get_json()
            self.assertTrue(paused['ok'])
            resumed = self.client.post(f'/api/plan-runs/{job_id}/resume').get_json()
            self.assertTrue(resumed['ok'])
            cancelled = self.client.post(f'/api/plan-runs/{job_id}/cancel').get_json()
            self.assertTrue(cancelled['ok'])
            gate.set()
            deadline = time.time() + 5
            snap = None
            while time.time() < deadline:
                poll = self.client.get(f'/api/plan-runs/{job_id}').get_json()
                snap = poll.get('run') or snap
                if snap and snap['status'] != 'running':
                    break
                time.sleep(0.03)
        self.assertEqual(snap['status'], 'stopped')

    def test_unknown_job_is_404(self):
        res = self.client.get('/api/plan-runs/run-nope')
        self.assertEqual(res.status_code, 404)
        self.assertIn('不在了', res.get_json()['error'])
        self.assertEqual(self.client.post('/api/plan-runs/run-nope/cancel').status_code, 404)


if __name__ == '__main__':
    unittest.main()
