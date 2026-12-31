"""2026-12-25 第二批修复的回归测试。

覆盖五件事：
1. 历史列表只回摘要（体积小），完整条目按 id 单取（导出接口不受影响）；
2. 方案运行的响应体有内存上限：超了丢掉最老那次的响应体；
3. 历史 / 运行记录进变更流（多窗口据此同步）；
4. 变量写回不再深拷贝整个环境列表 —— 改了哪些行由 var_store 报出来；
5. 自动备份在后台线程里跑，不占住请求线程。
"""
from __future__ import annotations

import copy
import json
import os
import shutil
import tempfile
import threading
import time
import unittest
from unittest import mock

from backend import config, db, history, jobs, plan_runs, storage, var_store
from backend.app import create_app
from backend.repo import envs as envs_repo
from helpers_db import seed_state


class BaseDirTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-b2-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        self.client = create_app().test_client()


class TestHistorySummaryList(BaseDirTest):
    """历史列表只回摘要；完整条目按 id 单取。"""

    def setUp(self):
        super().setUp()
        seed_state({'projects': [{'id': 'p1', 'name': '项目一'}]})
        self.entry = {
            'projectId': 'p1', 'at': 1000, 'requestId': 'r1', 'name': '接口一',
            'method': 'GET', 'url': 'http://x/y?a=1', 'status': 200, 'time': 12,
            'request': {'id': 'r1', 'method': 'GET', 'url': 'http://x/y?a=1',
                        'headers': [], 'body': 'x' * 5000},
            'detail': {'status': 200, 'body': 'y' * 5000,
                       'request': {'method': 'GET', 'url': 'http://x/y?a=1',
                                   'headers': [], 'body': ''}},
        }
        self.entry_id = history.add(self.entry)

    def test_summary_has_no_body(self):
        entries = self.client.get('/api/history?projectId=p1&summary=1').get_json()['entries']
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertNotIn('detail', entry, '摘要不带响应体')
        self.assertNotIn('request', entry, '摘要不带请求定义')
        self.assertEqual(entry['method'], 'GET')
        self.assertEqual(entry['status'], 200)
        self.assertEqual(entry['url'], 'http://x/y?a=1')
        self.assertEqual(entry['at'], 1000)
        self.assertEqual(entry['name'], '接口一')

    def test_summary_is_much_smaller(self):
        full = self.client.get('/api/history?projectId=p1').get_json()['entries']
        brief = self.client.get('/api/history?projectId=p1&summary=1').get_json()['entries']
        self.assertLess(
            len(json.dumps(brief, ensure_ascii=False)),
            len(json.dumps(full, ensure_ascii=False)) / 10,
            '摘要列表要比完整列表小一个量级',
        )

    def test_detail_by_id(self):
        res = self.client.get(f'/api/history/{self.entry_id}')
        self.assertEqual(res.status_code, 200)
        entry = res.get_json()['entry']
        self.assertEqual(entry['id'], self.entry_id)
        self.assertEqual(entry['detail']['status'], 200)
        self.assertEqual(entry['request']['id'], 'r1')

    def test_detail_of_unknown_id_is_404(self):
        res = self.client.get('/api/history/h-not-there')
        self.assertEqual(res.status_code, 404)

    def test_full_list_still_available(self):
        """导出项目包走的就是完整列表，不能因为摘要而少内容。"""
        entries = self.client.get('/api/history?projectId=p1').get_json()['entries']
        self.assertIn('detail', entries[0])
        exported = self.client.get('/api/history/export?projectId=p1').get_json()['entries']
        self.assertIn('detail', exported[0])


