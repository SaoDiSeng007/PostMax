"""旧 JSON → SQLite 迁移脚本（backend/migrate_sqlite.py）的测试。"""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from backend import capture, config, db, history, migrate_sqlite, plan_runs, storage


class MigrateTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-mig-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        self.data = os.path.join(self.dir, 'data')
        os.makedirs(self.data, exist_ok=True)

    def write(self, name, obj, encoding='utf-8'):
        path = os.path.join(self.data, name)
        with open(path, 'w', encoding=encoding) as f:
            if isinstance(obj, str):
                f.write(obj)
            else:
                json.dump(obj, f, ensure_ascii=False)
        return path

    def path(self, name):
        return os.path.join(self.data, name)

    def db_exists(self):
        return os.path.exists(db.db_file())

    def rows(self, sql, args=()):
        with db.reading() as conn:
            return [dict(r) for r in conn.execute(sql, args).fetchall()]

    def seed_rich(self):
        self.big_body = 'x' * (history.HISTORY_BODY_LIMIT + 50)
        self.write('data.json', {
            'version': 2,
            'revision': 12,
            'projects': [
                {'id': 'p1', 'name': '项目一', 'dirs': [], 'requests': [],
                 'plans': [{'id': 'plan-1', 'name': '方案一', 'steps': []}]},
                {'id': 'p2', 'name': '项目二', 'dirs': [], 'requests': []},
                {'id': 'p3', 'name': '项目三', 'dirs': [], 'requests': []},
            ],
            'environments': [{'id': 'e1', 'name': 'dev', 'groups': [], 'users': []},
                             {'id': 'e2', 'name': 'prod', 'groups': [], 'users': []}],
            'activeEnvId': 'e1',
            'activeUserId': 'u1',
            'settings': {'theme': 'dark'},
            'keyRevisions': {'projects': 5, 'environments': 2},
            'futureField': {'keep': [1, 2, 3]},
        })
        self.write('history.json', {'version': 1, 'entries': [
            {'id': 'h1', 'projectId': 'p1', 'at': 300, 'requestId': 'r1', 'name': '登录',
             'method': 'POST', 'url': 'https://x.test/login', 'status': 200, 'time': 15.5,
             'request': {'id': 'r1'}, 'detail': {'status': 200, 'body': self.big_body},
             'assertions': [{'ok': True}], 'extracts': []},
            {'projectId': 'p1', 'at': 200, 'requestId': 'r2', 'name': '没 id 的', 'method': 'GET',
             'url': 'https://x.test/a', 'detail': {'status': 500, 'body': 'err'}},
            {'id': 'h3', 'projectId': 'p2', 'at': 100, 'requestId': 'r3', 'name': 'b', 'method': 'GET',
             'url': 'https://x.test/b'},
        ]})
        self.write('plan-runs.json', {'version': 1, 'runs': {
            'plan-1': [
                {'jobId': 'run-100', 'planId': 'plan-1', 'projectId': 'p1', 'at': 100,
                 'status': 'done', 'rows': [{'no': 1, 'status': 'ok', 'steps': []}], 'shared': []},
                {'jobId': 'run-90', 'planId': 'plan-1', 'projectId': 'p1', 'at': 90,
                 'status': 'failed', 'rows': [], 'shared': []},
            ],
        }})
        self.write('capture.json', {'version': 1, 'records': {
            'p1': [
                {'id': 'cap-s-1', 'projectId': 'p1', 'sourceItemId': 'cap-1', 'name': '登录',
                 'type': 'fetch', 'preflight': False, 'savedAt': 1000, 'updatedAt': 1000,
                 'request': {'id': 'cap-s-1', 'name': '登录', 'method': 'POST', 'url': 'https://x.test/login'},
                 'captured': {'status': 200, 'body': '{"code":0}'}},
            ],
            'p2': [
                {'id': 'cap-s-2', 'projectId': 'p2', 'name': '列表', 'savedAt': 2000,
                 'request': {'id': 'cap-s-2', 'name': '列表', 'method': 'GET', 'url': 'https://x.test/list'}},
            ],
        }})


