"""存档读写的回归测试（标准库 unittest，不引入新依赖）。

跑：cd 仓库根目录，然后
    python -m unittest discover -s tests -t . -p "test_*.py"

盯的是这几条：自动备份的保留份数与频次门槛、写入前后的原子性、
revision 冲突检测（多实例）、存档版本与坏字段的兜底。
"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from backend import storage
from backend.app import create_app


class StorageTestBase(unittest.TestCase):
    """把可写目录换到临时目录 —— base_dir() 是 data_file() / backup_dir() 的唯一来源。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-test-')
        patcher = mock.patch.object(storage, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)

    # ---- 直接摆弄文件的小工具 ----
    def raw_path(self) -> str:
        return storage.data_file()

    def seed(self, data: dict) -> None:
        os.makedirs(os.path.dirname(self.raw_path()), exist_ok=True)
        with open(self.raw_path(), 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False)

    def on_disk(self) -> dict:
        with open(self.raw_path(), 'r', encoding='utf-8') as f:
            return json.load(f)

    def backups(self) -> list[str]:
        directory = storage.backup_dir()
        if not os.path.isdir(directory):
            return []
        return sorted(n for n in os.listdir(directory) if n.endswith('.json'))

    def touch(self, delta_ns: int = 1_000_000) -> None:
        """把 mtime 往前推一点。

        连续写两次相同大小的内容时 mtime 有可能落在同一个时间片里，而「外部
        改动」正是靠 mtime 认的 —— 测试要确定性，不能靠运气。
        """
        st = os.stat(self.raw_path())
        os.utime(self.raw_path(), ns=(st.st_atime_ns + delta_ns, st.st_mtime_ns + delta_ns))


class TestSaveAndRevision(StorageTestBase):
    def test_first_save_writes_file_and_no_backup(self):
        # 盘上还没有存档，没什么可备份的
        result = storage.save({'projects': [], 'environments': []})
        self.assertEqual(result['revision'], 1)
        self.assertEqual(result['keyRevisions'], {'projects': 1, 'environments': 1})
        self.assertEqual(self.on_disk()['revision'], 1)
        self.assertEqual(self.backups(), [])

    def test_successive_saves_bump_revision(self):
        storage.save({'projects': []})
        storage.save({'projects': []})
        result = storage.save({'projects': []})
        self.assertEqual(result['revision'], 3)

    def test_matching_base_revision_writes(self):
        storage.save({'projects': []})  # revision -> 1
        result = storage.save({'projects': [{'id': 'p1'}], 'baseRevision': 1})
        self.assertIsNotNone(result)
        self.assertEqual(self.on_disk()['projects'], [{'id': 'p1'}])

    def test_stale_base_revision_is_refused_and_writes_nothing(self):
        storage.save({'projects': [], 'environments': []})
        storage.save({'projects': [{'id': 'from-other-window'}], 'baseRevision': 1})

        # 另一个窗口拿的是旧基线：这次不写，也不能改动盘上的内容
        result = storage.save({'projects': [{'id': 'mine'}], 'baseRevision': 1})
        self.assertIsNone(result)
        self.assertEqual(self.on_disk()['projects'], [{'id': 'from-other-window'}])
        self.assertEqual(self.on_disk()['revision'], 2, '被拒绝的提交不该推进 revision')

    def test_force_overrides_conflict(self):
        storage.save({'projects': [], 'environments': []})
        result = storage.save({'projects': [{'id': 'mine'}], 'baseRevision': 999, 'force': True})
        self.assertIsNotNone(result)
        self.assertEqual(self.on_disk()['projects'], [{'id': 'mine'}])

    def test_payload_without_base_revision_still_writes(self):
        # 手工 curl 不该被冲突检查拦住
        storage.save({'projects': []})
        self.assertIsNotNone(storage.save({'projects': [{'id': 'x'}]}))

    def test_write_is_atomic_leaves_no_tmp(self):
        storage.save({'projects': []})
        leftovers = [n for n in os.listdir(os.path.dirname(self.raw_path())) if n.endswith('.tmp')]
        self.assertEqual(leftovers, [])

    def test_unknown_keys_on_disk_survive(self):
        # 更新的版本写了新字段，旧版本保存时不该把它抹掉（只覆盖自己认识的 key）
        self.seed({'projects': [], 'somethingNew': {'from': 'future'}})
        storage.save({'projects': [{'id': 'p1'}]})
        self.assertEqual(self.on_disk()['somethingNew'], {'from': 'future'})