class TestResponseBodyBudget(BaseDirTest):
    """方案运行的响应体有内存上限。"""

    def _job(self, manager, job_id, body='x' * 1000, finished_at=0):
        job = jobs.Job(manager, job_id, 'p1', 'plan-1', '方案', {
            'jobId': job_id,
            'rows': [{'no': 1, 'steps': [{
                'status': 'ok',
                'response': {'status': 200, 'body': body, 'size': len(body)},
            }]}],
        }, None)
        job.finished = True
        job.finished_at = finished_at
        manager._jobs[job.id] = job
        return job

    def test_release_keeps_summary_drops_body(self):
        manager = jobs.JobManager()
        job = self._job(manager, 'run-1')
        self.assertEqual(job.response_body_bytes(), 1000)
        freed = job.release_response_bodies()
        self.assertEqual(freed, 1000)
        self.assertEqual(job.response_body_bytes(), 0)
        response = job.run['rows'][0]['steps'][0]['response']
        self.assertNotIn('body', response)
        self.assertEqual(response['status'], 200, '摘要还得留着')

    def test_budget_drops_oldest_first(self):
        manager = jobs.JobManager()
        first = self._job(manager, 'run-1', finished_at=1000)
        second = self._job(manager, 'run-2', finished_at=2000)
        third = self._job(manager, 'run-3', finished_at=3000)
        with mock.patch.object(jobs, 'MAX_RESIDENT_BODY_BYTES', 2500):
            manager._enforce_body_budget()
        self.assertEqual(first.response_body_bytes(), 0, '最老的那次先丢响应体')
        self.assertEqual(second.response_body_bytes(), 1000)
        self.assertEqual(third.response_body_bytes(), 1000)

    def test_budget_keeps_everything_under_limit(self):
        manager = jobs.JobManager()
        first = self._job(manager, 'run-1', finished_at=1000)
        with mock.patch.object(jobs, 'MAX_RESIDENT_BODY_BYTES', 10000):
            manager._enforce_body_budget()
        self.assertEqual(first.response_body_bytes(), 1000, '没超预算不动它')

    def test_budget_keeps_just_finished_job_even_over_limit(self):
        """刚跑完的任务不能被预算清理抽掉 body：前端结束后才去 fetchFull。"""
        manager = jobs.JobManager()
        old = self._job(manager, 'run-old', body='a' * 4000, finished_at=1000)
        mid = self._job(manager, 'run-mid', body='b' * 1000, finished_at=2000)
        new = self._job(manager, 'run-new', body='c' * 5000, finished_at=0)
        new.finished = False
        with mock.patch.object(jobs, 'MAX_RESIDENT_BODY_BYTES', 6000):
            new.mark_finished()
        self.assertEqual(old.response_body_bytes(), 0, '最老的一次先释放腾位置')
        self.assertEqual(mid.response_body_bytes(), 1000, '降到预算内就停，不多删中间那次')
        self.assertEqual(new.response_body_bytes(), 5000, '刚完成的这次响应体完整保留')
        self.assertEqual(new.run['rows'][0]['steps'][0]['response']['body'], 'c' * 5000)

        # 单次运行自身就超过预算：没有更老的可清，也不动它自己的 body
        solo_mgr = jobs.JobManager()
        solo = self._job(solo_mgr, 'solo', body='x' * 8000, finished_at=0)
        solo.finished = False
        with mock.patch.object(jobs, 'MAX_RESIDENT_BODY_BYTES', 6000):
            solo.mark_finished()
        self.assertEqual(solo.response_body_bytes(), 8000)
        self.assertEqual(solo.run['rows'][0]['steps'][0]['response']['body'], 'x' * 8000)