class TestFullMigration(MigrateTestBase):
    def test_imports_everything_and_verifies(self):
        self.seed_rich()
        data_sha = migrate_sqlite._sha256(self.path('data.json'))
        report = migrate_sqlite.migrate(self.dir)

        self.assertTrue(report['ok'], report)
        self.assertEqual(report['dropped'],
                         {'history': 0, 'planRuns': 0, 'captureRecords': 0, 'environments': 0})
        self.assertTrue(report['verified']['ok'])
        self.assertEqual(report['imported']['projects'], 3)
        self.assertEqual(report['imported']['plans'], 1)
        self.assertEqual(report['imported']['environments'], 2)
        self.assertEqual(report['imported']['unknownStateKeys'], 1)
        self.assertEqual(report['imported']['history'], 3)
        self.assertEqual(report['imported']['planRuns'], 2)
        self.assertEqual(report['imported']['captureRecords'], 2)
        self.assertTrue(any('缺少 id' in w for w in report['warnings']))

        # 主存档
        data = storage.load()
        self.assertEqual(data['version'], 2)
        self.assertEqual(data['revision'], 12)
        self.assertEqual([p['id'] for p in data['projects']], ['p1', 'p2', 'p3'])
        self.assertEqual(data['activeEnvId'], 'e1')
        self.assertEqual(data['settings'], {'theme': 'dark'})
        self.assertEqual(data['futureField'], {'keep': [1, 2, 3]})
        self.assertNotIn('history', data)
        self.assertNotIn('planRuns', data)

        # 历史：最新在前；正文截断；缺 id 的补了 id
        entries = history.list_entries()
        self.assertEqual([e['at'] for e in entries], [300, 200, 100])
        self.assertEqual(entries[0]['id'], 'h1')
        self.assertEqual(entries[0]['method'], 'POST')
        self.assertEqual(entries[0]['detail']['body'], self.big_body[:history.HISTORY_BODY_LIMIT])
        self.assertTrue(entries[0]['detail']['bodyClipped'])
        self.assertEqual(entries[0]['assertions'], [{'ok': True}])
        self.assertTrue(entries[1]['id'].startswith('h-'))
        self.assertEqual(entries[1]['detail']['body'], 'err')
        self.assertEqual([e['id'] for e in history.list_entries('p2')], ['h3'])

        # 运行记录
        runs = plan_runs.load_all()
        self.assertEqual([r['at'] for r in runs['plan-1']], [100, 90])
        self.assertEqual(runs['plan-1'][0]['jobId'], 'run-100')
        self.assertEqual(plan_runs.find_by_job('run-90', 'plan-1')['status'], 'failed')

        # 抓包保存记录
        cap_rows = self.rows('SELECT * FROM capture_records ORDER BY saved_at DESC')
        self.assertEqual([r['id'] for r in cap_rows], ['cap-s-2', 'cap-s-1'])
        self.assertEqual(cap_rows[1]['name'], '登录')
        self.assertEqual(cap_rows[1]['source_item_id'], 'cap-1')
        self.assertEqual(json.loads(cap_rows[1]['record_json'])['captured']['body'], '{"code":0}')
        self.assertEqual(json.loads(cap_rows[0]['record_json'])['captured']['bodyMissing'], True)

    def test_backup_manifest_marker_and_legacy_removed(self):
        self.seed_rich()
        original = {n: migrate_sqlite._sha256(self.path(n))
                    for n in ('data.json', 'history.json', 'plan-runs.json', 'capture.json')}
        report = migrate_sqlite.migrate(self.dir)

        backup = report['backupDir']
        self.assertTrue(backup.startswith(os.path.join(self.data, 'backups', 'pre-sqlite-')))
        manifest = json.load(open(os.path.join(backup, 'manifest.json'), encoding='utf-8'))
        self.assertEqual(manifest['kind'], 'pre-sqlite')
        by_name = {f['name']: f for f in manifest['files']}
        for name, sha in original.items():
            self.assertEqual(by_name[name]['sha256'], sha, f'{name} 备份内容要与原文件一致')
            self.assertTrue(os.path.exists(os.path.join(backup, name)))
        self.assertTrue(os.path.exists(os.path.join(backup, 'README.txt')))
        self.assertEqual(manifest['revision'], 12)

        # 迁移成功后旧 JSON 删除、提示文件与报告落地
        for name in original:
            self.assertFalse(os.path.exists(self.path(name)), f'{name} 应已删除')
        self.assertEqual(sorted(report['removedLegacy']), sorted(original))
        self.assertTrue(os.path.exists(self.path('MIGRATED_TO_SQLITE.txt')))
        saved_report = json.load(open(self.path('migration-report.json'), encoding='utf-8'))
        self.assertTrue(saved_report['ok'])

    def test_migrated_db_works_with_runtime_modules(self):
        self.seed_rich()
        migrate_sqlite.migrate(self.dir)
        # 迁移之后照常读写
        history.add({'projectId': 'p1', 'at': 400, 'name': 'new'})
        self.assertEqual(len(history.list_entries()), 4)
        self.assertEqual(len(history.list_entries('p1')), 3)
        from backend.repo import projects as projects_repo
        updated = projects_repo.update_project('p1', {'name': '改名'})
        self.assertEqual(updated['project']['name'], '改名')
        self.assertGreater(storage.meta()['revision'], 12)
        mgr = capture.CaptureManager()
        self.assertEqual(len(mgr.saved_list('p1')), 1)
        self.assertEqual(mgr.saved_get('cap-s-1', 'p1')['name'], '登录')


