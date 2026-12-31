"""CDPConnection（假 transport）与 CaptureManager 事件流测试。"""
from __future__ import annotations

import json
import queue
import threading
import time
import unittest

from backend import capture
from backend.cdp import CDPClosed, CDPConnection, CDPError, CDPTimeout
from backend.capture_parse import MAX_CHANGE_LOG


class FakeTransport:
    def __init__(self, on_send=None):
        self.sent = []
        self.inbox = queue.Queue()
        self.closed = False
        self.on_send = on_send

    def send(self, text):
        message = json.loads(text)
        self.sent.append(message)
        if self.on_send:
            self.on_send(self, message)

    def recv(self):
        item = self.inbox.get()
        if item is None:
            raise ConnectionError('transport closed')
        return item if isinstance(item, str) else json.dumps(item)

    def push(self, obj):
        self.inbox.put(obj)

    def close(self):
        self.closed = True
        try:
            self.inbox.put_nowait(None)
        except Exception:
            pass


def wait_until(predicate, timeout=2.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.005)
    return predicate()


class TestCDPConnection(unittest.TestCase):
    def make_conn(self, on_send=None, **kwargs):
        transport = FakeTransport(on_send=on_send)
        conn = CDPConnection('ws://127.0.0.1:1/devtools/browser/x', transport=transport, **kwargs)
        conn.start()
        self.addCleanup(conn.close)
        return conn, transport

    def test_call_pairs_id_and_returns_result(self):
        def on_send(transport, message):
            transport.push({'id': message['id'], 'result': {'echo': message.get('params', {}).get('x')}})

        conn, transport = self.make_conn(on_send=on_send)
        result = conn.call('SESSION-1', 'Runtime.evaluate', {'x': 42})
        self.assertEqual(result, {'echo': 42})
        sent = transport.sent[0]
        self.assertEqual(sent['method'], 'Runtime.evaluate')
        self.assertEqual(sent['params'], {'x': 42})
        self.assertEqual(sent['sessionId'], 'SESSION-1')
        # 浏览器级命令不带 sessionId
        conn.call(None, 'Browser.close', {})
        self.assertNotIn('sessionId', transport.sent[1])

    def test_concurrent_calls_pair_by_id(self):
        results = {}
        lock = threading.Lock()

        def on_send(transport, message):
            def answer():
                time.sleep(0.01 if message['params']['n'] % 2 else 0.03)
                with lock:
                    transport.push({'id': message['id'], 'result': {'n': message['params']['n']}})
            threading.Thread(target=answer, daemon=True).start()

        conn, _ = self.make_conn(on_send=on_send)

        def worker(n):
            results[n] = conn.call(None, 'Test.method', {'n': n}, timeout=2.0)['n']

        threads = [threading.Thread(target=worker, args=(n,)) for n in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(3.0)
        self.assertEqual(results, {n: n for n in range(6)})
        self.assertEqual(conn.pending_count, 0)

    def test_timeout_raises_and_clears_pending(self):
        conn, _ = self.make_conn()
        with self.assertRaises(CDPTimeout):
            conn.call(None, 'Slow.method', {}, timeout=0.05)
        self.assertEqual(conn.pending_count, 0)
        self.assertEqual(conn._next_id, 1)

    def test_error_response_raises_cdp_error(self):
        def on_send(transport, message):
            transport.push({'id': message['id'], 'error': {'code': -32000, 'message': 'No resource with given identifier found'}})

        conn, _ = self.make_conn(on_send=on_send)
        with self.assertRaises(CDPError) as ctx:
            conn.call('S', 'Network.getResponseBody', {'requestId': 'r1'})
        self.assertEqual(ctx.exception.code, -32000)
        self.assertIn('No resource', str(ctx.exception))

    def test_events_queued_with_session(self):
        conn, transport = self.make_conn()
        transport.push({'method': 'Network.requestWillBeSent', 'sessionId': 'S1', 'params': {'requestId': 'r1'}})
        transport.push({'method': 'Target.attachedToTarget', 'params': {'sessionId': 'S2'}})
        first = conn.get_event(timeout=1.0)
        second = conn.get_event(timeout=1.0)
        self.assertEqual(first, ('S1', 'Network.requestWillBeSent', {'requestId': 'r1'}))
        self.assertEqual(second, ('', 'Target.attachedToTarget', {'sessionId': 'S2'}))
        self.assertIsNone(conn.get_event(timeout=0.02))

    def test_event_callback_via_dispatch_forever(self):
        conn, transport = self.make_conn()
        seen = []
        conn.on_event(lambda s, m, p: seen.append((s, m, p)))
        stop = threading.Event()
        thread = threading.Thread(target=conn.dispatch_forever, args=(stop,), daemon=True)
        thread.start()
        transport.push({'method': 'Network.loadingFinished', 'sessionId': 'S', 'params': {'requestId': 'r'}})
        self.assertTrue(wait_until(lambda: len(seen) == 1))
        self.assertEqual(seen[0], ('S', 'Network.loadingFinished', {'requestId': 'r'}))
        stop.set()
        thread.join(1.0)

    def test_full_event_queue_drops_and_counts(self):
        conn, transport = self.make_conn(event_queue_size=2)
        for i in range(4):
            transport.push({'method': 'Network.dataReceived', 'sessionId': 'S', 'params': {'i': i}})
        self.assertTrue(wait_until(lambda: conn.dropped_events >= 2))
        self.assertEqual(conn.events.qsize(), 2)
        self.assertGreaterEqual(conn.dropped_events, 2)

    def test_close_wakes_pending_call(self):
        conn, _ = self.make_conn()
        errors = []

        def waiter():
            try:
                conn.call(None, 'Never.answers', {}, timeout=5.0)
            except Exception as e:  # noqa: BLE001
                errors.append(e)

        thread = threading.Thread(target=waiter)
        thread.start()
        self.assertTrue(wait_until(lambda: conn.pending_count == 1))
        start = time.monotonic()
        conn.close()
        thread.join(2.0)
        self.assertLess(time.monotonic() - start, 1.5)
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], CDPClosed)
        self.assertTrue(conn.closed)

    def test_call_after_close_raises(self):
        conn, _ = self.make_conn()
        conn.close()
        with self.assertRaises(CDPClosed):
            conn.call(None, 'Any.method', {})

    def test_connection_lost_fails_pending_and_notifies(self):
        conn, transport = self.make_conn(on_close=None)
        reasons = []
        conn._on_close = lambda reason: reasons.append(reason)
        errors = []

        def waiter():
            try:
                conn.call('S', 'Never.answers', {}, timeout=5.0)
            except Exception as e:  # noqa: BLE001
                errors.append(e)

        thread = threading.Thread(target=waiter)
        thread.start()
        self.assertTrue(wait_until(lambda: conn.pending_count == 1))
        transport.close()  # recv 抛异常，模拟浏览器关闭
        thread.join(2.0)
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], CDPClosed)
        self.assertTrue(conn.closed)
        self.assertTrue(wait_until(lambda: len(reasons) == 1))
        self.assertIn('transport closed', reasons[0])

    def test_close_does_not_fire_on_close_callback(self):
        reasons = []
        transport = FakeTransport()
        conn = CDPConnection('ws://x', transport=transport, on_close=lambda r: reasons.append(r))
        conn.start()
        conn.close()
        time.sleep(0.05)
        self.assertEqual(reasons, [])


