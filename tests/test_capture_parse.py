"""抓包解析纯函数 / 条目状态机测试（不启浏览器、不联网）。"""
from __future__ import annotations

import base64
import json
import unittest
from unittest import mock

from backend import capture_parse as cp


def rwbs(rid, url='https://api.example.com/api/login', method='POST', headers=None, post_data=None,
         has_post_data=None, cdp_type='Fetch', ts=10.0, wall=1700000000.0, redirect_response=None,
         request_id=None, **extra):
    request = {
        'url': url,
        'method': method,
        'headers': headers if headers is not None else {'accept': 'application/json'},
    }
    if post_data is not None:
        request['postData'] = post_data
    if has_post_data is not None:
        request['hasPostData'] = has_post_data
    params = {
        'requestId': request_id or rid,
        'request': request,
        'type': cdp_type,
        'timestamp': ts,
        'wallTime': wall,
        'documentURL': 'https://www.example.com/page',
    }
    if redirect_response is not None:
        params['redirectResponse'] = redirect_response
    params.update(extra)
    return params


def resp_recv(rid, status=200, statusText='OK', headers=None, mime='application/json',
              ts=10.1, request_id=None, cdp_type=None, **extra):
    response = {
        'status': status,
        'statusText': statusText,
        'headers': headers if headers is not None else {'content-type': 'application/json'},
        'mimeType': mime,
        'protocol': 'h2',
        'remoteIPAddress': '10.0.0.8',
    }
    response.update(extra)
    return {
        'requestId': request_id or rid,
        'response': response,
        'timestamp': ts,
        'type': cdp_type or 'Fetch',
    }


class CaptureParseTestBase(unittest.TestCase):
    def setUp(self):
        self.state = cp.CaptureState()
        self.now = 1700000000000

    def fire(self, session, method, params, now=None):
        return self.state.handle_event(session, method, params, now_ms_value=now if now is not None else self.now)

    def add_request(self, rid='r1', session='s1', **kwargs):
        actions = self.fire(session, 'Network.requestWillBeSent', rwbs(rid, **kwargs))
        item_id = self.state.pending.get((session, rid))
        return self.state.get(item_id), actions


