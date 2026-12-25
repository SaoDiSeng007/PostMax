"""SQLite 薄封装（backend/db.py）的测试：初始化、事务回滚、坏库改名、新版本只读、并发写。"""
from __future__ import annotations

import os
import shutil
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock

from backend import config, db, storage
from backend.repo import projects as projects_repo


class DbTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-db-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)

    def user_version(self, path: str | None = None) -> int:
        conn = sqlite3.connect(path or db.db_file())
        try:
            return int(conn.execute('PRAGMA user_version').fetchone()[0])
        finally:
            conn.close()

    def project_ids(self) -> list[str]:
        with db.reading() as conn:
            return [r['id'] for r in conn.execute('SELECT id FROM projects ORDER BY sort, id')]


class TestEnsureReady(DbTestBase):
    def test_creates_schema_and_meta_defaults(self):
        db.ensure_ready()
        self.assertTrue(os.path.exists(db.db_file()))
        self.assertEqual(self.user_version(), db.DB_SCHEMA_VERSION)
        with db.reading() as conn:
            tables = {r['name'] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertTrue({
                'meta', 'prefs', 'projects', 'dirs', 'requests', 'plan_groups', 'plans',
                'plan_steps', 'public_scripts', 'environments', 'history', 'plan_runs',
                'capture_records', 'changes',
            } <= tables)
            self.assertNotIn('state', tables, 'v2 不再有整份 state 表')
            self.assertEqual(db.meta_get_int(conn, 'revision', -1), 0)
            self.assertEqual(db.meta_get_int(conn, 'change_seq', -1), 0)
            self.assertEqual(db.meta_get_int(conn, 'store_version', -1), storage.SCHEMA_VERSION)
            self.assertEqual(db.meta_get_int(conn, 'state_updated_at', -1), 0)

    def test_idempotent(self):
        db.ensure_ready()
        projects_repo.create_project({'id': 'p1', 'name': '项目一'})
        db.ensure_ready()
        db.ensure_ready()
        self.assertEqual(self.project_ids(), ['p1'])

    def test_empty_db_file_is_initialised(self):
        os.makedirs(os.path.dirname(db.db_file()), exist_ok=True)
        open(db.db_file(), 'wb').close()
        db.ensure_ready()
        self.assertEqual(self.user_version(), db.DB_SCHEMA_VERSION)

    def test_corrupt_db_renamed_and_rebuilt(self):
        db.ensure_ready()
        path = db.db_file()
        for suffix in ('', '-wal', '-shm'):
            try:
                os.remove(path + suffix)
            except OSError:
                pass
        with open(path, 'w', encoding='utf-8') as f:
            f.write('garbage, not a database')
        db.reset_ready_cache()
        db.ensure_ready()
        names = os.listdir(os.path.dirname(path))
        self.assertTrue(any(n.startswith('postmax.db.bad-') for n in names), names)
        self.assertEqual(self.user_version(), db.DB_SCHEMA_VERSION)
        self.assertEqual(self.project_ids(), [])


class TestTransactions(DbTestBase):
    def test_tx_rolls_back_on_error(self):
        db.ensure_ready()
        with self.assertRaises(RuntimeError):
            with db.tx() as conn:
                conn.execute(
                    "INSERT INTO prefs(key, value, updated_at) VALUES('activeEnvId', '\"half\"', 0)"
                )
                db.meta_set(conn, 'revision', 99)
                raise RuntimeError('boom')
        with db.reading() as conn:
            self.assertIsNone(conn.execute("SELECT 1 FROM prefs WHERE key = 'activeEnvId'").fetchone())
            self.assertEqual(db.meta_get_int(conn, 'revision', -1), 0)

    def test_concurrent_tx_serialised(self):
        db.ensure_ready()
        errors = []

        def worker():
            try:
                for _ in range(20):
                    with db.tx() as conn:
                        current = db.meta_get_int(conn, 'revision', 0)
                        db.meta_set(conn, 'revision', current + 1)
            except Exception as e:  # noqa: BLE001
                errors.append(e)

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        with db.reading() as conn:
            self.assertEqual(db.meta_get_int(conn, 'revision', 0), 40)


class TestNewerDb(DbTestBase):
    def bump(self, version: int = 99) -> None:
        conn = sqlite3.connect(db.db_file())
        try:
            conn.execute(f'PRAGMA user_version = {version}')
            conn.commit()
        finally:
            conn.close()

    def test_is_newer_and_tx_refused(self):
        projects_repo.create_project({'id': 'p1', 'name': '项目一'})
        self.assertFalse(db.is_newer())
        self.bump()
        self.assertTrue(db.is_newer())
        db.ensure_ready()  # 不报错、不改库
        self.assertEqual(self.user_version(), 99)
        with self.assertRaises(db.ReadOnlyError):
            with db.tx() as conn:
                conn.execute('DELETE FROM projects')
        # 读照常
        self.assertEqual(projects_repo.get_project_bundle('p1')['project']['name'], '项目一')
        self.assertEqual(storage.meta()['revision'], 1)


class TestCheckpoint(DbTestBase):
    def test_wal_mode_and_checkpoint_keeps_data_in_single_file(self):
        projects_repo.create_project({'id': 'p1', 'name': 'P1'})
        projects_repo.create_project({'id': 'p2', 'name': 'P2'})
        conn = sqlite3.connect(db.db_file())
        try:
            mode = conn.execute('PRAGMA journal_mode').fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(str(mode).lower(), 'wal')
        db.checkpoint()
        wal = db.db_file() + '-wal'
        self.assertFalse(os.path.exists(wal) and os.path.getsize(wal) > 0, 'checkpoint 后 WAL 应被清空')
        # 主库文件本身自包含：不带 -wal 单独拷走也能读到最新数据
        conn = sqlite3.connect(db.db_file())
        try:
            ids = [r[0] for r in conn.execute('SELECT id FROM projects ORDER BY id')]
        finally:
            conn.close()
        self.assertEqual(ids, ['p1', 'p2'])


class TestHotSwapDb(DbTestBase):
    def test_replacing_db_with_v1_while_running_upgrades_without_restart(self):
        import json

        projects_repo.create_project({'id': 'p-old', 'name': '旧项目'})
        projects_repo.bootstrap()  # 让 _ready_paths 记下当前库路径

        v1_file = os.path.join(self.dir, 'incoming-v1.db')
        conn = sqlite3.connect(v1_file)
        try:
            for stmt in db.LEGACY_V1_DDL.split(';'):
                if stmt.strip():
                    conn.execute(stmt)
            conn.execute('PRAGMA user_version = 1')
            payload = [{
                'id': 'p-swapped', 'name': '换进来的项目',
                'dirs': [{'id': 'd1', 'name': '目录1'}],
                'requests': [{'id': 'r1', 'name': '接口1', 'dirId': 'd1'}],
                'plans': [],
            }]
            conn.execute(
                'INSERT INTO state(key, value, rev, updated_at) VALUES(?, ?, 1, 1)',
                ('projects', json.dumps(payload, ensure_ascii=False)),
            )
            conn.commit()
        finally:
            conn.close()

        db.checkpoint()
        os.replace(v1_file, db.db_file())
        for suffix in ('-wal', '-shm'):
            side = db.db_file() + suffix
            if os.path.exists(side):
                os.remove(side)

        # 不调用 reset_ready_cache、不重启：直接按运行中的读路径读库
        boot = projects_repo.bootstrap()
        self.assertEqual([p['id'] for p in boot['projects']], ['p-swapped'])
        self.assertEqual(boot['projects'][0]['counts'], {'dirs': 1, 'requests': 1, 'plans': 0})
        self.assertEqual(self.user_version(), db.DB_SCHEMA_VERSION)
        self.assertTrue(os.path.exists(db.db_file() + '.v1'))


if __name__ == '__main__':
    unittest.main()
