"""实体数据接口回归测试：CRUD、乐观锁 409、级联删除、变更流、v1→v2 升级。"""
from __future__ import annotations

import os
import shutil
import tempfile
import unittest
from unittest import mock

from backend import config, db, history
from backend.app import create_app


class EntityApiBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-ent-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        self.client = create_app().test_client()

    def call(self, method: str, path: str, body=None, expect: int = 200):
        fn = getattr(self.client, method)
        kwargs = {}
        if body is not None:
            kwargs['json'] = body
        resp = fn(path, **kwargs)
        self.assertEqual(resp.status_code, expect, resp.get_data(as_text=True))
        return resp.get_json()

    def make_project(self, name: str = 'P1') -> dict:
        return self.call('post', '/api/projects', {'name': name}, 201)['project']

    def rows(self, sql: str, args=()):
        with db.reading() as conn:
            return [dict(r) for r in conn.execute(sql, args).fetchall()]


class TestProjectAndTreeApi(EntityApiBase):
    def test_bootstrap_and_project_crud(self):
        boot = self.call('get', '/api/bootstrap')
        self.assertEqual(boot['projects'], [])
        self.assertEqual(boot['seq'], 0)

        created = self.call('post', '/api/projects', {'name': '项目甲', 'description': 'd'}, 201)
        pid = created['project']['id']
        self.assertEqual(created['project']['rev'], 1)
        self.assertEqual(created['seq'], 1)

        upd = self.call('patch', f'/api/projects/{pid}', {'name': '项目乙', 'baseRev': 1})
        self.assertEqual(upd['project']['name'], '项目乙')
        self.assertEqual(upd['project']['description'], 'd')
        self.assertEqual(upd['project']['rev'], 2)
        self.assertEqual(upd['seq'], 2)

        conflict = self.call('patch', f'/api/projects/{pid}', {'name': '旧版本', 'baseRev': 1}, 409)
        self.assertTrue(conflict['conflict'])
        self.assertEqual(conflict['entity'], 'project')
        self.assertEqual(conflict['current']['rev'], 2)
        self.assertEqual(conflict['current']['name'], '项目乙')

        bundle = self.call('get', f'/api/projects/{pid}')
        self.assertEqual(bundle['project']['name'], '项目乙')
        self.assertEqual(bundle['project']['requests'], [])
        self.assertEqual(bundle['seq'], 2)

        boot = self.call('get', '/api/bootstrap')
        self.assertEqual(len(boot['projects']), 1)
        self.assertEqual(boot['projects'][0]['counts'], {'dirs': 0, 'requests': 0, 'plans': 0})

    def test_dir_request_crud_and_conflict(self):
        pid = self.make_project()['id']
        d = self.call('post', f'/api/projects/{pid}/dirs', {'name': '目录A'}, 201)['dir']
        self.assertEqual(d['rev'], 1)
        bad = self.call('post', f'/api/projects/{pid}/dirs',
                        {'name': '坏目录', 'parentId': 'nope'}, 400)
        self.assertEqual(bad['code'], 'bad-parent')

        req_doc = {
            'name': '登录', 'method': 'POST', 'url': 'http://x.test/login',
            'headers': [{'enabled': True, 'key': 'A', 'value': '1'}],
            'body': '{"u":1}',
        }
        created = self.call('post', f'/api/projects/{pid}/requests',
                            {'request': req_doc, 'dirId': d['id']}, 201)
        r = created['request']
        self.assertEqual(r['dirId'], d['id'])
        self.assertEqual(r['rev'], 1)
        self.assertEqual(r['headers'], req_doc['headers'])
        rid = r['id']

        upd = self.call('put', f'/api/requests/{rid}', {
            'request': {**req_doc, 'name': '登录2', 'headers': []},
            'baseRev': 1,
        })
        self.assertEqual(upd['request']['rev'], 2)
        self.assertEqual(upd['request']['name'], '登录2')
        self.assertEqual(upd['request']['headers'], [])

        stale = self.call('put', f'/api/requests/{rid}', {
            'request': {**req_doc, 'name': '冲突'}, 'baseRev': 1,
        }, 409)
        self.assertTrue(stale['conflict'])
        self.assertEqual(stale['entity'], 'request')
        self.assertEqual(stale['current']['rev'], 2)
        self.assertEqual(stale['current']['name'], '登录2')

        renamed = self.call('patch', f'/api/dirs/{d["id"]}', {'name': '目录B', 'baseRev': 1})
        self.assertEqual(renamed['dir']['name'], '目录B')
        self.assertEqual(renamed['dir']['rev'], 2)

        self.call('delete', f'/api/requests/{rid}?baseRev=2')
        self.call('get', f'/api/projects/{pid}')
        gone = self.call('put', f'/api/requests/{rid}', {'request': req_doc}, 404)
        self.assertEqual(gone['code'], 'not-found')

        bundle = self.call('get', f'/api/projects/{pid}')
        self.assertEqual(bundle['project']['requests'], [])
        self.assertEqual([x['id'] for x in bundle['project']['dirs']], [d['id']])

    def test_tree_move_and_batch_delete(self):
        pid = self.make_project()['id']
        d1 = self.call('post', f'/api/projects/{pid}/dirs', {'name': 'D1'}, 201)['dir']
        d2 = self.call('post', f'/api/projects/{pid}/dirs', {'name': 'D2'}, 201)['dir']
        r1 = self.call('post', f'/api/projects/{pid}/requests',
                       {'request': {'name': 'R1'}}, 201)['request']
        r2 = self.call('post', f'/api/projects/{pid}/requests',
                       {'request': {'name': 'R2'}}, 201)['request']

        self.call('post', f'/api/projects/{pid}/tree/move', {
            'nodes': [{'kind': 'req', 'id': r1['id']}, {'kind': 'req', 'id': r2['id']}],
            'targetParentId': d1['id'],
        })
        bundle = self.call('get', f'/api/projects/{pid}')['project']
        by_id = {x['id']: x for x in bundle['requests']}
        self.assertEqual(by_id[r1['id']]['dirId'], d1['id'])
        self.assertEqual(by_id[r1['id']]['sort'], 0)
        self.assertEqual(by_id[r2['id']]['sort'], 1)

        # 把 r2 挪到 r1 前面
        self.call('post', f'/api/projects/{pid}/tree/move', {
            'nodes': [{'kind': 'req', 'id': r2['id']}],
            'targetParentId': d1['id'],
            'beforeId': r1['id'],
        })
        bundle = self.call('get', f'/api/projects/{pid}')['project']
        by_id = {x['id']: x for x in bundle['requests']}
        self.assertLess(by_id[r2['id']]['sort'], by_id[r1['id']]['sort'])

        # 目录不能移进自己的子目录
        self.call('patch', f'/api/dirs/{d2["id"]}', {'parentId': d1['id']})
        cyc = self.call('post', f'/api/projects/{pid}/tree/move', {
            'nodes': [{'kind': 'dir', 'id': d1['id']}], 'targetParentId': d2['id'],
        })
        self.assertTrue(cyc['ok'])
        bundle = self.call('get', f'/api/projects/{pid}')['project']
        d1_after = next(x for x in bundle['dirs'] if x['id'] == d1['id'])
        self.assertEqual(d1_after['parentId'], '')

        # d2 上面已被挪成 d1 的子目录；另建一个无关空目录，验证不会被连带清掉
        unrelated = self.call('post', f'/api/projects/{pid}/dirs', {'name': '无关空目录'}, 201)['dir']
        removed = self.call('post', f'/api/projects/{pid}/tree/delete', {'dirIds': [d1['id']]})
        # 只删选中的 d1 子树（含子目录 d2 和 2 个接口）；无关空目录保留
        self.assertEqual(removed['removed'], {'requests': 2, 'dirs': 2})
        bundle = self.call('get', f'/api/projects/{pid}')['project']
        self.assertEqual(bundle['requests'], [])
        self.assertEqual([x['id'] for x in bundle['dirs']], [unrelated['id']])

    def test_import_project_and_replace_content(self):
        payload = {
            'project': {
                'id': 'imp-1', 'name': '导入项目', 'description': 'd',
                'dirs': [{'id': 'd1', 'name': 'D', 'parentId': '', 'sort': 0}],
                'requests': [{'id': 'r1', 'name': 'R', 'method': 'GET', 'url': '/x',
                              'dirId': 'd1', 'sort': 0, 'headers': [{'key': 'a', 'value': '1'}]}],
                'planGroups': [{'id': 'g1', 'name': 'G'}],
                'plans': [{'id': 'plan-1', 'name': '方案', 'groupId': 'g1',
                           'steps': [{'id': 's1', 'name': 'S'}], 'data': {'rows': [1]}}],
                'publicScripts': [{'id': 'ps1', 'name': '脚本', 'script': 'x'}],
            },
            'environments': [{'id': 'env-1', 'projectId': 'imp-1', 'name': 'E',
                              'groups': [], 'users': []}],
        }
        out = self.call('post', '/api/projects/import', payload, 201)
        self.assertEqual(out['project']['id'], 'imp-1')
        self.assertEqual(len(out['project']['requests']), 1)
        self.assertEqual(out['project']['requests'][0]['headers'], [{'key': 'a', 'value': '1'}])
        self.assertEqual(len(out['project']['plans']), 1)
        self.assertEqual(len(out['environments']), 1)

        # 给 plan-1 造一条运行记录：整包替换时保留方案 → 记录不能被级联删掉
        with db.tx() as conn:
            conn.execute(
                'INSERT INTO plan_runs(plan_id, at, project_id, job_id, run_json) VALUES(?, ?, ?, ?, ?)',
                ('plan-1', 1, 'imp-1', 'j1', '{}'),
            )

        # 合并导入：改 r1、加 r2、删掉脚本，plan-1 还在
        project = out['project']
        project['requests'] = [
            {**project['requests'][0], 'name': 'R2', 'dirId': 'd1'},
            {'id': 'r2', 'name': '新增', 'method': 'POST', 'url': '/y', 'dirId': '', 'sort': 1},
        ]
        project['publicScripts'] = []
        project['plans'][0]['steps'] = [{'id': 's1'}, {'id': 's2'}]
        res = self.call('put', '/api/projects/imp-1/content', {
            'project': project,
            'environments': [{'id': 'env-1', 'projectId': 'imp-1', 'name': 'E2', 'groups': [], 'users': []}],
        })
        self.assertEqual(res['project']['name'], '导入项目')
        self.assertEqual({r['id'] for r in res['project']['requests']}, {'r1', 'r2'})
        self.assertEqual(res['project']['requests'][0]['name'], 'R2')
        self.assertEqual(res['project']['publicScripts'], [])
        self.assertEqual(len(res['project']['plans'][0]['steps']), 2)
        self.assertEqual(res['environments'][0]['name'], 'E2')
        self.assertEqual(self.rows('SELECT COUNT(*) AS n FROM plan_runs')[0]['n'], 1,
                         '保留的方案，运行记录不能被级联删掉')
        self.call('put', '/api/projects/imp-1/content', {'project': {}}, 400)
        self.call('put', '/api/projects/nope/content', {'project': {'name': 'x'}}, 404)

    def test_duplicate_project_remaps_ids(self):
        pid = self.make_project('原项目')['id']
        d = self.call('post', f'/api/projects/{pid}/dirs', {'name': 'D'}, 201)['dir']
        r = self.call('post', f'/api/projects/{pid}/requests',
                      {'request': {'name': 'R'}, 'dirId': d['id']}, 201)['request']
        env = self.call('post', f'/api/projects/{pid}/environments',
                        {'name': 'E', 'users': [{'id': 'u1', 'name': '张三'}]}, 201)['environment']
        plan = self.call('post', f'/api/projects/{pid}/plans', {
            'name': '方案', 'envId': env['id'], 'userId': 'u1',
            'steps': [{'id': 's1', 'sourceId': r['id']}],
        }, 201)['plan']

        dup = self.call('post', f'/api/projects/{pid}/duplicate', {}, 201)['project']
        self.assertNotEqual(dup['id'], pid)
        self.assertEqual(dup['name'], '原项目 copy')
        self.assertNotEqual(dup['requests'][0]['id'], r['id'])
        self.assertEqual(dup['requests'][0]['dirId'], dup['dirs'][0]['id'])
        self.assertEqual(len(dup['plans']), 1)
        self.assertNotEqual(dup['plans'][0]['id'], plan['id'])
        self.assertNotEqual(dup['plans'][0]['steps'][0]['id'], 's1')
        self.assertEqual(dup['plans'][0]['steps'][0]['sourceId'], dup['requests'][0]['id'])
        envs = self.call('get', f'/api/projects/{dup["id"]}/environments')['environments']
        self.assertEqual(len(envs), 1)
        self.assertNotEqual(envs[0]['id'], env['id'])
        self.assertNotEqual(envs[0]['users'][0]['id'], 'u1')
        self.assertEqual(dup['plans'][0]['envId'], envs[0]['id'])
        self.assertEqual(dup['plans'][0]['userId'], envs[0]['users'][0]['id'])


