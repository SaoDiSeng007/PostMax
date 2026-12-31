"""纯标准库 WebSocket 传输层测试（本地假 CDP 服务端，不启动浏览器）。

覆盖：握手成功 / 失败、客户端掩码与长度编码、服务端 7/16/64 位长度帧、
分片重组、Ping→Pong、Close、代理环境变量不影响本地直连、走默认 transport 的 CDPConnection。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import threading
import time
import unittest
from unittest import mock

from backend.cdp import CDPClosed, CDPConnection, CDPError, _WebSocketTransport

GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
OP_CONT, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x2, 0x8, 0x9, 0xA


def server_frame(opcode, payload, fin=True):
    """服务端帧：不加掩码。"""
    header = bytearray()
    header.append((0x80 if fin else 0) | (opcode & 0x0F))
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header += struct.pack('!H', n)
    else:
        header.append(127)
        header += struct.pack('!Q', n)
    return bytes(header) + payload


class ServerConn:
    """服务端读客户端帧：校验掩码并还原。"""

    def __init__(self, conn, rest=b''):
        self.conn = conn
        self.buf = bytearray(rest)
        self.masked_seen = []

    def exact(self, n):
        while len(self.buf) < n:
            chunk = self.conn.recv(65536)
            if not chunk:
                raise ConnectionError('eof')
            self.buf += chunk
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def send(self, opcode, payload, fin=True):
        self.conn.sendall(server_frame(opcode, payload, fin=fin))

    def read_frame(self):
        b1, b2 = self.exact(2)
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack('!H', self.exact(2))[0]
        elif length == 127:
            length = struct.unpack('!Q', self.exact(8))[0]
        mask = self.exact(4) if masked else b''
        payload = self.exact(length) if length else b''
        if masked:
            payload = bytes(payload[i] ^ mask[i & 3] for i in range(length))
        self.masked_seen.append(masked)
        return fin, opcode, payload


class MiniWSServer:
    """只服务一个连接的假 WebSocket 服务端。"""

    def __init__(self, handler, accept_override=None, status_override=None):
        self.handler = handler
        self.accept_override = accept_override
        self.status_override = status_override
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(('127.0.0.1', 0))
        self.sock.listen(1)
        self.sock.settimeout(5.0)
        self.port = self.sock.getsockname()[1]
        self.error = None
        self.request_headers = {}
        self.conn = None
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f'ws://127.0.0.1:{self.port}/devtools/browser/test'

    def _run(self):
        conn = None
        try:
            conn, _ = self.sock.accept()
            conn.settimeout(5.0)
            data = b''
            while b'\r\n\r\n' not in data:
                chunk = conn.recv(4096)
                if not chunk:
                    raise ConnectionError('握手期间连接被关闭')
                data += chunk
                if len(data) > 65536:
                    raise ValueError('请求头过大')
            head, rest = data.split(b'\r\n\r\n', 1)
            lines = head.decode('latin-1').split('\r\n')
            headers = {}
            for line in lines[1:]:
                if ':' in line:
                    k, v = line.split(':', 1)
                    headers[k.strip().lower()] = v.strip()
            self.request_headers = headers
            key = headers.get('sec-websocket-key', '')
            accept = base64.b64encode(
                hashlib.sha1((key + GUID).encode('ascii')).digest()
            ).decode('ascii')
            if self.accept_override is not None:
                accept = self.accept_override
            status = self.status_override or '101 Switching Protocols'
            response = (
                f'HTTP/1.1 {status}\r\n'
                'Upgrade: websocket\r\n'
                'Connection: Upgrade\r\n'
                f'Sec-WebSocket-Accept: {accept}\r\n\r\n'
            )
            conn.sendall(response.encode('ascii'))
            if self.status_override is not None or self.accept_override is not None:
                return
            self.conn = ServerConn(conn, rest)
            self.handler(self.conn)
        except BaseException as e:  # noqa: BLE001 - 测试里收集服务端异常
            self.error = e
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def wait(self, timeout=5.0):
        self.thread.join(timeout)
        if self.thread.is_alive():
            raise AssertionError('服务端线程未结束')

    def close(self):
        try:
            self.sock.close()
        except Exception:
            pass
        self.wait(2.0)


class TestTransport(unittest.TestCase):
    def open(self, handler, **kwargs):
        server = MiniWSServer(handler, **kwargs)
        self.addCleanup(server.close)
        transport = _WebSocketTransport(server.url, connect_timeout=3.0)
        self.addCleanup(transport.close)
        return server, transport

    def test_text_roundtrip_and_client_mask(self):
        def handler(sc):
            fin, opcode, payload = sc.read_frame()
            self.assertTrue(fin)
            self.assertEqual(opcode, OP_TEXT)
            self.assertEqual(payload, 'hello 世界'.encode('utf-8'))
            sc.send(OP_TEXT, '收到'.encode('utf-8'))

        server, transport = self.open(handler)
        transport.send('hello 世界')
        self.assertEqual(transport.recv(), '收到')
        server.wait()
        self.assertIsNone(server.error)
        self.assertEqual(server.conn.masked_seen, [True])
        # 握手请求不带 Origin，Host 带端口
        self.assertNotIn('origin', server.request_headers)
        self.assertEqual(server.request_headers.get('host'), f'127.0.0.1:{server.port}')
        self.assertEqual(server.request_headers.get('sec-websocket-version'), '13')

    def test_client_length_encoding(self):
        sizes = [5, 125, 126, 1000, 65535, 65536, 70000]
        received = []

        def handler(sc):
            for _ in sizes:
                _, opcode, payload = sc.read_frame()
                self.assertEqual(opcode, OP_TEXT)
                received.append(len(payload))
            sc.send(OP_TEXT, b'ok')

        _, transport = self.open(handler)
        for size in sizes:
            transport.send('a' * size)
        self.assertEqual(transport.recv(), 'ok')
        self.assertEqual(received, sizes)

    def test_server_frame_length_decoding(self):
        payloads = [b'x' * 5, b'y' * 200, b'z' * 70000]

        def handler(sc):
            for p in payloads:
                sc.send(OP_TEXT, p)

        _, transport = self.open(handler)
        self.assertEqual([len(transport.recv()) for _ in payloads], [5, 200, 70000])

    def test_fragmented_message_and_ping_pong(self):
        def handler(sc):
            sc.send(OP_TEXT, b'hello ', fin=False)
            # 分片中间夹控制帧：Ping 必须原样回 Pong，且不打断分片
            sc.send(OP_PING, b'ping-1')
            fin, opcode, payload = sc.read_frame()
            self.assertEqual((fin, opcode, payload), (True, OP_PONG, b'ping-1'))
            sc.send(OP_CONT, b'world', fin=True)

        _, transport = self.open(handler)
        self.assertEqual(transport.recv(), 'hello world')

    def test_binary_frame_decoded_as_text(self):
        def handler(sc):
            sc.send(OP_BINARY, '二进制当文本'.encode('utf-8'))

        _, transport = self.open(handler)
        self.assertEqual(transport.recv(), '二进制当文本')

    def test_server_close_frame_raises_closed(self):
        def handler(sc):
            sc.send(OP_CLOSE, struct.pack('!H', 1000))
            # 客户端应回一个 Close 帧
            fin, opcode, _ = sc.read_frame()
            self.assertTrue(fin)
            self.assertEqual(opcode, OP_CLOSE)

        server, transport = self.open(handler)
        with self.assertRaises(CDPClosed):
            transport.recv()
        server.wait()
        self.assertIsNone(server.error)

    def test_handshake_accept_mismatch(self):
        server = MiniWSServer(lambda sc: None, accept_override='bad-accept')
        self.addCleanup(server.close)
        with self.assertRaises(CDPError) as ctx:
            _WebSocketTransport(server.url, connect_timeout=3.0)
        self.assertIn('Sec-WebSocket-Accept', str(ctx.exception))

    def test_handshake_non_101(self):
        server = MiniWSServer(lambda sc: None, status_override='403 Forbidden')
        self.addCleanup(server.close)
        with self.assertRaises(CDPError) as ctx:
            _WebSocketTransport(server.url, connect_timeout=3.0)
        self.assertIn('403', str(ctx.exception))

    def test_connect_refused(self):
        probe = socket.socket()
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
        probe.close()
        with self.assertRaises(CDPError):
            _WebSocketTransport(f'ws://127.0.0.1:{port}/devtools/browser/x', connect_timeout=1.0)

    def test_reject_non_ws_scheme(self):
        with self.assertRaises(CDPError):
            _WebSocketTransport('wss://127.0.0.1:1/x')

    def test_proxy_env_does_not_affect_local_connect(self):
        def handler(sc):
            sc.send(OP_TEXT, b'pong')

        with mock.patch.dict(os.environ, {
            'HTTP_PROXY': 'http://127.0.0.1:1',
            'http_proxy': 'http://127.0.0.1:1',
            'HTTPS_PROXY': 'http://127.0.0.1:1',
            'ALL_PROXY': 'http://127.0.0.1:1',
            'NO_PROXY': '',
            'no_proxy': '',
        }):
            _, transport = self.open(handler)
            self.assertEqual(transport.recv(), 'pong')

    def test_send_after_close_raises(self):
        def handler(sc):
            time.sleep(0.05)

        server, transport = self.open(handler)
        transport.close()
        with self.assertRaises(CDPClosed):
            transport.send('x')
        with self.assertRaises(CDPClosed):
            transport.recv()
        server.wait()


class TestConnectionWithStdlibTransport(unittest.TestCase):
    def test_call_and_event_over_real_socket(self):
        def handler(sc):
            fin, opcode, payload = sc.read_frame()
            self.assertEqual(opcode, OP_TEXT)
            msg = json.loads(payload.decode('utf-8'))
            self.assertEqual(msg['method'], 'Runtime.evaluate')
            self.assertEqual(msg['sessionId'], 'S-1')
            sc.send(OP_TEXT, json.dumps({
                'id': msg['id'],
                'result': {'result': {'value': 42}},
            }).encode('utf-8'))
            sc.send(OP_TEXT, json.dumps({
                'method': 'Network.requestWillBeSent',
                'sessionId': 'S-1',
                'params': {'requestId': 'r1'},
            }).encode('utf-8'))
            # 等客户端关闭（Close 帧）
            try:
                sc.read_frame()
            except Exception:
                pass

        server = MiniWSServer(handler)
        self.addCleanup(server.close)
        conn = CDPConnection(server.url, on_warning=lambda m: None)
        conn.start()
        self.addCleanup(conn.close)
        result = conn.call('S-1', 'Runtime.evaluate', {'expression': '1+1'}, timeout=3.0)
        self.assertEqual(result, {'result': {'value': 42}})
        event = conn.get_event(timeout=3.0)
        self.assertIsNotNone(event)
        session_id, method, params = event
        self.assertEqual((session_id, method), ('S-1', 'Network.requestWillBeSent'))
        self.assertEqual(params, {'requestId': 'r1'})
        conn.close()
        server.wait()
        self.assertIsNone(server.error)

    def test_connection_marks_closed_when_server_drops(self):
        def handler(sc):
            time.sleep(0.1)
            sc.send(OP_CLOSE, struct.pack('!H', 1000))

        server = MiniWSServer(handler)
        self.addCleanup(server.close)
        conn = CDPConnection(server.url, on_warning=lambda m: None)
        conn.start()
        self.addCleanup(conn.close)
        self.assertTrue(conn.closed_event.wait(3.0))
        self.assertTrue(conn.closed)
        with self.assertRaises(CDPClosed):
            conn.call(None, 'Browser.getVersion', {}, timeout=1.0)
        server.wait()


if __name__ == '__main__':
    unittest.main()