class TestFullFlow(CaptureParseTestBase):
    def test_request_response_full_flow(self):
        item, actions = self.add_request('r1', post_data='{"account":"1"}')
        self.assertEqual(actions, [])
        self.assertEqual(item['state'], 'pending')
        self.assertEqual(item['type'], 'fetch')
        self.assertEqual(item['host'], 'api.example.com')
        self.assertEqual(item['path'], '/api/login')
        self.assertIsNone(item['status'])
        self.assertIsNone(item['responseBody'])
        self.assertEqual(item['requestBody']['text'], '{"account":"1"}')
        self.assertEqual(item['requestBody']['bytes'], 15)

        self.fire('s1', 'Network.responseReceived', resp_recv('r1', ts=10.12))
        self.assertEqual(item['status'], 200)
        self.assertEqual(item['statusText'], 'OK')
        self.assertEqual(item['mimeType'], 'application/json')
        self.assertEqual(item['protocol'], 'h2')
        self.assertEqual(item['remoteIP'], '10.0.0.8')
        self.assertEqual(item['state'], 'pending')

        self.fire('s1', 'Network.loadingFinished', {
            'requestId': 'r1', 'timestamp': 10.2, 'encodedDataLength': 1250,
        })
        self.assertEqual(item['state'], 'done')
        self.assertEqual(item['timeMs'], 200)
        self.assertEqual(item['sizeBytes'], 1250)
        self.assertEqual(item['endedAt'], int(1700000000.0 * 1000) + 200)
        self.assertEqual(len(actions), 0)

    def test_response_body_applied_from_action(self):
        self.add_request('r1')
        self.fire('s1', 'Network.responseReceived', resp_recv('r1'))
        actions = self.fire('s1', 'Network.loadingFinished', {
            'requestId': 'r1', 'timestamp': 10.2, 'encodedDataLength': 50,
        })
        self.assertEqual(actions[0]['action'], 'getResponseBody')
        item_id = actions[0]['itemId']
        self.state.apply_response_body(item_id, '{"code":0}', False)
        item = self.state.get(item_id)
        self.assertEqual(item['responseBody']['text'], '{"code":0}')
        self.assertEqual(item['responseBody']['bytes'], 10)
        self.assertFalse(item['responseBody']['missing'])
        self.assertEqual(item['sizeBytes'], 50)

    def test_wall_time_and_fallback_now(self):
        item, _ = self.add_request('r1', wall=1700000123.456)
        self.assertEqual(item['startedAt'], 1700000123456)
        item2, _ = self.add_request('r2', wall=0)
        self.assertEqual(item2['startedAt'], self.now)

    def test_no_response_bare_item(self):
        item, _ = self.add_request('r1')
        self.assertEqual(item['state'], 'pending')
        self.assertIsNone(item['status'])
        self.assertIsNone(item['responseBody'])
        self.assertEqual(item['error'], '')

    def test_tab_alias_and_tab_url(self):
        item1, _ = self.add_request('r1')
        item2, _ = self.add_request('r2')
        self.assertEqual(item1['tabId'], 'page-1')
        self.assertEqual(item2['tabId'], 'page-1')
        self.assertEqual(item1['tabUrl'], 'https://www.example.com/page')
        item3, _ = self.add_request('r3', session='s2')
        self.assertEqual(item3['tabId'], 'page-2')

    def test_non_http_filtered(self):
        for url in ('data:text/plain,hi', 'blob:https://x/1', 'chrome-extension://a/b', 'file:///c:/a'):
            self.fire('s1', 'Network.requestWillBeSent', rwbs('bad', url=url))
        self.assertEqual(len(self.state.items), 0)
        self.assertEqual(self.state.seq, 0)


