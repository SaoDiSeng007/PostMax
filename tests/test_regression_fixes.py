"""批次 4/5 与关键一致性修复的后端回归测试：curl 预览、原子导入幂等、公共脚本单事务同步。"""
from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from unittest import mock

from backend import config, db
from backend.app import create_app
from backend.engine import plan_steps as ps
from backend.script_source import script_of


class RegressionBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-fix-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        self.client = create_app().test_client()

    def call(self, method: str, path: str, body=None, expect: int = 200):
        kwargs = {'json': body} if body is not None else {}
        resp = getattr(self.client, method)(path, **kwargs)
        self.assertEqual(resp.status_code, expect, resp.get_data(as_text=True))
        return resp.get_json()


class TestRequestPreview(RegressionBase):
    def test_json_escape_auto_content_type_and_curl_quote(self):
        payload = {
            'request': {
                'method': 'POST',
                'url': 'http://example.test/{{path}}',
                'bodyType': 'json',
                'body': '{"msg": "{{msg}}", "raw": {{num}}}',
                'headers': [{'key': 'X-Note', 'value': "it's ok", 'enabled': True}],
            },
            'vars': {'msg': 'say "hi"\n再见', 'num': 42, 'path': 'a b'},
            'settings': {'timeout': 5000},
        }
        data = self.call('post', '/api/request/preview', payload)
        self.assertEqual(data['method'], 'POST')
        # 引号内变量按 JSON 字符串体转义：解析回来与原始值完全一致
        self.assertEqual(json.loads(data['body']), {'msg': 'say "hi"\n再见', 'raw': 42})
        self.assertTrue(data['url'].startswith('http://example.test/'))
        content_types = [h for h in data['headers'] if h['key'].lower() == 'content-type']
        self.assertEqual(len(content_types), 1, '缺 Content-Type 时按 bodyType 自动补一个')
        self.assertIn('application/json', content_types[0]['value'])
        self.assertTrue(data['curl'].startswith("curl -X POST '"))
        self.assertNotIn('\n', data['curl'], 'curl 必须是单行，不能带续行换行')
        self.assertNotIn('\r', data['curl'], 'curl 必须是单行，不能带回车')
        self.assertIn("'\\''", data['curl'], 'curl 单引号应按 bash 写法转义为 \'\\\'\'')
        self.assertIn('-H', data['curl'])

        # 预览不发请求、不写库：历史表保持为空
        with db.tx() as conn:
            count = conn.execute('SELECT COUNT(*) FROM history').fetchone()[0]
        self.assertEqual(count, 0)

        self.call('post', '/api/request/preview', {'request': 'not-dict'}, 400)
        self.call('post', '/api/request/preview', {'request': {}, 'vars': []}, 400)


