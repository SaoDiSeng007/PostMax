"""单请求执行链（backend/engine/executor.py）：前置脚本 → 转发 → 断言 → 提取 → 后置脚本。

之前这条主流程只在接口级测试（test_engine_api）里间接跑过，脚本失败、断言失败、
提取失败、代理报错时怎么收尾没有单独钉住。这里用假 upstream + 真沙箱补上。
"""
from __future__ import annotations

import unittest
from unittest import mock

from backend import proxy
from backend.engine import executor, scripts

HINT = '（前置脚本拿不到响应；要用响应里的值得写到「后置脚本」）'


def make_request(**over):
    req = {
        'method': 'POST',
        'url': 'http://up.test/users/{{uid}}',
        'params': [],
        'pathParams': [],
        'headers': [{'enabled': True, 'key': 'X-Sig', 'value': '{{sig}}'}],
        'bodyType': 'json',
        'body': '{"user":"{{user}}"}',
        'bodyForm': [],
        'assertions': [{'target': 'status', 'op': 'eq', 'expect': '200'}],
        'extracts': [
            {'from': 'status', 'to': 'code'},
            {'from': 'json', 'path': 'data.token', 'to': 'token'},
        ],
        'script': '',
        'afterScript': '',
        'preScriptId': '',
        'postScriptId': '',
        'scriptDrafts': {},
    }
    req.update(over)
    return req


def fake_response(body='{"data":{"token":"T1"}}', status=200):
    return {
        'status': status,
        'statusText': 'OK',
        'headers': [{'key': 'content-type', 'value': 'application/json'}],
        'body': body,
        'time': 5,
        'size': len(body),
    }


class FakeUpstream:
    """记录收到的 payload 与透传参数；可配置成抛错。"""

    def __init__(self, result=None, error=None):
        self.result = result if result is not None else fake_response()
        self.error = error
        self.calls = []

    def __call__(self, payload, **kwargs):
        self.calls.append({'payload': payload, 'kwargs': kwargs})
        if self.error is not None:
            raise self.error
        return self.result


# ---------------------------------------------------------------------------
# 错误提示
# ---------------------------------------------------------------------------


class PreErrorHintTest(unittest.TestCase):
    def test_error_mentioning_response_gets_hint(self):
        out = executor.pre_error_hint('ReferenceError: response is not defined')
        self.assertTrue(out.endswith(HINT))

    def test_hint_is_case_insensitive(self):
        self.assertTrue(executor.pre_error_hint('RESPONSE.json is not a function').endswith(HINT))

    def test_already_explained_error_is_left_alone(self):
        text = '前置脚本拿不到响应：response 只有「后置脚本」里才有，把这段挪到后置脚本'
        self.assertEqual(executor.pre_error_hint(text), text)

    def test_plain_error_and_empty_are_unchanged(self):
        self.assertEqual(executor.pre_error_hint('boom'), 'boom')
        self.assertEqual(executor.pre_error_hint(None), '')
        self.assertEqual(executor.pre_error_hint(''), '')


# ---------------------------------------------------------------------------
# 请求组装
# ---------------------------------------------------------------------------


