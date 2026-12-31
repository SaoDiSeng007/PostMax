"""代码审查问题修复的后端回归测试（O3/O4/O5/O6/O7/O8/O9 与 S1/S2/S4/S5）。"""
from __future__ import annotations

import shutil
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest import mock

from backend import capture, config, db, plan_runs, proxy, storage, var_store
from backend.app import create_app
from backend.engine import assertions as assertions_mod
from backend.engine import plan_runner, scripts
from backend.engine import vars as vars_mod
from helpers_db import seed_state

NOW = 1700000000000


class TempDbCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='postmax-review-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        self.client = create_app().test_client()


class TestO3VarWriteBack(TempDbCase):
    def test_write_back_targets_effective_layer(self):
        envs = [{
            'id': 'env-1',
            'projectId': 'prj-1',
            'name': 'E',
            'groups': [
                {'id': 'g-base', 'name': '基础', 'vars': [{'enabled': True, 'key': 'shared', 'value': 'env-old'}]},
            ],
            'users': [{
                'id': 'u-1', 'name': 'U',
                'vars': [{'enabled': True, 'key': 'ukey', 'value': 'u-old'}],
                'runtime': {
                    'groups': [
                        {'id': 'g-script', 'name': '脚本变量', 'vars': [
                            {'enabled': True, 'key': 'shared', 'value': 'rt-old'},
                            {'enabled': True, 'key': 'ukey', 'value': 'rt-u-old'},
                        ]},
                    ],
                },
            }],
        }]
        # shared 在 env 手配组与 runtime 组同名：应改 runtime（最高优先级），不是改 env 却读 runtime
        new_envs, _, _, writes, _ = var_store.apply_ops(
            envs, 'env-1', 'u-1', 'prj-1', [('set', 'shared', 'rt-new', 'extract')], NOW,
        )
        table = vars_mod.vars_of_state({'environments': new_envs}, 'prj-1', 'env-1', 'u-1')
        self.assertEqual(table['shared'], 'rt-new')
        # env 手配组里的同名变量不被误伤（因为遮蔽它的是 runtime，就地改 runtime）
        self.assertEqual(new_envs[0]['groups'][0]['vars'][0]['value'], 'env-old')
        self.assertTrue(any(w['key'] == 'shared' for w in writes))

        # ukey 在 user.vars 与 g-extract 同名：读优先级 user.vars 高于 runtime？——按 vars_of_state，
        # runtime.groups 在 user.vars 之后覆盖，因此应改 runtime 里的 ukey，改后读取立即生效
        new_envs, _, _, _, _ = var_store.apply_ops(
            new_envs, 'env-1', 'u-1', 'prj-1', [('set', 'ukey', 'rt-u-new', 'script')], NOW,
        )
        table = vars_mod.vars_of_state({'environments': new_envs}, 'prj-1', 'env-1', 'u-1')
        self.assertEqual(table['ukey'], 'rt-u-new')

    def test_write_back_to_env_group_when_no_runtime_shadow(self):
        envs = [{
            'id': 'env-1',
            'projectId': 'prj-1',
            'name': 'E',
            'groups': [
                {'id': 'g-base', 'name': '基础', 'vars': [{'enabled': True, 'key': 'baseUrl', 'value': 'http://a'}]},
            ],
            'users': [{'id': 'u-1', 'name': 'U', 'vars': []}],
        }]
        new_envs, _, _, _, _ = var_store.apply_ops(
            envs, 'env-1', 'u-1', 'prj-1', [('set', 'baseUrl', 'http://b', 'script')], NOW,
        )
        self.assertEqual(new_envs[0]['groups'][0]['vars'][0]['value'], 'http://b')
        table = vars_mod.vars_of_state({'environments': new_envs}, 'prj-1', 'env-1', 'u-1')
        self.assertEqual(table['baseUrl'], 'http://b')