class TestBackup(StorageTestBase):
    def test_backup_taken_before_overwrite(self):
        self.seed({'projects': [{'id': 'old'}], 'revision': 1})
        with mock.patch.object(storage, 'BACKUP_MIN_GAP_SECONDS', 0):
            storage.save({'projects': [{'id': 'new'}]})
        self.assertEqual(len(self.backups()), 1)
        with open(os.path.join(storage.backup_dir(), self.backups()[0]), encoding='utf-8') as f:
            self.assertEqual(json.load(f)['projects'], [{'id': 'old'}], '备份的是改动前的那份')

    def test_min_gap_skips_back_to_back_backups(self):
        self.seed({'projects': [], 'revision': 1})
        with mock.patch.object(storage, 'BACKUP_MIN_GAP_SECONDS', 300):
            for i in range(5):
                storage.save({'projects': [{'id': f'p{i}'}]})
        self.assertEqual(len(self.backups()), 1, '密集保存只留一份备份')

    def test_keeps_only_newest_ten(self):
        self.seed({'projects': [], 'revision': 1})
        directory = storage.backup_dir()
        os.makedirs(directory, exist_ok=True)
        # 先摆 12 份「很旧」的备份，文件名按时间排序
        for i in range(12):
            with open(os.path.join(directory, f'data-202001{i:02d}-000000.json'), 'w', encoding='utf-8') as f:
                json.dump({'projects': [], 'revision': i}, f)

        with mock.patch.object(storage, 'BACKUP_MIN_GAP_SECONDS', 0):
            storage.save({'projects': [{'id': 'new'}]})

        names = self.backups()
        self.assertEqual(len(names), storage.BACKUP_KEEP, f'只保留 {storage.BACKUP_KEEP} 份')
        self.assertNotIn('data-20200100-000000.json', names, '最旧的那些被删掉')
        self.assertEqual(names[-1][:5], 'data-', '新备份按名字排在最后')

    def test_backup_failure_does_not_break_save(self):
        self.seed({'projects': [], 'revision': 1})
        with mock.patch.object(storage, 'backup_dir', return_value='/proc/definitely/not/writable'):
            result = storage.save({'projects': [{'id': 'ok'}]})
        self.assertIsNotNone(result, '备份失败也必须写成')
        self.assertEqual(self.on_disk()['projects'], [{'id': 'ok'}])


class TestSchemaAndValidation(StorageTestBase):
    def test_save_does_not_persist_history_or_plan_runs(self):
        # 历史 / 运行记录从 v2 起各自落文件，不再写进 data.json
        payload = {
            'projects': [],
            'version': storage.SCHEMA_VERSION,
            'history': [{'id': 'h1'}],
            'planRuns': {'plan-1': [{'at': 1}]},
        }
        storage.save(payload)
        data = storage.load()
        self.assertEqual(data['version'], storage.SCHEMA_VERSION)
        self.assertNotIn('history', data)
        self.assertNotIn('planRuns', data)

    def test_wrong_type_falls_back_to_default(self):
        # 手改坏的字段不该原样透传给前端（前端的 .map / .length 会崩）
        self.seed({'projects': 'oops', 'environments': 42, 'version': 2, 'revision': 3})
        data = storage.load()
        self.assertEqual(data['projects'], [])
        self.assertEqual(data['environments'], [])
        self.assertEqual(data['revision'], 3, '类型对的字段照常读出来')

    def test_missing_version_reads_as_default(self):
        self.seed({'projects': []})
        self.assertEqual(storage.load()['version'], storage.SCHEMA_VERSION)
        self.assertEqual(storage.load()['revision'], 0)

    def test_broken_file_falls_back_and_keeps_it(self):
        os.makedirs(os.path.dirname(self.raw_path()), exist_ok=True)
        with open(self.raw_path(), 'w', encoding='utf-8') as f:
            f.write('{ this is not json')
        self.assertEqual(storage.load()['projects'], [])
        self.assertTrue(os.path.exists(self.raw_path()), '坏文件要留着，好让人肉眼修')


