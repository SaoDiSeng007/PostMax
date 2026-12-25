"""2026-12-24 代码审查修复的后端回归测试（存储 / 迁移 / 引擎 / 历史 / 抓包 / 进程 / CDP / 关机）。"""
from __future__ import annotations

import json
import math
import os
import sqlite3
import struct
import tempfile
import shutil
import unittest
from unittest import mock

from backend import app as app_mod
from backend import browser, capture_parse as cp, config, db, history, migrate_sqlite, plan_runs
from backend.cdp import CDPClosed, MAX_FRAME_BYTES, _WebSocketTransport
from backend.engine import assertions, jsutil, scripts, vars as vars_mod
from backend.repo import common as repo_common
from backend.repo import projects as projects_repo


class BaseDirTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-review-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)


class TestReadingSnapshotAndReadonly(BaseDirTest):
    def test_reading_shares_snapshot_and_forbids_writes(self):
        db.ensure_ready()
        projects_repo.create_project({'id': 'p1', 'name': '旧名'})
        with db.reading() as conn:
            before = conn.execute('SELECT name FROM projects WHERE id = ?', ('p1',)).fetchone()['name']
            # WAL 下另一个写事务提交后，reading 内第二次读仍应看到同一快照
            projects_repo.update_project('p1', {'name': '新名'})
            after = conn.execute('SELECT name FROM projects WHERE id = ?', ('p1',)).fetchone()['name']
            self.assertEqual(before, '旧名')
            self.assertEqual(after, '旧名', 'reading 内多语句应共享同一快照')
            with self.assertRaises(sqlite3.OperationalError):
                conn.execute("UPDATE projects SET name = 'x' WHERE id = 'p1'")
        # reading 连接关闭后无残留写事务锁，新读取拿到新值
        with db.reading() as conn:
            self.assertEqual(conn.execute('SELECT name FROM projects WHERE id = ?', ('p1',)).fetchone()['name'], '新名')


class TestEnsureReadyCorruptHandling(BaseDirTest):
    def test_non_corrupt_database_error_does_not_rename_healthy_db(self):
        db.ensure_ready()
        db_path = db.db_file()
        with open(db_path, 'rb') as f:
            before_bytes = f.read()
        with mock.patch.object(db, '_open', side_effect=sqlite3.OperationalError('database is locked')):
            with self.assertRaises(RuntimeError):
                db.ensure_ready()
        self.assertTrue(os.path.exists(db_path), '临时锁冲突不能改名健康库')
        with open(db_path, 'rb') as f:
            self.assertEqual(f.read(), before_bytes)
        bad = [n for n in os.listdir(os.path.dirname(db_path)) if '.bad-' in n]
        self.assertEqual(bad, [])

    def test_corrupt_rename_rolls_back_moved_files_on_oserror(self):
        data_dir = os.path.join(self.dir, 'data')
        os.makedirs(data_dir, exist_ok=True)
        path = os.path.join(data_dir, 'broken.db')
        for suffix in ('-wal', '-shm', ''):
            with open(path + suffix, 'wb') as f:
                f.write(b'data' + suffix.encode())

        real_replace = os.replace
        calls = []

        def fake_replace(src, dst):
            # 仅在「移动主库到 .bad 目标」时抛错；回滚搬回原位时正常执行
            if src == path and '.bad-' in dst:
                raise OSError('simulated rename failure')
            return real_replace(src, dst)

        with mock.patch('os.replace', side_effect=fake_replace):
            with self.assertRaises(RuntimeError):
                db._corrupt_rename(path)
        for suffix in ('-wal', '-shm', ''):
            self.assertTrue(os.path.exists(path + suffix), f'{path + suffix} 应留在原位')
            with open(path + suffix, 'rb') as f:
                self.assertEqual(f.read(), b'data' + suffix.encode())
        leftover = [n for n in os.listdir(data_dir) if '.bad-' in n]
        self.assertEqual(leftover, [], '回滚后不应残留 .bad 文件')


