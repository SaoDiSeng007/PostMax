"""变量写回规则（从原前端 setEnvVar / unsetEnvVar / writableEnv 迁到后端）。

规则逐条对齐：
  1. 当前用户认证信息里的同名变量：就地改（落点 scope=user）
  2. 环境级手配分组里的同名变量：共享配置，就地改（scope=group）
  3. 其余跑出来的值写当前用户 runtime：脚本 → g-script，提取 → g-extract，
     同 key 换来源时搬家（只在自己分区里搬）；环境里没有用户就不写
  4. 一个环境都没有时建「默认环境」并选中；删除变量不会凭空建环境
"""
from __future__ import annotations

import copy
import shutil
import tempfile
import unittest
from unittest import mock

from backend import config, jobs, storage, var_store
from backend.repo import envs as envs_repo
from helpers_db import seed_state
from backend.app import create_app

NOW = 1700000000000


def apply(state, ops, project_id='prj-1'):
    envs, env_id, user_id, writes, _changed = var_store.apply_ops(
        state.get('environments', []),
        state.get('activeEnvId', ''),
        state.get('activeUserId', ''),
        project_id,
        ops,
        NOW,
    )
    state['environments'] = envs
    state['activeEnvId'] = env_id
    state['activeUserId'] = user_id
    return writes


def base_state(envs=None, env_id='env-1', user_id='u-1'):
    if envs is None:
        envs = [{
            'id': 'env-1',
            'projectId': 'prj-1',
            'name': '演示',
            'groups': [],
            'users': [{'id': 'u-1', 'name': '演示账号', 'vars': []}],
        }]
    return {'environments': envs, 'activeEnvId': env_id, 'activeUserId': user_id}


def runtime_groups(user):
    return (user.get('runtime') or {}).get('groups') or []


def group_of(user, gid):
    return next((g for g in runtime_groups(user) if g.get('id') == gid), None)


def keys_in(user, gid):
    group = group_of(user, gid)
    return [v['key'] for v in (group or {}).get('vars') or []]


