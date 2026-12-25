"""并发写测试：多线程 / 多进程同时写同一个库。"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

from backend import config, db, history
from backend.repo import common as repo_common
from backend.repo import projects as projects_repo
from helpers_db import seed_state

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class ConcurrencyTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-conc-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        # 历史和环境的写入对项目有外键：先建好 p1 / p0
        seed_state({'projects': [
            {'id': 'p1', 'name': '项目一'},
            {'id': 'p0', 'name': '项目零'},
        ]})

    def rows(self, sql, args=()):
        with db.reading() as conn:
            return [dict(r) for r in conn.execute(sql, args).fetchall()]


class TestThreads(ConcurrencyTestBase):
    def test_concurrent_history_add(self):
        errors = []

        def worker(offset):
            try:
                for i in range(100):
                    history.add({'projectId': 'p1', 'at': offset + i, 'name': f'n{offset + i}'})
            except Exception as e:  # noqa: BLE001
                errors.append(e)

        threads = [threading.Thread(target=worker, args=(offset,)) for offset in (0, 1000)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(history.list_entries()), history.MAX_HISTORY)

    def test_concurrent_prefs_different_keys_both_succeed(self):
        projects_repo.save_prefs({'activeEnvId': ''})
        barrier = threading.Barrier(2)
        errors = []

        def save(payload):
            try:
                barrier.wait()
                projects_repo.save_prefs(payload)
            except Exception as e:  # noqa: BLE001
                errors.append(e)

        t1 = threading.Thread(target=save, args=({'activeEnvId': 'e1'},))
        t2 = threading.Thread(target=save, args=({'settings': {'theme': 'dark'}},))
        t1.start(); t2.start(); t1.join(); t2.join()
        self.assertEqual(errors, [])
        prefs = projects_repo.get_prefs()
        self.assertEqual(prefs['activeEnvId'], 'e1')
        self.assertEqual(prefs['settings'], {'theme': 'dark'}, '改不同偏好键不该互相覆盖')

    def test_concurrent_same_entity_rev_one_wins_one_conflicts(self):
        base_rev = projects_repo.get_project_bundle('p1')['project']['rev']
        barrier = threading.Barrier(2)
        outcome = []

        def update(value):
            barrier.wait()
            try:
                projects_repo.update_project('p1', {'name': value, 'baseRev': base_rev})
                outcome.append(('ok', value))
            except repo_common.Conflict as e:
                outcome.append(('conflict', e.code))

        t1 = threading.Thread(target=update, args=('项目甲',))
        t2 = threading.Thread(target=update, args=('项目乙',))
        t1.start(); t2.start(); t1.join(); t2.join()
        self.assertEqual([k for k, _ in outcome].count('ok'), 1)
        self.assertEqual([k for k, _ in outcome].count('conflict'), 1)
        winners = [v for k, v in outcome if k == 'ok']
        self.assertEqual(projects_repo.get_project_bundle('p1')['project']['name'], winners[0])


class TestProcesses(ConcurrencyTestBase):
    def test_two_processes_write_history_concurrently(self):
        script = (
            'from backend import history\n'
            'for i in range(50):\n'
            "    history.add({'projectId': 'p1', 'at': 1000 + i, 'name': 'proc'})\n"
        )
        env = dict(os.environ)
        env['POSTMAX_DATA_DIR'] = self.dir
        env['PYTHONPATH'] = REPO_ROOT
        proc = subprocess.Popen([sys.executable, '-c', script], cwd=REPO_ROOT, env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        for i in range(50):
            history.add({'projectId': 'p1', 'at': 2000 + i, 'name': 'main'})
        out, err = proc.communicate(timeout=60)
        self.assertEqual(proc.returncode, 0, err.decode('utf-8', 'replace'))
        rows = self.rows('SELECT COUNT(*) AS n FROM history')
        self.assertEqual(rows[0]['n'], 100, '两个进程各写 50 条，一条都不能少')


if __name__ == '__main__':
    unittest.main()