class TestMigrationSanitize(BaseDirTest):
    def test_migrate_dirty_tree_succeeds_and_verifies_counts(self):
        data_dir = os.path.join(self.dir, 'data')
        os.makedirs(data_dir, exist_ok=True)
        dirty_project = {
            'id': 'p1', 'name': '脏数据项目',
            'dirs': [
                {'id': 'd1', 'name': 'A', 'parentId': 'd2'},
                {'id': 'd2', 'name': 'B', 'parentId': 'd1'},  # 与 d1 成环
                {'id': 'd3', 'name': 'C', 'parentId': 'ghost'},  # 悬空父目录
                'not-a-dict', {'name': '缺id'}, {'id': 'd1', 'name': '重复id'},
            ],
            'requests': [
                {'id': 'r1', 'name': '接口1', 'url': '/a', 'dirId': 'missing-dir'},
                {'id': 'r1', 'name': '接口1重复', 'url': '/b'},
            ],
            'plans': [
                {
                    'id': 'pl1', 'name': '方案1', 'groupId': 'no-group',
                    'steps': [
                        'bad-step',
                        {'id': 's1', 'requestId': 'r1'},
                        {'id': 's1', 'requestId': 'r1'},
                        {'requestId': 'r1'},
                    ],
                },
            ],
            'planGroups': [{'id': 'pg1', 'name': 'G'}, {'id': 'pg1', 'name': 'G2'}],
            'publicScripts': [{'id': 'sc1', 'name': 'S'}, {'id': 'sc1', 'name': 'S'}],
        }
        with open(os.path.join(data_dir, 'data.json'), 'w', encoding='utf-8') as f:
            json.dump({'projects': [dirty_project]}, f, ensure_ascii=False)

        report = migrate_sqlite.migrate(base_dir=self.dir, backup=False)
        self.assertTrue(report['ok'], f'迁移应成功：{report.get("error")} {report.get("warnings")}')
        self.assertEqual(report['imported']['requests'], 1)
        self.assertEqual(report['imported']['plans'], 1)

        with db.reading() as conn:
            dirs = {r['id']: dict(r) for r in conn.execute('SELECT * FROM dirs')}
            self.assertEqual(set(dirs), {'d1', 'd2', 'd3'})
            # 断环与悬空父目录引用被清掉
            self.assertIn(dirs['d3']['parent_id'] if 'parent_id' in dirs['d3'] else dirs['d3']['parentId'], (None, ''))
            req = conn.execute('SELECT dir_id, doc_json FROM requests WHERE id = ?', ('r1',)).fetchone()
            self.assertIsNotNone(req)
            cols = req.keys()
            dir_val = req['dir_id'] if 'dir_id' in cols else json.loads(req['doc_json']).get('dirId')
            self.assertFalse(dir_val, f'悬空 dirId 应清空，实际为 {dir_val!r}')
            step_rows = list(conn.execute('SELECT id FROM plan_steps WHERE plan_id = ?', ('pl1',)))
            step_ids = [r['id'] for r in step_rows]
            self.assertEqual(len(step_ids), 3, '3 个合法 dict 步骤入库')
            self.assertEqual(len(set(step_ids)), 3, '步骤 id 全局唯一不冲突')