class BuildPayloadTest(unittest.TestCase):
    def test_interpolates_url_headers_body_and_adds_content_type(self):
        req = make_request()
        payload = executor.build_payload(
            req,
            {'uid': '7', 'sig': 'S-1', 'user': 'alice'},
            {},
        )
        self.assertEqual(payload['url'], 'http://up.test/users/7')
        self.assertEqual(payload['headers'], [
            {'key': 'X-Sig', 'value': 'S-1'},
            {'key': 'Content-Type', 'value': 'application/json'},
        ])
        self.assertEqual(payload['body'], '{"user":"alice"}')
        self.assertEqual(payload['method'], 'POST')

    def test_defaults_for_timeout_and_switches(self):
        payload = executor.build_payload(make_request(), {}, None)
        self.assertEqual(payload['timeout'], executor.DEFAULT_TIMEOUT_MS)
        self.assertEqual(payload['timeout'], 30000)
        self.assertIs(payload['verifyTls'], True)
        self.assertIs(payload['followRedirects'], True)

    def test_timeout_accepts_numeric_string_and_falls_back_when_not_positive(self):
        self.assertEqual(executor.build_payload(make_request(), {}, {'timeout': '2500'})['timeout'], 2500.0)
        self.assertEqual(executor.build_payload(make_request(), {}, {'timeout': 0})['timeout'], 30000)
        self.assertEqual(executor.build_payload(make_request(), {}, {'timeout': -5})['timeout'], 30000)
        self.assertEqual(executor.build_payload(make_request(), {}, {'timeout': 'abc'})['timeout'], 30000)

    def test_switches_are_strict_booleans(self):
        off = {'skipTlsVerify': True, 'followRedirects': False}
        payload = executor.build_payload(make_request(), {}, off)
        self.assertIs(payload['verifyTls'], False)
        self.assertIs(payload['followRedirects'], False)

        # 1 / 0 不算 true / false：只有明确的布尔值才关掉
        loose = executor.build_payload(make_request(), {}, {'skipTlsVerify': 1, 'followRedirects': 0})
        self.assertIs(loose['verifyTls'], True)
        self.assertIs(loose['followRedirects'], True)

    def test_existing_content_type_is_not_duplicated(self):
        req = make_request(headers=[
            {'enabled': True, 'key': 'content-type', 'value': 'application/vnd.test+json'},
            {'enabled': False, 'key': 'X-Off', 'value': 'no'},
        ])
        payload = executor.build_payload(req, {}, {})
        self.assertEqual(payload['headers'], [{'key': 'content-type', 'value': 'application/vnd.test+json'}])

    def test_no_body_means_no_auto_content_type(self):
        req = make_request(method='GET', bodyType='json', body='', headers=[])
        payload = executor.build_payload(req, {}, {})
        self.assertEqual(payload['headers'], [])
        self.assertEqual(payload['body'], '')

    def test_form_body_gets_form_content_type(self):
        req = make_request(
            bodyType='form',
            body='',
            bodyForm=[
                {'enabled': True, 'key': 'a b', 'value': 'x&y'},
                {'enabled': False, 'key': 'off', 'value': '1'},
            ],
            headers=[],
        )
        payload = executor.build_payload(req, {}, {})
        self.assertEqual(payload['body'], 'a%20b=x%26y')
        self.assertEqual(payload['headers'], [
            {'key': 'Content-Type', 'value': 'application/x-www-form-urlencoded'},
        ])


# ---------------------------------------------------------------------------
# 执行链（真沙箱）
# ---------------------------------------------------------------------------