class TestChangeStreamCoversAppendedTables(BaseDirTest):
    """历史与运行记录进变更流：别的窗口据此刷新，不必等用户手动切项目。"""

    def setUp(self):
        super().setUp()
        seed_state({'projects': [
            {'id': 'p1', 'name': '项目一', 'plans': [{'id': 'plan-1', 'name': '方案一'}]},
        ]})

    def _entities_since(self, since):
        data = self.client.get(f'/api/changes?since={since}').get_json()
        return [c['entity'] for c in data['changes']]

    def test_history_add_logs_change(self):
        before = self.client.get('/api/changes?since=0').get_json()['latestSeq']
        history.add({'projectId': 'p1', 'at': 1, 'name': 'x'})
        self.assertIn('history', self._entities_since(before))

    def test_history_clear_logs_change(self):
        history.add({'projectId': 'p1', 'at': 1, 'name': 'x'})
        before = self.client.get('/api/changes?since=0').get_json()['latestSeq']
        history.clear('p1')
        self.assertIn('history', self._entities_since(before))

    def test_plan_run_logs_change(self):
        before = self.client.get('/api/changes?since=0').get_json()['latestSeq']
        plan_runs.record_run({'planId': 'plan-1', 'projectId': 'p1', 'at': 1})
        self.assertIn('plan_run', self._entities_since(before))

    def test_changes_are_trimmed_but_recent_ones_kept(self):
        """变更表只留最近若干行（见 repo/common.py 的 CHANGES_KEEP）。"""
        with mock.patch('backend.repo.common.CHANGES_KEEP', 5):
            for i in range(20):
                history.add({'projectId': 'p1', 'at': i, 'name': f'x{i}'})
        with db.reading() as conn:
            total = conn.execute('SELECT COUNT(*) AS c FROM changes').fetchone()['c']
        self.assertLessEqual(total, 6, '旧变更行要裁掉，别让表无限长')
        latest = self.client.get('/api/changes?since=0').get_json()['latestSeq']
        self.assertTrue(latest > 0)