class TestO4ScriptInterpolation(TempDbCase):
    def test_template_injection_escaped(self):
        code = 'globalThis.out = `prefix {{k}} suffix`;'
        interp = vars_mod.interpolate_script(code, {'k': 'x`; globalThis.__pwn = 1; //'})['code']
        res = scripts.run_script('globalThis.__pwn = 0;\n' + interp + '\nenv.set("val", globalThis.out);')
        self.assertTrue(res['ok'], res['error'])
        self.assertEqual(res['changes']['val'], 'prefix x`; globalThis.__pwn = 1; // suffix')
        # __pwn 未被赋值：通过返回值验证
        res2 = scripts.run_script(interp + '\nenv.set("pwn", String(globalThis.__pwn));')
        self.assertTrue(res2['ok'], res2['error'])
        self.assertEqual(res2['changes']['pwn'], 'undefined')

    def test_template_expr_with_double_quoted_string_and_var(self):
        code = 'const o = { "a": "{{a}}" }; env.set("a", o.a);'
        interp = vars_mod.interpolate_script(code, {'a': 'A"B\\C'})['code']
        res = scripts.run_script(interp)
        self.assertTrue(res['ok'], res['error'])
        self.assertEqual(res['changes']['a'], 'A"B\\C')

    def test_nested_template_and_code_position_var(self):
        code = 'const s = `outer ${ `inner {{a}}` } end`; const n = {{b}}; env.set("s", s); env.set("n", n);'
        interp = vars_mod.interpolate_script(code, {'a': '`${1+1}`', 'b': '42'})['code']
        # 验证 token 文本拼接逐字还原源码
        tokens = vars_mod.scan_js(code)
        self.assertEqual(''.join(t['text'] for t in tokens), code)
        res = scripts.run_script(interp)
        self.assertTrue(res['ok'], res['error'])
        self.assertEqual(res['changes']['s'], 'outer inner `${1+1}` end')
        # sandbox 的 env.set 统一转字符串存储
        self.assertEqual(res['changes']['n'], '42')


class TestO5BigIntAndBodyCache(TempDbCase):
    def test_type_name_huge_int(self):
        self.assertEqual(assertions_mod.type_name(10**400), 'integer')
        self.assertEqual(assertions_mod.type_name(10.0), 'integer')
        self.assertEqual(assertions_mod.type_name(True), 'boolean')

    def test_run_assertions_big_int_and_single_parse(self):
        body = '{"big": ' + str(10**400) + ', "v": "ok"}'
        resp = {'status': 200, 'body': body, 'headers': []}
        items = [
            {'target': 'body', 'path': 'v', 'op': 'eq', 'expect': 'ok'},
            {'target': 'body', 'path': 'big', 'op': 'type', 'expect': 'integer'},
            {'target': 'body', 'path': 'big', 'op': 'exists'},
        ]
        real_loads = assertions_mod.json.loads
        calls = []

        def counting_loads(*a, **kw):
            calls.append(1)
            return real_loads(*a, **kw)

        with mock.patch.object(assertions_mod.json, 'loads', side_effect=counting_loads):
            out = assertions_mod.run_assertions(items, resp)
        self.assertTrue(all(x['ok'] for x in out), out)
        self.assertEqual(len(calls), 1, f'3 条 JSON 断言只应解析 1 次，实际 {len(calls)} 次')

    def test_execute_endpoint_keeps_response_with_huge_int(self):
        big_body = '{"n": ' + str(10**400) + '}'
        fake_resp = {
            'status': 200, 'statusText': 'OK',
            'headers': [{'key': 'content-type', 'value': 'application/json'}],
            'body': big_body, 'time': 3, 'size': len(big_body),
            'request': {'url': 'http://up.test/big', 'method': 'GET'},
        }
        req = {
            'id': 'r1', 'name': 'big', 'method': 'GET', 'url': 'http://up.test/big',
            'headers': [], 'params': [], 'pathParams': [], 'bodyType': 'none', 'body': '', 'bodyForm': [],
            'assertions': [{'target': 'body', 'path': 'n', 'op': 'type', 'expect': 'integer'}],
            'extracts': [{'from': 'body', 'path': 'n', 'to': 'bigN'}],
            'script': '', 'afterScript': '',
        }
        with mock.patch.object(proxy, 'forward', return_value=fake_resp):
            res = self.client.post('/api/execute', json={'request': req, 'scripts': {}, 'vars': {}})
        self.assertEqual(res.status_code, 200, res.get_data(as_text=True)[:200])
        out = res.get_json()
        self.assertTrue(out['ok'], out.get('error'))
        self.assertTrue(out['assertions'][0]['ok'], out['assertions'])
        self.assertIsNotNone(out.get('response'))