class TestPlansEnvsScriptsApi(EntityApiBase):
    def test_plan_crud_and_data(self):
        pid = self.make_project()['id']
        g = self.call('post', f'/api/projects/{pid}/plan-groups', {'name': '分组'}, 201)['planGroup']
        created = self.call('post', f'/api/projects/{pid}/plans', {
            'name': '方案甲', 'groupId': g['id'],
            'steps': [{'id': 's1', 'name': '步骤1', 'sourceId': 'r1'}],
            'data': {'rows': [{'a': 1}]},
        }, 201)
        plan = created['plan']
        self.assertEqual(plan['rev'], 1)
        self.assertEqual(plan['onError'], 'continue')
        self.assertEqual(plan['data'], {'rows': [{'a': 1}]})
        self.assertEqual([s['id'] for s in plan['steps']], ['s1'])
        plan_id = plan['id']

        meta = self.call('patch', f'/api/plans/{plan_id}', {'name': '方案乙', 'groupId': ''})
        self.assertEqual(meta['plan']['name'], '方案乙')
        self.assertEqual(meta['plan']['groupId'], '')
        self.assertEqual(meta['plan']['rev'], 2)
        self.assertEqual(meta['plan']['steps'][0]['name'], '步骤1', '改元信息不能丢步骤')

        data = self.call('patch', f'/api/plans/{plan_id}/data', {
            'data': {'rows': [{'a': 2}]}, 'dataLimit': 50,
        })
        # 测试数据落盘不推升正文 rev（仍是 meta 更新后的 2）
        self.assertEqual(data['rev'], 2)
        bundle = self.call('get', f'/api/projects/{pid}')['project']
        p = next(x for x in bundle['plans'] if x['id'] == plan_id)
        self.assertEqual(p['data'], {'rows': [{'a': 2}]})
        self.assertEqual(p['dataLimit'], 50)

        # 缺 steps 的部分更新不清空步骤；正文 rev 仍按当前版本递增
        partial = self.call('put', f'/api/plans/{plan_id}', {
            'plan': {'name': '方案乙保留步骤'},
            'baseRev': 2,
        })
        self.assertEqual(partial['plan']['rev'], 3)
        self.assertEqual(len(partial['plan']['steps']), 1)

        saved = self.call('put', f'/api/plans/{plan_id}', {
            'plan': {'name': '方案丙', 'steps': [{'id': 's1'}, {'id': 's2'}], 'vars': []},
            'baseRev': 3,
        })
        self.assertEqual(saved['plan']['rev'], 4)
        self.assertEqual(len(saved['plan']['steps']), 2)
        stale = self.call('put', f'/api/plans/{plan_id}', {
            'plan': {'name': 'x', 'steps': []}, 'baseRev': 3,
        }, 409)
        self.assertEqual(stale['entity'], 'plan')
        bad_rev = self.call('put', f'/api/plans/{plan_id}', {
            'plan': {'name': 'y'}, 'baseRev': '4',
        }, 400)
        self.assertEqual(bad_rev['code'], 'bad-base-rev')

        removed = self.call('delete', f'/api/plans/{plan_id}?baseRev=4')
        self.assertEqual(removed['removed'], {'planRuns': 0, 'planSteps': 2})

        # 删除方案目录：组内方案变未分组
        p2 = self.call('post', f'/api/projects/{pid}/plans',
                       {'name': '方案丁', 'groupId': g['id']}, 201)['plan']
        res = self.call('delete', f'/api/plan-groups/{g["id"]}')
        self.assertEqual(res['ungrouped'], 1)
        bundle = self.call('get', f'/api/projects/{pid}')['project']
        self.assertEqual(bundle['planGroups'], [])
        self.assertEqual(next(x for x in bundle['plans'] if x['id'] == p2['id'])['groupId'], '')

    def test_environments_prefs_and_scripts(self):
        pid = self.make_project()['id']
        env = self.call('post', f'/api/projects/{pid}/environments', {'name': '测试环境'}, 201)['environment']
        self.assertEqual(env['projectId'], pid)
        self.assertEqual(env['rev'], 1)
        self.assertEqual(env['groups'][0]['vars'][0]['key'], 'baseUrl')

        saved = self.call('put', f'/api/environments/{env["id"]}', {
            'env': {**env, 'name': '测试环境2',
                    'groups': [{'id': 'g1', 'name': 'G', 'vars': [{'key': 'k', 'value': 'v'}]}]},
            'baseRev': 1,
        })
        self.assertEqual(saved['environment']['rev'], 2)
        self.assertEqual(saved['environment']['name'], '测试环境2')

        prefs = self.call('put', '/api/prefs', {'activeEnvId': env['id'], 'settings': {'theme': 'dark'}})
        self.assertEqual(prefs['activeEnvId'], env['id'])
        self.assertEqual(prefs['settings'], {'theme': 'dark'})
        boot = self.call('get', '/api/bootstrap')
        self.assertEqual(boot['activeEnvId'], env['id'])
        self.assertEqual(boot['settings'], {'theme': 'dark'})
        self.call('put', '/api/prefs', {'settings': 'bad'}, 400)

        deleted = self.call('delete', f'/api/environments/{env["id"]}?baseRev=2')
        self.assertEqual(deleted['prefs']['activeEnvId'], '')
        self.assertEqual(self.call('get', '/api/prefs')['activeEnvId'], '')

        script = self.call('post', f'/api/projects/{pid}/scripts',
                           {'name': '公共脚本', 'scope': 'pre', 'script': 'console.log(1)'}, 201)['script']
        self.assertEqual(script['rev'], 1)
        upd = self.call('put', f'/api/scripts/{script["id"]}',
                        {'name': '公共脚本2', 'script': 'console.log(2)', 'baseRev': 1})
        self.assertEqual(upd['script']['rev'], 2)
        self.assertEqual(upd['script']['script'], 'console.log(2)')

        req = self.call('post', f'/api/projects/{pid}/requests', {
            'request': {'name': 'R', 'preScriptId': script['id'], 'postScriptId': script['id'],
                        'scriptDrafts': {script['id']: 'draft'}},
        }, 201)['request']
        res = self.call('delete', f'/api/scripts/{script["id"]}?baseRev=2')
        self.assertEqual(res['affectedRequests'], [req['id']])
        bundle = self.call('get', f'/api/projects/{pid}')['project']
        r = bundle['requests'][0]
        self.assertEqual(r['preScriptId'], '')
        self.assertEqual(r['postScriptId'], '')
        self.assertEqual(r['scriptDrafts'], {})
        self.assertEqual(bundle['publicScripts'], [])