class TestEngineReviewFixes(unittest.TestCase):
    def test_js_number_overflow_returns_inf(self):
        self.assertEqual(jsutil.js_number(10 ** 400), math.inf)
        self.assertEqual(jsutil.js_number(-(10 ** 400)), -math.inf)

    def test_schema_required_on_empty_object(self):
        resp = {'status': 200, 'body': json.dumps({'obj': {}, 'arr': []}), 'headers': []}
        r_obj = assertions.run_assertions(
            [{'target': 'json', 'path': 'obj', 'op': 'schema', 'expect': json.dumps({'required': ['a']})}], resp
        )[0]
        self.assertFalse(r_obj['ok'], '空对象 {} 也必须校验 required（不能被 falsy 跳过）')
        # JSON Schema 中 required 只约束 object，数组 [] 不适用 required，不会误报
        r_arr = assertions.run_assertions(
            [{'target': 'json', 'path': 'arr', 'op': 'schema', 'expect': json.dumps({'required': ['a']})}], resp
        )[0]
        self.assertTrue(r_arr['ok'])

    def test_huge_int_actual_does_not_raise_or_500(self):
        resp = {'status': 200, 'body': '{"n": ' + '9' * 400 + '}', 'headers': []}
        out = assertions.run_assertions(
            [
                {'target': 'json', 'path': 'n', 'op': 'gt', 'expect': '1'},
                {'target': 'json', 'path': 'n', 'op': 'eq', 'expect': '1'},
            ],
            resp,
        )
        self.assertEqual(len(out), 2)
        self.assertTrue(all(isinstance(x, dict) and 'ok' in x for x in out))
        # 超长 actual 预览被截断，避免嵌进 plan_runs.assertions 撑爆落盘
        long_resp = {'status': 200, 'body': 'x' * 10000, 'headers': []}
        big = assertions.run_assertions([{'target': 'body', 'op': 'eq', 'expect': 'y'}], long_resp)[0]
        self.assertFalse(big['ok'])
        self.assertLess(len(str(big.get('actual'))), 5000)

    def test_sandbox_env_get_prototype_key_returns_undefined(self):
        run = scripts.run_script("env.set('proto', String(env.get('toString'))); env.set('ok', env.get('real'));", {'real': '1'})
        self.assertTrue(run['ok'], run.get('error'))
        self.assertEqual(run['changes'].get('proto'), 'undefined')
        self.assertEqual(run['changes'].get('ok'), '1')

    def test_final_url_encodes_query_var_values_only(self):
        url = vars_mod.final_url(
            {'url': 'https://api.example.com/{{p}}?q={{v}}&miss={{missing}}#frag-{{v}}'},
            {'p': 'seg', 'v': 'a&b#c d'},
        )
        # 只有 query 段变量值编码；fragment 与无 ? 分支统一：同样插值、不编码
        self.assertEqual(
            url,
            'https://api.example.com/seg?q=a%26b%23c%20d&miss={{missing}}#frag-a&b#c d',
        )


class TestHistoryAndPlanRunsSafety(BaseDirTest):
    def test_history_accepts_non_finite_and_oversized_fields(self):
        db.ensure_ready()
        projects_repo.create_project({'id': 'p1', 'name': 'P'})
        big_body = 'x' * (300 * 1024)
        item = {
            'id': 'h1', 'projectId': 'p1', 'at': 1e400, 'status': float('inf'), 'timeMs': float('nan'),
            'request': {'method': 'POST', 'url': '/x', 'body': big_body},
            'detail': {'status': 200, 'body': 'ok', 'request': {'method': 'POST', 'url': '/x', 'body': big_body}},
        }
        history.add(item)
        listed = history.list_entries(project_id='p1')
        self.assertTrue(listed, '非有限数值字段不应让历史落库失败')
        got = history.get('h1') if hasattr(history, 'get') else None
        if got and isinstance(got.get('request'), dict):
            self.assertLess(len(str(got['request'].get('body') or '')), 300 * 1024)