class TestManagerEvents(unittest.TestCase):
    def setUp(self):
        self.mgr = capture.CaptureManager()
        self.cdp = FakeCDP()
        self.mgr.cdp = self.cdp

    def push_rwbs(self, rid='r1', url='https://api.test/x', cdp_type='Fetch', method='GET', **extra):
        params = {
            'requestId': rid,
            'request': {'url': url, 'method': method, 'headers': {'accept': '*/*'}},
            'type': cdp_type,
            'timestamp': 10.0,
            'wallTime': 1700000000.0,
        }
        params['request'].update(extra)
        self.mgr.on_cdp_event('S1', 'Network.requestWillBeSent', params)
        return self.mgr.state.items[self.mgr.state.pending[('S1', rid)]]

    def test_seq_advances_and_incremental_events_merge(self):
        self.assertEqual(self.mgr.events()['reset'], True)
        item = self.push_rwbs('r1')
        ev = self.mgr.events(since_seq=0)
        self.assertFalse(ev['reset'])
        self.assertEqual(len(ev['items']), 1)
        self.assertEqual(ev['items'][0]['id'], item['id'])
        self.assertTrue(ev['running'] is False and ev['browserAlive'] is False)
        seq = ev['seq']
        # 两次 ExtraInfo 只返回一次条目
        self.mgr.on_cdp_event('S1', 'Network.requestWillBeSentExtraInfo', {
            'requestId': 'r1', 'headers': [{'name': 'x-a', 'value': '1'}],
        })
        self.mgr.on_cdp_event('S1', 'Network.requestWillBeSentExtraInfo', {
            'requestId': 'r1', 'headers': [{'name': 'x-b', 'value': '2'}],
        })
        ev2 = self.mgr.events(since_seq=seq)
        self.assertEqual(len(ev2['items']), 1)
        self.assertEqual([h['key'] for h in ev2['items'][0]['requestHeaders']][:3], ['x-a', 'x-b', 'accept'])
        ev3 = self.mgr.events(since_seq=ev2['seq'])
        self.assertEqual(ev3['items'], [])
        self.assertEqual(ev3['removed'], [])

    def test_removed_and_clear_reset(self):
        item = self.push_rwbs('r1')
        self.mgr.state.clear()
        ev = self.mgr.events(since_seq=1)
        self.assertTrue(ev['reset'])
        self.assertEqual(ev['items'], [])
        self.mgr.clear()
        self.assertTrue(self.mgr.events(since_seq=ev['seq'])['reset'])
        self.assertEqual(len(self.mgr.items), 0)

    def test_events_metadata_reflects_manager(self):
        self.mgr.running = True
        self.mgr.browser_alive = True
        self.mgr.started_at = 123456
        self.mgr.last_error = 'x'
        ev = self.mgr.events()
        self.assertTrue(ev['running'])
        self.assertTrue(ev['browserAlive'])
        self.assertEqual(ev['startedAt'], 123456)
        self.assertEqual(ev['lastError'], 'x')

    def test_events_old_cursor_with_change_log_limit(self):
        self.push_rwbs('r1')
        ev = self.mgr.events(since_seq=self.mgr.seq - MAX_CHANGE_LOG - 1)
        self.assertTrue(ev['reset'])

    def test_get_response_body_action_calls_fake_cdp(self):
        item = self.push_rwbs('r1')
        self.mgr.on_cdp_event('S1', 'Network.responseReceived', {
            'requestId': 'r1', 'timestamp': 10.1,
            'response': {'status': 200, 'statusText': 'OK', 'headers': {'content-type': 'application/json'}, 'mimeType': 'application/json'},
        })
        self.cdp.responses['Network.getResponseBody'] = {'body': '{"ok":true}', 'base64Encoded': False}
        self.mgr.on_cdp_event('S1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 10.2, 'encodedDataLength': 20})
        self.assertEqual(item['responseBody']['text'], '{"ok":true}')
        self.assertEqual(self.cdp.calls[-1][1], 'Network.getResponseBody')
        self.assertEqual(self.cdp.calls[-1][2], {'requestId': 'r1'})
        self.assertEqual(self.cdp.calls[-1][0], 'S1')

    def test_request_post_data_action(self):
        params = {
            'requestId': 'r1',
            'request': {'url': 'https://api.test/x', 'method': 'POST', 'headers': {}, 'hasPostData': True},
            'type': 'XHR', 'timestamp': 1.0, 'wallTime': 1700000000.0,
        }
        self.cdp.responses['Network.getRequestPostData'] = {'postData': 'a=1', 'base64Encoded': False}
        self.mgr.on_cdp_event('S1', 'Network.requestWillBeSent', params)
        item = self.mgr.state.items[self.mgr.state.pending[('S1', 'r1')]]
        self.assertEqual(item['requestBody']['text'], 'a=1')
        self.assertEqual(self.cdp.calls[-1][1], 'Network.getRequestPostData')

    def test_action_error_marks_missing(self):
        item = self.push_rwbs('r1')
        self.mgr.on_cdp_event('S1', 'Network.responseReceived', {
            'requestId': 'r1', 'timestamp': 10.1,
            'response': {'status': 200, 'headers': {}, 'mimeType': 'text/plain'},
        })
        self.cdp.errors['Network.getResponseBody'] = CDPError('No resource with given identifier found')
        self.mgr.on_cdp_event('S1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 10.2})
        self.assertTrue(item['responseBody']['missing'])
        self.assertEqual(item['responseBody']['missingReason'], 'evicted')

    def test_timeout_marks_timeout_reason(self):
        item = self.push_rwbs('r1')
        self.mgr.on_cdp_event('S1', 'Network.responseReceived', {
            'requestId': 'r1', 'timestamp': 10.1,
            'response': {'status': 200, 'headers': {}, 'mimeType': 'text/plain'},
        })
        self.cdp.errors['Network.getResponseBody'] = CDPTimeout('timeout')
        self.mgr.on_cdp_event('S1', 'Network.loadingFinished', {'requestId': 'r1', 'timestamp': 10.2})
        self.assertEqual(item['responseBody']['missingReason'], 'timeout')

    def test_stop_keeps_browser_alive_and_items(self):
        self.mgr.running = True
        self.mgr.browser_alive = True
        self.mgr.browser_pid = __import__('os').getpid()
        self.push_rwbs('r1')
        out = self.mgr.stop()
        self.assertEqual(out, {'ok': True, 'running': False, 'browserAlive': True})
        self.assertFalse(self.mgr.running)
        self.assertTrue(self.mgr.browser_alive)
        self.assertTrue(self.cdp.closed)
        self.assertEqual(len(self.mgr.items), 1)
        # 幂等
        out2 = self.mgr.stop()
        self.assertTrue(out2['ok'])
        self.assertFalse(out2['running'])

    def test_browser_exit_marks_alive_false_and_keeps_items(self):
        self.mgr.running = True
        self.mgr.browser_alive = True
        self.mgr.browser_pid = 12345
        self.mgr._session_gen = 7
        self.push_rwbs('r1')
        self.mgr._handle_browser_exit(7, 12345)
        self.assertFalse(self.mgr.running)
        self.assertFalse(self.mgr.browser_alive)
        self.assertEqual(self.mgr.browser_pid, 0)
        self.assertEqual(self.mgr.last_error, '浏览器已关闭')
        self.assertEqual(len(self.mgr.items), 1)
        self.assertIsNone(self.mgr.cdp)

    def test_close_browser_clears_and_keeps_items(self):
        self.mgr.running = True
        self.mgr.browser_alive = True
        self.push_rwbs('r1')
        out = self.mgr.close_browser()
        self.assertEqual(out, {'ok': True, 'running': False, 'browserAlive': False})
        self.assertFalse(self.mgr.browser_alive)
        self.assertEqual(len(self.mgr.items), 1)
        self.assertTrue(self.cdp.closed)

    def test_detach_session_finalizes_pending(self):
        item = self.push_rwbs('r1')
        self.mgr.on_cdp_event('S1', 'Network.responseReceived', {
            'requestId': 'r1', 'timestamp': 10.1,
            'response': {'status': 200, 'headers': {}, 'mimeType': 'text/plain'},
        })
        self.mgr.on_cdp_event('', 'Target.detachedFromTarget', {'sessionId': 'S1'})
        self.assertEqual(item['state'], 'done')
        self.assertEqual(item['responseBody']['missingReason'], 'incomplete')

    def test_attached_to_target_registers_session(self):
        self.mgr._handle_cdp_event('', 'Target.attachedToTarget', {
            'sessionId': 'NEW', 'targetInfo': {'type': 'page', 'targetId': 'T1'},
        }, cdp=self.cdp)
        self.assertIn('NEW', self.mgr._page_sessions)
        call = self.cdp.calls[-1]
        self.assertEqual(call[0], 'NEW')
        self.assertEqual(call[1], 'Network.enable')
        self.assertEqual(call[2]['maxTotalBufferSize'], 33554432)

    def test_attached_to_target_skips_session_for_already_tracked_target(self):
        # 真实 Chrome：手动 attach 过的页面，setAutoAttach 还会再送一个会话
        self.mgr._page_sessions.add('MANUAL')
        self.mgr._target_to_session['T1'] = 'MANUAL'
        calls_before = len(self.cdp.calls)
        self.mgr._handle_cdp_event('', 'Target.attachedToTarget', {
            'sessionId': 'AUTO', 'targetInfo': {'type': 'page', 'targetId': 'T1'},
        }, cdp=self.cdp)
        self.assertNotIn('AUTO', self.mgr._page_sessions)
        self.assertEqual(self.mgr._target_to_session['T1'], 'MANUAL')
        self.assertEqual(len(self.cdp.calls), calls_before)

    def test_start_409_when_running(self):
        self.mgr.running = True
        with self.assertRaises(capture.CaptureError) as ctx:
            self.mgr.start('')
        self.assertEqual(ctx.exception.status, 409)
        self.assertEqual(ctx.exception.message, '抓包已经在进行中')


class FakeCDP:
    def __init__(self):
        self.calls = []
        self.responses = {}
        self.errors = {}
        self.closed = False

    def call(self, session_id, method, params=None, timeout=5.0):
        self.calls.append((session_id, method, params or {}))
        if method in self.errors:
            raise self.errors[method]
        if method in self.responses:
            return self.responses[method]
        return {}

    def close(self):
        self.closed = True

    def get_event(self, timeout=None):
        return None


if __name__ == '__main__':
    unittest.main()