class TestStateApi(StorageTestBase):
    def setUp(self):
        super().setUp()
        self.client = create_app().test_client()

    def test_put_returns_revision_and_key_revisions(self):
        res = self.client.put('/api/state', json={'projects': []})
        self.assertEqual(res.status_code, 200)
        body = res.get_json()
        self.assertEqual(body['revision'], 1)
        self.assertEqual(body['keyRevisions'], {'projects': 1})
        self.assertIsInstance(body['mtime'], str, '前端拿它当「我看到的这一版」的基准')

    def test_stale_revision_gets_409(self):
        self.client.put('/api/state', json={'projects': [], 'environments': []})
        res = self.client.put('/api/state', json={'projects': [], 'baseRevision': 0})
        self.assertEqual(res.status_code, 409)
        self.assertTrue(res.get_json()['conflict'])

    def test_force_put_succeeds(self):
        self.client.put('/api/state', json={'projects': []})
        res = self.client.put('/api/state', json={'projects': [], 'baseRevision': 0, 'force': True})
        self.assertEqual(res.status_code, 200)

    def test_non_object_body_rejected(self):
        res = self.client.put('/api/state', json=[1, 2, 3])
        self.assertEqual(res.status_code, 400)


class TestKeyRevisions(StorageTestBase):
    """字段级版本：两个窗口改**不同字段**时不该互相顶掉。"""

    def test_write_only_touches_sent_keys(self):
        storage.save({'projects': [{'id': 'p1'}], 'environments': [{'id': 'e1'}]})
        result = storage.save({'environments': [{'id': 'e2'}]})
        self.assertEqual(self.on_disk()['projects'], [{'id': 'p1'}], '没带上来的字段不受影响')
        self.assertEqual(self.on_disk()['environments'], [{'id': 'e2'}])
        self.assertEqual(result['keyRevisions'], {'projects': 1, 'environments': 2})

    def test_other_window_on_another_field_does_not_conflict(self):
        storage.save({'projects': [{'id': 'a'}], 'environments': []})
        # 另一个窗口改了环境变量（走接口，所以全局 revision 前进了）
        storage.save({
            'environments': [{'id': 'e'}],
            'baseKeyRevisions': {'environments': 1},
            'baseRevision': 1,
        })
        # 本窗口手上是第 1 版，改的是 projects —— 盘上 projects 还是 1，放行
        result = storage.save({
            'projects': [{'id': 'b'}],
            'baseKeyRevisions': {'projects': 1},
            'baseRevision': 1,
        })
        self.assertIsNotNone(result)
        self.assertEqual(self.on_disk()['environments'], [{'id': 'e'}], '别人的改动不该被顶掉')
        self.assertEqual(self.on_disk()['projects'], [{'id': 'b'}])

    def test_same_field_conflict_names_the_field(self):
        storage.save({'projects': [], 'environments': []})
        storage.save({
            'environments': [{'id': 'other'}],
            'baseKeyRevisions': {'environments': 1},
            'baseRevision': 1,
        })
        with self.assertRaises(storage.Conflict) as ctx:
            storage.save({
                'environments': [{'id': 'mine'}],
                'baseKeyRevisions': {'environments': 1},
                'baseRevision': 1,
            })
        self.assertEqual(ctx.exception.reason, 'keys')
        self.assertEqual(ctx.exception.keys, ['environments'])
        self.assertEqual(self.on_disk()['environments'], [{'id': 'other'}], '被挡住就不许写')


