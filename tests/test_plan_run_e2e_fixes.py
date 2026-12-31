"""方案运行全流程与异常衔接的回归测试（来自真实端到端走查发现的问题）。

覆盖：
1. /api/plan-runs/active 只传 projectId（不传 planId）曾因列表推导变量名写错报 NameError 500；
2. 缺变量未执行（missing）在 continue / stop、整轮 / 逐行组合下曾被误标成整轮 done（「全部通过」）；
3. 「只重跑失败的」曾按上一轮数组下标套到当前步骤，插/删/停用步骤后跑错步骤还报 done；
   以及重跑目标格子的槽位/数据行边界清理、仍在运行的上一轮不能被重跑；
4. 大数据量确认（>1000 次）与 dataLimit（只跑前 N 行）的先后关系。
"""
from __future__ import annotations

import shutil
import tempfile
import threading
import time
import unittest
from unittest import mock

from backend import config, jobs, proxy
from backend.repo import plans as plans_repo
from helpers_db import seed_state
from backend.app import create_app


def make_resp(payload, status=200):
    body = '{"ok":true}' if status < 400 else '{"error":"down"}'
    return {
        'status': status,
        'statusText': 'OK' if status < 400 else 'ERR',
        'headers': [{'key': 'content-type', 'value': 'application/json'}],
        'body': body,
        'time': 2,
        'size': len(body),
        'request': {
            'url': payload.get('url'),
            'method': payload.get('method', 'GET'),
            'headers': payload.get('headers') or [],
            'body': payload.get('body') or '',
        },
    }