class TestSourceShapes(MigrateTestBase):
    def test_v1_embedded_history_and_plan_runs(self):
        self.write('data.json', {
            'version': 1,
            'revision': 5,
            'projects': [{'id': 'p1', 'name': 'P',
                          'plans': [{'id': 'plan-1', 'name': '方案一', 'steps': []}]}],
            'environments': [],
            'history': [{'id': 'h1', 'projectId': 'p1', 'at': 1, 'request': {'id': 'r1'}}],
            'planRuns': {'plan-1': [{'at': 100, 'planId': 'plan-1', 'rows': []}]},
            'somethingNew': {'from': 'future'},
        })
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertEqual(report['source']['embedded'], {'history': 1, 'planRuns': 1})
        self.assertEqual([e['id'] for e in history.list_entries('p1')], ['h1'])
        self.assertEqual(plan_runs.load_all()['plan-1'][0]['at'], 100)
        data = storage.load()
        self.assertEqual(data['somethingNew'], {'from': 'future'})
        self.assertEqual(data['revision'], 5)
        self.assertNotIn('history', data)
        self.assertNotIn('planRuns', data)

    def test_separate_files_win_over_embedded(self):
        self.write('data.json', {
            'version': 1, 'projects': [{'id': 'p1', 'name': 'P'}],
            'history': [{'id': 'embedded', 'projectId': 'p1', 'at': 1}],
        })
        self.write('history.json', {'version': 1, 'entries': [
            {'id': 'file', 'projectId': 'p1', 'at': 2},
        ]})
        migrate_sqlite.migrate(self.dir)
        self.assertEqual([e['id'] for e in history.list_entries()], ['file'])

    def test_only_data_json(self):
        self.write('data.json', {'projects': [{'id': 'p1'}]})
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'])
        self.assertEqual([p['id'] for p in storage.load()['projects']], ['p1'])
        self.assertEqual(history.list_entries(), [])

    def test_no_files_at_all_creates_empty_db(self):
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertTrue(self.db_exists())
        data = storage.load()
        self.assertEqual(data['projects'], [])
        self.assertEqual(data['revision'], 0)
        self.assertEqual(data['version'], storage.SCHEMA_VERSION)

    def test_corrupt_files_are_reported_and_copied(self):
        self.write('data.json', {'projects': [{'id': 'p1'}]})
        self.write('history.json', '{broken json')
        self.write('capture.json', '[1, 2, 3]')
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertTrue(any('history.json' in w for w in report['warnings']))
        self.assertTrue(any('capture.json' in w for w in report['warnings']))
        names = os.listdir(self.data)
        self.assertTrue(any(n.startswith('history.json.bad-') for n in names), names)
        self.assertTrue(any(n.startswith('capture.json.bad-') for n in names), names)
        self.assertEqual([p['id'] for p in storage.load()['projects']], ['p1'])
        self.assertEqual(history.list_entries(), [])

    def test_corrupt_data_json(self):
        self.write('data.json', 'not json at all')
        self.write('history.json', {'version': 1, 'entries': [{'id': 'h1', 'at': 1}]})
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertTrue(any('data.json' in w for w in report['warnings']))
        self.assertEqual(storage.load()['projects'], [])
        self.assertEqual(len(history.list_entries()), 0, '没有项目可归属的历史按孤儿丢弃')
        self.assertEqual(report['dropped']['history'], 1)

    def test_unknown_keys_and_wrong_type_values(self):
        self.write('data.json', {
            'projects': 'oops',              # 类型不对：迁移原样入库，load() 时退回默认
            'settings': ['not', 'a', 'dict'],
            'futureField': {'keep': True},
            'keyRevisions': {'projects': 3, 'ghost': 1},
        })
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertTrue(any('ghost' in w for w in report['warnings']))
        data = storage.load()
        self.assertEqual(data['projects'], [], '类型不对（不是数组）按空项目列表处理')
        self.assertEqual(data['settings'], {})
        self.assertEqual(data['futureField'], {'keep': True})

    def test_bom_data_json(self):
        self.write('data.json', {'projects': [{'id': 'kept'}], 'revision': 2}, encoding='utf-8-sig')
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertEqual([p['id'] for p in storage.load()['projects']], ['kept'])
        self.assertEqual(storage.meta()['revision'], 2)

    def test_history_trim_and_plan_run_trim(self):
        self.write('data.json', {'projects': [
            {'id': 'p1', 'name': 'P', 'plans': [{'id': 'plan-1', 'name': '方案一'}]},
        ]})
        self.write('history.json', {'version': 1, 'entries': [
            {'id': f'h{i}', 'projectId': 'p1', 'at': i} for i in range(history.MAX_HISTORY + 50)
        ]})
        self.write('plan-runs.json', {'version': 1, 'runs': {'plan-1': [
            {'at': i, 'planId': 'plan-1'} for i in range(plan_runs.MAX_PLAN_RUNS + 2)
        ]}})
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertEqual(report['dropped']['history'], 50)
        self.assertEqual(report['dropped']['planRuns'], 2)
        entries = history.list_entries()
        self.assertEqual(len(entries), history.MAX_HISTORY)
        self.assertEqual(entries[0]['at'], history.MAX_HISTORY + 49)
        self.assertEqual(entries[-1]['at'], 50)
        runs = plan_runs.load_all()['plan-1']
        self.assertEqual(len(runs), plan_runs.MAX_PLAN_RUNS)
        self.assertEqual(runs[0]['at'], plan_runs.MAX_PLAN_RUNS + 1)
        self.assertTrue(any('按上限保留最新' in w for w in report['warnings']))

    def test_plan_run_duplicate_at_keeps_one(self):
        self.write('data.json', {'projects': [
            {'id': 'p1', 'name': 'P', 'plans': [{'id': 'plan-1', 'name': '方案一'}]},
        ]})
        self.write('plan-runs.json', {'runs': {'plan-1': [
            {'at': 5, 'planId': 'plan-1', 'status': 'first'},
            {'at': 5, 'planId': 'plan-1', 'status': 'second'},
            {'at': 'bad', 'planId': 'plan-1', 'status': 'third'},
        ]}})
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertEqual(sorted(r['at'] for r in self.rows('SELECT at FROM plan_runs')), [0, 5])
        runs = plan_runs.load_all()['plan-1']
        self.assertEqual([r['status'] for r in runs if r.get('status') == 'first'], ['first'])
        self.assertTrue(any('重复 at' in w for w in report['warnings']))

    def test_capture_over_limit_not_trimmed_and_bad_records_filtered(self):
        records = [{'id': f'cap-s-{i}', 'name': f'n{i}', 'savedAt': i,
                    'request': {'method': 'GET', 'url': f'https://x.test/{i}'}} for i in range(105)]
        records.append({'id': 'bad', 'name': 'no request'})
        self.write('data.json', {'projects': [{'id': 'p1'}]})
        self.write('capture.json', {'version': 1, 'records': {'p1': records}})
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertEqual(report['imported']['captureRecords'], 105, '迁移不按新建上限裁剪已有数据')
        self.assertEqual(report['dropped']['captureRecords'], 0)

    def test_capture_duplicate_id_keeps_first(self):
        self.write('data.json', {'projects': [{'id': 'p1'}]})
        self.write('capture.json', {'version': 1, 'records': {'p1': [
            {'id': 'dup', 'name': 'first', 'request': {'method': 'GET', 'url': 'https://x.test/'}},
            {'id': 'dup', 'name': 'second', 'request': {'method': 'GET', 'url': 'https://x.test/'}},
        ]}})
        report = migrate_sqlite.migrate(self.dir)
        self.assertTrue(report['ok'], report)
        self.assertEqual(report['imported']['captureRecords'], 1)
        self.assertTrue(any('重复 id' in w for w in report['warnings']))