class TestPlanRunsSlim(unittest.TestCase):
    def test_slim_run_keeps_steps_and_does_not_mutate_input(self):
        run = {
            'planId': 'pl1', 'at': 123, 'jobId': 'j1', 'status': 'done',
            'rows': [{
                'index': 0, 'data': {'a': 1},
                'steps': [{'stepId': 's1', 'status': 'ok', 'response': {'body': 'huge', 'request': {'url': '/a'}}}],
            }],
            'setup': {'status': 'ok', 'steps': [{'stepId': 'ss', 'status': 'ok'}]},
            'shared': [{'stepId': 'sh', 'status': 'ok'}],
        }
        slim = plan_runs.slim_run(run)
        self.assertEqual(len(slim['rows'][0]['steps']), 1)
        self.assertEqual(slim['rows'][0]['steps'][0]['stepId'], 's1')
        self.assertEqual(len(slim['setup']['steps']), 1)
        self.assertEqual(len(slim['shared']), 1)
        # 原对象未被改动
        self.assertIn('body', run['rows'][0]['steps'][0]['response'])
        self.assertNotIn('body', slim['rows'][0]['steps'][0].get('response', {}))


class TestBrowserProfileGuard(unittest.TestCase):
    def test_cmdline_profile_match_and_mismatch(self):
        profile = os.path.abspath(os.path.join('capture', 'profile-x'))
        cmd_ok = f'"C:\\Chrome\\chrome.exe" --remote-debugging-port=0 --user-data-dir="{profile}" --no-first-run'
        with mock.patch.object(browser, '_process_cmdline_text', return_value=cmd_ok):
            self.assertTrue(browser._cmdline_matches_profile(1234, profile))
            self.assertFalse(browser._cmdline_matches_profile(1234, profile + '-other'))
        with mock.patch.object(browser, '_process_cmdline_text', return_value=''):
            self.assertFalse(browser._cmdline_matches_profile(1234, profile), '查不到命令行时宁可不杀')

    def test_terminate_recorded_pid_refuses_wrong_profile(self):
        exe = os.path.abspath('chrome.exe')
        profile = os.path.abspath('profile-a')
        with mock.patch.object(browser, 'process_alive', return_value=True), \
             mock.patch.object(browser, 'process_exe', return_value=exe), \
             mock.patch.object(browser, '_process_cmdline_text', return_value=f'"{exe}" --user-data-dir="other-dir"'), \
             mock.patch.object(browser.subprocess, 'run') as run_mock:
            self.assertFalse(browser.terminate_recorded_pid(4321, exe, profile_dir=profile))
            run_mock.assert_not_called()


class TestCaptureSweepAndCdpLimits(unittest.TestCase):
    def test_sse_response_not_swept_after_30s(self):
        state = cp.CaptureState()
        state.handle_event('s1', 'Network.requestWillBeSent', cp_test_rwbs('r-sse'), now_ms_value=1000)
        state.handle_event(
            's1', 'Network.responseReceived',
            cp_test_resp('r-sse', mime='text/event-stream', headers={'content-type': 'text/event-stream'}),
            now_ms_value=1100,
        )
        self.assertEqual(state.sweep(now_ms_value=1000 + 3600_000), 0, 'SSE 长连接不能被 30s 超时清扫')

    def test_swept_incomplete_request_late_loading_finished_fetches_body(self):
        state = cp.CaptureState()
        state.handle_event('s1', 'Network.requestWillBeSent', cp_test_rwbs('r-late'), now_ms_value=1000)
        state.handle_event('s1', 'Network.responseReceived', cp_test_resp('r-late'), now_ms_value=1100)
        self.assertEqual(state.sweep(now_ms_value=31100), 1)
        actions = state.handle_event(
            's1', 'Network.loadingFinished',
            {'requestId': 'r-late', 'timestamp': 32.0, 'encodedDataLength': 12},
            now_ms_value=32000,
        )
        self.assertEqual(len(actions), 1)
        self.assertEqual(actions[0]['action'], 'getResponseBody')
        item_id = actions[0]['itemId']
        state.apply_response_body(item_id, '{"late":true}', False, 'application/json')
        item = state.items[item_id]
        self.assertEqual(item['responseBody']['text'], '{"late":true}')

    def test_oversized_frame_header_rejected_without_allocating(self):
        transport = _WebSocketTransport.__new__(_WebSocketTransport)
        transport._closed = False
        payload_len = MAX_FRAME_BYTES + 1
        # 非掩码 127 长度帧头
        frame = bytes([0x81, 127]) + struct.pack('!Q', payload_len)
        transport._buf = bytearray(frame)
        closed = []

        class FakeSock:
            def recv(self, n):
                return b'x' * min(n, 4096)

            def shutdown(self, how):
                closed.append('shutdown')

            def close(self):
                closed.append('close')

        transport._sock = FakeSock()
        with self.assertRaises(CDPClosed):
            transport._recv_frame()
        self.assertIn('close', closed)

    def test_fragmented_message_total_cap(self):
        import backend.cdp as cdp_mod

        transport = _WebSocketTransport.__new__(_WebSocketTransport)
        transport._closed = False
        transport._buf = bytearray()
        frames = iter([(False, 1, b'12345'), (True, 0, b'6789012345')])
        transport._recv_frame = lambda: next(frames)
        closed = []

        class FakeSock:
            def shutdown(self, how):
                closed.append('shutdown')

            def close(self):
                closed.append('close')

        transport._sock = FakeSock()
        with mock.patch.object(cdp_mod, 'MAX_MESSAGE_BYTES', 8):
            with self.assertRaises(CDPClosed):
                transport.recv()
        self.assertIn('close', closed)