class TestO6RetryReleasesSlot(unittest.TestCase):
    def test_slot_released_during_backoff_and_paired(self):
        sem = threading.BoundedSemaphore(1)
        held = []
        acquired = []

        class CountingJob:
            cancel_event = threading.Event()
            seq = 0

            def is_cancelled(self):
                return False

            def wait_gate(self):
                return True

            def acquire_slot(self):
                sem.acquire(timeout=2)
                held.append(1)
                acquired.append(1)

            def release_slot(self):
                if held:
                    held.pop()
                sem.release()

            def sleep(self, ms):
                # 退避 sleep 期间：槽位必须已释放，别的请求能抢到全局唯一槽
                acquired_now = sem.acquire(blocking=False)
                self.other_acquired = acquired_now
                if acquired_now:
                    sem.release()
                return True

            def __init__(self):
                self.other_acquired = False

        job = CountingJob()
        ctx = SimpleNamespace(retry_times=2, run_settings={}, public_scripts=[])
        req = {'method': 'GET', 'url': 'http://up.test/a', 'headers': [], 'params': []}
        with mock.patch.object(proxy, 'forward', side_effect=[proxy.ProxyError('conn reset'), {'status': 200}]):
            result, _ = plan_runner._send_step(job, ctx, req, lambda: {}, {'count': 0})
        self.assertEqual(result['status'], 200)
        self.assertTrue(job.other_acquired, '退避 sleep 期间其它任务应能获取全局槽位')
        self.assertEqual(len(acquired), 2)

    def test_no_slot_leak_when_retries_exhausted(self):
        sem = threading.BoundedSemaphore(2)
        count = [0]

        class CountingJob:
            cancel_event = threading.Event()
            seq = 0

            def is_cancelled(self):
                return False

            def wait_gate(self):
                return True

            def acquire_slot(self):
                sem.acquire(timeout=1)
                count[0] += 1

            def release_slot(self):
                count[0] -= 1
                sem.release()

            def sleep(self, ms):
                return True

        job = CountingJob()
        ctx = SimpleNamespace(retry_times=2, run_settings={}, public_scripts=[])
        req = {'method': 'GET', 'url': 'http://up.test/a', 'headers': [], 'params': []}
        with mock.patch.object(proxy, 'forward', side_effect=proxy.ProxyError('down')):
            with self.assertRaises(proxy.ProxyError):
                plan_runner._send_step(job, ctx, req, lambda: {}, {'count': 0})
        self.assertEqual(count[0], 0)
        self.assertTrue(sem.acquire(blocking=False) and sem.acquire(blocking=False))


class TestO7CaptureBodyOffloaded(unittest.TestCase):
    def test_on_cdp_event_does_not_block_and_discards_stale_gen(self):
        cap = capture.CaptureManager()
        gate = threading.Event()
        done = []
        started = threading.Event()

        def slow_action(action, conn):
            started.set()
            gate.wait(timeout=2.0)
            done.append(action)

        cap.running = True
        fake_cdp = SimpleNamespace(close=lambda: None)
        cap.cdp = fake_cdp
        cap._session_gen = 11
        cap._body_pool = ThreadPoolExecutor(max_workers=1)
        pool = cap._body_pool
        self.addCleanup(pool.shutdown, wait=True)

        # 占住唯一的 worker，再放 2 个任务进队列
        with mock.patch.object(cap.state, 'handle_event', return_value=[{'id': 1}]), \
                mock.patch.object(cap, '_run_action', side_effect=slow_action):
            t0 = time.monotonic()
            cap.on_cdp_event('s', 'Network.loadingFinished', {}, cdp=fake_cdp)
            first_elapsed = time.monotonic() - t0
            # 等第一个 worker 阻塞在 slow_action 里
            self.assertTrue(started.wait(timeout=1.0))

            # 先以旧代次把 id=2/3 排入队列（worker 仍被 id=1 占用）
            with mock.patch.object(cap.state, 'handle_event', return_value=[{'id': 2}, {'id': 3}]):
                t1 = time.monotonic()
                cap.on_cdp_event('s', 'Network.loadingFinished', {}, cdp=fake_cdp)
                queued_elapsed = time.monotonic() - t1
            # 再推进会话代次（模拟会话停止/重启）：队列里未执行的任务应被 _run_action_guarded 丢弃
            cap._session_gen = 12
            self.assertLess(first_elapsed, 0.2)
            self.assertLess(queued_elapsed, 0.2)
            gate.set()
            pool.shutdown(wait=True)
        # id=2/3 因代次不符被丢弃；只有 id=1 在改代次前已被 worker 取出执行
        self.assertEqual(done, [{'id': 1}])

    def test_teardown_shuts_down_pool(self):
        cap = capture.CaptureManager()
        with cap.lock:
            cap.running = True
            cap._body_pool = ThreadPoolExecutor(max_workers=1)
        snap = cap._reset_locked()
        pool = snap['body_pool']
        self.assertIsNone(cap._body_pool)
        cap._finish_teardown(snap, close_browser=False)
        self.assertTrue(pool._shutdown)