class TestDeleteProjectApi(EntityApiBase):
    def test_delete_project_cascades_everything(self):
        pid = self.make_project()['id']
        d = self.call('post', f'/api/projects/{pid}/dirs', {'name': 'D'}, 201)['dir']
        r = self.call('post', f'/api/projects/{pid}/requests',
                      {'request': {'name': 'R'}, 'dirId': d['id']}, 201)['request']
        env = self.call('post', f'/api/projects/{pid}/environments', {'name': 'E'}, 201)['environment']
        self.call('post', f'/api/projects/{pid}/plans',
                  {'name': '方案', 'steps': [{'id': 's1'}]}, 201)
        plan_id = self.call('get', f'/api/projects/{pid}')['project']['plans'][0]['id']
        self.call('put', '/api/prefs', {'activeEnvId': env['id']})

        history.add({'projectId': pid, 'at': 1000, 'name': 'h'})
        with db.tx() as conn:
            conn.execute(
                'INSERT INTO plan_runs(plan_id, at, project_id, job_id, run_json) VALUES(?, ?, ?, ?, ?)',
                (plan_id, 1, pid, 'j1', '{}'),
            )
            conn.execute(
                'INSERT INTO capture_records(project_id, id, saved_at, updated_at, source_item_id, name, record_json) '
                'VALUES(?, ?, ?, ?, ?, ?, ?)',
                (pid, 'cap1', 1, 1, '', 'c', '{}'),
            )

        # 版本不对 → 409，项目不动
        conflict = self.call('delete', f'/api/projects/{pid}?baseRev=99', expect=409)
        self.assertEqual(conflict['entity'], 'project')
        self.assertEqual(self.call('get', f'/api/projects/{pid}')['project']['id'], pid)

        out = self.call('delete', f'/api/projects/{pid}?baseRev=1')
        self.assertEqual(out['removed'], {
            'requests': 1, 'dirs': 1, 'plans': 1, 'planSteps': 1,
            'planRuns': 1, 'history': 1, 'captureRecords': 1, 'environments': 1,
        })
        for table in ('dirs', 'requests', 'plan_groups', 'plans', 'plan_steps',
                      'public_scripts', 'environments', 'history', 'plan_runs', 'capture_records'):
            rows = self.rows(f'SELECT COUNT(*) AS n FROM {table}')
            self.assertEqual(rows[0]['n'], 0, table)
        self.assertEqual(self.call('get', '/api/prefs')['activeEnvId'], '')
        self.assertEqual(self.call('get', '/api/bootstrap')['projects'], [])
        self.call('get', f'/api/projects/{pid}', expect=404)

        changes = self.call('get', '/api/changes?since=0')['changes']
        last = changes[-1]
        self.assertEqual((last['entity'], last['entityId'], last['op']), ('project', pid, 'delete'))

    def test_changes_feed_filters_and_pages(self):
        p1 = self.make_project('P1')['id']
        p2 = self.make_project('P2')['id']
        self.call('post', f'/api/projects/{p1}/requests', {'request': {'name': 'R1'}}, 201)
        self.call('post', f'/api/projects/{p2}/requests', {'request': {'name': 'R2'}}, 201)

        all_changes = self.call('get', '/api/changes?since=0')
        self.assertEqual(len(all_changes['changes']), 4)
        self.assertEqual(all_changes['latestSeq'], 4)
        self.assertFalse(all_changes['hasMore'])
        self.assertEqual([c['entity'] for c in all_changes['changes']],
                         ['project', 'project', 'request', 'request'])
        self.assertEqual(all_changes['changes'][2]['projectId'], p1)

        p1_changes = self.call('get', f'/api/changes?since=0&projectId={p1}')
        self.assertEqual(len(p1_changes['changes']), 2)
        self.assertTrue(all(c['projectId'] == p1 for c in p1_changes['changes']))

        page = self.call('get', '/api/changes?since=0&limit=2')
        self.assertEqual(len(page['changes']), 2)
        self.assertTrue(page['hasMore'])

        tail = self.call('get', '/api/changes?since=4')
        self.assertEqual(tail['changes'], [])
        self.assertEqual(tail['latestSeq'], 4)
        self.call('get', '/api/changes?since=abc', expect=400)