class TestIdempotencyAndForce(MigrateTestBase):
    def test_second_run_is_skipped(self):
        self.seed_rich()
        first = migrate_sqlite.migrate(self.dir)
        self.assertTrue(first['ok'])
        second = migrate_sqlite.migrate(self.dir)
        self.assertTrue(second['ok'])
        self.assertTrue(second['skipped'])
        self.assertEqual(storage.load()['revision'], 12)
        self.assertEqual(len(history.list_entries()), 3)

    def test_force_rebuilds_and_keeps_old_db(self):
        self.seed_rich()
        migrate_sqlite.migrate(self.dir)
        history.add({'projectId': 'p1', 'at': 999, 'name': 'after-migration'})
        self.assertEqual(len(history.list_entries()), 4)

        # 用旧 JSON 重新放一份（模拟用户留了备份想重建）
        backup = os.path.join(self.data, 'backups')
        pre = sorted(n for n in os.listdir(backup) if n.startswith('pre-sqlite-'))[-1]
        for name in ('data.json', 'history.json', 'plan-runs.json', 'capture.json'):
            shutil.copy2(os.path.join(backup, pre, name), self.path(name))

        report = migrate_sqlite.migrate(self.dir, force=True)
        self.assertTrue(report['ok'], report)
        self.assertTrue(os.path.exists(report['replacedDb']))
        self.assertTrue(report['replacedDb'].startswith(os.path.join(backup, 'pre-reimport-')))
        self.assertEqual(len(history.list_entries()), 3, '重建后回到旧 JSON 的状态')


