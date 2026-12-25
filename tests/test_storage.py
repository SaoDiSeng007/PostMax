"""backend/storage.py 现存职责（只读快照 / meta / 自动备份）与整包接口下线的回归测试。

整包写接口 PUT /api/state（410）与实体乐观锁已下线旧 storage.save/mutate 后，
这里只盯还活在生产里的部分：
- GET /api/state 已移除（404），PUT /api/state 仍回 410 并指向实体接口；
- storage.load() 只读且读取失败直接抛错（不返回空库顶替）；
- storage.backup_if_due() 的频次门槛、保留份数、pre-sqlite 备份保护、失败不连累主流程；
- 库比程序新时（user_version 更高）写事务拒绝、读取照常。
"""
from __future__ import annotations

import os
import shutil
import sqlite3
import tempfile
import unittest
from unittest import mock

from backend import config, db, history, plan_runs, storage
from backend.app import create_app
from backend.repo import projects as projects_repo
from helpers_db import seed_state


class StorageTestBase(unittest.TestCase):
    """把可写目录换到临时目录 —— base_dir() 是 db_file() / backup_dir() 的唯一来源。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-test-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)

    def db_path(self) -> str:
        return db.db_file()

    def project_ids(self) -> list[str]:
        with db.reading() as conn:
            return [r['id'] for r in conn.execute('SELECT id FROM projects ORDER BY sort, id')]

    def backups(self) -> list[str]:
        directory = storage.backup_dir()
        if not os.path.isdir(directory):
            return []
        return sorted(n for n in os.listdir(directory) if n.endswith('.db'))


class TestBackup(StorageTestBase):
    def seed_project(self, pid: str, name: str):
        projects_repo.create_project({'id': pid, 'name': name})

    def test_no_db_file_skips_backup(self):
        storage.backup_if_due()
        storage.wait_for_backup()
        self.assertEqual(self.backups(), [], '盘上还没有库时不生成备份')

    def test_backup_snapshot_is_self_contained(self):
        self.seed_project('old', '旧项目')
        with mock.patch.object(storage, 'BACKUP_MIN_GAP_SECONDS', 0):
            storage.backup_if_due()
            self.assertTrue(storage.wait_for_backup(), '后台备份要能跑完')
            names = self.backups()
            self.assertEqual(len(names), 1)
            # 再写入新数据后，已落盘的备份文件内容不变（自包含快照）
            projects_repo.update_project('old', {'name': '新项目'})
            conn = sqlite3.connect(os.path.join(storage.backup_dir(), names[0]))
            try:
                rows = list(conn.execute('SELECT name FROM projects'))
            finally:
                conn.close()
            self.assertEqual(rows, [('旧项目',)])

    def test_min_gap_skips_back_to_back_backups(self):
        self.seed_project('p1', 'P')
        storage.backup_if_due()
        storage.wait_for_backup()
        with mock.patch.object(storage, 'BACKUP_MIN_GAP_SECONDS', 300):
            for i in range(5):
                storage.backup_if_due()
                storage.wait_for_backup()
        self.assertEqual(len(self.backups()), 1, '密集触发只留一份备份')

    def test_keeps_only_newest_ten(self):
        self.seed_project('p1', 'P')
        directory = storage.backup_dir()
        os.makedirs(directory, exist_ok=True)
        # 先摆 12 份「很旧」的备份，文件名按时间排序
        for i in range(12):
            with open(os.path.join(directory, f'postmax-202001{i:02d}-000000.db'), 'wb') as f:
                f.write(b'old')
        with mock.patch.object(storage, 'BACKUP_MIN_GAP_SECONDS', 0):
            storage.backup_if_due()
            storage.wait_for_backup()

        names = self.backups()
        self.assertEqual(len(names), storage.BACKUP_KEEP, f'只保留 {storage.BACKUP_KEEP} 份')
        self.assertNotIn('postmax-20200100-000000.db', names, '最旧的那些被删掉')
        self.assertTrue(names[-1].startswith('postmax-'), '新备份按名字排在最后')

    def test_pre_sqlite_backups_are_never_pruned(self):
        self.seed_project('p1', 'P')
        directory = storage.backup_dir()
        os.makedirs(os.path.join(directory, 'pre-sqlite-20200101-000000'), exist_ok=True)
        with mock.patch.object(storage, 'BACKUP_MIN_GAP_SECONDS', 0):
            storage.backup_if_due()
            storage.wait_for_backup()
        self.assertTrue(os.path.isdir(os.path.join(directory, 'pre-sqlite-20200101-000000')))

    def test_backup_failure_does_not_raise(self):
        self.seed_project('p1', 'P')
        blocker = os.path.join(self.dir, 'blocker')
        with open(blocker, 'w', encoding='utf-8') as f:
            f.write('x')
        with mock.patch.object(storage, 'backup_dir', return_value=os.path.join(blocker, 'sub')):
            storage.backup_if_due()  # 只告警，不抛异常
            storage.wait_for_backup()
        self.assertEqual(self.project_ids(), ['p1'])


class TestStorageReadOnlyAndMeta(StorageTestBase):
    def setUp(self):
        super().setUp()
        self.client = create_app().test_client()

    def test_load_raises_instead_of_blank_on_error(self):
        with mock.patch.object(db, 'reading', side_effect=RuntimeError('db broken')):
            with self.assertRaises(RuntimeError):
                storage.load()

    def test_corrupt_db_renamed_and_replaced_by_db_layer(self):
        seed_state({'projects': [{'id': 'p1', 'name': 'P'}]})
        path = self.db_path()
        for suffix in ('', '-wal', '-shm'):
            try:
                os.remove(path + suffix)
            except OSError:
                pass
        with open(path, 'w', encoding='utf-8') as f:
            f.write('not a sqlite database at all')
        db.reset_ready_cache()
        db.ensure_ready()
        self.assertEqual(self.project_ids(), [], '坏库改名后新建的是空库')
        names = os.listdir(os.path.dirname(path))
        self.assertTrue(any(n.startswith('postmax.db.bad-') for n in names), names)


class TestLegacyStateApi(StorageTestBase):
    def setUp(self):
        super().setUp()
        self.client = create_app().test_client()

    def test_put_state_is_gone(self):
        res = self.client.put('/api/state', json={'projects': []})
        self.assertEqual(res.status_code, 410)
        self.assertEqual(res.get_json()['code'], 'gone')

    def test_get_state_removed(self):
        projects_repo.create_project({'id': 'p1', 'name': '项目一'})
        self.assertEqual(self.client.get('/api/state').status_code, 404)


class TestNewerDbReadOnly(StorageTestBase):
    """库由更新版本的程序写入（user_version 更高）：当前版本只能读不能写。"""

    def bump_version(self, version: int = 99) -> None:
        conn = sqlite3.connect(self.db_path())
        try:
            conn.execute(f'PRAGMA user_version = {version}')
            conn.commit()
        finally:
            conn.close()

    def test_db_tx_refused(self):
        projects_repo.create_project({'id': 'p1'})
        self.bump_version()
        with self.assertRaises(db.ReadOnlyError):
            with db.tx() as conn:
                conn.execute("DELETE FROM projects WHERE id = 'p1'")
        self.assertEqual([p['id'] for p in storage.load()['projects']], ['p1'], '只读模式下不许写')

    def test_entity_api_returns_409_newer(self):
        client = create_app().test_client()
        projects_repo.create_project({'id': 'p1'})
        self.bump_version()
        res = client.post('/api/projects', json={'name': '新项目'})
        self.assertEqual(res.status_code, 409)
        body = res.get_json()
        self.assertTrue(body['conflict'])
        self.assertEqual(body['reason'], 'newer')

    def test_reads_still_work(self):
        projects_repo.create_project({'id': 'p1', 'name': '项目一'})
        self.bump_version()
        self.assertEqual(storage.load()['projects'][0]['id'], 'p1')
        self.assertEqual(storage.meta()['revision'], 1)


class TestMetaApi(StorageTestBase):
    def setUp(self):
        super().setUp()
        self.client = create_app().test_client()

    def test_meta_reports_revision_and_state_mtime(self):
        self.client.post('/api/projects', json={'id': 'p1', 'name': '项目一'})
        meta = self.client.get('/api/state/meta').get_json()
        self.assertEqual(meta['revision'], 1)
        self.assertTrue(meta['mtime'], '主存档写入时间要非空，前端拿它当基准')

    def test_meta_tracks_appended_tables_but_not_raw_sql(self):
        projects_repo.create_project({'id': 'p1', 'plans': []})
        with db.tx() as conn:
            conn.execute(
                "INSERT INTO plans(id, project_id, group_id, sort, name, config_json, data_json, rev, created_at, updated_at) "
                "VALUES('plan-1', 'p1', NULL, 0, '方案', '{}', NULL, 1, 0, 0)"
            )
        before = self.client.get('/api/state/meta').get_json()
        history.add({'projectId': 'p1', 'at': 1, 'name': 'x'})
        plan_runs.record_run({'planId': 'plan-1', 'projectId': 'p1', 'at': 1})
        after = self.client.get('/api/state/meta').get_json()
        # 历史与运行记录进变更流了：版本号会往前走（多窗口据此同步）
        self.assertGreater(after['revision'], before['revision'])
        self.assertTrue(after['mtime'])
        # 绕开 repo 直接写表：不进变更流，版本号不动
        with db.tx() as conn:
            conn.execute(
                "INSERT INTO plans(id, project_id, group_id, sort, name, config_json, data_json, rev, created_at, updated_at) "
                "VALUES('plan-2', 'p1', NULL, 0, '方案2', '{}', NULL, 1, 0, 0)"
            )
        raw = self.client.get('/api/state/meta').get_json()
        self.assertEqual(raw['revision'], after['revision'])
        self.assertEqual(raw['mtime'], after['mtime'])


class TestHealthApi(StorageTestBase):
    def test_health_reports_db_path(self):
        client = create_app().test_client()
        body = client.get('/api/health').get_json()
        self.assertTrue(body['ok'])
        self.assertEqual(body['dataFile'], db.db_file())
        self.assertEqual(body['dbFile'], db.db_file())
        self.assertTrue(body['dataFile'].endswith('postmax.db'))


if __name__ == '__main__':
    unittest.main()