def mk_req(url, **over):
    req = {
        'id': 'r-' + str(abs(hash(url)) % 100000),
        'name': '步骤接口',
        'method': 'GET',
        'url': url,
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


def mk_step(sid, request, enabled=True):
    return {'id': sid, 'sourceId': '', 'enabled': enabled, 'request': request}


class PlanRunFixesTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-plan-fix-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        jobs.reset_manager()
        self.addCleanup(jobs.reset_manager)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.client = create_app().test_client()
        seed_state({'projects': [{'id': 'p1', 'name': '项目一'}, {'id': 'p2', 'name': '项目二'}], 'environments': []})

    def add_plan(self, name, steps, **over):
        payload = {
            'name': name, 'envId': '', 'userId': '', 'onError': 'continue',
            'concurrency': 1, 'intervalMs': 0, 'retry': 0, 'timeoutMs': 0,
            'steps': steps, 'vars': [], 'data': None, 'dataLimit': 0, 'dataScope': 'step',
        }
        payload.update(over)
        return plans_repo.create_plan('p1', payload)['plan']

    def start_run(self, plan_id, mode='full', rerun_of='', expect=201, extra=None):
        body = {'projectId': 'p1', 'planId': plan_id, 'mode': mode, 'rerunOf': rerun_of}
        if extra:
            body.update(extra)
        res = self.client.post('/api/plan-runs', json=body)
        self.assertEqual(res.status_code, expect, res.get_json())
        return res.get_json()

    def wait_job(self, job_id, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            out = self.client.get(f'/api/plan-runs/{job_id}').get_json()
            if out.get('run') and out['run']['status'] != 'running':
                return out['run']
            time.sleep(0.02)
        raise AssertionError(f'job {job_id} did not finish in time')

    def all_cells(self, run):
        out = [s for s in (run.get('shared') or []) if s]
        for row in run.get('rows') or []:
            out.extend(s for s in (row.get('steps') or []) if s)
        return out

    # ------------------------------------------------------------------
    # 1) /active 参数组合
    # ------------------------------------------------------------------

    def test_active_endpoint_project_only_plan_only_and_both(self):
        plan = self.add_plan('探活方案', [mk_step('s1', mk_req('http://up.test/ok'))])
        # 没有任何任务时：带 projectId 不带 planId 也曾 500，必须回 200 + job=None
        res_none = self.client.get('/api/plan-runs/active?projectId=p1')
        self.assertEqual(res_none.status_code, 200)
        self.assertIsNone(res_none.get_json()['job'])

        gate = threading.Event()
        started = threading.Event()

        def slow_forward(payload, **kwargs):
            started.set()
            gate.wait(3)
            return make_resp(payload)

        with mock.patch.object(proxy, 'forward', side_effect=slow_forward):
            out = self.start_run(plan['id'])
            job_id = out['run']['jobId']
            self.assertTrue(started.wait(2))

            for qs in (
                'projectId=p1',
                'planId=' + plan['id'],
                f'projectId=p1&planId={plan["id"]}',
            ):
                r = self.client.get('/api/plan-runs/active?' + qs)
                self.assertEqual(r.status_code, 200, f'{qs} -> {r.get_json()}')
                self.assertEqual(r.get_json()['job']['jobId'], job_id)

            self.assertEqual(self.client.get('/api/plan-runs/active').status_code, 400)
            gate.set()
            fin = self.wait_job(job_id)
        self.assertEqual(fin['status'], 'done')
        # 跑完后只按 projectId 查也不能 500
        after = self.client.get('/api/plan-runs/active?projectId=p1')
        self.assertEqual(after.status_code, 200)

    # ------------------------------------------------------------------
    # 2) 缺变量不能误报「全部通过」
    # ------------------------------------------------------------------

    def test_missing_vars_never_finish_as_done(self):
        for scope_kind in ('shared', 'perRow'):
            for on_error in ('continue', 'stop'):
                with self.subTest(scope=scope_kind, onError=on_error):
                    url = (
                        'http://up.test/{{missingOne}}'
                        if scope_kind == 'shared'
                        else 'http://up.test/{{u}}/{{missingOne}}'
                    )
                    plan = self.add_plan(
                        f'缺变量-{scope_kind}-{on_error}',
                        [mk_step('m1', mk_req(url)), mk_step('m2', mk_req('http://up.test/health'))],
                        onError=on_error,
                        data={'columns': ['u'], 'rows': [['a'], ['b']]},
                    )
                    with mock.patch.object(proxy, 'forward', side_effect=lambda p, **kw: make_resp(p)) as fwd:
                        out = self.start_run(plan['id'])
                        fin = self.wait_job(out['run']['jobId'])
                    self.assertNotEqual(fin['status'], 'done', f'缺变量却标成 done：{fin}')
                    self.assertEqual(fin['status'], 'failed')
                    cells = self.all_cells(fin)
                    self.assertTrue(any(c['status'] == 'missing' for c in cells), cells)
                    if scope_kind == 'perRow' and on_error == 'continue':
                        self.assertEqual([r['status'] for r in fin['rows']], ['missing', 'missing'])
                    # continue 模式健康的那一步会跑，缺变量的请求一次都没发到上游
                    sent_urls = [c.args[0]['url'] for c in fwd.call_args_list]
                    self.assertFalse(any('missingOne' in u for u in sent_urls), sent_urls)
                    if on_error == 'continue':
                        self.assertTrue(any('/health' in u for u in sent_urls), sent_urls)

    # ------------------------------------------------------------------
    # 3) 重跑失败按 stepId 对应 + 参数清理
    # ------------------------------------------------------------------

    def test_rerun_failed_maps_by_step_id_after_insert_and_skip_deleted(self):
        state = {'healed': False, 'seen': []}

        def fake_forward(payload, **kwargs):
            url = payload['url']
            state['seen'].append(url)
            if url.endswith('/recover'):
                return make_resp(payload, 200 if state['healed'] else 503)
            return make_resp(payload, 200)

        s_login = mk_step('s-login', mk_req(
            'http://up.test/login/{{u}}', script="env.set('tk', 'TK-' + env.get('u'));",
            extracts=[{'from': 'body', 'path': 'x', 'to': 'unused'}],
        ))
        # 用 header 引用 tk 形成依赖链（tk 由 s-login 前置脚本产出）
        s_fail = mk_step('s-fail', mk_req(
            'http://up.test/recover',
            headers=[{'enabled': True, 'key': 'X-Tk', 'value': '{{tk}}'}],
        ))
        s_other = mk_step('s-other', mk_req('http://up.test/other/{{u}}'))
        plan = self.add_plan(
            '重跑依赖测试', [s_login, s_fail, s_other],
            data={'columns': ['u'], 'rows': [['r1'], ['r2']]},
            onError='continue',
        )

        with mock.patch.object(proxy, 'forward', side_effect=fake_forward):
            j1 = self.start_run(plan['id'])['run']['jobId']
            r1 = self.wait_job(j1)
            self.assertEqual(r1['status'], 'failed')
            self.assertTrue(all(c['stepId'] != 's-fail' or c['status'] == 'failed'
                                for r in r1['rows'] for c in r['steps'] if c and c['stepId'] == 's-fail'))

            # 在步骤最前面插入一个新步骤 -> 原失败位置下标全部后移 1
            cur = plans_repo.get_plan(plan['id'])
            new_first = mk_step('s-new', mk_req('http://up.test/inserted'))
            plans_repo.save_plan(plan['id'], {
                'plan': {**cur, 'steps': [new_first] + cur['steps']}, 'baseRev': cur['rev'],
            })

            state['healed'] = True
            state['seen'].clear()
            j2 = self.start_run(plan['id'], mode='rerun-failed', rerun_of=j1)['run']['jobId']
            r2 = self.wait_job(j2)

        self.assertEqual(r2['status'], 'done', r2)
        # 必须打到原来的失败接口 /recover 与它的上游 /login；绝不能去跑新插入的 /inserted 或无关步骤
        self.assertEqual(state['seen'].count('http://up.test/recover'), 2, state['seen'])
        self.assertEqual(sorted(u for u in state['seen'] if '/login/' in u), [
            'http://up.test/login/r1', 'http://up.test/login/r2',
        ], state['seen'])
        self.assertFalse(any('inserted' in u or 'other' in u for u in state['seen']), state['seen'])

        # 再把真正的失败目标步骤停掉 -> 可运行步骤里已没有它，应明确报 400 而不是拿别的步骤顶替
        cur2 = plans_repo.get_plan(plan['id'])
        steps_disabled = [
            {**s, 'enabled': False} if s['id'] == 's-fail' else s for s in cur2['steps']
        ]
        plans_repo.save_plan(plan['id'], {'plan': {**cur2, 'steps': steps_disabled}, 'baseRev': cur2['rev']})
        state['healed'] = False
        state['seen'].clear()
        res = self.client.post('/api/plan-runs', json={
            'projectId': 'p1', 'planId': plan['id'], 'mode': 'rerun-failed', 'rerunOf': j1,
        })
        self.assertEqual(res.status_code, 400)
        self.assertIn('删除、停用', res.get_json()['error'])
        time.sleep(0.05)
        self.assertEqual(state['seen'], [], '失败的步骤停用后不该偷跑别的步骤')

    def test_rerun_failed_rejects_running_previous_job(self):
        gate = threading.Event()
        started = threading.Event()

        def slow_forward(payload, **kwargs):
            started.set()
            gate.wait(3)
            return make_resp(payload)

        plan = self.add_plan('运行中重跑拦截', [mk_step('s1', mk_req('http://up.test/a'))])
        with mock.patch.object(proxy, 'forward', side_effect=slow_forward):
            j1 = self.start_run(plan['id'])['run']['jobId']
            self.assertTrue(started.wait(2))
            res = self.client.post('/api/plan-runs', json={
                'projectId': 'p1', 'planId': plan['id'], 'mode': 'rerun-failed', 'rerunOf': j1,
            })
            self.assertEqual(res.status_code, 409)
            self.assertIn('运行中', res.get_json()['error'])
            gate.set()
            self.wait_job(j1)

    def test_sanitize_rerun_marks_slots_and_rows(self):
        schedule = {'shared': [0], 'perRow': [1]}
        marks = {
            '0:0': 'dep', '1:0': 'target',       # 逐行步骤挂在 -1 上 -> 展开到所有数据行
            '-1:1': 'target',                    # 逐行步骤的旧整轮标记 -1:1 -> 展开到所有行
            '5:1': 'target',                     # 超出数据行范围 -> 丢掉
            '-1:0': 'target',                    # 0 是 shared 槽位 -> 归一到 -1:0 并保留 target
        }
        from backend.engine import plan_runner
        got = plan_runner.sanitize_rerun_marks(marks, schedule, row_count=2)
        self.assertEqual(got, {
            '-1:0': 'target', '0:1': 'target', '1:1': 'target',
        })

        got2 = plan_runner.sanitize_rerun_marks({'0:0': 'dep', '0:0_dup': 'dep', 'bad': 'target'}, schedule, 1)
        self.assertEqual(got2, {'-1:0': 'dep'})

    # ------------------------------------------------------------------
    # 4) dataLimit 与大数据量确认
    # ------------------------------------------------------------------

    def test_data_limit_avoids_big_run_confirmation(self):
        rows = [[f'r{i}'] for i in range(1001)]
        plan = self.add_plan(
            '大数据限量', [mk_step('b1', mk_req('http://up.test/echo/{{u}}'))],
            data={'columns': ['u'], 'rows': rows}, retry=0,
        )
        # 不设 dataLimit：超过 1000 次要确认
        self.start_run(plan['id'], expect=409)
        # 设「只跑前 1 行」：预期调用数按 1 行算，不触发拦截
        plans_repo.save_plan_data(plan['id'], {
            'data': {'columns': ['u'], 'rows': rows}, 'dataLimit': 1,
        })
        with mock.patch.object(proxy, 'forward', side_effect=lambda p, **kw: make_resp(p)):
            out = self.start_run(plan['id'], expect=201)
            fin = self.wait_job(out['run']['jobId'])
        self.assertEqual(fin['totals']['rows'], 1)
        self.assertEqual(fin['totals']['steps'], 1)
        self.assertEqual(len(fin['rows']), 1)


    # ------------------------------------------------------------------
    # 5) 步骤循环次数：计数、落盘、重跑只发失败的那几次
    # ------------------------------------------------------------------

    def test_sanitize_rerun_marks_with_loops(self):
        from backend.engine import plan_runner
        schedule = {'shared': [0], 'perRow': [1]}
        loops = [3, 2]
        marks = {
            '-1:0:2': 'target',   # 整轮步骤第 2 次失败：保留三段 key
            '0:1:2': 'dep',       # 按行步骤第 2 次陪跑
            '1:1:1': 'target',    # 第 2 行第 1 次失败
            '0:1:3': 'target',    # 超出循环次数（loops[1]=2）→ 丢掉
            '0:1': 'target',      # 两段 key 落到第 1 次
            '5:1:1': 'target',    # 超出数据行范围 → 丢掉
        }
        got = plan_runner.sanitize_rerun_marks(marks, schedule, 2, loops)
        self.assertEqual(got, {
            '-1:0:2': 'target',
            '0:1:2': 'dep',
            '0:1:1': 'target',
            '1:1:1': 'target',
        })

    def test_loop_count_runs_n_requests_and_persists_loop_field(self):
        step = {**mk_step('w', mk_req('http://up.test/weather')), 'repeat': 10}
        plan = self.add_plan('天气循环', [step], retry=0)
        with mock.patch.object(proxy, 'forward', side_effect=lambda p, **kw: make_resp(p)) as fwd:
            out = self.start_run(plan['id'])
            fin = self.wait_job(out['run']['jobId'])
        self.assertEqual(fwd.call_count, 10, '无数据循环 10 次要真发 10 个请求')
        self.assertEqual(fin['status'], 'done')
        self.assertEqual(fin['loops'], [10])
        self.assertEqual(fin['totals']['steps'], 10)
        self.assertEqual(len(fin['shared']), 10)
        self.assertEqual([c['loop'] for c in fin['shared']], list(range(1, 11)))
        self.assertTrue(all(c['status'] == 'ok' for c in fin['shared']))
        # 整轮步骤不占数据行的格子：行里 10 格全是空位
        self.assertEqual(fin['rows'][0]['steps'], [None] * 10)

        # 落盘后 loop 字段仍在（STEP_KEEP 白名单不能漏）
        listed = self.client.get('/api/plan-runs?projectId=p1').get_json()
        saved = listed['runs'][plan['id']][0]
        self.assertEqual(saved['loops'], [10])
        self.assertEqual([c['loop'] for c in saved['shared']], list(range(1, 11)))

    def test_loop_count_rerun_resends_only_failed_loops(self):
        step = {**mk_step('w', mk_req('http://up.test/weather')), 'repeat': 5}
        plan = self.add_plan('天气重跑', [step], retry=0)
        calls = {'n': 0}

        def first_forward(payload, **kwargs):
            calls['n'] += 1
            # 第 3 次（循环 3）返回 500，其余成功
            return make_resp(payload, 500 if calls['n'] == 3 else 200)

        with mock.patch.object(proxy, 'forward', side_effect=first_forward):
            out = self.start_run(plan['id'])
            fin = self.wait_job(out['run']['jobId'])
        self.assertEqual(calls['n'], 5)
        self.assertEqual(fin['status'], 'failed')
        self.assertEqual([c['status'] for c in fin['shared']],
                         ['ok', 'ok', 'failed', 'ok', 'ok'])
        self.assertEqual(fin['shared'][2]['loop'], 3)

        with mock.patch.object(proxy, 'forward', side_effect=lambda p, **kw: make_resp(p)) as fwd:
            out2 = self.start_run(plan['id'], mode='rerun-failed', rerun_of=out['run']['jobId'])
            fin2 = self.wait_job(out2['run']['jobId'])
        self.assertEqual(fwd.call_count, 1, '10 次里只挂了第 3 次：重跑只发 1 次')
        self.assertEqual(fin2['status'], 'done')
        self.assertEqual(fin2['only'], {'targets': 1, 'deps': 0})
        self.assertEqual(fin2['shared'][2]['status'], 'ok')
        self.assertEqual(fin2['shared'][2]['rerun'], 'target')
        for i in (0, 1, 3, 4):
            self.assertIsNone(fin2['shared'][i])

    def test_loop_count_counts_toward_big_run_confirmation(self):
        steps = [
            {**mk_step('a', mk_req('http://up.test/a')), 'repeat': 600},
            {**mk_step('b', mk_req('http://up.test/b')), 'repeat': 600},
        ]
        plan = self.add_plan('循环超限', steps, retry=0)
        out = self.start_run(plan['id'], expect=409)
        self.assertEqual(out['code'], 'too-many-requests')
        self.assertEqual(out['totalCalls'], 1200, '各步骤循环次数要计入总请求数')


if __name__ == '__main__':
    unittest.main()