class TestDryRunAndAborts(MigrateTestBase):
    def test_dry_run_writes_nothing(self):
        self.seed_rich()
        before = sorted(os.listdir(self.data))
        report = migrate_sqlite.migrate(self.dir, dry_run=True)
        self.assertTrue(report['ok'], report)
        self.assertTrue(report['dryRun'])
        self.assertTrue(report['verified']['ok'])
        self.assertEqual(sorted(os.listdir(self.data)), before, 'dry-run 不能写任何文件')
        self.assertFalse(self.db_exists())
        self.assertFalse(os.path.exists(os.path.join(self.data, 'backups')))
        self.assertFalse(os.path.exists(self.path('migration-report.json')))
        self.assertEqual(report['backupDir'], '')

    def test_verify_failure_leaves_nothing(self):
        self.seed_rich()
        with mock.patch.object(migrate_sqlite, '_verify', return_value=['history h1 回读不一致']):
            report = migrate_sqlite.migrate(self.dir)
        self.assertFalse(report['ok'])
        self.assertIn('校验不通过', report['error'])
        self.assertFalse(self.db_exists(), '校验不过不能产生正式库')
        self.assertFalse(os.path.exists(db.db_file() + '.migrating'), '临时库要清掉')
        self.assertTrue(os.path.exists(self.path('data.json')), '旧文件原样留着')
        self.assertTrue(os.path.exists(self.path('history.json')))

    def test_source_changed_during_migration_aborts(self):
        self.seed_rich()
        real_verify = migrate_sqlite._verify

        def tamper(*args, **kwargs):
            with open(self.path('data.json'), 'a', encoding='utf-8') as f:
                f.write(' ')
            return real_verify(*args, **kwargs)

        with mock.patch.object(migrate_sqlite, '_verify', side_effect=tamper):
            with self.assertRaises(migrate_sqlite.MigrationAborted):
                migrate_sqlite.migrate(self.dir)
        self.assertFalse(self.db_exists())
        self.assertFalse(os.path.exists(db.db_file() + '.migrating'))
        self.assertTrue(os.path.exists(self.path('data.json')))

    def test_newer_db_is_not_overwritten(self):
        self.write('data.json', {'projects': [{'id': 'from-json'}]})
        migrate_sqlite.migrate(self.dir)
        import sqlite3

        conn = sqlite3.connect(db.db_file())
        try:
            conn.execute('PRAGMA user_version = 99')
            conn.commit()
        finally:
            conn.close()
        with self.assertRaises(migrate_sqlite.MigrationAborted):
            migrate_sqlite.migrate(self.dir, force=True)
        self.assertEqual([p['id'] for p in storage.load()['projects']], ['from-json'])

    def test_cli_exit_codes(self):
        self.seed_rich()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = migrate_sqlite.main(['--data-dir', self.dir, '--dry-run'])
        self.assertEqual(code, 0)
        self.assertIn('dry-run', buf.getvalue())
        self.assertFalse(self.db_exists())

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = migrate_sqlite.main(['--data-dir', self.dir])
        self.assertEqual(code, 0)
        self.assertTrue(self.db_exists())

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = migrate_sqlite.main(['--data-dir', self.dir])  # 第二次：幂等跳过
        self.assertEqual(code, 0)
        self.assertIn('跳过导入', buf.getvalue())

        with self.assertRaises(SystemExit) as ctx:
            with contextlib.redirect_stderr(io.StringIO()):
                migrate_sqlite.main(['--data-dir', self.dir, '--bogus'])
        self.assertEqual(ctx.exception.code, 2)


