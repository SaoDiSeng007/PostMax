"""历史 / 方案运行记录两个独立存储模块的单元测试。"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from backend import history, plan_runs, storage


class StoreBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-hp-')
        patcher = mock.patch.object(storage, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)

    def on_disk(self, name):
        with open(os.path.join(self.dir, 'data', name), encoding='utf-8') as f:
            return json.load(f)


class TestHistory(StoreBase):
    def test_add_list_and_filter_by_project(self):
        hid = history.add({'projectId': 'p1', 'at': 1, 'name': 'a'})
        self.assertTrue(hid.startswith('h-'))
        history.add({'projectId': 'p2', 'at': 2, 'name': 'b'})
        history.add({'projectId': 'p1', 'at': 3, 'name': 'c'})

        all_entries = history.list_entries()
        self.assertEqual([e['name'] for e in all_entries], ['c', 'b', 'a'], '最新在前')
        p1 = history.list_entries('p1')
        self.assertEqual([e['name'] for e in p1], ['c', 'a'])
        self.assertEqual(self.on_disk('history.json')['version'], 1)

    def test_add_same_id_replaces(self):
        history.add({'id': 'h1', 'projectId': 'p1', 'at': 1})
        history.add({'id': 'h1', 'projectId': 'p1', 'at': 2})
        entries = history.list_entries('p1')
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]['at'], 2)

    def test_clip_result_limits_body(self):
        big = 'x' * (history.HISTORY_BODY_LIMIT + 10)
        result = history.clip_result({'status': 200, 'body': big})
        self.assertEqual(len(result['body']), history.HISTORY_BODY_LIMIT)
        self.assertTrue(result['bodyClipped'])
        small = history.clip_result({'status': 200, 'body': 'ok'})
        self.assertNotIn('bodyClipped', small)

    def test_add_clips_detail(self):
        big = 'y' * (history.HISTORY_BODY_LIMIT + 10)
        history.add({'projectId': 'p1', 'at': 1, 'detail': {'body': big, 'status': 200}})
        entry = history.list_entries('p1')[0]
        self.assertTrue(entry['detail']['bodyClipped'])
        self.assertEqual(len(entry['detail']['body']), history.HISTORY_BODY_LIMIT)

    def test_clear_by_project_and_all(self):
        history.add({'projectId': 'p1', 'at': 1})
        history.add({'projectId': 'p2', 'at': 2})
        self.assertEqual(history.clear('p1'), 1)
        self.assertEqual([e['projectId'] for e in history.list_entries()], ['p2'])
        self.assertEqual(history.clear(), 1)
        self.assertEqual(history.list_entries(), [])

    def test_merge_import_dedupes_and_caps(self):
        history.add({'id': 'h1', 'projectId': 'p1', 'at': 5})
        added = history.merge_import([
            {'id': 'h1', 'projectId': 'p1', 'at': 5},  # 同 id，跳过
            {'id': 'h2', 'projectId': 'p1', 'at': 10},
            {'id': 'h3', 'projectId': 'p1', 'at': 1},
        ])
        self.assertEqual(added, 2)
        entries = history.list_entries('p1')
        self.assertEqual([e['id'] for e in entries], ['h2', 'h1', 'h3'], '按 at 倒序')

        many = [{'id': f'x{i}', 'at': i} for i in range(history.MAX_HISTORY + 20)]
        history.merge_import(many)
        self.assertEqual(len(history.list_entries()), history.MAX_HISTORY)


class TestPlanRuns(StoreBase):
    def test_record_run_slims_and_keeps_latest_ten(self):
        run = {
            'jobId': 'run-1',
            'planId': 'plan-1',
            'projectId': 'p1',
            'at': 100,
            'status': 'done',
            'rows': [
                {
                    'no': 1,
                    'status': 'ok',
                    'steps': [
                        {
                            'stepId': 's1',
                            'no': 1,
                            'status': 'ok',
                            'response': {'status': 200, 'body': 'x', 'request': {'url': 'u'}},
                            'scripts': {'pre': {'logs': ['a']}},
                            'scriptVars': {'changes': {}, 'removals': []},
                            'usedVars': ['token'],
                            'assertions': [],
                            'extracted': [],
                            'debugOnly': 'drop me',
                        },
                        {
                            'stepId': 's2',
                            'no': 2,
                            'status': 'failed',
                            'error': 'boom',
                            'response': {'status': 500, 'body': 'y', 'request': {'url': 'v'}},
                        },
                    ],
                }
            ],
            'shared': [],
        }
        saved = plan_runs.record_run(run)
        self.assertEqual(saved['planId'], 'plan-1')
        on_disk = self.on_disk('plan-runs.json')
        self.assertEqual(on_disk['version'], 1)
        steps = on_disk['runs']['plan-1'][0]['rows'][0]['steps']
        ok_step, failed_step = steps
        self.assertNotIn('response', ok_step, '成功步骤不留响应体')
        self.assertNotIn('scripts', ok_step, 'scripts 不入盘')
        self.assertNotIn('debugOnly', ok_step, '不在 STEP_KEEP 里的字段丢掉')
        self.assertEqual(ok_step['scriptVars'], {'changes': {}, 'removals': []})
        self.assertEqual(failed_step['response'], {'request': {'url': 'v'}}, '失败步骤只留 request')

        # 同 at 覆盖，不同 at 新的在前，最多留 10 条
        plan_runs.record_run({**run, 'at': 100, 'status': 'failed'})
        self.assertEqual(len(plan_runs.load_all()['plan-1']), 1)
        for i in range(1, 13):
            plan_runs.record_run({**run, 'at': 100 + i})
        runs = plan_runs.load_all()['plan-1']
        self.assertEqual(len(runs), plan_runs.MAX_PLAN_RUNS)
        self.assertEqual(runs[0]['at'], 112)

    def test_list_runs_filters_by_project_and_plan(self):
        storage.save({
            'projects': [
                {'id': 'p1', 'plans': [{'id': 'plan-1'}]},
                {'id': 'p2', 'plans': [{'id': 'plan-2'}]},
            ]
        })
        plan_runs.record_run({'planId': 'plan-1', 'at': 1, 'projectId': 'p1'})
        plan_runs.record_run({'planId': 'plan-2', 'at': 2, 'projectId': 'p2'})

        self.assertEqual(set(plan_runs.list_runs('p1').keys()), {'plan-1'})
        self.assertEqual(set(plan_runs.list_runs('p2').keys()), {'plan-2'})
        self.assertEqual(set(plan_runs.list_runs(plan_id='plan-2').keys()), {'plan-2'})
        self.assertEqual(plan_runs.list_runs(plan_id='plan-2', project_id='p1'), {}, '方案不属于该项目')

    def test_delete_by_plan_and_project(self):
        storage.save({
            'projects': [{'id': 'p1', 'plans': [{'id': 'plan-1'}, {'id': 'plan-2'}]}],
        })
        plan_runs.record_run({'planId': 'plan-1', 'at': 1})
        plan_runs.record_run({'planId': 'plan-2', 'at': 2})
        self.assertEqual(plan_runs.delete(plan_id='plan-1'), 1)
        self.assertEqual(set(plan_runs.load_all().keys()), {'plan-2'})
        self.assertEqual(plan_runs.delete(project_id='p1'), 1)
        self.assertEqual(plan_runs.load_all(), {})

    def test_merge_import_dedupes_by_at(self):
        plan_runs.record_run({'planId': 'plan-1', 'at': 5})
        added = plan_runs.merge_import({
            'plan-1': [{'at': 5, 'planId': 'plan-1'}, {'at': 9, 'planId': 'plan-1'}],
            'plan-2': [{'at': 1, 'planId': 'plan-2'}],
        })
        self.assertEqual(added, 2)
        runs = plan_runs.load_all()
        self.assertEqual([r['at'] for r in runs['plan-1']], [9, 5])
        self.assertEqual([r['at'] for r in runs['plan-2']], [1])

    def test_find_by_job(self):
        plan_runs.record_run({'jobId': 'run-abc', 'planId': 'plan-1', 'at': 1})
        found = plan_runs.find_by_job('run-abc', 'plan-1')
        self.assertEqual(found['planId'], 'plan-1')
        self.assertIsNone(plan_runs.find_by_job('run-none', 'plan-1'))


if __name__ == '__main__':
    unittest.main()
