"""抓包保存记录（SQLite capture_records 表）与 CaptureManager 保存逻辑测试。"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
import unittest
from unittest import mock

from backend import capture, capture_store, config, db
from helpers_db import seed_state
from backend import capture_parse as cp


def valid_request(**over):
    req = {
        'id': 'capdraft-1',
        'name': '',
        'dirId': 'should-be-cleared',
        'method': 'POST',
        'url': 'https://api.example.com/api/auth/login?channel=web',
        'params': [{'enabled': True, 'key': 'channel', 'value': 'web'}],
        'pathParams': [],
        'headers': [
            {'enabled': True, 'key': 'content-type', 'value': 'application/json'},
            {'enabled': True, 'key': 'cookie', 'value': 'a=1'},
        ],
        'bodyType': 'json',
        'body': '{"account":"138"}',
        'bodyForm': [],
        'preScriptId': 'ps1',
        'postScriptId': 'qs1',
        'scriptDrafts': {'ps1': 'x'},
        'script': 'console.log(1)',
        'afterScript': 'console.log(2)',
        'assertions': [{'target': 'status', 'op': 'eq', 'expect': '200'}],
        'extracts': [{'from': 'body', 'path': 'a', 'to': 'b'}],
    }
    req.update(over)
    return req


class CaptureStoreTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-capture-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        self.seed_projects(['p1', 'p2'])
        self.mgr = capture.CaptureManager()

    def seed_projects(self, ids):
        seed_state({'projects': [{'id': pid, 'name': pid, 'requests': [], 'dirs': []} for pid in ids]})

    def add_raw_item(self, item_id='cap-1', response_body=None, **fields):
        with self.mgr.lock:
            item = {
                'id': item_id,
                'type': 'fetch',
                'cdpType': 'Fetch',
                'preflight': False,
                'state': 'done',
                'method': 'POST',
                'url': 'https://api.example.com/api/auth/login?channel=web',
                'host': 'api.example.com',
                'path': '/api/auth/login',
                'requestHeaders': [],
                'requestBody': None,
                'status': 200,
                'statusText': 'OK',
                'mimeType': 'application/json',
                'responseHeaders': [{'key': 'content-type', 'value': 'application/json'}],
                'responseBody': response_body if response_body is not None else {
                    'text': '{"code":0}', 'bytes': 10, 'truncated': False, 'binary': False,
                    'missing': False, 'missingReason': '',
                },
                'sizeBytes': 100,
                'timeMs': 50,
                'fromCache': False,
                'fromServiceWorker': False,
                'protocol': 'h2',
                'remoteIP': '',
                'startedAt': 1000,
                'endedAt': 1050,
                'tabId': 'page-1',
                'tabUrl': '',
                'error': '',
                'redirect': {'chainId': '', 'index': 0, 'fromId': ''},
                'savedId': '',
            }
            item.update(fields)
            self.mgr.state.items[item_id] = item
            self.mgr.state._log_change(item_id)
        return item

    def saved_doc(self):
        """按旧 doc 形状把库里的保存记录读出来（方便断言落库内容）。"""
        with db.reading() as conn:
            rows = conn.execute(
                'SELECT project_id, record_json FROM capture_records '
                'ORDER BY project_id, saved_at DESC, id DESC'
            ).fetchall()
        doc = {'version': 1, 'records': {}}
        for row in rows:
            doc['records'].setdefault(row['project_id'], []).append(json.loads(row['record_json']))
        return doc


class TestSavedCreate(CaptureStoreTestBase):
    def test_create_saves_record_and_marks_item(self):
        self.add_raw_item('cap-1')
        out = self.mgr.saved_create({
            'projectId': 'p1',
            'sourceItemId': 'cap-1',
            'request': valid_request(),
        })
        self.assertTrue(out['created'])
        rec = out['record']
        self.assertEqual(rec['projectId'], 'p1')
        self.assertEqual(rec['sourceItemId'], 'cap-1')
        self.assertRegex(rec['name'], r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$', '留空按保存时刻命名')
        self.assertEqual(rec['type'], 'fetch')
        self.assertEqual(rec['request']['id'], rec['id'])
        self.assertEqual(rec['request']['name'], rec['name'])
        self.assertEqual(rec['request']['dirId'], '')
        self.assertEqual(rec['request']['script'], '')
        self.assertEqual(rec['request']['afterScript'], '')
        self.assertEqual(rec['request']['assertions'], [])
        self.assertEqual(rec['request']['extracts'], [])
        self.assertEqual(rec['captured']['status'], 200)
        self.assertEqual(rec['captured']['body'], '{"code":0}')
        self.assertFalse(rec['captured']['bodyMissing'])
        self.assertEqual(out['itemSavedId'], rec['id'])
        self.assertEqual(self.mgr.state.items['cap-1']['savedId'], rec['id'])
        doc = self.saved_doc()
        self.assertEqual(doc['version'], 1)
        self.assertEqual(len(doc['records']['p1']), 1)
        self.assertEqual(self.mgr.status('p1')['savedCount'], 1)
        self.assertEqual(self.mgr.saved_list('p1')[0]['id'], rec['id'])

    def test_saved_list_summary_fields_and_no_payload(self):
        self.add_raw_item('cap-1')
        self.mgr.saved_create({'projectId': 'p1', 'sourceItemId': 'cap-1', 'request': valid_request()})
        summary = self.mgr.saved_list('p1')[0]
        expected_keys = {
            'id', 'projectId', 'sourceItemId', 'name', 'type', 'preflight', 'savedAt', 'updatedAt',
            'method', 'url', 'status', 'timeMs', 'sizeBytes', 'mimeType', 'bodyType',
            'hasCaptured', 'hasResponseBody', 'truncated',
        }
        self.assertEqual(set(summary.keys()), expected_keys)
        self.assertNotIn('request', summary)
        self.assertNotIn('captured', summary)
        self.assertTrue(summary['hasCaptured'])
        self.assertTrue(summary['hasResponseBody'])
        self.assertEqual(summary['method'], 'POST')
        self.assertEqual(summary['bodyType'], 'json')

    def test_idempotent_same_source_item_id(self):
        self.add_raw_item('cap-1')
        first = self.mgr.saved_create({'projectId': 'p1', 'sourceItemId': 'cap-1', 'request': valid_request()})
        second = self.mgr.saved_create({'projectId': 'p1', 'sourceItemId': 'cap-1', 'request': valid_request(body='{}')})
        self.assertFalse(second['created'])
        self.assertEqual(first['record']['id'], second['record']['id'])
        self.assertEqual(len(self.saved_doc()['records']['p1']), 1)
        # 另一个项目可以另存同一原始条目
        third = self.mgr.saved_create({'projectId': 'p2', 'sourceItemId': 'cap-1', 'request': valid_request()})
        self.assertTrue(third['created'])
        self.assertNotEqual(third['record']['id'], first['record']['id'])
        self.assertEqual(len(self.saved_doc()['records']['p2']), 1)

    def test_duplicate_names_get_suffix(self):
        names = []
        for index in range(3):
            self.add_raw_item(f'cap-{index}', url='https://api.example.com/api/auth/login?x=1')
            rec = self.mgr.saved_create({
                'projectId': 'p1', 'sourceItemId': f'cap-{index}', 'name': '登录', 'request': valid_request(),
            })['record']
            names.append(rec['name'])
        self.assertEqual(names, ['登录', '登录 (2)', '登录 (3)'])

    def test_custom_name_trimmed_and_blank_falls_back_to_stamp(self):
        self.add_raw_item('cap-1')
        rec = self.mgr.saved_create({
            'projectId': 'p1', 'sourceItemId': 'cap-1', 'name': '  商品列表 首页  ', 'request': valid_request(),
        })['record']
        self.assertEqual(rec['name'], '商品列表 首页')
        self.assertEqual(rec['request']['name'], '商品列表 首页')

        self.add_raw_item('cap-2')
        rec2 = self.mgr.saved_create({
            'projectId': 'p1', 'sourceItemId': 'cap-2', 'name': '   ', 'request': valid_request(),
        })['record']
        self.assertRegex(rec2['name'], r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')

    def test_long_name_truncated_and_suffix_fits(self):
        base = capture.normalize_record_name('a' * 200)
        self.assertEqual(len(base), 120)
        existing = {base}
        second = capture._unique_record_name(base, existing)
        self.assertLessEqual(len(second), 120)
        self.assertTrue(second.endswith(' (2)'))
        existing.add(second)
        third = capture._unique_record_name(base, existing)
        self.assertLessEqual(len(third), 120)
        self.assertTrue(third.endswith(' (3)'))

    def test_default_name_is_timestamp(self):
        stamp = capture.default_record_name(1766285703000)
        self.assertRegex(stamp, r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
        self.assertEqual(capture.normalize_record_name('  ', 1766285703000), stamp)
        self.assertEqual(capture.normalize_record_name(None, 1766285703000), stamp)
        self.assertEqual(capture.normalize_record_name('  名字  ', 1766285703000), '名字')

    def test_limit_409(self):
        with mock.patch.object(capture_store, 'MAX_SAVED_PER_PROJECT', 2):
            for index in range(2):
                self.mgr.saved_create({
                    'projectId': 'p1', 'request': valid_request(url=f'https://x.test/{index}'),
                })
            with self.assertRaises(capture.CaptureError) as ctx:
                self.mgr.saved_create({'projectId': 'p1', 'request': valid_request(url='https://x.test/3')})
            self.assertEqual(ctx.exception.status, 409)
            self.assertEqual(ctx.exception.code, 'saved-limit')
            self.assertIn('先删掉几条再保存', ctx.exception.message)
            self.assertEqual(len(self.saved_doc()['records']['p1']), 2)

    def test_project_missing_and_unknown(self):
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_create({'request': valid_request()})
        self.assertEqual(ctx.exception.status, 400)
        self.assertEqual(ctx.exception.message, '缺少 projectId')
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_create({'projectId': 'nope', 'request': valid_request()})
        self.assertEqual(ctx.exception.status, 404)
        self.assertEqual(ctx.exception.message, '项目不存在，可能已被删除')
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_list('nope')
        self.assertEqual(ctx.exception.status, 404)

    def test_create_without_source_item_uses_blank_captured(self):
        out = self.mgr.saved_create({'projectId': 'p1', 'request': valid_request()})
        self.assertTrue(out['created'])
        self.assertIsNone(out['record']['captured']['status'])
        self.assertTrue(out['record']['captured']['bodyMissing'])

    def test_captured_binary_and_missing(self):
        self.add_raw_item('cap-bin', response_body={
            'text': '', 'bytes': 8, 'truncated': False, 'binary': True, 'missing': False, 'missingReason': '',
        })
        rec = self.mgr.saved_create({'projectId': 'p1', 'sourceItemId': 'cap-bin', 'request': valid_request()})['record']
        self.assertTrue(rec['captured']['bodyMissing'])
        self.assertEqual(rec['captured']['bodyMissingReason'], 'binary')
        self.assertEqual(rec['captured']['body'], '')
        self.assertTrue(rec['captured']['binary'])
        self.add_raw_item('cap-miss', response_body={
            'text': '', 'bytes': 0, 'truncated': False, 'binary': False, 'missing': True, 'missingReason': 'evicted',
        })
        rec2 = self.mgr.saved_create({'projectId': 'p1', 'sourceItemId': 'cap-miss', 'request': valid_request()})['record']
        self.assertTrue(rec2['captured']['bodyMissing'])
        self.assertEqual(rec2['captured']['bodyMissingReason'], 'evicted')

    def test_captured_response_truncated_to_128kb(self):
        with mock.patch.object(capture_store, 'MAX_SAVED_RESPONSE_BYTES', 20):
            self.add_raw_item('cap-big', response_body={
                'text': '中文中文中文中文中文中文', 'bytes': 36, 'truncated': False, 'binary': False,
                'missing': False, 'missingReason': '',
            })
            rec = self.mgr.saved_create({'projectId': 'p1', 'sourceItemId': 'cap-big', 'request': valid_request()})['record']
            self.assertTrue(rec['captured']['truncated'])
            self.assertLessEqual(len(rec['captured']['body'].encode('utf-8')), 20)
            self.assertEqual(rec['captured']['body'], '中文中文中文')
            self.assertEqual(rec['captured']['bodyBytes'], 36)

    def test_write_failure_raises_500(self):
        self.add_raw_item('cap-1')
        with mock.patch.object(db, 'tx', side_effect=sqlite3.OperationalError('disk full')):
            with self.assertRaises(capture.CaptureError) as ctx:
                self.mgr.saved_create({'projectId': 'p1', 'sourceItemId': 'cap-1', 'request': valid_request()})
        self.assertEqual(ctx.exception.status, 500)
        self.assertIn('写入抓包保存记录失败：disk full', ctx.exception.message)
        self.assertEqual(self.mgr.state.items['cap-1']['savedId'], '')


class TestValidation(CaptureStoreTestBase):
    def check_bad(self, payload, fragment='request 不合法'):
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_create({'projectId': 'p1', 'request': payload})
        self.assertEqual(ctx.exception.status, 400)
        self.assertIn(fragment, ctx.exception.message)

    def test_request_must_be_object(self):
        self.check_bad(None)
        self.check_bad('nope')

    def test_method_must_be_uppercase_letters(self):
        self.check_bad(valid_request(method='post'), 'method')
        self.check_bad(valid_request(method='GET POST'), 'method')

    def test_url_must_be_http_or_template(self):
        self.check_bad(valid_request(url='ftp://x.test/a'), 'url')
        self.check_bad(valid_request(url=''), 'url')
        # 含 {{ 的模板 URL 允许保存
        out = self.mgr.saved_create({'projectId': 'p1', 'request': valid_request(url='{{base}}/api')})
        self.assertTrue(out['created'])

    def test_rows_validation(self):
        self.check_bad(valid_request(headers='nope'), 'headers 必须是数组')
        self.check_bad(valid_request(headers=[{'key': 'a', 'value': 'b'}]), 'enabled')
        self.check_bad(valid_request(headers=[{'key': 'a', 'value': 'b', 'enabled': 'yes'}]), 'enabled')
        self.check_bad(valid_request(params=[{'key': 1, 'value': 'b', 'enabled': True}]), 'key / value')
        self.check_bad(valid_request(bodyForm=[{'enabled': True, 'key': 'a'}]), 'key / value')
        self.check_bad(valid_request(params={'a': 1}), 'params 必须是数组')

    def test_body_and_body_type(self):
        self.check_bad(valid_request(body=123), 'body')
        with mock.patch.object(capture_store, 'MAX_BODY_BYTES', 10):
            self.check_bad(valid_request(body='x' * 11), 'body 超过')
        self.check_bad(valid_request(bodyType='yaml'), 'bodyType')

    def test_row_whitelist_strips_unknown_fields(self):
        out = self.mgr.saved_create({
            'projectId': 'p1',
            'request': valid_request(headers=[{'key': 'a', 'value': 'b', 'enabled': True, 'extra': 1}]),
        })
        self.assertEqual(out['record']['request']['headers'], [{'key': 'a', 'value': 'b', 'enabled': True}])

    def test_path_params_rows_keep_key_value_only(self):
        out = self.mgr.saved_create({
            'projectId': 'p1',
            'request': valid_request(pathParams=[{'key': 'id', 'value': '1'}]),
        })
        self.assertEqual(out['record']['request']['pathParams'], [{'key': 'id', 'value': '1'}])


class TestSavedUpdateDelete(CaptureStoreTestBase):
    def make_record(self, project='p1', source='cap-1'):
        self.add_raw_item(source)
        return self.mgr.saved_create({
            'projectId': project, 'sourceItemId': source, 'request': valid_request(),
        })['record']

    def test_update_changes_request_only(self):
        rec = self.make_record()
        with mock.patch.object(capture_store, 'now_ms', return_value=2000):
            out = self.mgr.saved_update(rec['id'], {
                'projectId': 'p1',
                'request': valid_request(url='https://api.example.com/v2', name='ignored-name', method='PUT', body='{}'),
            })
        updated = out['record']
        self.assertEqual(updated['id'], rec['id'])
        self.assertEqual(updated['name'], rec['name'])
        self.assertEqual(updated['request']['name'], rec['name'])
        self.assertEqual(updated['request']['id'], rec['id'])
        self.assertEqual(updated['request']['url'], 'https://api.example.com/v2')
        self.assertEqual(updated['request']['method'], 'PUT')
        self.assertEqual(updated['savedAt'], rec['savedAt'])
        self.assertEqual(updated['updatedAt'], 2000)
        self.assertEqual(updated['captured'], rec['captured'])
        self.assertEqual(updated['sourceItemId'], rec['sourceItemId'])
        on_disk = self.saved_doc()['records']['p1'][0]
        self.assertEqual(on_disk['request']['url'], 'https://api.example.com/v2')
        self.assertEqual(on_disk['captured']['body'], '{"code":0}')

    def test_update_missing_or_wrong_project(self):
        rec = self.make_record()
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_update(rec['id'], {'request': valid_request()})
        self.assertEqual(ctx.exception.status, 400)
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_update(rec['id'], {'projectId': 'p2', 'request': valid_request()})
        self.assertEqual(ctx.exception.status, 404)
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_update('cap-s-nope', {'projectId': 'p1', 'request': valid_request()})
        self.assertEqual(ctx.exception.status, 404)
        self.assertEqual(ctx.exception.message, '保存记录不存在，可能已被删除')

    def test_get_by_id_with_and_without_project(self):
        rec = self.make_record()
        self.assertEqual(self.mgr.saved_get(rec['id'])['id'], rec['id'])
        self.assertEqual(self.mgr.saved_get(rec['id'], 'p1')['id'], rec['id'])
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_get(rec['id'], 'p2')
        self.assertEqual(ctx.exception.status, 404)
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_get('cap-s-nope')
        self.assertEqual(ctx.exception.status, 404)

    def test_delete_record_clears_item_saved_id(self):
        rec = self.make_record()
        self.assertEqual(self.mgr.state.items['cap-1']['savedId'], rec['id'])
        out = self.mgr.saved_delete(rec['id'], 'p1')
        self.assertTrue(out['ok'])
        self.assertEqual(self.saved_doc()['records'].get('p1', []), [])
        self.assertEqual(self.mgr.state.items['cap-1']['savedId'], '')
        # 幂等：再删一次仍 200 语义成功
        out2 = self.mgr.saved_delete(rec['id'], 'p1')
        self.assertTrue(out2['ok'])

    def test_delete_missing_project_id_400(self):
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_delete('cap-s-1', '')
        self.assertEqual(ctx.exception.status, 400)

    def test_clear_project_removes_only_that_project(self):
        r1 = self.make_record('p1', 'cap-1')
        self.add_raw_item('cap-2')
        r2 = self.mgr.saved_create({'projectId': 'p2', 'sourceItemId': 'cap-2', 'request': valid_request()})['record']
        self.assertEqual(self.mgr.state.items['cap-1']['savedId'], r1['id'])
        removed = self.mgr.saved_clear_project('p1')
        self.assertEqual(removed, 1)
        self.assertEqual(self.mgr.saved_list('p1'), [])
        self.assertEqual(len(self.mgr.saved_list('p2')), 1)
        self.assertEqual(self.mgr.state.items['cap-1']['savedId'], '')
        self.assertEqual(self.mgr.state.items['cap-2']['savedId'], r2['id'])

    def test_clear_project_requires_project_id(self):
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.saved_clear_project('')
        self.assertEqual(ctx.exception.status, 400)


class TestStoredRecordNormalization(CaptureStoreTestBase):
    """落库记录形状归一化（迁移旧 capture.json 时也用同一个函数）。"""

    def test_missing_file_returns_empty(self):
        self.assertEqual(self.mgr.saved_list('p1'), [])

    def test_records_missing_fields_filled_and_bad_request_filtered(self):
        raw = {
            'p1': [
                {'id': 'cap-s-1', 'name': 'n', 'request': {'method': 'GET', 'url': 'https://x.test/'}},
                {'id': 'cap-s-2', 'name': 'bad'},  # 没有 request -> 过滤
                {'id': 'cap-s-3', 'name': 'n2', 'request': {'method': 'GET', 'url': 'https://x.test/2'}, 'savedAt': 5},
            ],
        }
        items = [capture.normalize_stored_record('p1', rec) for rec in raw['p1']]
        items = [i for i in items if i is not None]
        self.assertEqual([r['id'] for r in items], ['cap-s-1', 'cap-s-3'])
        self.assertEqual(items[0]['savedAt'], 0)
        self.assertEqual(items[0]['updatedAt'], 0)
        self.assertEqual(items[0]['projectId'], 'p1')
        self.assertIsInstance(items[0]['captured'], dict)
        self.assertTrue(items[0]['captured']['bodyMissing'])
        # 没有 id 的记录自动生成 id
        generated = capture.normalize_stored_record('p1', {'name': 'x', 'request': {'method': 'GET', 'url': 'https://x.test/'}})
        self.assertTrue(generated['id'].startswith('cap-s-'))
        self.assertEqual(generated['request']['name'], 'x')


if __name__ == '__main__':
    unittest.main()