class ExecuteRequestTest(unittest.TestCase):
    def test_full_pipeline_pre_send_assert_extract_post(self):
        req = make_request()
        upstream = FakeUpstream()
        table = {'uid': '7', 'user': 'alice'}

        out = executor.execute_request(
            req,
            scripts={
                'pre': "env.set('sig', 'S-' + env.get('user')); env.set('uid', '9')",
                'post': "env.set('who', String(env.get('token')) + '/' + response.status)",
            },
            vars_table=table,
            settings={'timeout': 5000},
            upstream=upstream,
        )

        # 前置写入的变量进了本次请求，但没写回调用方的表
        payload = upstream.calls[0]['payload']
        self.assertEqual(payload['url'], 'http://up.test/users/9')
        self.assertEqual(payload['headers'][0], {'key': 'X-Sig', 'value': 'S-alice'})
        self.assertEqual(payload['body'], '{"user":"alice"}')
        self.assertEqual(payload['timeout'], 5000.0)
        self.assertEqual(table, {'uid': '7', 'user': 'alice'})

        self.assertIs(out['ok'], True)
        self.assertEqual(out['error'], '')
        self.assertEqual(out['phase'], '')
        self.assertEqual(out['response'], upstream.result)

        self.assertIs(out['pre']['ok'], True)
        self.assertEqual(out['pre']['changes'], {'sig': 'S-alice', 'uid': '9'})

        self.assertEqual(len(out['assertions']), 1)
        self.assertIs(out['assertions'][0]['ok'], True)

        # 提取写回变量表，后置脚本拿得到
        self.assertEqual(
            [(e['key'], e['ok'], e['value']) for e in out['extracts']],
            [('code', True, '200'), ('token', True, 'T1')],
        )
        self.assertEqual(out['post']['changes'], {'who': 'T1/200'})
        self.assertIs(out['post']['ok'], True)

    def test_no_scripts_still_runs_assertions_and_extracts(self):
        upstream = FakeUpstream()
        out = executor.execute_request(make_request(), {}, {'uid': '1'}, upstream=upstream)
        self.assertIsNone(out['pre'])
        self.assertIsNone(out['post'])
        self.assertIs(out['ok'], True)
        self.assertEqual(len(out['assertions']), 1)
        self.assertEqual(len(out['extracts']), 2)
        self.assertEqual(len(upstream.calls), 1)

    def test_assertion_failure_is_reported_but_does_not_abort_pipeline(self):
        req = make_request(assertions=[{'target': 'status', 'op': 'eq', 'expect': '404'}])
        out = executor.execute_request(
            req,
            {'post': "env.set('after', 'ran')"},
            {'uid': '1'},
            upstream=FakeUpstream(),
        )
        self.assertIs(out['assertions'][0]['ok'], False)
        # 断言不过由步骤判定（step_verdict）负责，执行器本身仍算这一轮跑完
        self.assertIs(out['ok'], True)
        self.assertEqual(out['post']['changes'], {'after': 'ran'})
        self.assertEqual(len(out['extracts']), 2)

    def test_extract_result_is_available_to_post_interpolation(self):
        out = executor.execute_request(
            make_request(),
            {'post': "env.set('t2', '{{token}}')"},
            {'uid': '1'},
            upstream=FakeUpstream(),
        )
        self.assertEqual(out['post']['changes'], {'t2': 'T1'})

    def test_failed_extract_does_not_overwrite_existing_var(self):
        req = make_request(extracts=[
            {'from': 'json', 'path': 'data.missing', 'to': 'token'},
        ])
        out = executor.execute_request(
            req,
            {'post': "env.set('seen', String(env.get('token')))"},
            {'uid': '1', 'token': 'OLD'},
            upstream=FakeUpstream(),
        )
        self.assertIs(out['extracts'][0]['ok'], False)
        self.assertEqual(out['extracts'][0]['value'], '')
        self.assertEqual(out['post']['changes'], {'seen': 'OLD'})

    def test_pre_script_missing_var_never_reaches_sandbox_or_upstream(self):
        req = make_request()
        upstream = FakeUpstream()
        with mock.patch.object(scripts, 'run_script') as run:
            out = executor.execute_request(
                req,
                {'pre': 'const a = {{nope}};'},
                {'uid': '1'},
                upstream=upstream,
            )
        run.assert_not_called()
        self.assertEqual(upstream.calls, [])
        self.assertIs(out['ok'], False)
        self.assertEqual(out['phase'], 'pre')
        self.assertTrue(out['error'].startswith('前置脚本执行失败：'))
        self.assertIn('nope', out['error'])
        self.assertEqual(out['pre']['ok'], False)
        self.assertIn('nope', out['pre']['error'])

    def test_pre_script_throw_fails_in_pre_phase(self):
        upstream = FakeUpstream()
        out = executor.execute_request(
            make_request(),
            {'pre': "throw new Error('boom')"},
            {'uid': '1'},
            upstream=upstream,
        )
        self.assertEqual(upstream.calls, [])
        self.assertIs(out['ok'], False)
        self.assertEqual(out['phase'], 'pre')
        self.assertTrue(out['error'].startswith('前置脚本执行失败：'))
        self.assertIn('boom', out['error'])
        self.assertIsNone(out['response'])
        self.assertEqual(out['assertions'], [])
        self.assertEqual(out['extracts'], [])

    def test_pre_script_reading_response_gets_actionable_hint(self):
        out = executor.execute_request(
            make_request(),
            {'pre': 'const d = response.json();'},
            {'uid': '1'},
            upstream=FakeUpstream(),
        )
        self.assertIs(out['ok'], False)
        self.assertEqual(out['phase'], 'pre')
        self.assertTrue(out['error'].endswith(HINT), out['error'])

    def test_pre_script_pm_response_keeps_its_own_explanation(self):
        out = executor.execute_request(
            make_request(),
            {'pre': 'const d = pm.response.json();'},
            {'uid': '1'},
            upstream=FakeUpstream(),
        )
        self.assertIs(out['ok'], False)
        self.assertEqual(out['phase'], 'pre')
        self.assertIn('前置脚本拿不到响应', out['error'])
        self.assertNotIn(HINT, out['error'])

    def test_proxy_error_fails_in_send_phase(self):
        upstream = FakeUpstream(error=proxy.ProxyError('连不上上游'))
        out = executor.execute_request(make_request(), {}, {'uid': '1'}, upstream=upstream)
        self.assertIs(out['ok'], False)
        self.assertEqual(out['phase'], 'send')
        self.assertEqual(out['error'], '连不上上游')
        self.assertIsNone(out['response'])
        self.assertEqual(out['assertions'], [])
        self.assertEqual(out['extracts'], [])
        self.assertEqual(len(upstream.calls), 1)

    def test_run_cancelled_is_not_swallowed(self):
        upstream = FakeUpstream(error=proxy.RunCancelled('plan stopped'))
        with self.assertRaises(proxy.RunCancelled):
            executor.execute_request(make_request(), {}, {'uid': '1'}, upstream=upstream)

    def test_upstream_receives_client_check_and_cancel_event(self):
        upstream = FakeUpstream()
        client_check = object()
        cancel_event = object()
        executor.execute_request(
            make_request(),
            {},
            {'uid': '1'},
            upstream=upstream,
            client_check=client_check,
            cancel_event=cancel_event,
        )
        self.assertIs(upstream.calls[0]['kwargs']['client_check'], client_check)
        self.assertIs(upstream.calls[0]['kwargs']['cancel_event'], cancel_event)

    def test_post_script_failure_keeps_response_and_marks_phase_post(self):
        out = executor.execute_request(
            make_request(),
            {'post': "throw new Error('post boom')"},
            {'uid': '1'},
            upstream=FakeUpstream(),
        )
        self.assertIs(out['ok'], False)
        self.assertEqual(out['phase'], 'post')
        self.assertTrue(out['error'].startswith('后置脚本执行失败：'))
        self.assertIn('post boom', out['error'])
        self.assertIsNotNone(out['response'])
        self.assertEqual(len(out['assertions']), 1)
        self.assertEqual(len(out['extracts']), 2)
        self.assertIs(out['post']['ok'], False)

    def test_post_script_missing_var_fails_in_post_phase(self):
        out = executor.execute_request(
            make_request(),
            {'post': 'env.set("x", {{gone}})'},
            {'uid': '1'},
            upstream=FakeUpstream(),
        )
        self.assertIs(out['ok'], False)
        self.assertEqual(out['phase'], 'post')
        self.assertTrue(out['error'].startswith('后置脚本执行失败：'))
        self.assertIn('gone', out['error'])
        self.assertIsNotNone(out['response'])

    def test_pre_changes_and_removals_are_applied_before_forward(self):
        """用 mock 直接模拟沙箱返回的 changes / removals，核对 _apply_changes。"""
        upstream = FakeUpstream()
        run = {
            'ok': True, 'error': '', 'logs': [], 'droppedLogs': 0,
            'changes': {'sig': 'FROM-MOCK'}, 'removals': ['uid'],
        }
        with mock.patch.object(scripts, 'run_script', return_value=run):
            out = executor.execute_request(
                make_request(),
                {'pre': 'whatever'},
                {'uid': '7', 'user': 'alice'},
                upstream=upstream,
            )
        payload = upstream.calls[0]['payload']
        # uid 被前置移除 → 占位符原样留下；sig 换成 mock 写的值
        self.assertEqual(payload['url'], 'http://up.test/users/{{uid}}')
        self.assertEqual(payload['headers'][0]['value'], 'FROM-MOCK')
        self.assertIs(out['ok'], True)

    def test_post_failure_does_not_apply_partial_changes(self):
        """后置脚本失败 → 报错前的部分写入一律丢弃。

        失败脚本留下的 env.set 是半成品状态：写进共享环境库会污染后续所有请求，
        而界面上只看得见一句「脚本执行失败」。
        """
        def fake_run(code, vars_table=None, response=None, request=None, timeout_ms=None):
            return {
                'ok': False, 'error': 'late error', 'logs': [], 'droppedLogs': 0,
                'changes': {'partial': '1'}, 'removals': [],
            }

        with mock.patch.object(scripts, 'run_script', side_effect=fake_run):
            out = executor.execute_request(
                make_request(),
                {'post': 'whatever'},
                {'uid': '1'},
                upstream=FakeUpstream(),
            )
        self.assertIs(out['ok'], False)
        self.assertEqual(out['phase'], 'post')
        self.assertEqual(out['post']['changes'], {})