class TestV1Upgrade(EntityApiBase):
    def _make_v1_db(self, state: dict, revision: int = 7) -> str:
        path = config.db_file()
        for suffix in ('', '-wal', '-shm'):
            try:
                os.remove(path + suffix)
            except OSError:
                pass
        db.reset_ready_cache()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        conn = db.raw_connect(path)
        try:
            for stmt in db.LEGACY_V1_DDL.split(';'):
                if stmt.strip():
                    conn.execute(stmt)
            conn.execute('PRAGMA user_version = 1')
            conn.execute('INSERT INTO meta(key, value) VALUES(?, ?)', ('revision', str(revision)))
            conn.execute(
                'INSERT INTO state(key, value, rev, updated_at) VALUES(?, ?, ?, ?)',
                ('projects', db.dumps(state.get('projects', [])), revision, 0),
            )
            for key in ('environments', 'activeEnvId', 'activeUserId', 'settings'):
                if key in state:
                    conn.execute(
                        'INSERT INTO state(key, value, rev, updated_at) VALUES(?, ?, ?, ?)',
                        (key, db.dumps(state[key]), revision, 0),
                    )
            for key, value in state.items():
                if key in ('projects', 'environments', 'activeEnvId', 'activeUserId', 'settings'):
                    continue
                if key.startswith('_'):
                    continue
                conn.execute(
                    'INSERT INTO state(key, value, rev, updated_at) VALUES(?, ?, ?, ?)',
                    (key, db.dumps(value), revision, 0),
                )
            for entry in state.get('_history', []):
                conn.execute(
                    'INSERT INTO history(id, project_id, at, request_id, name, method, url, entry_json) '
                    'VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
                    (entry['id'], entry['projectId'], entry['at'], '', entry.get('name', ''),
                     'GET', '', db.dumps(entry)),
                )
            for run in state.get('_planRuns', []):
                conn.execute(
                    'INSERT INTO plan_runs(plan_id, at, project_id, job_id, run_json) VALUES(?, ?, ?, ?, ?)',
                    (run['planId'], run['at'], run['projectId'], '', db.dumps(run)),
                )
            for rec in state.get('_captures', []):
                conn.execute(
                    'INSERT INTO capture_records(project_id, id, saved_at, updated_at, source_item_id, name, record_json) '
                    'VALUES(?, ?, ?, ?, ?, ?, ?)',
                    (rec['projectId'], rec['id'], 1, 1, '', 'c', db.dumps(rec)),
                )
        finally:
            conn.close()
        return path

    def test_v1_database_upgrades_in_place(self):
        state = {
            'projects': [{
                'id': 'p1', 'name': '老项目', 'dirs': [{'id': 'd1', 'name': 'D'}],
                'requests': [{'id': 'r1', 'name': 'R', 'method': 'GET', 'url': 'http://a',
                              'dirId': 'd1', 'headers': [{'key': 'k', 'value': 'v'}]}],
                'planGroups': [{'id': 'g1', 'name': 'G'}],
                'plans': [{'id': 'plan-1', 'name': '方案', 'groupId': 'g1', 'envId': 'env-1',
                           'steps': [{'id': 's1', 'name': 'S'}], 'data': {'rows': [1]}}],
                'publicScripts': [{'id': 'ps1', 'name': '脚本', 'script': 'x'}],
            }],
            'environments': [{'id': 'env-1', 'projectId': 'p1', 'name': 'E',
                              'groups': [], 'users': [{'id': 'u1', 'name': '张三'}]}],
            'activeEnvId': 'env-1', 'activeUserId': 'u1', 'settings': {'theme': 'dark'},
            'unknownKey': {'keep': True},
            '_history': [
                {'id': 'h1', 'projectId': 'p1', 'at': 10, 'name': 'ok'},
                {'id': 'h2', 'projectId': 'p-ghost', 'at': 20, 'name': 'orphan'},
            ],
            '_planRuns': [
                {'planId': 'plan-1', 'at': 1, 'projectId': 'p1'},
                {'planId': 'plan-ghost', 'at': 2, 'projectId': 'p1'},
            ],
            '_captures': [
                {'projectId': 'p1', 'id': 'cap1'},
                {'projectId': 'p-ghost', 'id': 'cap2'},
            ],
        }
        path = self._make_v1_db(state)
        db.reset_ready_cache()
        db.ensure_ready()

        with db.reading() as conn:
            self.assertEqual(int(conn.execute('PRAGMA user_version').fetchone()[0]), 2)
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertNotIn('state', tables)
            self.assertEqual(db.meta_get_int(conn, 'revision'), 7)
            self.assertEqual(db.meta_get_int(conn, 'change_seq'), 7)
            self.assertEqual(db.loads(db.meta_get(conn, 'legacy_extra'), {}), {'unknownKey': {'keep': True}})
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM history').fetchone()[0], 1)
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM plan_runs').fetchone()[0], 1)
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM capture_records').fetchone()[0], 1)
            self.assertEqual(conn.execute('SELECT COUNT(*) FROM changes').fetchone()[0], 0)
        self.assertTrue(os.path.exists(path + '.v1'), '升级前的旧库要留回滚点')

        bundle = self.call('get', '/api/projects/p1')['project']
        self.assertEqual(bundle['name'], '老项目')
        self.assertEqual(bundle['requests'][0]['dirId'], 'd1')
        self.assertEqual(bundle['requests'][0]['headers'], [{'key': 'k', 'value': 'v'}])
        self.assertEqual(bundle['plans'][0]['id'], 'plan-1')
        self.assertEqual(bundle['plans'][0]['steps'][0]['id'], 's1')
        self.assertEqual(bundle['plans'][0]['data'], {'rows': [1]})
        self.assertEqual(bundle['planGroups'][0]['id'], 'g1')
        self.assertEqual(bundle['publicScripts'][0]['id'], 'ps1')

        envs = self.call('get', '/api/projects/p1/environments')['environments']
        self.assertEqual(len(envs), 1)
        self.assertEqual(envs[0]['users'][0]['id'], 'u1')
        prefs = self.call('get', '/api/prefs')
        self.assertEqual(prefs['activeEnvId'], 'env-1')
        self.assertEqual(prefs['activeUserId'], 'u1')
        self.assertEqual(prefs['settings'], {'theme': 'dark'})

        # 新写入的变更号接着旧 revision 往上走，不和旧号撞车
        created = self.call('post', '/api/projects', {'name': '升级后新建'}, 201)
        self.assertEqual(created['seq'], 8)
        changes = self.call('get', '/api/changes?since=7')['changes']
        self.assertEqual(len(changes), 1)
        self.assertEqual(changes[0]['seq'], 8)


if __name__ == '__main__':
    unittest.main()