class TestExternalEdit(StorageTestBase):
    """绕过接口改文件（手工编辑 / 备份恢复）：下一笔自动保存不能把它盖掉。

    这类改动**不推进 revision**，所以全局版本检查和字段级版本检查都看不见它 ——
    只有文件指纹能认出来。而它最危险：环境页、设置页都是自动保存，用户改完文件
    没刷新，随便动一下页面就会在 400ms 后把文件整份盖掉。
    """

    def test_edit_behind_our_back_is_refused(self):
        self.seed({'projects': [{'id': 'old'}], 'revision': 3, 'keyRevisions': {'projects': 3}})
        self.assertEqual(storage.load()['projects'], [{'id': 'old'}])

        # 用户拿编辑器把项目改了，revision 一个字节没动
        self.seed({'projects': [{'id': 'hand-edited'}], 'revision': 3, 'keyRevisions': {'projects': 3}})
        self.touch()

        with self.assertRaises(storage.Conflict) as ctx:
            storage.save({
                'projects': [{'id': 'from-page'}],
                'baseKeyRevisions': {'projects': 3},
                'baseRevision': 3,
            })
        self.assertEqual(ctx.exception.reason, 'external')
        self.assertEqual(self.on_disk()['projects'], [{'id': 'hand-edited'}], '手改的那份还在')

    def test_api_write_behind_our_back_is_a_key_conflict_not_external(self):
        self.seed({'projects': [{'id': 'old'}], 'revision': 1, 'keyRevisions': {'projects': 1}})
        storage.load()
        storage.save({
            'projects': [{'id': 'other-window'}],
            'baseKeyRevisions': {'projects': 1},
            'baseRevision': 1,
        })
        with self.assertRaises(storage.Conflict) as ctx:
            storage.save({
                'projects': [{'id': 'mine'}],
                'baseKeyRevisions': {'projects': 1},
                'baseRevision': 1,
            })
        self.assertEqual(ctx.exception.reason, 'keys', '走接口的改动要说「字段被改过」，不是「外部改过」')

    def test_retry_after_refusal_is_still_refused(self):
        # 踩过的坑：被拒的那次保存会把「已确认的基准」顺手刷新掉，第二次就写进去了 ——
        # 这道防线变成只拦第一下，而前端的重试正好是第二次
        self.seed({'projects': [{'id': 'old'}], 'revision': 1, 'keyRevisions': {'projects': 1}})
        storage.load()
        self.seed({'projects': [{'id': 'hand'}], 'revision': 1, 'keyRevisions': {'projects': 1}})
        self.touch()
        for _ in range(3):
            with self.assertRaises(storage.Conflict) as ctx:
                storage.save({
                    'projects': [{'id': 'mine'}],
                    'baseKeyRevisions': {'projects': 1},
                    'baseRevision': 1,
                })
            self.assertEqual(ctx.exception.reason, 'external')
        self.assertEqual(self.on_disk()['projects'], [{'id': 'hand'}], '重试几次都不能盖掉')

    def test_force_still_wins(self):
        self.seed({'projects': [{'id': 'hand-edited'}], 'revision': 1})
        storage.load()
        self.seed({'projects': [{'id': 'hand-edited-2'}], 'revision': 1})
        self.touch()
        result = storage.save({
            'projects': [{'id': 'mine'}],
            'baseKeyRevisions': {'projects': 0},
            'baseRevision': 1,
            'force': True,
        })
        self.assertIsNotNone(result, '「用我的覆盖」就是明确要盖，指纹拦不住它')
        self.assertEqual(self.on_disk()['projects'], [{'id': 'mine'}])