# ---------------------------------------------------------------------------
# POST /api/script/run 的实现
# ---------------------------------------------------------------------------


class RunScriptEndpointTest(unittest.TestCase):
    def test_blank_code_returns_empty_result(self):
        empty = scripts._empty_result()
        self.assertEqual(executor.run_script_endpoint('pre', '   '), empty)
        self.assertEqual(executor.run_script_endpoint('post', None), empty)

    def test_missing_var_short_circuits_sandbox(self):
        with mock.patch.object(scripts, 'run_script') as run:
            out = executor.run_script_endpoint('pre', 'let a = {{nope}};', {'x': '1'})
        run.assert_not_called()
        self.assertIs(out['ok'], False)
        self.assertIn('nope', out['error'])
        self.assertEqual(out['logs'], [])
        self.assertEqual(out['changes'], {})
        self.assertEqual(out['removals'], [])

    def test_pre_phase_hides_response_and_interpolates_code(self):
        request = {'method': 'GET', 'url': 'http://x'}
        reply = {'ok': True, 'error': '', 'logs': [], 'droppedLogs': 0, 'changes': {}, 'removals': []}
        with mock.patch.object(scripts, 'run_script', return_value=reply) as run:
            out = executor.run_script_endpoint(
                'pre', 'const n = {{num}};', {'num': '42'}, request=request, response=fake_response(),
                timeout_ms=5000,
            )
        self.assertIs(out, reply)
        run.assert_called_once_with('const n = 42;', {'num': '42'}, None, request, 5000)

    def test_post_phase_passes_response(self):
        response = fake_response()
        reply = {'ok': True, 'error': '', 'logs': [], 'droppedLogs': 0, 'changes': {'s': '200'}, 'removals': []}
        with mock.patch.object(scripts, 'run_script', return_value=reply) as run:
            out = executor.run_script_endpoint('post', 'env.set("s", "200")', {}, response=response)
        self.assertIs(out, reply)
        run.assert_called_once_with('env.set("s", "200")', {}, response, None, None)

    def test_real_sandbox_pre_cannot_read_response(self):
        out = executor.run_script_endpoint(
            'pre', 'const s = response.status;', {}, response=fake_response(),
        )
        self.assertIs(out['ok'], False)
        self.assertIn('response', out['error'].lower())


if __name__ == '__main__':
    unittest.main()