class TestStaticNotFound(BaseDirTest):
    def test_non_api_static_404_stays_404_not_500(self):
        app = app_mod.create_app()
        client = app.test_client()
        resp = client.get('/nonexistent-asset-xyz.js')
        self.assertEqual(resp.status_code, 404)
        api_resp = client.get('/api/no-such-endpoint-xyz')
        self.assertEqual(api_resp.status_code, 404)
        self.assertIn('error', api_resp.get_json() or {})


class TestShutdownEndpoint(unittest.TestCase):
    def test_shutdown_endpoint_returns_ok_and_runs_cleanup_in_thread(self):
        threads = []

        class FakeThread:
            def __init__(self, target=None, name=None, daemon=None):
                self.target = target
                self.name = name
                self.daemon = daemon
                threads.append(self)

            def start(self):
                pass  # 不在测试进程里真正执行 os._exit

        app = app_mod.create_app()
        client = app.test_client()
        # create_app 的测试客户端自动注入 token；只在请求期间拦截 Thread，防止测试进程真退出
        with mock.patch.object(app_mod.threading, 'Thread', FakeThread):
            resp = client.post('/api/shutdown')
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {'ok': True})
        self.assertEqual(len(threads), 1)
        self.assertTrue(threads[0].daemon)

        # 手动执行后台 target（mock os._exit）验证收尾顺序
        with mock.patch.object(app_mod, 'time') as time_mock, \
             mock.patch.object(app_mod, 'capture') as cap_mock, \
             mock.patch.object(app_mod, 'db') as db_mock, \
             mock.patch('os._exit') as exit_mock:
            threads[0].target()
            time_mock.sleep.assert_called_once()
            cap_mock.shutdown.assert_called_once()
            db_mock.checkpoint.assert_called_once()
            exit_mock.assert_called_once_with(0)


def cp_test_rwbs(rid):
    return {
        'requestId': rid,
        'request': {'url': f'https://example.com/{rid}', 'method': 'GET', 'headers': {}},
        'type': 'XHR',
        'timestamp': 1.0,
        'wallTime': 1700000000.0,
    }


def cp_test_resp(rid, mime='application/json', headers=None):
    return {
        'requestId': rid,
        'response': {
            'status': 200, 'statusText': 'OK',
            'headers': headers or {'content-type': mime},
            'mimeType': mime, 'protocol': 'h2', 'remoteIPAddress': '127.0.0.1',
        },
        'timestamp': 1.1,
        'type': 'XHR',
    }


if __name__ == '__main__':
    unittest.main()