class TestRollbackFromBackup(MigrateTestBase):
    def test_backup_restores_original_json(self):
        self.seed_rich()
        original = open(self.path('data.json'), encoding='utf-8').read()
        report = migrate_sqlite.migrate(self.dir)
        for suffix in ('', '-wal', '-shm'):
            try:
                os.remove(db.db_file() + suffix)
            except OSError:
                pass
        for name in ('data.json', 'history.json', 'plan-runs.json', 'capture.json'):
            shutil.copy2(os.path.join(report['backupDir'], name), self.path(name))
        raw = config.read_json_file(self.path('data.json'))
        self.assertEqual(raw['revision'], 12)
        self.assertEqual(len(raw['projects']), 3)
        self.assertEqual(open(self.path('data.json'), encoding='utf-8').read(), original)


class TestAutoMigration(MigrateTestBase):
    def test_startup_migrates_legacy_json(self):
        from backend.app import create_app

        self.seed_rich()
        client = create_app().test_client()
        self.assertTrue(self.db_exists())
        self.assertFalse(os.path.exists(self.path('data.json')), '自动迁移后旧 JSON 删除')
        body = client.get('/api/bootstrap').get_json()
        self.assertEqual(body['seq'], 12)
        self.assertEqual(len(body['projects']), 3)
        self.assertEqual(len(client.get('/api/history').get_json()['entries']), 3)

    def test_no_auto_migrate_env_keeps_legacy_files(self):
        from backend.app import create_app

        self.write('data.json', {'projects': [{'id': 'p1'}], 'revision': 3})
        with mock.patch.dict(os.environ, {'POSTMAX_NO_AUTO_MIGRATE': '1'}):
            create_app()
        self.assertTrue(self.db_exists())
        self.assertTrue(os.path.exists(self.path('data.json')), '关掉自动迁移时旧文件原样留着')
        self.assertEqual(storage.load()['projects'], [], '此时是空库')
        self.assertFalse(os.path.exists(os.path.join(self.data, 'backups')))


if __name__ == '__main__':
    unittest.main()
