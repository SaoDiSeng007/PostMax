"""2026-12-25 第一批修复的回归测试。

覆盖三件事：
1. 脚本失败**不产生副作用**（不写库、不污染同一行后续步骤）；
2. 前后端 URL 组装口径一致（详见 tests/test_contract_url.py，这里测行为）；
3. 「单独运行脚本」与「实际发送」时脚本看到的 request 一致。
"""
from __future__ import annotations

import shutil
import tempfile
import unittest
from unittest import mock

from backend import config, db
from backend.app import create_app
from backend.engine import executor, scripts, vars as engine_vars
from backend.repo import envs as envs_repo


def fake_response(url='http://127.0.0.1:1/x'):
    """一个够用的假响应（发请求的部分 mock 掉，不真连网）。"""
    return {
        'request': {'method': 'GET', 'url': url, 'headers': [], 'body': ''},
        'status': 200, 'statusText': 'OK', 'time': 1, 'size': 0,
        'headers': [], 'body': '',
    }


class BaseDirTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-b1-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)


class TestFailedScriptHasNoSideEffect(BaseDirTest):
    """脚本失败 → 报错前的 env.set 一律不生效。"""

    def test_sandbox_run_returns_no_changes_on_failure(self):
        run = scripts.run_script(
            "env.set('token', 'half-baked'); throw new Error('boom');", {}
        )
        self.assertFalse(run['ok'])
        self.assertEqual(run['changes'], {}, '失败脚本的 env.set 不能留在结果里')
        self.assertEqual(run['removals'], [])

    def test_pick_run_drops_changes_of_failed_run(self):
        run = {'ok': False, 'error': 'boom', 'logs': [], 'droppedLogs': 0,
               'changes': {'token': 'x'}, 'removals': ['old']}
        picked = scripts.pick_run(run)
        self.assertEqual(picked['changes'], {})
        self.assertEqual(picked['removals'], [])
        self.assertFalse(picked['ok'])

    def test_execute_pre_failure_does_not_touch_var_table(self):
        """前置脚本失败：变量表不能被它写脏。"""
        seen = {}

        class FakeUpstream:
            def __call__(self, payload, client_check=None, cancel_event=None):
                seen['payload'] = payload
                raise AssertionError('前置失败时不该发请求')

        out = executor.execute_request(
            {'id': 'r1', 'method': 'GET', 'url': 'http://x/y', 'headers': [], 'body': ''},
            {'pre': "env.set('sig', 'BAD'); throw new Error('boom');"},
            {'uid': '1'},
            upstream=FakeUpstream(),
        )
        self.assertFalse(out['ok'])
        self.assertEqual(out['phase'], 'pre')
        self.assertNotIn('seen', seen)
        self.assertEqual(out['pre']['changes'], {})

    def test_execute_post_failure_does_not_apply_partial_changes(self):
        """后置脚本失败：报错前写下的变量也不生效。"""
        upstream = mock.Mock()
        upstream.return_value = {
            'request': {'method': 'GET', 'url': 'http://x/y', 'headers': [], 'body': ''},
            'status': 200, 'statusText': 'OK', 'time': 1, 'size': 0,
            'headers': [], 'body': '',
        }
        out = executor.execute_request(
            {'id': 'r1', 'method': 'GET', 'url': 'http://x/y', 'headers': [], 'body': ''},
            {'post': "env.set('partial', '1'); throw new Error('boom');"},
            {'uid': '1'},
            upstream=upstream,
        )
        self.assertFalse(out['ok'])
        self.assertEqual(out['phase'], 'post')
        self.assertEqual(out['post']['changes'], {}, '失败脚本的部分写入不能留下')


