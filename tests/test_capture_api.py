"""抓包后端路由测试（Flask test_client，不启浏览器）。"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from backend import browser, capture, capture_store, config, db
from helpers_db import seed_state
from backend.app import create_app


def valid_request(**over):
    req = {
        'id': 'capdraft-1',
        'name': '',
        'dirId': '',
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
        'preScriptId': '', 'postScriptId': '', 'scriptDrafts': {}, 'script': '', 'afterScript': '',
        'assertions': [], 'extracts': [],
    }
    req.update(over)
    return req


class CaptureApiTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-capapi-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        db.reset_ready_cache()
        self.addCleanup(db.reset_ready_cache)
        self.mgr = capture.reset_manager()
        self.addCleanup(capture.reset_manager)
        self.seed_projects(['p1', 'p2'])
        self.client = create_app().test_client()

    def seed_projects(self, ids, settings=None):
        payload = {'projects': [{'id': pid, 'name': pid, 'requests': [], 'dirs': []} for pid in ids]}
        if settings is not None:
            payload['settings'] = settings
        seed_state(payload)

    def add_raw(self, item_id='cap-1', **fields):
        with self.mgr.lock:
            item = {
                'id': item_id, 'type': 'fetch', 'cdpType': 'Fetch', 'preflight': False,
                'state': 'done', 'method': 'POST',
                'url': 'https://api.example.com/api/auth/login?channel=web',
                'host': 'api.example.com', 'path': '/api/auth/login',
                'requestHeaders': [], 'requestBody': None,
                'status': 200, 'statusText': 'OK', 'mimeType': 'application/json',
                'responseHeaders': [{'key': 'content-type', 'value': 'application/json'}],
                'responseBody': {'text': '{"code":0}', 'bytes': 10, 'truncated': False, 'binary': False, 'missing': False, 'missingReason': ''},
                'sizeBytes': 100, 'timeMs': 50, 'fromCache': False, 'fromServiceWorker': False,
                'protocol': 'h2', 'remoteIP': '', 'startedAt': 1000, 'endedAt': 1050,
                'tabId': 'page-1', 'tabUrl': '', 'error': '',
                'redirect': {'chainId': '', 'index': 0, 'fromId': ''}, 'savedId': '',
            }
            item.update(fields)
            self.mgr.state.items[item_id] = item
            self.mgr.state._log_change(item_id)
        return item

    def assert_json(self, resp, status=200):
        self.assertEqual(resp.status_code, status, resp.get_data(as_text=True))
        self.assertTrue(resp.content_type.startswith('application/json'), resp.content_type)
        return resp.get_json()


class TestCaptureControlApi(CaptureApiTestBase):
    def test_browsers_endpoint(self):
        self.seed_projects(['p1'], settings={'captureBrowserPath': 'C:/fake/chrome.exe'})
        with mock.patch.object(browser, 'detect_browsers', return_value=[
            {'name': 'Chrome', 'path': 'C:/fake/chrome.exe', 'exists': True},
            {'name': 'Edge', 'path': 'C:/fake/msedge.exe', 'exists': False},
        ]):
            out = self.assert_json(self.client.get('/api/capture/browsers'))
        self.assertEqual(out['browsers'][0]['name'], 'Chrome')
        self.assertEqual(out['configured'], 'C:/fake/chrome.exe')

    def test_status_defaults_and_with_project(self):
        out = self.assert_json(self.client.get('/api/capture/status'))
        self.assertEqual(out['running'], False)
        self.assertEqual(out['browserAlive'], False)
        self.assertEqual(out['browserPid'], 0)
        self.assertEqual(out['startedAt'], 0)
        self.assertEqual(out['seq'], 0)
        self.assertEqual(out['total'], 0)
        self.assertEqual(out['savedCount'], 0)
        self.assertIn('lastError', out)
        self.add_raw('cap-1')
        self.mgr.saved_create({'projectId': 'p1', 'sourceItemId': 'cap-1', 'request': valid_request()})
        out2 = self.assert_json(self.client.get('/api/capture/status?projectId=p1'))
        self.assertEqual(out2['savedCount'], 1)
        self.assertEqual(out2['total'], 1)
        out3 = self.assert_json(self.client.get('/api/capture/status?projectId=p2'))
        self.assertEqual(out3['savedCount'], 0)

    def test_start_browser_path_missing_400(self):
        missing = os.path.join(self.dir, 'no-such-chrome.exe')
        out = self.assert_json(self.client.post('/api/capture/start', json={'browserPath': missing}), 400)
        self.assertIn('找不到浏览器', out['error'])
        self.assertIn('设置 → 抓包', out['error'])
        # 失败后不残留在「启动中」，可以继续发起
        self.assertFalse(self.mgr._starting)

    def test_start_bad_browser_path_type_400(self):
        out = self.assert_json(self.client.post('/api/capture/start', json={'browserPath': 123}), 400)
        self.assertEqual(out['error'], 'browserPath 必须是字符串')
        out2 = self.assert_json(self.client.post('/api/capture/start', data='[]', content_type='application/json'), 400)
        self.assertEqual(out2['error'], '请求体必须是 JSON 对象')

    def test_start_409_when_running(self):
        self.mgr.running = True
        out = self.assert_json(self.client.post('/api/capture/start', json={'browserPath': ''}), 409)
        self.assertEqual(out['error'], '抓包已经在进行中')

    def test_start_launch_failure_502_and_reset_starting(self):
        fake_exe = os.path.join(self.dir, 'chrome.exe')
        with open(fake_exe, 'wb') as f:
            f.write(b'MZ')
        with mock.patch.object(browser, 'launch', side_effect=browser.BrowserLaunchError('等待调试端口超时')), \
                mock.patch.object(browser, '_windows_version_strings', return_value={'FileDescription': 'Google Chrome'}):
            out = self.assert_json(self.client.post('/api/capture/start', json={'browserPath': fake_exe}), 502)
        self.assertEqual(out['error'], '抓包浏览器启动失败：等待调试端口超时')
        self.assertFalse(self.mgr._starting)
        self.assertFalse(self.mgr.running)

    def test_start_200_reused_shape(self):
        fake_status = {'running': True, 'browserAlive': True, 'browserPid': 123, 'startedAt': 5, 'seq': 0, 'total': 0}
        with mock.patch.object(capture.CaptureManager, 'start', return_value={'reusedBrowser': True, 'status': fake_status}):
            out = self.assert_json(self.client.post('/api/capture/start', json={}))
        self.assertTrue(out['ok'])
        self.assertTrue(out['reusedBrowser'])
        self.assertEqual(out['status']['browserPid'], 123)

    def test_start_omitted_browser_path_uses_saved_setting(self):
        self.seed_projects(['p1'], settings={'captureBrowserPath': ''})
        captured = {}

        def fake_start(browser_path):
            captured['path'] = browser_path
            return {'reusedBrowser': False, 'status': {'running': True}}

        with mock.patch.object(capture.CaptureManager, 'start', side_effect=fake_start):
            self.assert_json(self.client.post('/api/capture/start'))

        self.assertEqual(captured['path'], '')

    def test_stop_clear_and_close_browser_routes(self):
        self.mgr.running = True
        self.mgr.browser_alive = True
        self.mgr.browser_pid = os.getpid()
        out = self.assert_json(self.client.post('/api/capture/stop'))
        self.assertEqual(out['ok'], True)
        self.assertEqual(out['running'], False)

        self.add_raw('cap-1')
        self.add_raw('cap-2')
        cleared = self.assert_json(self.client.post('/api/capture/clear'))
        self.assertEqual(cleared, {'ok': True, 'cleared': 2})
        self.assertEqual(self.mgr.status()['total'], 0)

        closed = self.assert_json(self.client.post('/api/capture/browser/close'))
        self.assertEqual(closed, {'ok': True, 'running': False, 'browserAlive': False})


class TestCaptureEventsApi(CaptureApiTestBase):
    def push_event(self):
        self.mgr.on_cdp_event('S1', 'Network.requestWillBeSent', {
            'requestId': 'r1',
            'request': {'url': 'https://api.test/x', 'method': 'GET', 'headers': {'accept': '*/*'}},
            'type': 'Fetch', 'timestamp': 1.0, 'wallTime': 1700000000.0,
        })

    def test_events_full_and_incremental(self):
        self.push_event()
        out = self.assert_json(self.client.get('/api/capture/events'))
        self.assertTrue(out['reset'])
        self.assertEqual(len(out['items']), 1)
        for key in ('seq', 'reset', 'running', 'browserAlive', 'startedAt', 'lastError', 'items', 'removed'):
            self.assertIn(key, out)
        item = out['items'][0]
        self.assertEqual(item['url'], 'https://api.test/x')
        self.assertEqual(item['type'], 'fetch')
        self.assertNotIn('_t0', item)
        seq = out['seq']

        inc = self.assert_json(self.client.get(f'/api/capture/events?sinceSeq={seq}'))
        self.assertFalse(inc['reset'])
        self.assertEqual(inc['items'], [])
        self.assertEqual(inc['removed'], [])

        ev2 = self.assert_json(self.client.get('/api/capture/events?sinceSeq=0'))
        self.assertEqual(len(ev2['items']), 1)
        self.assertFalse(ev2['reset'])

    def test_events_invalid_since_seq_400(self):
        for bad in ('abc', '1.5', 'null'):
            out = self.assert_json(self.client.get(f'/api/capture/events?sinceSeq={bad}'), 400)
            self.assertEqual(out['error'], 'sinceSeq 必须是整数')

    def test_events_after_clear_reset(self):
        self.push_event()
        seq = self.mgr.seq
        self.assert_json(self.client.post('/api/capture/clear'))
        out = self.assert_json(self.client.get(f'/api/capture/events?sinceSeq={seq}'))
        self.assertTrue(out['reset'])
        self.assertEqual(out['items'], [])
        self.assertEqual(out['removed'], [])

    def test_capture_unknown_api_returns_json_404(self):
        out = self.assert_json(self.client.get('/api/capture/nope'), 404)
        self.assertIn('没有这个接口', out['error'])
        out2 = self.assert_json(self.client.get('/api/capture'), 404)
        self.assertIn('没有这个接口', out2['error'])


class TestCaptureSavedApi(CaptureApiTestBase):
    def create(self, project='p1', source='cap-1', **over):
        self.add_raw(source)
        payload = {'projectId': project, 'sourceItemId': source, 'request': valid_request(**over)}
        return self.client.post('/api/capture/saved', json=payload)

    def test_saved_crud_flow(self):
        resp = self.create()
        out = self.assert_json(resp, 201)
        rec = out['record']
        rec_id = rec['id']
        self.assertEqual(out['itemSavedId'], rec_id)

        listing = self.assert_json(self.client.get('/api/capture/saved?projectId=p1'))
        self.assertEqual(len(listing['records']), 1)
        self.assertEqual(listing['records'][0]['id'], rec_id)

        got = self.assert_json(self.client.get(f'/api/capture/saved/{rec_id}?projectId=p1'))
        self.assertEqual(got['record']['request']['url'], valid_request()['url'])
        got_no_project = self.assert_json(self.client.get(f'/api/capture/saved/{rec_id}'))
        self.assertEqual(got_no_project['record']['id'], rec_id)

        # 重复保存同一 sourceItemId：200 返回已有记录
        again = self.assert_json(self.create(), 200)
        self.assertEqual(again['record']['id'], rec_id)

        # PUT 更新
        updated = self.assert_json(self.client.put(f'/api/capture/saved/{rec_id}', json={
            'projectId': 'p1', 'request': valid_request(url='https://api.example.com/v2', body='{}'),
        }))
        self.assertEqual(updated['record']['request']['url'], 'https://api.example.com/v2')
        self.assertEqual(updated['record']['captured']['body'], '{"code":0}')
        # projectId 放 query
        updated2 = self.assert_json(self.client.put(f'/api/capture/saved/{rec_id}?projectId=p1', json={
            'request': valid_request(method='PATCH'),
        }))
        self.assertEqual(updated2['record']['request']['method'], 'PATCH')

        # DELETE 单条
        deleted = self.assert_json(self.client.delete(f'/api/capture/saved/{rec_id}?projectId=p1'))
        self.assertEqual(deleted, {'ok': True})
        deleted2 = self.assert_json(self.client.delete(f'/api/capture/saved/{rec_id}?projectId=p1'))
        self.assertEqual(deleted2, {'ok': True})
        self.assert_json(self.client.get(f'/api/capture/saved/{rec_id}?projectId=p1'), 404)

    def test_saved_list_errors(self):
        out = self.assert_json(self.client.get('/api/capture/saved'), 400)
        self.assertEqual(out['error'], '缺少 projectId')
        out2 = self.assert_json(self.client.get('/api/capture/saved?projectId=nope'), 404)
        self.assertEqual(out2['error'], '项目不存在，可能已被删除')

    def test_saved_create_validation_errors(self):
        out = self.assert_json(self.client.post('/api/capture/saved', json={'request': valid_request()}), 400)
        self.assertEqual(out['error'], '缺少 projectId')
        out2 = self.assert_json(self.client.post('/api/capture/saved', json={
            'projectId': 'nope', 'request': valid_request(),
        }), 404)
        self.assertEqual(out2['error'], '项目不存在，可能已被删除')
        out3 = self.assert_json(self.client.post('/api/capture/saved', json={
            'projectId': 'p1', 'request': valid_request(method='bad'),
        }), 400)
        self.assertIn('request 不合法', out3['error'])
        out4 = self.assert_json(self.client.post('/api/capture/saved', data='[]', content_type='application/json'), 400)
        self.assertEqual(out4['error'], '请求体必须是 JSON 对象')

    def test_saved_create_limit_409_code(self):
        with mock.patch.object(capture_store, 'MAX_SAVED_PER_PROJECT', 1):
            self.assert_json(self.create(source='cap-1', url='https://x.test/1'), 201)
            out = self.assert_json(self.create(source='cap-2', url='https://x.test/2'), 409)
        self.assertEqual(out['code'], 'saved-limit')
        self.assertIn('先删掉几条再保存', out['error'])

    def test_saved_get_wrong_project_404(self):
        rec = self.assert_json(self.create(), 201)['record']
        out = self.assert_json(self.client.get(f"/api/capture/saved/{rec['id']}?projectId=p2"), 404)
        self.assertEqual(out['error'], '保存记录不存在，可能已被删除')
        out2 = self.assert_json(self.client.get('/api/capture/saved/cap-s-nope'), 404)
        self.assertEqual(out2['error'], '保存记录不存在，可能已被删除')

    def test_saved_update_errors(self):
        rec = self.assert_json(self.create(), 201)['record']
        out = self.assert_json(self.client.put(f"/api/capture/saved/{rec['id']}", json={
            'request': valid_request(),
        }), 400)
        self.assertEqual(out['error'], '缺少 projectId')
        out2 = self.assert_json(self.client.put('/api/capture/saved/cap-s-nope', json={
            'projectId': 'p1', 'request': valid_request(),
        }), 404)
        self.assertEqual(out2['error'], '保存记录不存在，可能已被删除')
        out3 = self.assert_json(self.client.put(f"/api/capture/saved/{rec['id']}", json={
            'projectId': 'p1', 'request': valid_request(url='ftp://x'),
        }), 400)
        self.assertIn('request 不合法', out3['error'])

    def test_saved_delete_errors_and_clear_project(self):
        out = self.assert_json(self.client.delete('/api/capture/saved/cap-s-1'), 400)
        self.assertEqual(out['error'], '缺少 projectId')
        r1 = self.assert_json(self.create('p1', 'cap-1'), 201)['record']
        r2 = self.assert_json(self.create('p2', 'cap-2'), 201)['record']
        out2 = self.assert_json(self.client.delete('/api/capture/saved?projectId=p1'))
        self.assertEqual(out2, {'ok': True, 'removed': 1})
        self.assertEqual(self.assert_json(self.client.get('/api/capture/saved?projectId=p1'))['records'], [])
        self.assertEqual(len(self.assert_json(self.client.get('/api/capture/saved?projectId=p2'))['records']), 1)
        # 另一个项目不受影响；记录 id 仍可查到
        self.assertEqual(self.assert_json(self.client.get(f"/api/capture/saved/{r2['id']}?projectId=p2"))['record']['id'], r2['id'])
        out3 = self.assert_json(self.client.delete('/api/capture/saved'), 400)
        self.assertEqual(out3['error'], '缺少 projectId')

    def test_existing_routes_not_shadowed(self):
        health = self.assert_json(self.client.get('/api/health'))
        self.assertTrue(health['ok'])
        boot = self.assert_json(self.client.get('/api/bootstrap'))
        self.assertEqual(len(boot['projects']), 2)


if __name__ == '__main__':
    unittest.main()