class TestAtomicImportAndScripts(RegressionBase):
    def _project_with_refs(self, pid='imp-p'):
        return {
            'id': pid,
            'name': '导入项目',
            'publicScripts': [{'id': 'ps-a', 'name': '公共A', 'scope': 'pre', 'script': 'env.set("a", 1)'}],
            'requests': [{
                'id': 'rq-a', 'name': 'R1', 'method': 'GET', 'url': '/a',
                'preScriptId': 'ps-a', 'scriptDrafts': {'ps-a': 'old draft'},
            }],
            'plans': [{
                'id': 'pl-a', 'name': '方案A',
                'steps': [{'id': 'st-a', 'request': {
                    'id': 'rq-a', 'name': 'R1', 'preScriptId': 'ps-a', 'scriptDrafts': {'ps-a': 'old draft'},
                }}],
            }],
        }

    def test_post_import_and_content_merge_history_idempotent(self):
        project = self._project_with_refs()
        entry = {
            'id': 'h-src-1', 'projectId': 'imp-p', 'at': 1700000000123,
            'requestId': 'rq-a', 'name': 'R1', 'method': 'GET',
            'url': 'http://example.test/a', 'status': 200, 'time': 5,
            'request': {'id': 'rq-a', 'url': 'http://example.test/a', 'method': 'GET'},
        }
        runs = {'pl-a': [{'planId': 'pl-a', 'projectId': 'imp-p', 'at': 1700000000999, 'status': 'done', 'rows': []}]}
        created = self.call('post', '/api/projects/import', {
            'project': project, 'environments': [], 'history': [entry], 'planRuns': runs,
        }, 201)
        self.assertEqual(created['imported'], {'historyAdded': 1, 'runsAdded': 1})

        # 同一个包换一批新 id 再次并入：按 (projectId, at, requestId, url) 内容幂等，不翻倍
        again_entry = {**entry, 'id': 'h-src-2'}
        again = self.call('put', '/api/projects/imp-p/content', {
            'merge': True, 'project': project, 'environments': [],
            'history': [again_entry], 'planRuns': runs,
        })
        self.assertEqual(again['imported'], {'historyAdded': 0, 'runsAdded': 0})
        with db.tx() as conn:
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM history WHERE project_id = ?', ('imp-p',)).fetchone()[0], 1)
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM plan_runs WHERE project_id = ?', ('imp-p',)).fetchone()[0], 1)

    def test_merge_true_stale_base_rev_409(self):
        p = self.call('post', '/api/projects', {'name': 'P1'}, 201)['project']
        self.call('patch', f'/api/projects/{p["id"]}', {'name': 'P2', 'baseRev': p['rev']})
        self.call('put', f'/api/projects/{p["id"]}/content', {
            'merge': True,
            'baseRev': p['rev'],
            'project': {'name': '不应覆盖', 'requests': [{'id': 'rx', 'name': 'X', 'method': 'GET', 'url': '/x'}]},
        }, 409)
        self.assertEqual(self.call('get', f'/api/projects/{p["id"]}')['project']['name'], 'P2')

    def test_sync_drafts_updates_requests_and_plan_steps_in_one_tx(self):
        self.call('post', '/api/projects/import', {'project': self._project_with_refs(), 'environments': []}, 201)
        out = self.call('put', '/api/scripts/ps-a', {
            'script': 'env.set("fromLib", 2)', 'baseRev': 1, 'syncDrafts': True,
        })
        self.assertEqual(out['script']['rev'], 2)
        self.assertEqual(out['requests'][0]['scriptDrafts']['ps-a'], 'env.set("fromLib", 2)')
        self.assertEqual(out['plans'], [{'id': 'pl-a', 'rev': 2}])

        bundle = self.call('get', '/api/projects/imp-p')['project']
        self.assertEqual(bundle['requests'][0]['scriptDrafts']['ps-a'], 'env.set("fromLib", 2)')
        step_req = bundle['plans'][0]['steps'][0]['request']
        self.assertEqual(step_req['scriptDrafts']['ps-a'], 'env.set("fromLib", 2)')

        # 旧 baseRev 冲突：库与草稿都不改
        self.call('put', '/api/scripts/ps-a', {'script': 'bad', 'baseRev': 1, 'syncDrafts': True}, 409)
        bundle2 = self.call('get', '/api/projects/imp-p')['project']
        self.assertEqual(bundle2['requests'][0]['scriptDrafts']['ps-a'], 'env.set("fromLib", 2)')

    def test_public_script_without_draft_uses_library_for_scope_and_schedule(self):
        req = {'preScriptId': 'ps-lib', 'script': 'env.set("wrong", 1)'}
        lib = [{'id': 'ps-lib', 'script': "env.set('libOut', 1); const u = '{{dataCol}}';"}]
        self.assertIn('dataCol', ps.request_var_names(req, False, lib))
        self.assertNotIn('wrong', ps.request_var_names(req, False, lib))
        self.assertEqual(script_of(req, 'pre', lib), lib[0]['script'])

        step = {'id': 's1', 'request': req}
        self.assertTrue(ps.uses_data(step, ['dataCol'], lib))
        self.assertFalse(ps.uses_data(step, ['dataCol']))
        self.assertEqual(ps.run_schedule([step], ['dataCol'], 'step', lib), {'shared': [], 'perRow': [0]})
        self.assertEqual(ps.run_schedule([step], ['dataCol'], 'step'), {'shared': [0], 'perRow': []})


if __name__ == '__main__':
    unittest.main()
