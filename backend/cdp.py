"""CDP WebSocket 连接：命令 id 配对、超时、事件队列、sessionId 路由。

传输层用纯标准库实现的最小 WebSocket 客户端（RFC 6455）：不引入第三方依赖，
打包成单文件 exe 不用额外装包，也不会读取系统代理配置（直连 127.0.0.1）。
测试可注入假 transport（send(str) / recv() -> str / close()）。
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import queue
import socket
import struct
import sys
import threading
import time
from urllib.parse import urlsplit


class CDPError(Exception):
    def __init__(self, message, code=None, data=None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.data = data


# 单帧 / 单条分片消息的字节上限：防止异常对端声明超大长度耗尽内存（正常 CDP 消息远小于此）
MAX_FRAME_BYTES = 128 * 1024 * 1024
MAX_MESSAGE_BYTES = 256 * 1024 * 1024


class CDPTimeout(CDPError):
    pass


class CDPClosed(CDPError):
    pass


def _warn(message: str) -> None:
    try:
        print(f'[warn] {message}', file=sys.stderr)
    except Exception:
        pass


def _xor_mask(data: bytes, mask: bytes) -> bytes:
    """按 4 字节循环密钥做 XOR（RFC 6455 客户端帧必须掩码）。"""
    n = len(data)
    if not n:
        return b''
    out = bytearray(n)
    for j in range(4):
        if j >= n:
            break
        table = bytes(b ^ mask[j] for b in range(256))
        out[j::4] = data[j::4].translate(table)
    return bytes(out)


class _WebSocketTransport:
    """纯标准库的最小 WebSocket 客户端：只连本机 ws://，不读代理、不发 Origin。

    CDP 只在本机回环上通信，需要的只是握手 + 文本帧（含分片、Ping/Pong、Close）。
    """

    _GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
    _MAX_HEADER = 64 * 1024
    _OP_CONT = 0x0
    _OP_TEXT = 0x1
    _OP_BINARY = 0x2
    _OP_CLOSE = 0x8
    _OP_PING = 0x9
    _OP_PONG = 0xA

    def __init__(self, ws_url: str, connect_timeout: float = 10.0):
        parts = urlsplit(ws_url)
        if parts.scheme != 'ws':
            raise CDPError(f'不支持的 WebSocket 地址：{ws_url}')
        host = parts.hostname or '127.0.0.1'
        port = parts.port or 80
        path = parts.path or '/'
        if parts.query:
            path = f'{path}?{parts.query}'
        self._closed = False
        self._send_lock = threading.Lock()
        self._buf = bytearray()
        try:
            # 直接用 socket 连，不经过任何代理（HTTP_PROXY / 注册表代理都与它无关）
            self._sock = socket.create_connection((host, port), timeout=connect_timeout)
        except OSError as e:
            raise CDPError(f'连不上浏览器调试端口 {host}:{port}：{e}') from e
        try:
            self._sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self._handshake(host, port, path)
            # 握手完成后去掉超时：recv 要一直阻塞等事件，超时由上层控制
            self._sock.settimeout(None)
        except CDPError:
            self._close_socket()
            raise
        except Exception as e:  # noqa: BLE001
            self._close_socket()
            raise CDPError(f'WebSocket 握手失败：{e}') from e

    # ---- 握手 ----
    def _handshake(self, host: str, port: int, path: str) -> None:
        key = base64.b64encode(os.urandom(16)).decode('ascii')
        host_header = host if port == 80 else f'{host}:{port}'
        # 不带 Origin：Chrome 只接受 --remote-allow-origins 里列出的来源
        request = (
            f'GET {path} HTTP/1.1\r\n'
            f'Host: {host_header}\r\n'
            'Upgrade: websocket\r\n'
            'Connection: Upgrade\r\n'
            f'Sec-WebSocket-Key: {key}\r\n'
            'Sec-WebSocket-Version: 13\r\n'
            '\r\n'
        )
        self._sock.sendall(request.encode('ascii'))
        buf = b''
        while b'\r\n\r\n' not in buf:
            chunk = self._sock.recv(4096)
            if not chunk:
                raise CDPError('WebSocket 握手失败：连接被关闭')
            buf += chunk
            if len(buf) > self._MAX_HEADER:
                raise CDPError('WebSocket 握手失败：响应头过大')
        head, rest = buf.split(b'\r\n\r\n', 1)
        lines = head.decode('latin-1').split('\r\n')
        status = lines[0] if lines else ''
        fields = status.split(' ', 2)
        if len(fields) < 2 or fields[1] != '101':
            raise CDPError(f'WebSocket 握手失败：{status or "没有响应"}')
        headers = {}
        for line in lines[1:]:
            if ':' in line:
                name, value = line.split(':', 1)
                headers[name.strip().lower()] = value.strip()
        expect = base64.b64encode(
            hashlib.sha1((key + self._GUID).encode('ascii')).digest()
        ).decode('ascii')
        if headers.get('sec-websocket-accept', '') != expect:
            raise CDPError('WebSocket 握手失败：Sec-WebSocket-Accept 不匹配')
        self._buf = bytearray(rest)

    # ---- 对外接口 ----
    def send(self, text: str) -> None:
        if self._closed:
            raise CDPClosed('CDP 连接已关闭')
        payload = text.encode('utf-8') if isinstance(text, str) else bytes(text)
        self._send_frame(self._OP_TEXT, payload)

    def recv(self):
        if self._closed:
            raise CDPClosed('CDP 连接已关闭')
        fragments = []
        frag_bytes = 0
        message_opcode = None
        while True:
            try:
                fin, opcode, payload = self._recv_frame()
            except CDPClosed:
                raise
            except OSError as e:
                if self._closed:
                    raise CDPClosed('CDP 连接已关闭') from e
                raise CDPClosed(f'CDP 连接已断开：{e}') from e
            if opcode == self._OP_CLOSE:
                try:
                    self._send_frame(self._OP_CLOSE, payload[:2])
                except Exception:
                    pass
                self._closed = True
                raise CDPClosed('CDP 连接已关闭')
            if opcode == self._OP_PING:
                try:
                    self._send_frame(self._OP_PONG, payload)
                except Exception:
                    pass
                continue
            if opcode == self._OP_PONG:
                continue
            if opcode in (self._OP_TEXT, self._OP_BINARY):
                if fin:
                    return payload.decode('utf-8', errors='replace')
                fragments = [payload]
                frag_bytes = len(payload)
                message_opcode = opcode
                continue
            if opcode == self._OP_CONT:
                if message_opcode is None:
                    raise CDPError('收到意外的 WebSocket 续帧')
                frag_bytes += len(payload)
                if frag_bytes > MAX_MESSAGE_BYTES:
                    self._close_socket()
                    raise CDPClosed(f'WebSocket 分片消息超过上限（>{MAX_MESSAGE_BYTES} 字节）')
                fragments.append(payload)
                if fin:
                    data = b''.join(fragments)
                    fragments = []
                    message_opcode = None
                    return data.decode('utf-8', errors='replace')
                continue
            raise CDPError(f'不支持的 WebSocket 帧类型：{opcode}')

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            try:
                # 别的线程可能正卡在 sendall 里；最多等 0.2 秒，不能把关闭流程拖住
                if self._send_lock.acquire(timeout=0.2):
                    try:
                        # 1000 = 正常关闭
                        self._send_frame_locked(self._OP_CLOSE, struct.pack('!H', 1000))
                    finally:
                        self._send_lock.release()
            except Exception:
                pass
        # 对端先发 Close 时 recv() 已把 _closed 置真，这里仍要把本地 socket 关掉
        self._close_socket()

    # ---- 帧读写 ----
    def _send_frame(self, opcode: int, payload: bytes) -> None:
        with self._send_lock:
            self._send_frame_locked(opcode, payload)

    def _send_frame_locked(self, opcode: int, payload: bytes) -> None:
        length = len(payload)
        header = bytearray()
        header.append(0x80 | (opcode & 0x0F))
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header += struct.pack('!H', length)
        else:
            header.append(0x80 | 127)
            header += struct.pack('!Q', length)
        mask = os.urandom(4)
        header += mask
        if length:
            header += _xor_mask(payload, mask)
        self._sock.sendall(bytes(header))

    def _recv_frame(self):
        b1, b2 = self._recv_exact(2)
        fin = bool(b1 & 0x80)
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack('!H', self._recv_exact(2))[0]
        elif length == 127:
            length = struct.unpack('!Q', self._recv_exact(8))[0]
        if length > MAX_FRAME_BYTES:
            # 对端声明超大帧（异常 / 恶意）：直接断开，不要按声明长度去读几个 GB
            self._close_socket()
            raise CDPClosed(f'WebSocket 单帧超过上限（{length} > {MAX_FRAME_BYTES}）')
        mask = self._recv_exact(4) if masked else b''
        payload = self._recv_exact(length) if length else b''
        if masked:
            payload = _xor_mask(payload, mask)
        return fin, opcode, payload

    def _recv_exact(self, n: int) -> bytes:
        buf = self._buf
        while len(buf) < n:
            try:
                chunk = self._sock.recv(min(262144, max(4096, n - len(buf))))
            except OSError as e:
                if self._closed:
                    raise CDPClosed('CDP 连接已关闭') from e
                raise CDPClosed(f'CDP 连接已断开：{e}') from e
            if not chunk:
                if self._closed:
                    raise CDPClosed('CDP 连接已关闭')
                raise CDPClosed('CDP 连接已断开')
            buf += chunk
        out = bytes(buf[:n])
        del buf[:n]
        return out

    def _close_socket(self) -> None:
        sock = self._sock
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except Exception:
            pass
        try:
            sock.close()
        except Exception:
            pass


class CDPConnection:
    def __init__(
        self,
        ws_url: str,
        transport=None,
        event_queue_size: int = 10000,
        on_warning=None,
        on_close=None,
        transport_factory=None,
    ):
        self.ws_url = ws_url
        self._transport = transport
        self._transport_factory = transport_factory
        self.events: queue.Queue = queue.Queue(maxsize=event_queue_size)
        self.dropped_events = 0
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()
        self._pending: dict = {}
        self._next_id = 0
        self._closed = False
        self._close_notified = False
        self.closed_event = threading.Event()
        self._reader: threading.Thread | None = None
        self._started = False
        self._event_callback = None
        self._on_warning = on_warning
        self._on_close = on_close
        self.last_error = ''

    # ---- 生命周期 ----
    def start(self) -> None:
        if self._started:
            return
        if self._transport is None:
            if self._transport_factory is not None:
                self._transport = self._transport_factory(self.ws_url)
            else:
                self._transport = _WebSocketTransport(self.ws_url)
        self._started = True
        self._reader = threading.Thread(target=self._reader_loop, name='cdp-reader', daemon=True)
        self._reader.start()

    def close(self) -> None:
        already = self._closed
        self._closed = True
        self.closed_event.set()
        self._fail_all(CDPClosed('CDP 连接已关闭'))
        transport = self._transport
        if transport is not None:
            try:
                transport.close()
            except Exception:
                pass
        reader = self._reader
        if reader is not None and reader is not threading.current_thread():
            reader.join(timeout=2.0)
        if already:
            return

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def pending_count(self) -> int:
        with self._lock:
            return len(self._pending)

    def on_event(self, callback) -> None:
        self._event_callback = callback

    # ---- 事件队列 ----
    def get_event(self, timeout=None):
        """取一个 (sessionId, method, params)；超时返回 None。"""
        try:
            return self.events.get(timeout=timeout)
        except queue.Empty:
            return None

    def dispatch_forever(self, stop_event=None) -> None:
        while not self.closed and not (stop_event is not None and stop_event.is_set()):
            event = self.get_event(timeout=0.2)
            if event is None:
                continue
            callback = self._event_callback
            if callback is None:
                continue
            session_id, method, params = event
            try:
                callback(session_id, method, params)
            except Exception as e:  # noqa: BLE001 - 回调异常不能把分发线程带走
                self._warn(f'CDP 事件回调出错：{e}')

    # ---- 命令 ----
    def call(self, session_id, method, params=None, timeout: float = 5.0):
        if self._closed:
            raise CDPClosed('CDP 连接已关闭')
        message = {'id': None, 'method': method, 'params': params if isinstance(params, dict) else {}}
        entry = {'event': threading.Event(), 'result': None, 'error': None}
        with self._lock:
            self._next_id += 1
            call_id = self._next_id
            message['id'] = call_id
            self._pending[call_id] = entry
        if session_id:
            message['sessionId'] = session_id
        text = json.dumps(message, ensure_ascii=False)
        transport = self._transport
        try:
            with self._send_lock:
                if transport is None:
                    raise CDPClosed('CDP 连接尚未建立')
                transport.send(text)
        except Exception as e:  # noqa: BLE001
            with self._lock:
                self._pending.pop(call_id, None)
            if self._closed:
                raise CDPClosed('CDP 连接已关闭') from e
            raise CDPError(f'发送 CDP 命令失败：{e}') from e

        if not entry['event'].wait(timeout):
            with self._lock:
                self._pending.pop(call_id, None)
            raise CDPTimeout(f'{method} 超时（{timeout} 秒）')

        error = entry['error']
        if error is not None:
            if isinstance(error, BaseException):
                raise error
            if isinstance(error, dict):
                msg = error.get('message') or f'{method} 失败'
                raise CDPError(msg, code=error.get('code'), data=error.get('data'))
            raise CDPError(str(error))
        result = entry['result']
        return result if isinstance(result, dict) else {}

    # ---- 内部 ----
    def _warn(self, message: str) -> None:
        if self._on_warning is not None:
            try:
                self._on_warning(message)
                return
            except Exception:
                pass
        _warn(message)

    def _deliver(self, msg: dict) -> None:
        call_id = msg.get('id')
        with self._lock:
            entry = self._pending.pop(call_id, None)
        if entry is None:
            return
        if msg.get('error') is not None:
            err = msg.get('error')
            entry['error'] = err if isinstance(err, dict) else {'message': str(err)}
        else:
            result = msg.get('result')
            entry['result'] = result if isinstance(result, dict) else {}
        entry['event'].set()

    def _fail_all(self, exc: BaseException) -> None:
        with self._lock:
            entries = list(self._pending.values())
            self._pending.clear()
        for entry in entries:
            if entry['error'] is None:
                entry['error'] = exc
            entry['event'].set()

    def _mark_closed(self, reason: str) -> None:
        if self._closed:
            return
        self._closed = True
        self.last_error = reason
        self.closed_event.set()
        self._fail_all(CDPClosed(reason or 'CDP 连接已断开'))
        if not self._close_notified:
            self._close_notified = True
            callback = self._on_close
            if callback is not None:
                timer = threading.Thread(target=self._safe_callback, args=(callback, reason), daemon=True)
                timer.start()

    @staticmethod
    def _safe_callback(callback, reason) -> None:
        try:
            callback(reason)
        except Exception:
            pass

    def _reader_loop(self) -> None:
        transport = self._transport
        while not self._closed:
            try:
                raw = transport.recv()
            except Exception as e:  # noqa: BLE001
                if self._closed:
                    break
                reason = str(e) or 'CDP 连接已断开'
                self._mark_closed(reason)
                break
            if raw is None:
                time.sleep(0.01)
                continue
            if isinstance(raw, (bytes, bytearray)):
                raw = raw.decode('utf-8', errors='replace')
            if not raw:
                if self._closed:
                    break
                continue
            try:
                msg = json.loads(raw)
            except (ValueError, TypeError):
                self._warn('收到无法解析的 CDP 消息，已忽略')
                continue
            if not isinstance(msg, dict):
                continue
            if msg.get('id') is not None:
                self._deliver(msg)
            elif 'method' in msg:
                session_id = msg.get('sessionId') or ''
                method = msg.get('method') or ''
                params = msg.get('params')
                if not isinstance(params, dict):
                    params = {}
                try:
                    self.events.put_nowait((session_id, method, params))
                except queue.Full:
                    self.dropped_events += 1
                    if self.dropped_events == 1 or self.dropped_events % 100 == 0:
                        self._warn(f'CDP 事件队列已满，丢弃事件（累计 {self.dropped_events} 个）')
        if not self.closed_event.is_set():
            self.closed_event.set()