class TestMetaApi(StorageTestBase):
    def setUp(self):
        super().setUp()
        self.client = create_app().test_client()

    def test_meta_reports_revision_and_fingerprint(self):
        self.client.put('/api/state', json={'projects': []})
        meta = self.client.get('/api/state/meta').get_json()
        self.assertEqual(meta['revision'], 1)
        self.assertTrue(meta['mtime'], '没指纹的话前端分不出「手改」和「没变」')

    def test_meta_sees_a_hand_edit_without_revision_bump(self):
        self.client.put('/api/state', json={'projects': []})
        before = self.client.get('/api/state/meta').get_json()
        self.seed({'projects': [{'id': 'hand'}], 'revision': 1})
        self.touch()
        after = self.client.get('/api/state/meta').get_json()
        self.assertEqual(after['revision'], 1, '手工改不推进 revision')
        self.assertNotEqual(after['mtime'], before['mtime'], '但指纹变了 —— 轮询靠这个发现')

    def test_meta_does_not_hide_an_external_edit(self):
        # 轮询要是把基准刷新了，之后保存就再也发现不了外部改动 —— 那这条防线等于没有
        self.seed({'projects': [{'id': 'old'}], 'revision': 1, 'keyRevisions': {'projects': 1}})
        storage.load()
        self.seed({'projects': [{'id': 'hand'}], 'revision': 1, 'keyRevisions': {'projects': 1}})
        self.touch()
        self.client.get('/api/state/meta')  # 前端轮询问了一次
        with self.assertRaises(storage.Conflict) as ctx:
            storage.save({
                'projects': [{'id': 'mine'}],
                'baseKeyRevisions': {'projects': 1},
                'baseRevision': 1,
            })
        self.assertEqual(ctx.exception.reason, 'external')

    def test_conflict_reason_is_in_the_409_body(self):
        self.client.put('/api/state', json={'projects': [], 'environments': []})
        self.client.put('/api/state', json={
            'environments': [{'id': 'other'}],
            'baseKeyRevisions': {'environments': 1},
            'baseRevision': 1,
        })
        res = self.client.put('/api/state', json={
            'environments': [{'id': 'mine'}],
            'baseKeyRevisions': {'environments': 1},
            'baseRevision': 1,
        })
        self.assertEqual(res.status_code, 409)
        body = res.get_json()
        self.assertEqual(body['reason'], 'keys', '前端靠这个说清「是哪几个字段」')
        self.assertEqual(body['keys'], ['environments'])


class TestMigrate(StorageTestBase):
    def test_migrate_splits_history_and_plan_runs(self):
        from backend import history, plan_runs

        self.seed({
            'version': 1,
            'revision': 5,
            'projects': [{'id': 'p1', 'name': 'P'}],
            'environments': [],
            'history': [{'id': 'h1', 'projectId': 'p1', 'at': 1, 'request': {'id': 'r1'}}],
            'planRuns': {'plan-1': [{'at': 100, 'planId': 'plan-1', 'rows': []}]},
        })

        self.assertTrue(storage.migrate())

        disk = self.on_disk()
        self.assertEqual(disk['version'], storage.SCHEMA_VERSION)
        self.assertNotIn('history', disk)
        self.assertNotIn('planRuns', disk)
        self.assertTrue(
            os.path.exists(os.path.join(self.dir, 'data', 'data.json.bak-v1')),
            '迁移前要留一份原文件备份',
        )
        entries = history.list_entries('p1')
        self.assertEqual([e['id'] for e in entries], ['h1'])
        runs = plan_runs.load_all()
        self.assertIn('plan-1', runs)
        self.assertEqual(runs['plan-1'][0]['at'], 100)

        self.assertFalse(storage.migrate(), '幂等：没有可搬的键时什么都不做')

    def test_migrate_keeps_unknown_keys(self):
        self.seed({
            'version': 1,
            'projects': [],
            'history': [],
            'somethingNew': {'from': 'future'},
        })
        self.assertTrue(storage.migrate())
        self.assertEqual(self.on_disk()['somethingNew'], {'from': 'future'})


class TestBomFile(StorageTestBase):
    """Windows 上的编辑器存 UTF-8 常常带 BOM。

    按 utf-8 读会当场解析失败，整份存档被判成「坏了」—— 于是下一次自动保存
    拿空数据当底稿写回去，用户的数据就真没了。读的时候容下 BOM，这件事不会发生。
    """

    def test_bom_file_reads_normally(self):
        os.makedirs(os.path.dirname(self.raw_path()), exist_ok=True)
        with open(self.raw_path(), 'w', encoding='utf-8-sig') as f:
            json.dump({'projects': [{'id': 'kept'}], 'revision': 2}, f)
        self.assertEqual(storage.load()['projects'], [{'id': 'kept'}])
        self.assertEqual(storage.meta()['revision'], 2, '轮询也不该把它当成坏文件')


if __name__ == '__main__':
    unittest.main()

