"""分批次修复收口后的契约与事务回归测试（第 1~3 批核心不变量）。"""
from __future__ import annotations

import os
import shutil
import tempfile
import unittest
from unittest import mock

from backend import config, db, jobs
from backend.app import create_app
from backend.migrate_sqlite import _filter_orphans


class ContractBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-b3-')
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

    def make_project(self, name='P1'):
        return self.call('post', '/api/projects', {'name': name}, 201)['project']


class TestOptimisticLockAndDeleteContract(ContractBase):
    def test_base_rev_must_be_int(self):
        p = self.make_project()
        req = self.call('post', f'/api/projects/{p["id"]}/requests', {'request': {'name': 'A'}}, 201)['request']
        for bad in ('1', True, 1.5, 'abc', {}):
            resp = self.client.put(f'/api/requests/{req["id"]}', json={
                'request': {'name': '覆盖'}, 'baseRev': bad,
            })
            self.assertEqual(resp.status_code, 400, f'{bad!r} 应返回 400')
            self.assertTrue(resp.is_json, '错误必须是 JSON 而不是 HTML 500')
            self.assertEqual(resp.get_json().get('code'), 'bad-base-rev')
        # 字符串 baseRev 在 DELETE body / query 也不能蒙混过关（query 数字串允许转成 int）
        r2 = self.client.delete(f'/api/requests/{req["id"]}', json={'baseRev': 'abc'})
        self.assertEqual(r2.status_code, 400)
        # 正确的 int baseRev 正常通过
        ok = self.call('put', f'/api/requests/{req["id"]}', {'request': {'name': 'B'}, 'baseRev': 1})
        self.assertEqual(ok['request']['rev'], 2)

    def test_delete_tree_does_not_prune_unrelated_dirs(self):
        pid = self.make_project()['id']
        parent = self.call('post', f'/api/projects/{pid}/dirs', {'name': '父'}, 201)['dir']
        child = self.call('post', f'/api/projects/{pid}/dirs', {'name': '子', 'parentId': parent['id']}, 201)['dir']
        sibling_empty = self.call('post', f'/api/projects/{pid}/dirs', {'name': '无关空目录'}, 201)['dir']
        r1 = self.call('post', f'/api/projects/{pid}/requests', {'request': {'name': 'R1'}, 'dirId': child['id']}, 201)['request']

        # 只删请求：父目录、子目录、无关空目录一个都不许连带删
        out = self.call('post', f'/api/projects/{pid}/tree/delete', {'requestIds': [r1['id']]})
        self.assertEqual(out['removed'], {'requests': 1, 'dirs': 0})
        dirs = self.call('get', f'/api/projects/{pid}')['project']['dirs']
        self.assertEqual({d['id'] for d in dirs}, {parent['id'], child['id'], sibling_empty['id']})

        # 只删子目录：父目录（空父目录）和无关空目录都保留
        out2 = self.call('post', f'/api/projects/{pid}/tree/delete', {'dirIds': [child['id']]})
        self.assertEqual(out2['removed'], {'requests': 0, 'dirs': 1})
        dirs2 = self.call('get', f'/api/projects/{pid}')['project']['dirs']
        self.assertEqual({d['id'] for d in dirs2}, {parent['id'], sibling_empty['id']})

    def test_delete_409_does_not_cancel_jobs(self):
        pid = self.make_project()['id']
        plan = self.call('post', f'/api/projects/{pid}/plans', {'name': '方案'}, 201)['plan']
        mgr = jobs.get_manager()
        with mock.patch.object(mgr, 'cancel_project') as cp, mock.patch.object(mgr, 'cancel_plan') as cpl:
            self.call('delete', f'/api/projects/{pid}?baseRev=999', expect=409)
            self.call('delete', f'/api/plans/{plan["id"]}?baseRev=999', expect=409)
            cp.assert_not_called()
            cpl.assert_not_called()
            # 真删成功后才取消任务
            self.call('delete', f'/api/projects/{pid}?baseRev={self._proj_rev(pid)}')
            cp.assert_called_once_with(pid)

    def _proj_rev(self, pid):
        return self.call('get', f'/api/projects/{pid}')['project']['rev']

    def test_integrity_error_and_sort_type_are_json(self):
        pid = self.make_project()['id']
        d = self.call('post', f'/api/projects/{pid}/dirs', {'id': 'dir-fixed', 'name': 'D'}, 201)['dir']
        dup = self.client.post(f'/api/projects/{pid}/dirs', json={'id': 'dir-fixed', 'name': 'D2'})
        self.assertEqual(dup.status_code, 409)
        self.assertTrue(dup.is_json)
        self.assertEqual(dup.get_json().get('code'), 'integrity-error')

        bad_sort = self.client.patch(f'/api/dirs/{d["id"]}', json={'sort': 'abc'})
        self.assertEqual(bad_sort.status_code, 400)
        self.assertTrue(bad_sort.is_json)