class TestO8SnapshotWithoutResponses(unittest.TestCase):
    def test_matches_legacy_clone_and_strip(self):
        from backend.jobs import _snapshot_without_responses, _strip_responses

        sentinel = object()  # 不可 JSON 序列化：若先深拷贝 response.body 会直接报错

        def step(i, status, has_resp=True, has_req=True):
            s = {'id': f's{i}', 'status': status, 'httpStatus': 200, 'meta': {'k': [i]}}
            if has_resp:
                s['response'] = {
                    'body': 'x' * 100000 if has_req else sentinel,
                    'status': 200,
                    'request': {'method': 'GET', 'url': f'http://x/{i}', 'headers': [{'k': 'v'}]},
                }
            return s

        run = {
            'jobId': 'j1', 'status': 'running',
            'rows': [{'index': 0, 'steps': [step(1, 'ok'), step(2, 'failed'), step(3, 'pending', False)]}],
            'shared': [step(4, 'failed', True, False), None],
            'setup': {'steps': [step(5, 'ok')]},
            'teardown': None,
        }
        import copy
        legacy = copy.deepcopy({k: v for k, v in run.items() if k != 'rows'})
        # rows 里非 ok 步骤的 request 可复制，body 不参与最终快照
        legacy_rows = []
        for r in run['rows']:
            nr = copy.deepcopy({k: v for k, v in r.items() if k != 'steps'})
            nr['steps'] = []
            for s in r['steps']:
                ns = {k: copy.deepcopy(v) for k, v in s.items() if k != 'response'}
                if s['status'] != 'ok' and isinstance(s.get('response'), dict) and s['response'].get('request') is not None:
                    ns['response'] = copy.deepcopy({'request': s['response']['request']})
                nr['steps'].append(ns)
            legacy_rows.append(nr)
        legacy['rows'] = legacy_rows
        _strip_responses(legacy)
        got = _snapshot_without_responses(run)
        self.assertEqual(got, legacy)
        # 原 run 未被改动
        self.assertIs(run['rows'][0]['steps'][0]['response']['body'] is not None, True)


class TestPlanDataAndRunOwnership(TempDbCase):
    def setUp(self):
        super().setUp()
        seed_state({'projects': [
            {'id': 'p1', 'name': 'P1', 'plans': [{'id': 'pl1', 'name': 'PL1', 'steps': [], 'vars': []}]},
            {'id': 'p2', 'name': 'P2', 'plans': [{'id': 'pl2', 'name': 'PL2', 'steps': [], 'vars': []}]},
        ]})

    def test_plan_data_change_entity_and_get_plan(self):
        r1 = self.client.patch('/api/plans/pl1/data', json={'data': {'columns': [], 'rows': [[1]]}}).get_json()
        r2 = self.client.patch('/api/plans/pl1/data', json={'data': {'columns': [], 'rows': [[1]]}}).get_json()
        self.assertNotEqual(r1['seq'], r2['seq'] - 1)  # 第二次未变化不推进 seq（或 seq 不变）
        self.assertEqual(r1['seq'], r2['seq'])

        with db.reading() as conn:
            entities = [r['entity'] for r in conn.execute(
                'SELECT entity FROM changes WHERE entity_id = ?', ('pl1',)
            ).fetchall()]
        self.assertIn('plan_data', entities)
        self.assertEqual(entities.count('plan_data'), 1)

        got = self.client.get('/api/plans/pl1')
        self.assertEqual(got.status_code, 200)
        self.assertEqual(got.get_json()['plan']['id'], 'pl1')
        self.assertEqual(got.get_json()['plan']['data']['rows'], [[1]])
        missing = self.client.get('/api/plans/nope')
        self.assertEqual(missing.status_code, 404)
        self.assertIn('application/json', missing.content_type)

    def test_record_run_and_import_force_plan_project(self):
        run = {
            'planId': 'pl1', 'jobId': 'job-x', 'at': 1700000000123, 'status': 'ok', 'projectId': 'p2',
            'shared': [], 'rows': [],
        }
        plan_runs.record_run(run)
        with db.reading() as conn:
            row = conn.execute('SELECT project_id, run_json FROM plan_runs WHERE job_id = ?', ('job-x',)).fetchone()
        self.assertEqual(row['project_id'], 'p1')
        self.assertEqual(db.loads(row['run_json'])['projectId'], 'p1')
        self.assertNotIn('pl1', plan_runs.list_runs(project_id='p2'))
        self.assertIn('pl1', plan_runs.list_runs(project_id='p1'))

        plan_runs.merge_import({'pl1': [
            {'planId': 'pl1', 'jobId': 'job-y', 'at': 1700000000999, 'status': 'ok', 'projectId': 'p2'},
        ]})
        with db.reading() as conn:
            row = conn.execute('SELECT project_id, run_json FROM plan_runs WHERE job_id = ?', ('job-y',)).fetchone()
        self.assertEqual(row['project_id'], 'p1')
        self.assertEqual(db.loads(row['run_json'])['projectId'], 'p1')