class TestVarStoreRules(unittest.TestCase):
    def test_script_goes_to_user_script_group(self):
        state = base_state()
        writes = apply(state, [('set', 'sig', 'abc', 'script')])
        env = state['environments'][0]
        user = env['users'][0]
        self.assertEqual(keys_in(user, 'g-script'), ['sig'])
        self.assertIsNone(group_of(user, 'g-extract'))
        self.assertEqual(env['groups'], [])
        self.assertEqual(writes[0]['scope'], 'script')
        self.assertEqual(writes[0]['envName'], '演示')
        self.assertEqual(writes[0]['userName'], '演示账号')
        self.assertEqual(writes[0]['value'], 'abc')

    def test_extract_goes_to_extract_group(self):
        state = base_state()
        writes = apply(state, [('set', 'token', '1123', 'extract')])
        user = state['environments'][0]['users'][0]
        self.assertEqual(keys_in(user, 'g-extract'), ['token'])
        self.assertIsNone(group_of(user, 'g-script'))
        self.assertEqual(writes[0]['scope'], 'extract')

    def test_manual_group_same_key_updates_in_place(self):
        env = {
            'id': 'env-1', 'projectId': 'prj-1', 'name': '演示',
            'groups': [{'id': 'g-1', 'name': '业务变量', 'vars': [{'enabled': True, 'key': 'token', 'value': '老值'}]}],
            'users': [{'id': 'u-1', 'name': '演示账号', 'vars': []}],
        }
        state = base_state([env])
        writes = apply(state, [('set', 'token', '1123', 'extract')])
        env = state['environments'][0]
        self.assertEqual(env['groups'][0]['vars'][0]['value'], '1123')
        self.assertIsNone(group_of(env['users'][0], 'g-extract'))
        self.assertEqual(writes[0]['scope'], 'group')
        self.assertEqual(writes[0]['groupName'], '业务变量')
        self.assertNotIn('userName', writes[0])

    def test_user_auth_same_key_has_highest_priority(self):
        env = {
            'id': 'env-1', 'projectId': 'prj-1', 'name': '演示', 'groups': [],
            'users': [{'id': 'u-1', 'name': '演示账号', 'vars': [{'enabled': True, 'key': 'token', 'value': '老'}]}],
        }
        state = base_state([env])
        writes = apply(state, [('set', 'token', '新值', 'extract')])
        env = state['environments'][0]
        user = env['users'][0]
        self.assertEqual(user['vars'][0]['value'], '新值')
        self.assertIsNone(group_of(user, 'g-extract'))
        self.assertEqual(writes[0]['scope'], 'user')
        self.assertEqual(writes[0]['groupName'], '演示账号')
        self.assertTrue(writes[0]['updated'])
        self.assertEqual(len([v for v in user['vars'] if v['key'] == 'token']), 1)

    def test_switching_source_moves_key_within_own_partition(self):
        state = base_state()
        apply(state, [('set', 'token', '旧值', 'script')])
        env = state['environments'][0]
        user = env['users'][0]
        self.assertEqual(keys_in(user, 'g-script'), ['token'])

        writes = apply(state, [('set', 'token', '1123', 'extract')])
        self.assertEqual(keys_in(user, 'g-extract'), ['token'])
        self.assertEqual(keys_in(user, 'g-script'), [])
        self.assertEqual(group_of(user, 'g-extract')['vars'][0]['value'], '1123')
        self.assertTrue(group_of(user, 'g-extract')['vars'][0]['enabled'])
        copies = sum(
            1 for g in runtime_groups(user) for v in g.get('vars') or [] if v['key'] == 'token'
        )
        self.assertEqual(copies, 1)
        self.assertEqual(writes[0]['updated'], False)

        apply(state, [('set', 'token', 'b', 'script')])
        self.assertEqual(keys_in(user, 'g-script'), ['token'])
        self.assertEqual(keys_in(user, 'g-extract'), [])

    def test_dangling_active_env_falls_back_to_first_without_creating(self):
        state = base_state(envs=[{
            'id': 'env-1', 'projectId': 'prj-1', 'name': '演示', 'groups': [],
            'users': [{'id': 'u-1', 'name': 'A', 'vars': []}],
        }], env_id='', user_id='')
        apply(state, [('set', 'x', '1', 'extract')])
        self.assertEqual(len(state['environments']), 1)
        self.assertEqual(state['activeEnvId'], 'env-1')
        self.assertEqual(keys_in(state['environments'][0]['users'][0], 'g-extract'), ['x'])

    def test_no_env_creates_default_env_but_no_runtime_without_users(self):
        state = base_state(envs=[], env_id='', user_id='')
        writes = apply(state, [('set', 'sig', 'abc', 'script'), ('set', 'token', '1123', 'extract')])
        self.assertEqual(writes, [])
        self.assertEqual(len(state['environments']), 1)
        created = state['environments'][0]
        self.assertEqual(created['name'], '默认环境')
        self.assertEqual(state['activeEnvId'], created['id'])
        self.assertEqual(created['users'], [])
        self.assertEqual([v['key'] for v in created['groups'][0]['vars']], ['baseUrl'])

    def test_unset_does_not_create_env(self):
        state = base_state(envs=[], env_id='')
        apply(state, [('unset', 'x')])
        self.assertEqual(state['environments'], [])

    def test_unset_only_removes_current_user_and_skips_legacy_groups(self):
        legacy = {'id': 'g-script', 'name': '脚本变量', 'vars': [{'enabled': True, 'key': 'old', 'value': '共享'}]}
        env = {
            'id': 'env-1', 'projectId': 'prj-1', 'name': '演示', 'groups': [legacy],
            'users': [
                {'id': 'u-a', 'name': '老王', 'vars': []},
                {'id': 'u-b', 'name': '小李', 'vars': []},
            ],
        }
        state = base_state([env], user_id='u-a')
        apply(state, [('set', 'old', 'A', 'script')])
        state['activeUserId'] = 'u-b'
        apply(state, [('set', 'old', 'B', 'script')])
        apply(state, [('unset', 'old')])
        self.assertEqual(keys_in(env['users'][1], 'g-script'), [])
        self.assertEqual(keys_in(env['users'][0], 'g-script'), ['old'])
        self.assertEqual([v['key'] for v in env['groups'][0]['vars']], ['old'])

    def test_two_users_keep_separate_copies(self):
        env = {
            'id': 'env-1', 'projectId': 'prj-1', 'name': '演示', 'groups': [],
            'users': [
                {'id': 'u-a', 'name': '老王', 'vars': []},
                {'id': 'u-b', 'name': '小李', 'vars': []},
            ],
        }
        state = base_state([env], user_id='u-a')
        apply(state, [('set', 'token', 'A', 'script')])
        state['activeUserId'] = 'u-b'
        apply(state, [('set', 'token', 'B', 'script')])
        self.assertEqual(keys_in(env['users'][0], 'g-script'), ['token'])
        self.assertEqual(keys_in(env['users'][1], 'g-script'), ['token'])
        self.assertEqual(group_of(env['users'][0], 'g-script')['vars'][0]['value'], 'A')
        self.assertEqual(group_of(env['users'][1], 'g-script')['vars'][0]['value'], 'B')

    def test_dangling_user_id_is_aligned_before_write(self):
        env = {
            'id': 'env-1', 'projectId': 'prj-1', 'name': '演示', 'groups': [],
            'users': [
                {'id': 'u-a', 'name': '老王', 'vars': []},
                {'id': 'u-b', 'name': '小李', 'vars': []},
            ],
        }
        other = {'id': 'env-2', 'projectId': 'prj-1', 'name': '别处', 'groups': [], 'users': [{'id': 'foreign', 'name': '别处用户', 'vars': []}]}
        state = base_state([env, other], user_id='foreign')
        apply(state, [('set', 'sig', 'x', 'script')])
        self.assertEqual(state['activeUserId'], 'u-a')
        self.assertEqual(keys_in(env['users'][0], 'g-script'), ['sig'])
        self.assertEqual(runtime_groups(other['users'][0]), [])

    def test_no_project_does_nothing(self):
        state = base_state()
        before = copy.deepcopy(state)
        writes = apply(state, [('set', 'sig', 'x', 'script')], project_id='')
        self.assertEqual(writes, [])
        self.assertEqual(state, before)

    def test_reserved_script_group_reports_script_scope_not_group(self):
        state = base_state()
        apply(state, [('set', 'sig', 'a', 'script')])
        writes = apply(state, [('set', 'sig', 'b', 'script')])
        self.assertEqual(writes[0]['scope'], 'script')
        user = state['environments'][0]['users'][0]
        self.assertEqual(keys_in(user, 'g-script'), ['sig'])
        self.assertEqual(group_of(user, 'g-script')['vars'][0]['value'], 'b')

    def test_lazy_runtime_creation_does_not_touch_other_users(self):
        env = {
            'id': 'env-1', 'projectId': 'prj-1', 'name': '演示', 'groups': [],
            'users': [
                {'id': 'u-a', 'name': '老王', 'vars': []},
                {'id': 'u-b', 'name': '小李', 'vars': []},
            ],
        }
        state = base_state([env], user_id='u-a')
        apply(state, [('set', 'sig', 'x', 'script')])
        self.assertEqual(runtime_groups(env['users'][1]), [])
        self.assertIsInstance(env['users'][0]['runtime']['groups'], list)


class ApiTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-vars-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        jobs.reset_manager()
        self.addCleanup(jobs.reset_manager)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.client = create_app().test_client()


class TestExecuteWriteBack(ApiTestBase):
    def seed(self):
        seed_state({
            'projects': [{'id': 'prj-1', 'name': 'P', 'dirs': [], 'requests': [], 'plans': [], 'publicScripts': []}],
            'environments': [{
                'id': 'env-1', 'projectId': 'prj-1', 'name': '演示',
                'groups': [{'id': 'g-base', 'name': '基础配置', 'vars': [{'enabled': True, 'key': 'baseUrl', 'value': ''}]}],
                'users': [{'id': 'u-1', 'name': '演示账号', 'vars': []}],
            }],
            'activeEnvId': 'env-1',
            'activeUserId': 'u-1',
        })

    def fake_reply(self, payload, **kwargs):
        body = '{"data":{"token":"T1"}}'
        return {
            'status': 200, 'statusText': 'OK',
            'headers': [{'key': 'content-type', 'value': 'application/json'}],
            'body': body, 'time': 5, 'size': len(body),
            'request': {'url': payload.get('url'), 'method': payload.get('method')},
        }

    def test_execute_persists_variable_writes_and_returns_patch(self):
        self.seed()
        req = {
            'id': 'r1', 'name': '登录', 'method': 'POST', 'url': 'http://up.test/login',
            'headers': [], 'bodyType': 'json', 'body': '', 'assertions': [], 'extracts': [],
            'script': '', 'afterScript': '',
        }
        seen = []

        def fake_forward(payload, **kwargs):
            seen.append(payload)
            return self.fake_reply(payload)

        with mock.patch('backend.proxy.forward', side_effect=fake_forward):
            res = self.client.post('/api/execute', json={
                'request': req,
                'publicScripts': [],
                'vars': {'user': 'alice'},
                'envId': 'env-1',
                'userId': 'u-1',
                'meta': {'projectId': 'prj-1', 'requestId': 'r1', 'name': '登录'},
            })
        # 没给 scripts 也不引用公共脚本：前置不跑
        self.assertEqual(res.status_code, 200)

        req2 = dict(req, script="env.set('sig', 'SIG-1');")
        with mock.patch('backend.proxy.forward', side_effect=fake_forward):
            res2 = self.client.post('/api/execute', json={
                'request': req2,
                'publicScripts': [],
                'vars': {},
                'envId': 'env-1',
                'userId': 'u-1',
                'meta': {'projectId': 'prj-1', 'requestId': 'r1', 'name': '登录'},
            })
        out = res2.get_json()
        self.assertTrue(out['ok'])
        self.assertEqual(out['writes'][0]['key'], 'sig')
        self.assertEqual(out['writes'][0]['stage'], 'pre')
        self.assertEqual(out['statePatch']['activeEnvId'], 'env-1')
        self.assertIn('environments', out['statePatch'])
        envs = envs_repo.list_environments('prj-1')
        env = envs[0]
        script_vars = next(g for g in env['users'][0]['runtime']['groups'] if g['id'] == 'g-script')
        self.assertEqual(script_vars['vars'][0]['key'], 'sig')
        self.assertEqual(script_vars['vars'][0]['value'], 'SIG-1')
        self.assertEqual(storage.meta()['revision'], out['statePatch']['revision'])

    def test_execute_resolves_public_script_on_backend(self):
        self.seed()
        req = {
            'id': 'r1', 'name': '登录', 'method': 'GET', 'url': 'http://up.test/a',
            'headers': [{'enabled': True, 'key': 'X-Sig', 'value': '{{sig}}'}],
            'bodyType': 'json', 'body': '', 'preScriptId': 'ps-1',
            'scriptDrafts': {}, 'script': '', 'afterScript': '', 'assertions': [], 'extracts': [],
        }
        public_scripts = [{'id': 'ps-1', 'name': '公共', 'script': "env.set('sig', 'FROM-LIB');"}]
        seen = []

        def fake_forward(payload, **kwargs):
            seen.append(payload)
            return self.fake_reply(payload)

        with mock.patch('backend.proxy.forward', side_effect=fake_forward):
            res = self.client.post('/api/execute', json={
                'request': req,
                'publicScripts': public_scripts,
                'vars': {},
                'meta': {'projectId': 'prj-1', 'requestId': 'r1', 'name': '登录'},
            })
        self.assertTrue(res.get_json()['ok'])
        self.assertEqual(seen[0]['headers'][0]['value'], 'FROM-LIB')

    def test_script_run_persists_and_resolves_request_script(self):
        self.seed()
        req = {
            'id': 'r1', 'name': 'r', 'method': 'GET', 'url': 'http://up.test/a',
            'preScriptId': 'ps-1', 'scriptDrafts': {}}
        public_scripts = [{'id': 'ps-1', 'name': '公共', 'script': "env.set('k', 'v');"}]
        res = self.client.post('/api/script/run', json={
            'phase': 'pre',
            'requestSource': req,
            'publicScripts': public_scripts,
            'vars': {},
            'request': {'method': 'GET', 'url': 'http://up.test/a'},
            'projectId': 'prj-1',
            'envId': 'env-1',
            'userId': 'u-1',
        })
        out = res.get_json()
        self.assertIn('ok', out, out)
        self.assertTrue(out['ok'])
        self.assertEqual(out['changes'], {'k': 'v'})
        self.assertEqual(out['writes'][0]['key'], 'k')
        self.assertEqual(out['writes'][0]['stage'], 'pre')
        user = envs_repo.list_environments('prj-1')[0]['users'][0]
        script_vars = next(g for g in user['runtime']['groups'] if g['id'] == 'g-script')
        self.assertEqual(script_vars['vars'][0]['value'], 'v')

    def test_unresolved_reported_by_backend(self):
        self.seed()
        req = {
            'id': 'r1', 'name': 'r', 'method': 'GET', 'url': 'http://up.test/a?x={{missing}}&t={{$timestamp}}',
            'headers': [], 'bodyType': 'json', 'body': '', 'assertions': [], 'extracts': [],
            'script': '', 'afterScript': '',
        }
        with mock.patch('backend.proxy.forward', side_effect=self.fake_reply):
            res = self.client.post('/api/execute', json={
                'request': req, 'publicScripts': [], 'vars': {}, 'meta': {},
            })
        out = res.get_json()
        self.assertEqual([u['name'] for u in out['unresolved']], ['missing'])


if __name__ == '__main__':
    unittest.main()