class TestExecuteApiNoSideEffect(BaseDirTest):
    """端到端：前置脚本失败 → 环境库里不能出现半成品变量。"""

    def setUp(self):
        super().setUp()
        self.client = create_app().test_client()
        self.client.post('/api/projects', json={'id': 'p1', 'name': 'P'})
        self.client.post('/api/projects/p1/environments', json={
            'env': {
                'id': 'e1', 'name': '测试',
                'groups': [{'id': 'g-base', 'name': '基础配置', 'vars': []}],
                'users': [{'id': 'u1', 'name': '账号1', 'vars': []}],
            }
        })

    def _runtime_vars(self):
        envs = envs_repo.list_environments('p1')
        users = envs[0].get('users') or []
        runtime = (users[0].get('runtime') or {}) if users else {}
        out = []
        for group in runtime.get('groups') or []:
            for item in group.get('vars') or []:
                out.append((group.get('id'), item.get('key'), item.get('value')))
        return out

    def test_failed_pre_script_does_not_persist(self):
        res = self.client.post('/api/execute', json={
            'request': {'id': 'r1', 'name': 'x', 'method': 'GET',
                        'url': 'http://127.0.0.1:1/x', 'headers': [], 'body': ''},
            'scripts': {'pre': "env.set('token', 'half-baked'); throw new Error('boom');"},
            'vars': {},
            'settings': {},
            'envId': 'e1',
            'userId': 'u1',
            'meta': {'projectId': 'p1', 'requestId': 'r1', 'name': 'x'},
        })
        out = res.get_json()
        self.assertFalse(out['ok'])
        self.assertEqual(out['phase'], 'pre')
        self.assertEqual(out['writes'], [], '失败脚本不应产生任何写入')
        self.assertEqual(self._runtime_vars(), [], '失败脚本不应把半成品变量写进环境库')

    def test_successful_script_still_persists(self):
        """反例：成功的脚本照常写入（别把功能改坏了）。"""
        with mock.patch('backend.proxy.forward', return_value=fake_response()):
            res = self.client.post('/api/execute', json={
                'request': {'id': 'r1', 'name': 'x', 'method': 'GET',
                            'url': 'http://127.0.0.1:1/x', 'headers': [], 'body': ''},
                'scripts': {'pre': "env.set('token', 'good');"},
                'vars': {},
                'settings': {},
                'envId': 'e1',
                'userId': 'u1',
                'meta': {'projectId': 'p1', 'requestId': 'r1', 'name': 'x'},
            })
        out = res.get_json()
        self.assertTrue(out['ok'], out.get('error'))
        self.assertEqual([v for _, k, v in self._runtime_vars()], ['good'])

    def test_script_run_failure_does_not_persist(self):
        res = self.client.post('/api/script/run', json={
            'phase': 'pre',
            'code': "env.set('token', 'half-baked'); throw new Error('boom');",
            'vars': {},
            'request': {'method': 'GET', 'url': 'http://x/y'},
            'projectId': 'p1',
            'envId': 'e1',
            'userId': 'u1',
        })
        out = res.get_json()
        self.assertFalse(out['ok'])
        self.assertEqual(out['changes'], {})
        self.assertEqual(out['writes'], [])
        self.assertEqual(self._runtime_vars(), [])


class TestScriptRequestInfoSameAsSend(BaseDirTest):
    """「单独运行脚本」与「实际发送」时脚本看到的 request 必须一致。"""

    def test_backend_computes_request_info_from_request_source(self):
        """后端用 requestSource 重算 request，不再采信前端传来的那份。"""
        client = create_app().test_client()
        res = client.post('/api/script/run', json={
            'phase': 'pre',
            'code': "env.set('seen', request.url + '|' + JSON.stringify(request.query));",
            'vars': {'v': 'a&b c'},
            'requestSource': {
                'id': 'r1', 'method': 'GET', 'url': 'https://h/p?q={{v}}', 'headers': [],
            },
            # 前端传的那份是「没编码」的旧口径，后端必须忽略它
            'request': {'method': 'GET', 'url': 'https://h/p?q=a&b c',
                        'host': 'https://h', 'path': '/p', 'query': {'q': 'a', 'b c': ''}},
        })
        out = res.get_json()
        self.assertTrue(out['ok'], out.get('error'))
        self.assertEqual(out['changes']['seen'], 'https://h/p?q=a%26b%20c|{"q":"a&b c"}')

    def test_send_path_uses_same_request_info(self):
        """实际发送时脚本看到的 request 与上面完全一致。"""
        captured = {}

        class FakeUpstream:
            def __call__(self, payload, client_check=None, cancel_event=None):
                captured['payload'] = payload
                return {
                    'request': {'method': 'GET', 'url': payload['url'], 'headers': [], 'body': ''},
                    'status': 200, 'statusText': 'OK', 'time': 1, 'size': 0,
                    'headers': [], 'body': '',
                }

        out = executor.execute_request(
            {'id': 'r1', 'method': 'GET', 'url': 'https://h/p?q={{v}}', 'headers': [], 'body': ''},
            {'pre': "env.set('seen', request.url + '|' + JSON.stringify(request.query));"},
            {'v': 'a&b c'},
            upstream=FakeUpstream(),
        )
        self.assertTrue(out['ok'], out.get('error'))
        self.assertEqual(
            out['pre']['changes']['seen'],
            'https://h/p?q=a%26b%20c|{"q":"a&b c"}',
        )


class TestRequestInfoFragmentNotInQuery(BaseDirTest):
    def test_fragment_is_not_part_of_query(self):
        info = engine_vars.request_info(
            {'method': 'GET', 'url': 'https://h/p?q={{v}}#frag'}, {'v': 'x'}
        )
        self.assertEqual(info['query'], {'q': 'x'})
        self.assertEqual(info['path'], '/p')


if __name__ == '__main__':
    unittest.main()