class TestVarWriteBackWithoutDeepCopy(BaseDirTest):
    """变量写回：改了哪些环境由 var_store 报出来，不再深拷贝整个列表比对。"""

    def _envs(self):
        return [
            {'id': 'e1', 'projectId': 'p1', 'name': '环境一',
             'groups': [{'id': 'g1', 'name': '基础', 'vars': [{'enabled': True, 'key': 'baseUrl', 'value': 'u'}]}],
             'users': [{'id': 'u1', 'name': '账号一',
                        'vars': [{'enabled': True, 'key': 'uk', 'value': 'uv'}],
                        'runtime': {'groups': [{'id': 'g-script', 'name': '脚本变量',
                                                'vars': [{'enabled': True, 'key': 'sk', 'value': 'sv', 'at': 500}]}]}}]},
            {'id': 'e2', 'projectId': 'p1', 'name': '环境二',
             'groups': [], 'users': [{'id': 'u2', 'name': '账号二', 'vars': []}]},
        ]

    def test_touched_reports_the_changed_env(self):
        envs = self._envs()
        touched: set = set()
        var_store.apply_ops(
            envs, 'e1', 'u1', 'p1', [('set', 'token', 'v', 'script')], 1000, touched=touched
        )
        self.assertEqual(touched, {'e1'})

    def test_nothing_written_means_nothing_touched(self):
        envs = self._envs()
        touched: set = set()
        _, _, _, writes, changed = var_store.apply_ops(envs, 'e1', 'u1', 'p1', [], 1000, touched=touched)
        self.assertFalse(changed)
        self.assertEqual(writes, [])
        self.assertEqual(touched, set())

    def test_unset_reports_the_changed_env(self):
        envs = self._envs()
        touched: set = set()
        var_store.apply_ops(
            envs, 'e1', 'u1', 'p1', [('unset', 'baseUrl')], 1000, touched=touched
        )
        self.assertEqual(touched, {'e1'})

    def test_changed_matches_the_deepcopy_algorithm(self):
        """新算法（改动自己报）与旧算法（深拷贝后整体比对）结论必须一致。"""
        scenarios = [
            [],
            [('set', 'token', 'v', 'script')],
            [('set', 'baseUrl', 'other', 'script')],
            [('unset', 'baseUrl')],
            [('set', 'token', 'v', 'script'), ('unset', 'baseUrl')],
            [('set', 'token', 'v', 'script'), ('set', 'token', 'w', 'extract')],
            # 同值覆盖已有项：1a runtime / 2 user.vars / 3 env.groups 都不该算 changed
            [('set', 'sk', 'sv', 'script')],
            [('set', 'uk', 'uv', 'script')],
            [('set', 'baseUrl', 'u', 'script')],
            # 值一样但 enabled=False：要改回启用，算 changed
            [('set', 'baseUrl', 'u', 'extract')],
            [('set', 'token', 'v', 'script'), ('set', 'token', 'v', 'script')],
        ]
        for ops in scenarios:
            with self.subTest(ops=ops):
                envs = self._envs()
                original = copy.deepcopy(envs)
                working = copy.deepcopy(envs)
                _, new_env, new_user, _, _ = var_store.apply_ops(
                    working, 'e1', 'u1', 'p1', ops, 1000
                )
                old_changed = (
                    working != original
                    or new_env != 'e1'
                    or new_user != 'u1'
                )
                envs2 = self._envs()
                touched: set = set()
                _, _, _, _, new_changed = var_store.apply_ops(
                    envs2, 'e1', 'u1', 'p1', ops, 1000, touched=touched
                )
                self.assertEqual(new_changed, old_changed)

    def test_write_back_only_touches_changed_rows(self):
        """写回后：改过的环境 rev 前进，没碰过的一动不动。"""
        seed_state({'projects': [{'id': 'p1', 'name': '项目一'}], 'environments': [
            {'id': 'e1', 'projectId': 'p1', 'name': '环境一',
             'groups': [{'id': 'g1', 'name': '基础', 'vars': []}],
             'users': [{'id': 'u1', 'name': '账号一', 'vars': []}]},
            {'id': 'e2', 'projectId': 'p1', 'name': '环境二',
             'groups': [], 'users': [{'id': 'u2', 'name': '账号二', 'vars': []}]},
        ]})
        writes, patch = envs_repo.apply_var_ops(
            'p1', [('set', 'token', 'v', 'script')], 'e1', 'u1'
        )
        self.assertEqual(len(writes), 1)
        envs = {e['id']: e for e in patch['environments']}
        self.assertEqual(len(envs), 2, '补丁里仍是这个项目的全部环境')
        self.assertGreater(envs['e1']['rev'], 1, '改动过的环境 rev 前进')
        self.assertEqual(envs['e2']['rev'], 1, '没碰过的环境不动')
        with db.reading() as conn:
            row = conn.execute('SELECT rev FROM environments WHERE id = ?', ('e1',)).fetchone()
        self.assertEqual(int(row['rev']), envs['e1']['rev'], '补丁里的 rev 与库里一致')

    def test_same_value_set_does_not_bump_env_rev_or_change_seq(self):
        """常量 env.set('sk', 'sv') 每次请求都写同值：不改库、不推 rev、不报写入失败。"""
        seed_state({'projects': [{'id': 'p1', 'name': '项目一'}], 'environments': [
            {'id': 'e1', 'projectId': 'p1', 'name': '环境一',
             'groups': [{'id': 'g1', 'name': '基础', 'vars': [{'enabled': True, 'key': 'gk', 'value': 'gv'}]}],
             'users': [{'id': 'u1', 'name': '账号一',
                        'vars': [{'enabled': True, 'key': 'uk', 'value': 'uv'}],
                        'runtime': {'groups': [{'id': 'g-script', 'name': '脚本变量',
                                                'vars': [{'enabled': True, 'key': 'sk', 'value': 'sv', 'at': 111}]}]}}]},
        ]})
        for key, val in (('sk', 'sv'), ('uk', 'uv'), ('gk', 'gv')):
            with self.subTest(key=key):
                with db.reading() as conn:
                    rev_before = conn.execute('SELECT rev FROM environments WHERE id = ?', ('e1',)).fetchone()['rev']
                    seq_before = db.meta_get_int(conn, 'change_seq', 0)
                writes, patch = envs_repo.apply_var_ops('p1', [('set', key, val, 'script')], 'e1', 'u1')
                self.assertEqual(len(writes), 1, '同值写入也要返回落点（否则上层会误判没写进去）')
                self.assertIsNone(patch, '环境行没变化时不该出 patch')
                with db.reading() as conn:
                    rev_after = conn.execute('SELECT rev FROM environments WHERE id = ?', ('e1',)).fetchone()['rev']
                    seq_after = db.meta_get_int(conn, 'change_seq', 0)
                self.assertEqual(rev_after, rev_before)
                self.assertEqual(seq_after, seq_before)

        # 端到端 /api/script/run：同值 set 后 writeStatus 仍为已落库成功，rev 不动、at 不刷新
        with db.reading() as conn:
            rev_before = conn.execute('SELECT rev FROM environments WHERE id = ?', ('e1',)).fetchone()['rev']
        res = self.client.post('/api/script/run', json={
            'phase': 'pre', 'code': "env.set('sk', 'sv')",
            'projectId': 'p1', 'envId': 'e1', 'userId': 'u1', 'vars': {},
            'requestSource': {'id': 'r1', 'method': 'GET', 'url': 'http://x.test/'},
        })
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertTrue(body['ok'], body.get('error'))
        self.assertEqual(body['writeStatus'], {'applied': True, 'persisted': True, 'message': ''})
        self.assertEqual(len(body['writes']), 1)
        with db.reading() as conn:
            rev_after = conn.execute('SELECT rev FROM environments WHERE id = ?', ('e1',)).fetchone()['rev']
        self.assertEqual(rev_after, rev_before)
        item = envs_repo.list_environments('p1')[0]['users'][0]['runtime']['groups'][0]['vars'][0]
        self.assertEqual(item['at'], 111, '值没变时连变量上的 at 时间戳也不该被刷新')

        # 对照：值没变但被停用（enabled=False）时，set 要重新启用并写库
        with db.tx() as conn:
            doc = envs_repo.list_environments('p1')[0]
            doc['groups'][0]['vars'][0]['enabled'] = False
            conn.execute('UPDATE environments SET doc_json = ? WHERE id = ?', (db.dumps({k: v for k, v in doc.items() if k not in ('rev', 'baseRev')}), 'e1'))
        with db.reading() as conn:
            rev_before = conn.execute('SELECT rev FROM environments WHERE id = ?', ('e1',)).fetchone()['rev']
        _, patch = envs_repo.apply_var_ops('p1', [('set', 'gk', 'gv', 'script')], 'e1', 'u1')
        self.assertIsNotNone(patch, 'enabled 变了要真写库')
        with db.reading() as conn:
            rev_after = conn.execute('SELECT rev FROM environments WHERE id = ?', ('e1',)).fetchone()['rev']
        self.assertGreater(rev_after, rev_before)


class TestBackupRunsInBackground(BaseDirTest):
    """自动备份在后台线程里跑，不占住请求线程。"""

    def test_backup_call_returns_immediately(self):
        started = threading.Event()

        def slow_backup():
            started.set()
            time.sleep(0.5)

        with mock.patch.object(storage, '_backup_if_due_impl', slow_backup):
            t0 = time.perf_counter()
            storage.backup_if_due()
            elapsed = time.perf_counter() - t0
            self.assertLess(elapsed, 0.2, '备份不该占住调用线程')
            self.assertTrue(started.wait(2), '备份还是要真跑')
            storage.wait_for_backup(5)

    def test_backup_still_produces_a_snapshot(self):
        seed_state({'projects': [{'id': 'p1', 'name': '项目一'}]})
        with mock.patch.object(storage, 'BACKUP_MIN_GAP_SECONDS', 0):
            storage.backup_if_due()
            self.assertTrue(storage.wait_for_backup(), '后台备份要能跑完')
        directory = storage.backup_dir()
        names = [n for n in os.listdir(directory) if n.endswith('.db')]
        self.assertEqual(len(names), 1)


if __name__ == '__main__':
    unittest.main()