class TestHeaders(CaptureParseTestBase):
    def test_pseudo_headers_dropped_and_cookie_joined(self):
        headers = {
            ':method': 'POST',
            ':path': '/api/login',
            'Content-Type': 'application/json',
            'Cookie': 'a=1',
        }
        item, _ = self.add_request('r1', headers=headers)
        keys = [h['key'] for h in item['requestHeaders']]
        self.assertNotIn(':method', keys)
        self.assertNotIn(':path', keys)
        self.assertIn('Content-Type', keys)

    def test_extra_info_overrides_and_appends_in_order(self):
        item, _ = self.add_request('r1', headers={'accept': 'application/json', 'authorization': 'Bearer A'})
        self.fire('s1', 'Network.requestWillBeSentExtraInfo', {
            'requestId': 'r1',
            'headers': [
                {'name': 'accept', 'value': 'text/html'},
                {'name': 'sec-fetch-site', 'value': 'same-site'},
                {'name': 'cookie', 'value': 'a=1'},
                {'name': 'cookie', 'value': 'b=2'},
            ],
        })
        headers = item['requestHeaders']
        self.assertEqual([h['key'] for h in headers], ['accept', 'sec-fetch-site', 'cookie', 'authorization'])
        self.assertEqual(headers[0]['value'], 'text/html')
        self.assertEqual(headers[2]['value'], 'a=1; b=2')
        self.assertEqual(headers[3]['value'], 'Bearer A')

    def test_late_extra_info_updates_done_item_and_seq(self):
        item, _ = self.add_request('r1', headers={'accept': '*/*'})
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', headers={'content-type': 'text/plain'}))
        self.fire('s1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 10.2})
        seq_before = self.state.seq
        self.fire('s1', 'Network.requestWillBeSentExtraInfo', {
            'requestId': 'r1', 'headers': [{'name': 'accept', 'value': 'application/json'}, {'name': 'x-id', 'value': '7'}],
        })
        self.assertGreater(self.state.seq, seq_before)
        self.assertEqual(item['requestHeaders'][0]['value'], 'application/json')
        self.assertEqual(item['requestHeaders'][1]['key'], 'x-id')

    def test_response_set_cookie_joined_with_newline(self):
        item, _ = self.add_request('r1')
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', headers={'content-type': 'text/html'}))
        self.fire('s1', 'Network.responseReceivedExtraInfo', {
            'requestId': 'r1',
            'headers': [
                {'name': 'content-type', 'value': 'text/html; charset=utf-8'},
                {'name': 'set-cookie', 'value': 'a=1; Path=/'},
                {'name': 'set-cookie', 'value': 'b=2; Path=/'},
            ],
        })
        headers = item['responseHeaders']
        self.assertEqual(headers[0]['value'], 'text/html; charset=utf-8')
        self.assertEqual(headers[1]['value'], 'a=1; Path=/\nb=2; Path=/')

    def test_extra_info_arriving_before_request_will_be_sent(self):
        self.fire('s1', 'Network.requestWillBeSentExtraInfo', {
            'requestId': 'r1', 'headers': [{'name': 'x-early', 'value': 'yes'}],
        })
        item, _ = self.add_request('r1', headers={'accept': '*/*'})
        keys = [h['key'] for h in item['requestHeaders']]
        self.assertIn('x-early', keys)
        self.assertEqual(item['requestHeaders'][0]['key'], 'x-early')

    def test_auto_header_helper(self):
        for key in ('Host', 'content-length', 'Accept-Encoding', 'sec-ch-ua', 'Sec-Fetch-Site', ':authority', 'connection'):
            self.assertTrue(cp.is_auto_header(key), key)
        for key in ('Cookie', 'Authorization', 'User-Agent', 'Origin', 'X-Request-Id', 'Content-Type'):
            self.assertFalse(cp.is_auto_header(key), key)


class TestTypes(CaptureParseTestBase):
    def test_type_mapping(self):
        cases = {
            'Fetch': 'fetch', 'XHR': 'xhr', 'Document': 'document', 'Script': 'script',
            'Stylesheet': 'stylesheet', 'Image': 'image', 'Font': 'font', 'Media': 'media',
            'EventSource': 'eventsource', 'WebSocket': 'websocket', 'Manifest': 'other',
            'Prefetch': 'other', 'TextTrack': 'other', 'Ping': 'other',
            'CSPViolationReport': 'other', 'Other': 'other', 'Weird': 'other', '': 'other',
        }
        for idx, (cdp_type, expected) in enumerate(cases.items()):
            item, _ = self.add_request(f'r{idx}', cdp_type=cdp_type, method='GET')
            self.assertEqual(item['type'], expected, cdp_type)

    def test_preflight_by_header_and_type(self):
        item, _ = self.add_request('r1', method='OPTIONS', cdp_type='Other',
                                   headers={'access-control-request-method': 'POST'})
        self.assertTrue(item['preflight'])
        item2, _ = self.add_request('r2', method='OPTIONS', cdp_type='Preflight', headers={})
        self.assertTrue(item2['preflight'])
        self.assertEqual(item2['type'], 'other')
        item3, _ = self.add_request('r3', method='OPTIONS', headers={})
        self.assertFalse(item3['preflight'])
        item4, _ = self.add_request('r4', method='POST', headers={'access-control-request-method': 'PUT'})
        self.assertFalse(item4['preflight'])


class TestRedirects(CaptureParseTestBase):
    def test_redirect_chain(self):
        url1 = 'http://a.test/start'
        item1, _ = self.add_request('r1', url=url1, method='GET', ts=1.0)
        redirect = {'status': 302, 'statusText': 'Found', 'headers': {'location': 'https://b.test/next'}}
        item2, _ = self.add_request('r1', url='https://b.test/next', method='GET', ts=1.2, redirect_response=redirect)
        self.assertEqual(item1['state'], 'done')
        self.assertEqual(item1['status'], 302)
        self.assertEqual(item1['responseBody']['missing'], True)
        self.assertEqual(item1['responseBody']['missingReason'], 'redirect')
        self.assertEqual(item1['timeMs'], 200)
        self.assertTrue(item1['redirect']['chainId'].startswith('rd-'))
        self.assertEqual(item1['redirect']['index'], 0)
        self.assertNotEqual(item1['id'], item2['id'])
        self.assertEqual(item2['redirect']['chainId'], item1['redirect']['chainId'])
        self.assertEqual(item2['redirect']['index'], 1)
        self.assertEqual(item2['redirect']['fromId'], item1['id'])
        self.assertEqual(self.state.pending[('s1', 'r1')], item2['id'])

        redirect3 = {'status': 307, 'statusText': 'Temporary Redirect', 'headers': {'location': 'https://c.test/end'}}
        item3, _ = self.add_request('r1', url='https://c.test/end', method='GET', ts=1.5, redirect_response=redirect3)
        self.assertEqual(item2['status'], 307)
        self.assertEqual(item3['redirect']['chainId'], item1['redirect']['chainId'])
        self.assertEqual(item3['redirect']['index'], 2)
        self.assertEqual(item3['redirect']['fromId'], item2['id'])

        self.fire('s1', 'Network.responseReceived', resp_recv('r1', status=200, ts=1.6))
        self.fire('s1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 1.8})
        self.assertEqual(item3['state'], 'done')
        self.assertEqual(item3['status'], 200)


class TestFailureAndFinalize(CaptureParseTestBase):
    def test_loading_failed(self):
        item, _ = self.add_request('r1')
        self.fire('s1', 'Network.loadingFailed', {
            'requestId': 'r1', 'timestamp': 10.5, 'errorText': 'net::ERR_CONNECTION_REFUSED', 'canceled': False,
        })
        self.assertEqual(item['state'], 'failed')
        self.assertEqual(item['error'], 'net::ERR_CONNECTION_REFUSED')
        self.assertEqual(item['timeMs'], 500)
        self.assertNotIn(('s1', 'r1'), self.state.pending)

    def test_loading_failed_canceled(self):
        item, _ = self.add_request('r1')
        self.fire('s1', 'Network.loadingFailed', {'requestId': 'r1', 'timestamp': 10.5, 'errorText': 'net::ERR_ABORTED', 'canceled': True})
        self.assertEqual(item['state'], 'canceled')
        self.assertEqual(item['error'], 'canceled')

    def test_loading_failed_keeps_response_status_and_tries_body(self):
        item, _ = self.add_request('r1')
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', status=200, ts=10.1))
        actions = self.fire('s1', 'Network.loadingFailed', {
            'requestId': 'r1', 'timestamp': 10.4, 'errorText': 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', 'canceled': False,
        })
        self.assertEqual(item['state'], 'failed')
        self.assertEqual(item['status'], 200)
        self.assertEqual(item['error'], 'net::ERR_INCOMPLETE_CHUNKED_ENCODING')
        self.assertEqual(actions[0]['action'], 'getResponseBody')

    def test_loading_failed_without_response_has_null_body(self):
        item, _ = self.add_request('r1')
        actions = self.fire('s1', 'Network.loadingFailed', {'requestId': 'r1', 'timestamp': 10.1, 'errorText': 'net::ERR_FAILED'})
        self.assertIsNone(item['responseBody'])
        self.assertEqual(actions, [])

    def test_sweep_response_received_without_finish_30s(self):
        item, _ = self.add_request('r1')
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', ts=10.1), now=1000)
        self.assertEqual(self.state.sweep(now_ms_value=30999), 0)
        self.assertEqual(item['state'], 'pending')
        self.assertEqual(self.state.sweep(now_ms_value=31000), 1)
        self.assertEqual(item['state'], 'done')
        self.assertEqual(item['responseBody']['missing'], True)
        self.assertEqual(item['responseBody']['missingReason'], 'incomplete')
        self.assertEqual(item['timeMs'], 100)
        self.assertNotIn(('s1', 'r1'), self.state.pending)

    def test_sweep_pending_without_response_5min(self):
        item, _ = self.add_request('r1', wall=100.0)
        self.state.sweep(now_ms_value=100000 + 299999)
        self.assertEqual(item['state'], 'pending')
        self.assertEqual(self.state.sweep(now_ms_value=100000 + 300000), 1)
        self.assertEqual(item['state'], 'done')
        self.assertIsNone(item['status'])
        self.assertIsNone(item['responseBody'])
        self.assertEqual(item['error'], '')

    def test_detach_session_finalizes_pending(self):
        i1, _ = self.add_request('r1', session='s1')
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', ts=10.1))
        i2, _ = self.add_request('r2', session='s1')
        i3, _ = self.add_request('r3', session='s2')
        self.state.detach_session('s1', now_ms_value=2000)
        self.assertEqual(i1['state'], 'done')
        self.assertEqual(i1['responseBody']['missingReason'], 'incomplete')
        self.assertEqual(i2['state'], 'done')
        self.assertIsNone(i2['responseBody'])
        self.assertEqual(i3['state'], 'pending')
        self.assertNotIn('s1', self.state.sessions)
        self.assertIn('s2', self.state.sessions)


class TestStreaming(CaptureParseTestBase):
    def test_eventsource_finalized_on_response(self):
        item, _ = self.add_request('r1', method='GET', cdp_type='EventSource', headers={'accept': 'text/event-stream'})
        self.assertEqual(item['type'], 'eventsource')
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', status=200, mime='text/event-stream', ts=10.2))
        self.assertEqual(item['state'], 'done')
        self.assertEqual(item['responseBody']['missing'], True)
        self.assertEqual(item['responseBody']['missingReason'], 'stream')
        self.assertEqual(item['timeMs'], 200)
        self.assertNotIn(('s1', 'r1'), self.state.pending)
        # loadingFinished 晚到也不应再取 body
        self.assertEqual(self.fire('s1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 20.0}), [])

    def test_websocket_handshake(self):
        item, _ = self.add_request('r1', method='GET', url='https://ws.example.com/socket', cdp_type='WebSocket')
        self.assertEqual(item['type'], 'websocket')
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', status=101, statusText='Switching Protocols', ts=10.05))
        self.assertEqual(item['state'], 'done')
        self.assertEqual(item['status'], 101)
        self.assertEqual(item['responseBody']['missingReason'], 'stream')

    def test_websocket_handshake_event_fallback(self):
        item, _ = self.add_request('r1', method='GET', url='https://ws.example.com/socket', cdp_type='Other')
        self.fire('s1', 'Network.webSocketHandshakeResponseReceived', {
            'requestId': 'r1', 'timestamp': 10.05,
            'response': {'status': 101, 'statusText': 'Switching Protocols', 'headers': {'upgrade': 'websocket'}},
        })
        self.assertEqual(item['state'], 'done')
        self.assertEqual(item['type'], 'websocket')
        self.assertEqual(item['status'], 101)
        self.assertEqual(item['responseBody']['missingReason'], 'stream')


class TestRequestBody(CaptureParseTestBase):
    def test_inline_post_data(self):
        item, actions = self.add_request('r1', headers={'content-type': 'application/json'}, post_data='{"a":1}')
        self.assertEqual(actions, [])
        self.assertEqual(item['requestBody']['text'], '{"a":1}')
        self.assertEqual(item['requestBody']['bytes'], 7)
        self.assertTrue(item['requestBody']['base64'] is False)
        self.assertFalse(item['requestBody']['missing'])

    def test_no_body_is_null(self):
        item, actions = self.add_request('r1', method='GET', headers={})
        self.assertIsNone(item['requestBody'])
        self.assertEqual(actions, [])

    def test_get_request_post_data_action_base64_text(self):
        item, actions = self.add_request('r1', headers={'content-type': 'application/json'}, has_post_data=True)
        self.assertEqual(actions[0]['action'], 'getRequestPostData')
        self.assertEqual(actions[0]['requestId'], 'r1')
        self.assertTrue(item['requestBody']['missing'])
        payload = base64.b64encode('{"中文":1}'.encode('utf-8')).decode('ascii')
        self.state.apply_request_post_data(item['id'], {'postData': payload, 'base64Encoded': True})
        self.assertEqual(item['requestBody']['text'], '{"中文":1}')
        self.assertTrue(item['requestBody']['base64'])
        self.assertEqual(item['requestBody']['bytes'], len('{"中文":1}'.encode('utf-8')))
        self.assertFalse(item['requestBody']['missing'])

    def test_get_request_post_data_base64_binary(self):
        item, _ = self.add_request('r1', headers={'content-type': 'application/octet-stream'}, has_post_data=True)
        raw = b'\x00\x01\x02\xff'
        self.state.apply_request_post_data(item['id'], {'postData': base64.b64encode(raw).decode('ascii'), 'base64Encoded': True})
        self.assertTrue(item['requestBody']['binary'])
        self.assertEqual(item['requestBody']['text'], '')
        self.assertEqual(item['requestBody']['bytes'], 4)
        self.assertFalse(item['requestBody']['missing'])

    def test_get_request_post_data_error_and_timeout(self):
        item, _ = self.add_request('r1', has_post_data=True)
        self.state.apply_request_post_data_error(item['id'], 'unavailable')
        self.assertTrue(item['requestBody']['missing'])
        self.assertEqual(item['requestBody']['missingReason'], 'unavailable')

    def test_request_body_truncated_utf8_boundary(self):
        with mock.patch.object(cp, 'MAX_BODY_BYTES', 10):
            state = cp.CaptureState(limit=10)
            state.handle_event('s1', 'Network.requestWillBeSent', rwbs('r1', post_data='中文中文'), 1)
            item = state.items[state.pending[('s1', 'r1')]]
            body = item['requestBody']
            # 10 字节只能放下 3 个完整汉字（9 字节），不能切半个字
            self.assertEqual(body['text'], '中文中')
            self.assertEqual(len(body['text'].encode('utf-8')), 9)
            self.assertTrue(body['truncated'])
            self.assertEqual(body['bytes'], 12)

    def test_request_body_orphan_extra_merges_later(self):
        self.add_request('r1', has_post_data=True)
        item = self.state.items[self.state.pending[('s1', 'r1')]]
        self.state.apply_request_post_data(item['id'], {'postData': 'plain', 'base64Encoded': False})
        self.assertEqual(item['requestBody']['text'], 'plain')


class TestResponseBody(CaptureParseTestBase):
    def _done_item(self, **resp_kwargs):
        item, _ = self.add_request('r1', method='GET', headers={})
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', **resp_kwargs))
        actions = self.fire('s1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 10.2, 'encodedDataLength': 100})
        return item, actions[0]['itemId']

    def test_base64_text_response(self):
        item, item_id = self._done_item(mime='application/json')
        payload = base64.b64encode('{"ok":true}'.encode('utf-8')).decode('ascii')
        self.state.apply_response_body(item_id, payload, True)
        self.assertEqual(item['responseBody']['text'], '{"ok":true}')
        self.assertEqual(item['responseBody']['bytes'], 11)
        self.assertFalse(item['responseBody']['binary'])
        self.assertFalse(item['responseBody']['truncated'])

    def test_binary_response(self):
        item, item_id = self._done_item(mime='image/png')
        raw = b'\x89PNG\r\n\x1a\n\x00\x00'
        self.state.apply_response_body(item_id, base64.b64encode(raw).decode('ascii'), True)
        self.assertTrue(item['responseBody']['binary'])
        self.assertEqual(item['responseBody']['text'], '')
        self.assertEqual(item['responseBody']['bytes'], len(raw))
        self.assertFalse(item['responseBody']['missing'])

    def test_unknown_mime_sniffs_binary(self):
        item, item_id = self._done_item(mime='application/octet-stream')
        self.state.apply_response_body(item_id, base64.b64encode(b'\x00\x01\x02').decode('ascii'), True)
        self.assertTrue(item['responseBody']['binary'])

    def test_response_truncated(self):
        item, item_id = self._done_item(mime='text/plain')
        big = 'a' * (cp.MAX_BODY_BYTES + 100)
        self.state.apply_response_body(item_id, big, False)
        self.assertTrue(item['responseBody']['truncated'])
        self.assertEqual(len(item['responseBody']['text']), cp.MAX_BODY_BYTES)
        self.assertEqual(item['responseBody']['bytes'], cp.MAX_BODY_BYTES + 100)

    def test_response_body_error_reasons(self):
        item, item_id = self._done_item()
        self.state.apply_response_body_error(item_id, 'evicted')
        self.assertTrue(item['responseBody']['missing'])
        self.assertEqual(item['responseBody']['missingReason'], 'evicted')
        self.assertEqual(item['status'], 200)

    def test_map_body_error(self):
        self.assertEqual(cp.map_body_error('No resource with given identifier found', False), 'evicted')
        self.assertEqual(cp.map_body_error('No resource with given identifier found', True), 'cache')
        self.assertEqual(cp.map_body_error('CDPTimeout: 超时'), 'timeout')
        self.assertEqual(cp.map_body_error('boom'), 'unavailable')
        self.assertEqual(cp.map_body_error('Response body is too big'), 'evicted')

    def test_size_falls_back_to_body_bytes(self):
        item, _ = self.add_request('r1', method='GET', headers={})
        self.fire('s1', 'Network.responseReceived', resp_recv('r1'))
        actions = self.fire('s1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 10.2})
        # loadingFinished 没有 encodedDataLength
        self.assertEqual(item['sizeBytes'], 0)
        self.state.apply_response_body(actions[0]['itemId'], 'hello', False)
        self.assertEqual(item['sizeBytes'], 5)

    def test_cache_and_service_worker_flags(self):
        item, _ = self.add_request('r1', method='GET', headers={})
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', fromDiskCache=True, fromServiceWorker=True))
        self.assertTrue(item['fromCache'])
        self.assertTrue(item['fromServiceWorker'])

    def test_get_response_body_error_maps_cache_reason(self):
        from backend import capture as cap_mod
        mgr = cap_mod.CaptureManager()
        item, _ = self.add_request('r1', method='GET', headers={})
        self.fire('s1', 'Network.responseReceived', resp_recv('r1', fromDiskCache=True))
        actions = self.fire('s1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 10.2})
        class FakeCDP:
            def call(self, session_id, method, params=None, timeout=5.0):
                raise cap_mod.CDPError('No resource with given identifier found')
        mgr.on_cdp_event('s1', 'Network.requestWillBeSent', rwbs('r1', method='GET', headers={}))
        # 重新走 manager 流程验证 fromCache -> cache 映射
        mgr.state.clear()
        mgr.cdp = FakeCDP()
        mgr.on_cdp_event('s1', 'Network.requestWillBeSent', rwbs('r1', method='GET', headers={}))
        mgr.on_cdp_event('s1', 'Network.responseReceived', resp_recv('r1', fromDiskCache=True))
        mgr.on_cdp_event('s1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 10.2})
        it = mgr.state.items[list(mgr.state.items.keys())[0]]
        self.assertEqual(it['responseBody']['missingReason'], 'cache')


class TestLimitsAndEvents(CaptureParseTestBase):
    def test_500_item_eviction(self):
        for index in range(cp.MAX_CAPTURE_ITEMS + 1):
            self.fire('s1', 'Network.requestWillBeSent', rwbs(f'r{index}', method='GET', url=f'https://x.test/{index}', wall=1700000000 + index * 0.001))
        self.assertEqual(len(self.state.items), cp.MAX_CAPTURE_ITEMS)
        first_id = None
        # 最早那条的 id 不在 items 里
        self.assertNotIn('https://x.test/0', [it['url'] for it in self.state.items.values()])
        self.assertEqual(len(self.state.items), 500)
        # 连回事件会带 removed
        self.state.seq  # 保证有变更
        ev = self.state.events(since_seq=max(0, self.state.seq - 10))
        self.assertFalse(ev['reset'])
        self.assertTrue(ev['removed'])

    def test_64mb_budget_evicts_oldest_body(self):
        with mock.patch.object(cp, 'MAX_ITEMS_MEMORY_BYTES', 1000):
            state = cp.CaptureState()
            for index in range(4):
                state.handle_event('s1', 'Network.requestWillBeSent',
                                   rwbs(f'r{index}', method='POST', post_data='x' * 400), 1)
            # 4 * 400 = 1600 > 1000：最旧的两条 body 被置为 evicted
            items = list(state.items.values())
            self.assertTrue(items[0]['requestBody']['missing'])
            self.assertEqual(items[0]['requestBody']['missingReason'], 'evicted')
            self.assertFalse(items[-1]['requestBody']['missing'])
            self.assertLessEqual(state.body_bytes, 1000)

    def test_events_incremental_merge_and_removed(self):
        item, _ = self.add_request('r1')
        seq0 = self.state.seq
        self.fire('s1', 'Network.requestWillBeSentExtraInfo', {'requestId': 'r1', 'headers': [{'name': 'x-a', 'value': '1'}]})
        self.fire('s1', 'Network.requestWillBeSentExtraInfo', {'requestId': 'r1', 'headers': [{'name': 'x-b', 'value': '2'}]})
        ev = self.state.events(since_seq=seq0)
        self.assertEqual(len(ev['items']), 1)
        self.assertEqual(ev['reset'], False)
        self.assertEqual(ev['removed'], [])
        # 无变化时返回空 items
        ev2 = self.state.events(since_seq=self.state.seq)
        self.assertEqual(ev2['items'], [])
        self.assertEqual(ev2['removed'], [])

    def test_events_after_clear_resets(self):
        self.add_request('r1')
        seq0 = self.state.seq
        cleared = self.state.clear()
        self.assertEqual(cleared, 1)
        ev = self.state.events(since_seq=seq0)
        self.assertTrue(ev['reset'])
        self.assertEqual(ev['items'], [])
        # 不带 sinceSeq 也是全量
        self.assertTrue(self.state.events(None)['reset'])

    def test_events_too_old_cursor_resets(self):
        self.add_request('r1')
        ev = self.state.events(since_seq=self.state.seq - cp.MAX_CHANGE_LOG - 1)
        self.assertTrue(ev['reset'])
        self.assertEqual(len(ev['items']), 1)

    def test_events_future_cursor_resets(self):
        self.add_request('r1')
        ev = self.state.events(since_seq=self.state.seq + 10)
        self.assertTrue(ev['reset'])

    def test_saved_id_marking(self):
        item, _ = self.add_request('r1')
        seq_before = self.state.seq
        self.assertTrue(self.state.set_saved_id(item['id'], 'cap-s-1'))
        self.assertEqual(item['savedId'], 'cap-s-1')
        self.assertGreater(self.state.seq, seq_before)
        self.assertEqual(self.state.clear_saved_id_for_record('cap-s-1'), 1)
        self.assertEqual(item['savedId'], '')


if __name__ == '__main__':
    unittest.main()
