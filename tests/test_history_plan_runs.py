"""历史 / 方案运行记录两张表的单元测试。"""
from __future__ import annotations

import json
import shutil
import tempfile
import unittest
from unittest import mock

from backend import config, db, history, plan_runs
from helpers_db import seed_state


class StoreBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-hp-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        # 历史 / 运行记录对项目、方案有外键：先把 p1（plan-1）、p2（plan-2）建出来
        seed_state({'projects': [
            {'id': 'p1', 'name': '项目一', 'plans': [{'id': 'plan-1', 'name': '方案一'}]},
            {'id': 'p2', 'name': '项目二', 'plans': [{'id': 'plan-2', 'name': '方案二'}]},
        ]})

    def rows(self, sql, args=()):
        with db.reading() as conn:
            return [dict(r) for r in conn.execute(sql, args).fetchall()]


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
        self.assertEqual(len(self.rows('SELECT id FROM history')), 3)
        row = self.rows('SELECT * FROM history WHERE id = ?', (hid,))[0]
        self.assertEqual(row['name'], 'a')
        self.assertEqual(row['at'], 1)
        self.assertEqual(row['project_id'], 'p1')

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

    def test_detail_stored_compressed_and_roundtrips(self):
        detail = {'status': 200, 'body': '{"ok": true, "data": [1, 2, 3]}', 'headers': [{'key': 'a', 'value': 'b'}]}
        entry = {
            'projectId': 'p1', 'at': 10, 'requestId': 'r1', 'name': '登录', 'method': 'POST',
            'url': 'https://x.test/login', 'status': 200, 'time': 12.5,
            'request': {'id': 'r1', 'method': 'POST'},
            'detail': detail,
            'assertions': [{'ok': True}],
            'extracts': [{'to': 'token', 'value': 'abc'}],
            'unknownField': {'keep': True},
        }
        hid = history.add(entry)
        row = self.rows('SELECT * FROM history WHERE id = ?', (hid,))[0]
        self.assertIsInstance(row['detail_z'], bytes, 'detail 要压缩后存 BLOB')
        self.assertNotIn('detail', json.loads(row['entry_json']), 'detail 不重复存进 entry_json')
        self.assertEqual(row['method'], 'POST')
        self.assertEqual(row['url'], 'https://x.test/login')
        self.assertEqual(row['status'], 200)
        self.assertEqual(row['time_ms'], 12.5)
        got = history.list_entries('p1')[0]
        self.assertEqual(got['id'], hid)
        self.assertEqual(got['detail'], detail)
        self.assertEqual(got['unknownField'], {'keep': True})
        self.assertEqual(got['assertions'], [{'ok': True}])
        self.assertEqual(got['extracts'], [{'to': 'token', 'value': 'abc'}])
        self.assertEqual(got['request'], {'id': 'r1', 'method': 'POST'})

    def test_keeps_latest_max_history(self):
        for i in range(history.MAX_HISTORY + 15):
            history.add({'projectId': 'p1', 'at': i})
        entries = history.list_entries()
        self.assertEqual(len(entries), history.MAX_HISTORY)
        self.assertEqual(entries[0]['at'], history.MAX_HISTORY + 14)
        self.assertEqual(entries[-1]['at'], 15)

    def test_keeps_latest_max_history_per_project(self):
        for i in range(history.MAX_HISTORY + 5):
            history.add({'projectId': 'p2', 'at': i})
        history.add({'projectId': 'p1', 'at': 1})
        self.assertEqual(len(history.list_entries('p1')), 1, '别的项目写再多也不挤掉 p1 的历史')
        self.assertEqual(len(history.list_entries('p2')), history.MAX_HISTORY)
        self.assertEqual(len(history.list_entries()), history.MAX_HISTORY + 1)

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

        many = [{'id': f'x{i}', 'projectId': 'p2', 'at': i} for i in range(history.MAX_HISTORY + 20)]
        history.merge_import(many)
        # 按项目各自封顶：p2 的这批自己封顶，p1 的 3 条不被挤掉
        self.assertEqual(len(history.list_entries('p2')), history.MAX_HISTORY)
        self.assertEqual(len(history.list_entries('p1')), 3)
        self.assertEqual(len(history.list_entries()), history.MAX_HISTORY + 3)

    def test_merge_import_dedupes_entries_without_id_by_at_request_url(self):
        history.add({'projectId': 'p1', 'at': 7, 'requestId': 'r1', 'url': 'https://x.test/a'})
        added = history.merge_import([
            {'projectId': 'p1', 'at': 7, 'requestId': 'r1', 'url': 'https://x.test/a'},  # 没 id，同请求，跳过
            {'projectId': 'p1', 'at': 8, 'requestId': 'r2', 'url': 'https://x.test/b'},
        ])
        self.assertEqual(added, 1)
        self.assertEqual(len(history.list_entries('p1')), 2)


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
        row = self.rows("SELECT * FROM plan_runs WHERE plan_id = 'plan-1'")[0]
        self.assertEqual(row['project_id'], 'p1')
        self.assertEqual(row['job_id'], 'run-1')
        stored = json.loads(row['run_json'])
        steps = stored['rows'][0]['steps']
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
        self.assertEqual(len(self.rows("SELECT at FROM plan_runs WHERE plan_id = 'plan-1'")), plan_runs.MAX_PLAN_RUNS)

    def test_same_millisecond_runs_do_not_overwrite_each_other(self):
        plan_runs.record_run({'jobId': 'run-a', 'planId': 'plan-1', 'at': 100, 'status': 'done'})
        saved = plan_runs.record_run({'jobId': 'run-b', 'planId': 'plan-1', 'at': 100, 'status': 'done'})
        self.assertEqual(saved['at'], 101, '同一毫秒的另一次运行顺延 1ms')
        runs = plan_runs.load_all()['plan-1']
        self.assertEqual([r['jobId'] for r in runs], ['run-b', 'run-a'])
        self.assertIsNotNone(plan_runs.find_by_job('run-a', 'plan-1'))
        self.assertIsNotNone(plan_runs.find_by_job('run-b', 'plan-1'))

    def test_list_runs_filters_by_project_and_plan(self):
        seed_state({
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

    def test_list_runs_by_project_matches_plan_ownership_when_run_has_no_project(self):
        seed_state({'projects': [{'id': 'p1', 'plans': [{'id': 'plan-1'}]}]})
        plan_runs.record_run({'planId': 'plan-1', 'at': 1})
        self.assertEqual(set(plan_runs.list_runs('p1').keys()), {'plan-1'})
        self.assertEqual(plan_runs.list_runs('p-other'), {})

    def test_delete_by_plan_and_project(self):
        seed_state({
            'projects': [{'id': 'p1', 'plans': [{'id': 'plan-1'}, {'id': 'plan-2'}]}],
        })
        plan_runs.record_run({'planId': 'plan-1', 'at': 1})
        plan_runs.record_run({'planId': 'plan-2', 'at': 2})
        self.assertEqual(plan_runs.delete(plan_id='plan-1'), 1)
        self.assertEqual(set(plan_runs.load_all().keys()), {'plan-2'})
        self.assertEqual(plan_runs.delete(project_id='p1'), 1)
        self.assertEqual(plan_runs.load_all(), {})

    def test_merge_import_dedupes_by_at(self):
        plan_runs.record_run({'planId': 'plan-1', 'at': 5, 'status': 'old'})
        added = plan_runs.merge_import({
            'plan-1': [{'at': 5, 'planId': 'plan-1', 'status': 'incoming'}, {'at': 9, 'planId': 'plan-1'}],
            'plan-2': [{'at': 1, 'planId': 'plan-2'}],
        })
        self.assertEqual(added, 2)
        runs = plan_runs.load_all()
        self.assertEqual([r['at'] for r in runs['plan-1']], [9, 5])
        self.assertEqual(runs['plan-1'][1]['status'], 'old', '已有优先，不被导入覆盖')
        self.assertEqual([r['at'] for r in runs['plan-2']], [1])

    def test_find_by_job(self):
        plan_runs.record_run({'jobId': 'run-abc', 'planId': 'plan-1', 'at': 1})
        found = plan_runs.find_by_job('run-abc', 'plan-1')
        self.assertEqual(found['planId'], 'plan-1')
        self.assertEqual(plan_runs.find_by_job('run-abc')['planId'], 'plan-1')
        self.assertIsNone(plan_runs.find_by_job('run-none', 'plan-1'))


class TestHistoryChecks(StoreBase):
    """旧历史补算断言 / 提取结果（对应原前端 historyChecks 的补算部分）。"""

    rules = {
        'assertions': [
            {'target': 'status', 'op': 'eq', 'expect': '200'},
            {'target': 'json', 'path': 'token', 'op': 'eq', 'expect': 'NOPE'},
        ],
        'extracts': [
            {'from': 'body', 'path': 'token', 'to': 'token'},
            {'from': 'body', 'path': 'missing', 'to': 'missing'},
            {'from': 'header', 'path': 'x-id', 'to': 'rid'},
        ],
    }

    detail = {
        'status': 200,
        'statusText': 'OK',
        'headers': [{'key': 'x-id', 'value': 'abc'}],
        'body': '{"token":"T0K","data":{"n":1}}',
        'time': 3,
        'size': 30,
    }

    def entry(self, **extra):
        return {
            'id': 'h1', 'projectId': 'p1', 'at': 1,
            'request': {'id': 'r1', 'assertions': self.rules['assertions'], 'extracts': self.rules['extracts']},
            'detail': self.detail,
            **extra,
        }

    def test_new_entry_keeps_saved_checks(self):
        saved_a = [{'label': '当时存下的', 'ok': True}]
        saved_e = [{'key': 'token', 'ok': True, 'value': 'OLD'}]
        got = history.with_checks(self.entry(assertions=saved_a, extracts=saved_e))
        self.assertEqual(got['assertions'], saved_a)
        self.assertEqual(got['extracts'], saved_e)
        self.assertFalse(got['checksRebuilt'])

    def test_empty_lists_are_valid_results_not_old_entries(self):
        got = history.with_checks(self.entry(assertions=[], extracts=[]))
        self.assertEqual(got['assertions'], [])
        self.assertEqual(got['extracts'], [])
        self.assertFalse(got['checksRebuilt'])

    def test_old_entry_rebuilt_from_saved_response(self):
        got = history.with_checks(self.entry())
        self.assertTrue(got['checksRebuilt'])
        self.assertEqual([a['ok'] for a in got['assertions']], [True, False])
        self.assertEqual([x['key'] for x in got['extracts']], ['token', 'missing', 'rid'])
        self.assertEqual(got['extracts'][0]['value'], 'T0K')
        self.assertEqual(got['extracts'][1]['reason'], '路径取不到值')
        self.assertEqual(got['extracts'][2]['value'], 'abc', '响应头提取也要能补算')

    def test_half_new_keeps_saved_assertions_and_rebuilds_extracts(self):
        saved_a = [{'label': '当时存下的', 'ok': False}]
        got = history.with_checks(self.entry(assertions=saved_a))
        self.assertEqual(got['assertions'], saved_a)
        self.assertEqual(got['extracts'][0]['value'], 'T0K')
        self.assertTrue(got['checksRebuilt'])

    def test_summary_or_empty_entry_is_not_rebuilt(self):
        got = history.with_checks({'id': 'h2', 'request': {'assertions': self.rules['assertions']}})
        self.assertEqual(got['assertions'], [])
        self.assertEqual(got['extracts'], [])
        self.assertFalse(got['checksRebuilt'])
        got = history.with_checks({'id': 'h3', 'detail': self.detail})
        self.assertEqual(got['assertions'], [])
        self.assertEqual(got['extracts'], [])
        self.assertFalse(got['checksRebuilt'])
        self.assertIsNone(history.with_checks(None))

    def test_list_entries_applies_rebuild_from_storage(self):
        history.add(self.entry())
        entry = history.list_entries('p1')[0]
        self.assertTrue(entry['checksRebuilt'])
        self.assertEqual(entry['extracts'][2]['value'], 'abc')


if __name__ == '__main__':
    unittest.main()