class TestS1SortAndJsonErrors(TempDbCase):
    def test_non_finite_sort_returns_json_not_html_500(self):
        proj = self.client.post('/api/projects', json={'name': 'P'}).get_json()
        pid = proj['project']['id']
        cases = [float('nan'), float('inf'), float('-inf')]
        for val in cases:
            for path in (f'/api/projects/{pid}/dirs', f'/api/projects/{pid}/requests', f'/api/projects/{pid}/plans'):
                resp = self.client.post(path, json={'name': 'x', 'url': 'http://x.test', 'sort': val})
                self.assertIn('application/json', resp.content_type, f'{path} sort={val} -> {resp.content_type}')
                self.assertNotEqual(resp.status_code, 500, f'{path} sort={val} body={resp.get_data(as_text=True)}')
        # 1e400 字面量在 JSON 解析后是 inf
        raw = self.client.post(
            f'/api/projects/{pid}/dirs', data=b'{"name":"raw","sort":1e400}', content_type='application/json',
        )
        self.assertIn('application/json', raw.content_type)
        self.assertNotEqual(raw.status_code, 500)

    def test_unexpected_exception_on_api_returns_json_500(self):
        with mock.patch('backend.repo.plans.get_plan', side_effect=RuntimeError('boom')):
            resp = self.client.get('/api/plans/whatever')
        self.assertEqual(resp.status_code, 500)
        self.assertIn('application/json', resp.content_type)
        self.assertIn('error', resp.get_json())


class TestS2MetaAndBackupLock(TempDbCase):
    def test_meta_shape_and_non_blocking_backup(self):
        m = storage.meta()
        self.assertIn('revision', m)
        self.assertIn('mtime', m)
        self.assertEqual(m['size'], 0)

        with mock.patch.object(storage, '_backup_if_due_impl', side_effect=lambda: time.sleep(0.3)) as impl:
            t = threading.Thread(target=storage.backup_if_due)
            t.start()
            deadline = time.time() + 1
            while time.time() < deadline and impl.call_count == 0:
                time.sleep(0.01)
            t0 = time.monotonic()
            storage.backup_if_due()  # 锁已被占用：应立即返回，不并发跑第二个备份
            self.assertLess(time.monotonic() - t0, 0.05)
            t.join(timeout=2)
        self.assertEqual(impl.call_count, 1)


class TestS3BatchPlanSteps(TempDbCase):
    def test_plans_with_steps_single_query_and_same_order(self):
        from backend.repo import common

        seed_state({'projects': [{
            'id': 'p1', 'name': 'P1',
            'plans': [
                {'id': f'pl{i}', 'name': f'PL{i}', 'sort': i, 'steps': [
                    {'id': f's{i}a', 'sort': 2, 'name': 'b'},
                    {'id': f's{i}b', 'sort': 1, 'name': 'a'},
                ], 'vars': []}
                for i in range(4)
            ],
        }]})
        with db.reading() as conn:
            rows = conn.execute('SELECT * FROM plans WHERE project_id = ? ORDER BY sort, id', ('p1',)).fetchall()
            expected = [common.plan_from_row(conn, r) for r in rows]

            queries = []

            class CountingConn:
                def execute(self, *a, **kw):
                    queries.append(a[0])
                    return conn.execute(*a, **kw)

            got = common.plans_with_steps(CountingConn(), rows)
        self.assertEqual(len(queries), 1, f'{len(rows)} 个方案只应查 1 次步骤表，实际 {len(queries)} 次')
        self.assertEqual(got, expected)


class TestS4SandboxProtoKey(TempDbCase):
    def test_proto_and_builtin_keys(self):
        res = scripts.run_script(
            "env.set('__proto__', 'v1'); env.set('constructor', 'c1');"
            "env.set('fromAll', String(env.all().__proto__));"
            "env.set('hasToString', env.has('toString'));"
        )
        self.assertTrue(res['ok'], res['error'])
        self.assertEqual(res['changes'].get('__proto__'), 'v1')
        self.assertEqual(res['changes'].get('constructor'), 'c1')
        self.assertEqual(res['changes'].get('fromAll'), 'v1')
        self.assertEqual(res['changes'].get('hasToString'), 'false')