class TestPlanAndImportContract(ContractBase):
    def test_plan_data_patch_does_not_bump_rev_and_steps_kept(self):
        pid = self.make_project()['id']
        plan = self.call('post', f'/api/projects/{pid}/plans', {
            'name': '方案', 'steps': [{'id': 's1', 'name': '第一步'}], 'data': {'rows': [1]},
        }, 201)['plan']
        rev = plan['rev']
        out = self.call('patch', f'/api/plans/{plan["id"]}/data', {'data': {'rows': [2]}})
        self.assertEqual(out['rev'], rev, '测试数据落盘不应推升正文 rev')
        # 缺 steps 的 PUT 不清空步骤
        saved = self.call('put', f'/api/plans/{plan["id"]}', {'plan': {'name': '改名'}, 'baseRev': rev})
        self.assertEqual(len(saved['plan']['steps']), 1)
        # 显式带空 steps 才会清空
        cleared = self.call('put', f'/api/plans/{plan["id"]}', {
            'plan': {'name': '清空', 'steps': []}, 'baseRev': saved['plan']['rev'],
        })
        self.assertEqual(cleared['plan']['steps'], [])

    def test_duplicate_with_orphan_step_succeeds(self):
        pid = self.make_project()['id']
        plan = self.call('post', f'/api/projects/{pid}/plans', {'name': 'PL', 'steps': [{'id': 's1'}]}, 201)['plan']
        with db.tx() as conn:
            conn.execute(
                'INSERT INTO plan_steps(plan_id, id, sort, step_json) VALUES(?, ?, ?, ?)',
                (plan['id'], 'step-orphan', 1, db.dumps({
                    'id': 'step-orphan',
                    'request': {'id': 'req-gone-123', 'name': '孤儿', 'method': 'GET', 'url': '/o'},
                })),
            )
        dup = self.call('post', f'/api/projects/{pid}/duplicate', {}, 201)['project']
        self.assertEqual(len(dup['plans']), 1)

    def test_replace_content_merge_and_unchanged_rev(self):
        pid = self.make_project()['id']
        d1 = self.call('post', f'/api/projects/{pid}/dirs', {'id': 'd1', 'name': 'D1'}, 201)['dir']
        d2 = self.call('post', f'/api/projects/{pid}/dirs', {'id': 'd2', 'name': 'D2'}, 201)['dir']
        r1 = self.call('post', f'/api/projects/{pid}/requests', {'request': {'id': 'r1', 'name': 'R1'}, 'dirId': 'd2'}, 201)['request']
        env = self.call('post', f'/api/projects/{pid}/environments', {'id': 'e1', 'name': 'E1'}, 201)['environment']
        bundle = self.call('get', f'/api/projects/{pid}')['project']

        # merge=True：载荷里没有的 r1 / d2 / env 不能被删；未提及字段未变的行 rev 不动
        res = self.call('put', f'/api/projects/{pid}/content', {
            'merge': True,
            'project': {
                'name': 'P1', 'description': '',
                'dirs': [{'id': 'd1', 'name': 'D1', 'parentId': '', 'sort': d1['sort']}],
                'requests': [{'id': 'r-new', 'name': '新增', 'method': 'GET', 'url': '/n', 'dirId': 'd1'}],
                'plans': bundle.get('plans') or [], 'planGroups': bundle.get('planGroups') or [],
                'publicScripts': [],
            },
            'environments': [],
        })
        after = res['project']
        self.assertIn('r1', {r['id'] for r in after['requests']}, 'merge 不能删掉载荷外的请求')
        self.assertIn('d2', {x['id'] for x in after['dirs']}, 'merge 不能删掉载荷外的目录')
        self.assertIn('e1', {e['id'] for e in res['environments']}, 'merge 不能删掉载荷外的环境')
        # d1 内容没变，rev 保持 1
        self.assertEqual(next(x['rev'] for x in after['dirs'] if x['id'] == 'd1'), d1['rev'])

        # merge 缺省（整包替换）：载荷里没提到的 r1 / d2 会被替换掉
        res2 = self.call('put', f'/api/projects/{pid}/content', {
            'project': {
                'name': 'P1', 'description': '',
                'dirs': [{'id': 'd1', 'name': 'D1', 'parentId': '', 'sort': 0}],
                'requests': [{'id': 'r-new', 'name': '新增', 'method': 'GET', 'url': '/n', 'dirId': 'd1'}],
                'plans': [], 'planGroups': [], 'publicScripts': [],
            },
            'environments': [],
        })
        self.assertEqual({r['id'] for r in res2['project']['requests']}, {'r-new'})
        self.assertEqual({x['id'] for x in res2['project']['dirs']}, {'d1'})

        # 跨项目 parentId 不能挂过去；目录成环返回 400
        pid2 = self.make_project('P2')['id']
        foreign = self.call('post', f'/api/projects/{pid2}/dirs', {'name': '别的项目目录'}, 201)['dir']
        cross = self.call('put', f'/api/projects/{pid}/content', {
            'merge': True,
            'project': {'name': 'P1', 'dirs': [{'id': 'd1', 'name': 'D1', 'parentId': foreign['id']}]},
        })['project']
        self.assertEqual(next(x for x in cross['dirs'] if x['id'] == 'd1')['parentId'], '')
        self.call('put', f'/api/projects/{pid}/content', {
            'project': {'name': 'P1', 'dirs': [
                {'id': 'ca', 'name': 'A', 'parentId': 'cb'},
                {'id': 'cb', 'name': 'B', 'parentId': 'ca'},
            ]},
        }, 400)

    def test_changes_has_more_respects_project_filter(self):
        pid1 = self.make_project('P1')['id']
        pid2 = self.make_project('P2')['id']
        # pid2 再写很多条，使全局 latestSeq 远大于 pid1 最后一条变更
        for i in range(5):
            self.call('post', f'/api/projects/{pid2}/requests', {'request': {'name': f'R{i}'}}, 201)
        seq1_last = self.client.get(f'/api/changes?projectId={pid1}').get_json()['changes'][-1]['seq']
        # 过滤 pid1：pid1 自己后面没有变更了，即使 latestSeq 很大 hasMore 也应为 False
        filtered = self.call('get', f'/api/changes?projectId={pid1}&since=0&limit=10')
        self.assertFalse(filtered['hasMore'])
        self.assertEqual(filtered['changes'][-1]['seq'], seq1_last)
        # 分页验证：limit=1 时确实还有下一条，hasMore=True，拉完后 False
        p1 = self.call('get', f'/api/changes?since=0&limit=1')
        self.assertTrue(p1['hasMore'])
        p2 = self.call('get', f'/api/changes?since={p1["changes"][0]["seq"]}&limit=1')
        self.assertEqual(p2['changes'][0]['seq'], p1['changes'][0]['seq'] + 1)


class TestMigrationOwnership(unittest.TestCase):
    def test_filter_orphans_reassigns_run_project_to_plan_owner(self):
        state = {'projects': [
            {'id': 'pA', 'plans': [{'id': 'plA'}]},
            {'id': 'pB', 'plans': [{'id': 'plB'}]},
        ]}
        runs = [
            {'plan_id': 'plA', 'project_id': '', 'at': 1},
            {'plan_id': 'plA', 'project_id': 'pB', 'at': 2},
            {'plan_id': 'plA', 'project_id': 'p-gone', 'at': 3},
            {'plan_id': 'pl-missing', 'project_id': 'pA', 'at': 4},
        ]
        report = {'dropped': {'history': 0, 'planRuns': 0, 'capture': 0}}
        _, kept_runs, _ = _filter_orphans(state, [], runs, [], report)
        self.assertEqual(len(kept_runs), 3, '方案还在的 run 不因 project_id 空/错而丢，只丢方案本身已删的')
        self.assertTrue(all(r['project_id'] == 'pA' for r in kept_runs))
        self.assertEqual(report['dropped']['planRuns'], 1)


if __name__ == '__main__':
    unittest.main()
