"""CDP 网络事件解析：纯函数 + 会话内的条目状态机（不碰网络 / 线程 / 磁盘）。

- 头合并：基础头（requestWillBeSent / responseReceived）+ ExtraInfo（实际发出值）
- 类型归一化、预检识别、重定向链、失败 / 取消、流式收尾
- 请求体 / 响应体解码与 512 KB UTF-8 安全截断
- 500 条上限、64 MB body 预算淘汰、变更日志（seq / change_log）
- 需要补数据（getRequestPostData / getResponseBody）时只返回动作，由 capture.py 执行
"""
from __future__ import annotations

import base64
import binascii
import copy
import os
import time
from collections import OrderedDict, deque
from urllib.parse import urlsplit

# 上限常量：前端 captureMap.js 有同名常量，改这里要同步改那边与契约测试
MAX_CAPTURE_ITEMS = 500
MAX_BODY_BYTES = 512 * 1024
MAX_ITEMS_MEMORY_BYTES = 64 * 1024 * 1024
MAX_CHANGE_LOG = 2000
MAX_SAVED_PER_PROJECT = 100
MAX_SAVED_RESPONSE_BYTES = 128 * 1024

# 重发时一律丢弃、由发送端重新生成的浏览器自动请求头（前端 captureMap.js 同名单）
AUTO_HEADERS = (
    'host',
    'content-length',
    'connection',
    'keep-alive',
    'proxy-connection',
    'proxy-authorization',
    'transfer-encoding',
    'upgrade',
    'te',
    'trailer',
    'accept-encoding',
    'expect',
    'http2-settings',
)
AUTO_PREFIXES = ('sec-', ':')

CDP_TYPE_MAP = {
    'Fetch': 'fetch',
    'XHR': 'xhr',
    'Document': 'document',
    'Script': 'script',
    'Stylesheet': 'stylesheet',
    'Image': 'image',
    'Font': 'font',
    'Media': 'media',
    'EventSource': 'eventsource',
    'WebSocket': 'websocket',
}
INTERNAL_TYPES = (
    'fetch',
    'xhr',
    'document',
    'script',
    'stylesheet',
    'image',
    'font',
    'media',
    'eventsource',
    'websocket',
    'other',
)
STREAM_TYPES = frozenset(('websocket', 'eventsource'))


def now_ms() -> int:
    return int(time.time() * 1000)


def is_http_url(url) -> bool:
    if not isinstance(url, str):
        return False
    low = url.lower()
    return low.startswith('http://') or low.startswith('https://')


def is_auto_header(key) -> bool:
    if not isinstance(key, str):
        return False
    low = key.strip().lower()
    if not low:
        return False
    if low in AUTO_HEADERS:
        return True
    return any(low.startswith(prefix) for prefix in AUTO_PREFIXES)


# ---------------------------------------------------------------------------
# 请求头 / 响应头
# ---------------------------------------------------------------------------

def pairs_from_cdp(headers) -> list:
    """把 CDP 的 headers（对象或 [{name, value}] 数组）转成 [{key, value}]。"""
    out = []
    if isinstance(headers, dict):
        for key, value in headers.items():
            if value is None:
                text = ''
            elif isinstance(value, (list, tuple)):
                text = '\n'.join(str(v) for v in value)
            else:
                text = str(value)
            out.append({'key': str(key), 'value': text})
    elif isinstance(headers, (list, tuple)):
        for entry in headers:
            if not isinstance(entry, dict):
                continue
            key = entry.get('name', entry.get('key', ''))
            if key is None:
                continue
            value = entry.get('value', '')
            if value is None:
                text = ''
            elif isinstance(value, (list, tuple)):
                text = '\n'.join(str(v) for v in value)
            else:
                text = str(value)
            out.append({'key': str(key), 'value': text})
    return out


def collapse_pairs(pairs) -> list:
    """丢弃伪头并按同名规则合并：cookie 用 '; ' 拼、set-cookie 用换行拼、其余后者覆盖。"""
    out = []
    index = {}
    for pair in pairs or []:
        if not isinstance(pair, dict):
            continue
        key = pair.get('key', '')
        if not isinstance(key, str) or not key.strip():
            continue
        if key.lstrip().startswith(':'):
            continue
        value = pair.get('value', '')
        value = '' if value is None else str(value)
        low = key.lower()
        if low in index:
            pos = index[low]
            if low == 'cookie':
                if out[pos]['value'] and value:
                    out[pos]['value'] = out[pos]['value'] + '; ' + value
                elif value:
                    out[pos]['value'] = value
            elif low == 'set-cookie':
                if out[pos]['value'] and value:
                    out[pos]['value'] = out[pos]['value'] + '\n' + value
                elif value:
                    out[pos]['value'] = value
            else:
                out[pos]['value'] = value
                out[pos]['key'] = key
        else:
            index[low] = len(out)
            out.append({'key': key, 'value': value})
    return out


def merge_header_pairs(base_pairs, extra_pairs) -> list:
    """以 ExtraInfo 为权威清单：ExtraInfo 顺序在前，基础头里没出现过的补在尾部。"""
    extra = collapse_pairs(extra_pairs or [])
    base = collapse_pairs(base_pairs or [])
    result = [dict(p) for p in extra]
    seen = {p['key'].lower() for p in result}
    for pair in base:
        low = pair['key'].lower()
        if low in seen:
            continue
        seen.add(low)
        result.append(dict(pair))
    return result


def merge_extra_group(existing, incoming) -> list:
    """累积多次 ExtraInfo 事件：同名的键用本次事件的值替换，其余追加。"""
    result = [dict(p) for p in (existing or [])]
    index = {p['key'].lower(): i for i, p in enumerate(result)}
    for pair in collapse_pairs(incoming or []):
        low = pair['key'].lower()
        if low in index:
            result[index[low]]['value'] = pair['value']
            result[index[low]]['key'] = pair['key']
        else:
            index[low] = len(result)
            result.append(dict(pair))
    return result


def content_type_of_headers(headers) -> str:
    """取第一个 content-type 去掉参数、转小写。"""
    for pair in headers or []:
        if isinstance(pair, dict) and str(pair.get('key', '')).strip().lower() == 'content-type':
            value = str(pair.get('value', ''))
            return value.split(';', 1)[0].strip().lower()
    return ''


# ---------------------------------------------------------------------------
# 类型、URL、时间
# ---------------------------------------------------------------------------

def normalize_type(cdp_type, method='', headers=None):
    """返回 (内部 type, 是否预检)。"""
    method_up = (method or '').upper()
    preflight = cdp_type == 'Preflight'
    if not preflight and method_up == 'OPTIONS':
        for pair in headers or []:
            if isinstance(pair, dict) and str(pair.get('key', '')).strip().lower() == 'access-control-request-method':
                preflight = True
                break
    return CDP_TYPE_MAP.get(cdp_type or '', 'other'), preflight


def parse_host_path(url: str):
    try:
        parts = urlsplit(url)
    except ValueError:
        return '', ''
    host = parts.netloc or ''
    path = parts.path or ('/' if host else '')
    return host, path


def _elapsed_ms(t0, ts) -> int | None:
    if isinstance(t0, (int, float)) and isinstance(ts, (int, float)):
        return max(0, int(round((ts - t0) * 1000)))
    return None


# ---------------------------------------------------------------------------
# Body 解码、文本 / 二进制判断、截断
# ---------------------------------------------------------------------------

def is_text_mime(content_type: str):
    """True 文本 / False 二进制 / None 未知（按字节嗅探）。"""
    ct = (content_type or '').split(';', 1)[0].strip().lower()
    if not ct:
        return None
    if ct in (
        'application/json',
        'text/json',
        'application/xml',
        'text/xml',
        'application/x-www-form-urlencoded',
        'application/javascript',
        'application/x-javascript',
        'application/ecmascript',
        'application/graphql',
        'application/ld+json',
    ):
        return True
    if ct.startswith('text/'):
        return True
    if ct.endswith('+json') or ct.endswith('+xml'):
        return True
    if ct.startswith(('image/', 'audio/', 'video/', 'font/')):
        return False
    if ct in (
        'application/octet-stream',
        'application/pdf',
        'application/zip',
        'application/gzip',
        'application/x-gzip',
        'application/x-tar',
        'application/protobuf',
        'application/x-protobuf',
        'application/wasm',
        'application/java-archive',
        'application/msword',
        'application/vnd.ms-excel',
        'application/vnd.ms-powerpoint',
    ):
        return False
    if ct.startswith('application/vnd.openxmlformats'):
        return False
    return None


def looks_binary_bytes(data: bytes) -> bool:
    if not data:
        return False
    sample = data[:4096]
    if b'\x00' in sample:
        return True
    control = sum(1 for b in sample if b < 32 and b not in (9, 10, 13))
    return control > len(sample) * 0.3


def truncate_utf8(text: str, limit: int = MAX_BODY_BYTES):
    """按 UTF-8 字节截断（不切半个字符）。返回 (文本, 是否截断, 原始字节数)。"""
    raw = text.encode('utf-8')
    total = len(raw)
    if total <= limit:
        return text, False, total
    cut = raw[:limit].decode('utf-8', errors='ignore')
    return cut, True, total


def missing_request_body(reason: str = 'unavailable') -> dict:
    return {
        'text': '',
        'base64': False,
        'bytes': 0,
        'truncated': False,
        'binary': False,
        'missing': True,
        'missingReason': reason,
    }


def missing_response_body(reason: str = 'unavailable') -> dict:
    return {
        'text': '',
        'bytes': 0,
        'truncated': False,
        'binary': False,
        'missing': True,
        'missingReason': reason,
    }


def normalize_request_body_text(post_data, content_type='', limit: int = MAX_BODY_BYTES) -> dict:
    text = post_data if isinstance(post_data, str) else str(post_data)
    cut, truncated, total = truncate_utf8(text, limit)
    return {
        'text': cut,
        'base64': False,
        'bytes': total,
        'truncated': truncated,
        'binary': False,
        'missing': False,
        'missingReason': '',
    }


def normalize_request_body(post_data, base64_encoded=False, content_type='', limit: int = MAX_BODY_BYTES) -> dict:
    if post_data is None:
        return missing_request_body('unavailable')
    if not base64_encoded:
        return normalize_request_body_text(post_data, content_type, limit)
    try:
        data = base64.b64decode(post_data, validate=False)
    except (binascii.Error, ValueError):
        return missing_request_body('unavailable')
    known = is_text_mime(content_type)
    binary = (known is False) or (known is None and looks_binary_bytes(data))
    if binary:
        return {
            'text': '',
            'base64': True,
            'bytes': len(data),
            'truncated': False,
            'binary': True,
            'missing': False,
            'missingReason': '',
        }
    text = data.decode('utf-8', errors='replace')
    cut, truncated, _ = truncate_utf8(text, limit)
    return {
        'text': cut,
        'base64': True,
        'bytes': len(data),
        'truncated': truncated,
        'binary': False,
        'missing': False,
        'missingReason': '',
    }


def normalize_response_body(body_text, base64_encoded=False, mime_type='', limit: int = MAX_BODY_BYTES) -> dict:
    if body_text is None:
        return missing_response_body('unavailable')
    mime = (mime_type or '').split(';', 1)[0].strip().lower()
    if base64_encoded:
        try:
            data = base64.b64decode(body_text, validate=False)
        except (binascii.Error, ValueError):
            return missing_response_body('unavailable')
        known = is_text_mime(mime)
        binary = (known is False) or (known is None and looks_binary_bytes(data))
        if binary:
            return {
                'text': '',
                'bytes': len(data),
                'truncated': False,
                'binary': True,
                'missing': False,
                'missingReason': '',
            }
        text = data.decode('utf-8', errors='replace')
        cut, truncated, _ = truncate_utf8(text, limit)
        return {
            'text': cut,
            'bytes': len(data),
            'truncated': truncated,
            'binary': False,
            'missing': False,
            'missingReason': '',
        }
    text = body_text if isinstance(body_text, str) else str(body_text)
    raw = text.encode('utf-8')
    if is_text_mime(mime) is False:
        return {
            'text': '',
            'bytes': len(raw),
            'truncated': False,
            'binary': True,
            'missing': False,
            'missingReason': '',
        }
    cut, truncated, _ = truncate_utf8(text, limit)
    return {
        'text': cut,
        'bytes': len(raw),
        'truncated': truncated,
        'binary': False,
        'missing': False,
        'missingReason': '',
    }


def map_body_error(message, from_cache: bool = False) -> str:
    msg = str(message or '').lower()
    if 'timeout' in msg or '超时' in msg:
        return 'timeout'
    if from_cache:
        return 'cache'
    if any(key in msg for key in ('no resource', 'not found', 'no data', 'identifier', 'too big', 'too large', 'exceeds', 'max size')):
        return 'evicted'
    return 'unavailable'


# ---------------------------------------------------------------------------
# 条目状态机
# ---------------------------------------------------------------------------

def new_item_id() -> str:
    return f'cap-{int(time.time() * 1000)}-{os.urandom(2).hex()}'


def public_item(item: dict) -> dict:
    return {k: copy.deepcopy(v) for k, v in item.items() if not k.startswith('_')}


class CaptureState:
    """不持锁的纯状态：CaptureManager 在锁内调用这里的方法。"""

    def __init__(self, limit: int = MAX_BODY_BYTES):
        self.items = OrderedDict()
        self.seq = 0
        self.change_log = deque(maxlen=MAX_CHANGE_LOG)
        self.pending = {}
        self.by_request = {}
        self.sessions = {}
        self.body_bytes = 0
        self.limit = limit
        self._tab_seq = 0
        self._chain_seq = 0
        self._orphan_req_extra = {}

    # ---- 基础 ----
    def _next_id(self) -> str:
        while True:
            item_id = new_item_id()
            if item_id not in self.items:
                return item_id

    def _tab_alias(self, session_id) -> str:
        if not session_id:
            return ''
        if session_id not in self.sessions:
            self._tab_seq += 1
            self.sessions[session_id] = f'page-{self._tab_seq}'
        return self.sessions[session_id]

    def _new_chain_id(self) -> str:
        self._chain_seq += 1
        return f'rd-{self._chain_seq}'

    def _log_change(self, item_id):
        self.seq += 1
        self.change_log.append((self.seq, item_id))

    def _find_by_pending(self, session, request_id):
        item_id = self.pending.get((session, request_id))
        if not item_id:
            return None
        return self.items.get(item_id)

    def _find_by_request(self, session, request_id):
        """含已收尾条目：ExtraInfo 可能晚于 loadingFinished 到达。"""
        key = (session, request_id)
        item_id = self.by_request.get(key) or self.pending.get(key)
        if not item_id:
            return None
        return self.items.get(item_id)

    def _forget_request(self, item_id):
        for key in [k for k, v in self.by_request.items() if v == item_id]:
            self.by_request.pop(key, None)
        for key in [k for k, v in self.pending.items() if v == item_id]:
            self.pending.pop(key, None)

    def _drop_pending_for(self, item_id):
        for key in [k for k, v in self.pending.items() if v == item_id]:
            self.pending.pop(key, None)

    def _item_body_bytes(self, item: dict) -> int:
        """单条条目当前持有的正文字节数（按对象身份缓存，body 换了才重新编码）。

        body 字典里的 bytes 是原始全长（截断前的），不能拿来算内存占用，只能按
        实际持有的 text 编码。每次事件都全量 encode 所有条目太贵，这里把上一次的
        (text 对象, 长度) 记在条目的私有字段上 —— text 是不可变字符串，身份相同
        就说明内容没变，长度必然相同；换过就重算。
        """
        req = item.get('requestBody')
        resp = item.get('responseBody')
        req_text = req.get('text') if isinstance(req, dict) else ''
        resp_text = resp.get('text') if isinstance(resp, dict) else ''
        req_text = req_text if isinstance(req_text, str) else ''
        resp_text = resp_text if isinstance(resp_text, str) else ''
        cache = item.get('_bodySizes')
        if cache is not None and cache[0] is req_text and cache[1] is resp_text:
            return cache[2]
        total = (len(req_text.encode('utf-8')) if req_text else 0) + (
            len(resp_text.encode('utf-8')) if resp_text else 0
        )
        item['_bodySizes'] = (req_text, resp_text, total)
        return total

    def _recompute_body_bytes(self) -> int:
        total = 0
        for item in self.items.values():
            total += self._item_body_bytes(item)
        self.body_bytes = total
        return total

    def _evict_oldest(self):
        while self.items:
            old_id, _ = self.items.popitem(last=False)
            self._forget_request(old_id)
            self._log_change(old_id)
            self._recompute_body_bytes()
            break

    def _evict_if_needed(self):
        limit = MAX_ITEMS_MEMORY_BYTES
        if self._recompute_body_bytes() <= limit:
            return
        for item_id in list(self.items.keys()):
            if self.body_bytes <= limit:
                break
            item = self.items.get(item_id)
            if not item:
                continue
            changed = False
            req = item.get('requestBody')
            if isinstance(req, dict) and req.get('text'):
                item['requestBody'] = missing_request_body('evicted')
                changed = True
            resp = item.get('responseBody')
            if isinstance(resp, dict) and resp.get('text'):
                item['responseBody'] = missing_response_body('evicted')
                changed = True
            if changed:
                self._log_change(item_id)
                self._recompute_body_bytes()

    # ---- 事件入口 ----
    def handle_event(self, session_id, method, params, now_ms_value=None):
        now = now_ms_value if now_ms_value is not None else now_ms()
        params = params if isinstance(params, dict) else {}
        if method == 'Network.requestWillBeSent':
            return self._on_request_will_be_sent(session_id, params, now)
        if method == 'Network.requestWillBeSentExtraInfo':
            return self._on_request_extra_info(session_id, params)
        if method == 'Network.responseReceived':
            return self._on_response_received(session_id, params, now)
        if method == 'Network.responseReceivedExtraInfo':
            return self._on_response_extra_info(session_id, params)
        if method == 'Network.loadingFinished':
            return self._on_loading_finished(session_id, params, now)
        if method == 'Network.loadingFailed':
            return self._on_loading_failed(session_id, params, now)
        if method == 'Network.webSocketHandshakeResponseReceived':
            return self._on_ws_handshake(session_id, params, now)
        return []

    def _on_request_will_be_sent(self, session, p, now):
        actions = []
        request = p.get('request') if isinstance(p.get('request'), dict) else {}
        url = request.get('url') or ''
        if not is_http_url(url):
            return actions
        method = request.get('method')
        method = str(method) if method else 'GET'
        request_id = p.get('requestId')
        key = (session, request_id)

        old_id = self.pending.get(key)
        chain_info = None
        if p.get('redirectResponse') and old_id and old_id in self.items:
            chain_info = self._finalize_redirect(old_id, p.get('redirectResponse'), p, now)

        tab_alias = self._tab_alias(session)
        base_headers = collapse_pairs(pairs_from_cdp(request.get('headers')))
        extra = self._orphan_req_extra.pop(key, [])
        merged_headers = merge_header_pairs(base_headers, extra)
        cdp_type = p.get('type') or ''
        itype, preflight = normalize_type(cdp_type, method, merged_headers)
        host, path = parse_host_path(url)
        wall = p.get('wallTime')
        if isinstance(wall, (int, float)) and wall > 0:
            started_at = int(round(wall * 1000))
        else:
            started_at = now
        ts = p.get('timestamp')
        item = {
            'id': self._next_id(),
            'type': itype,
            'cdpType': cdp_type,
            'preflight': bool(preflight),
            'state': 'pending',
            'method': method,
            'url': url,
            'host': host,
            'path': path,
            'requestHeaders': merged_headers,
            'requestBody': None,
            'status': None,
            'statusText': '',
            'mimeType': '',
            'responseHeaders': [],
            'responseBody': None,
            'sizeBytes': 0,
            'timeMs': 0,
            'fromCache': False,
            'fromServiceWorker': False,
            'protocol': '',
            'remoteIP': '',
            'startedAt': started_at,
            'endedAt': 0,
            'tabId': tab_alias,
            'tabUrl': p.get('documentURL') or request.get('documentURL') or '',
            'error': '',
            'redirect': {'chainId': '', 'index': 0, 'fromId': ''},
            'savedId': '',
            '_t0': ts if isinstance(ts, (int, float)) else None,
            '_tResp': None,
            '_respWall': 0,
            '_hadResp': False,
            '_reqBase': base_headers,
            '_reqExtra': extra,
            '_respBase': [],
            '_respExtra': [],
        }
        if chain_info:
            item['redirect'] = chain_info

        post_data = request.get('postData')
        content_type = content_type_of_headers(merged_headers)
        if post_data is not None:
            item['requestBody'] = normalize_request_body_text(post_data, content_type, self.limit)
        elif request.get('hasPostData'):
            item['requestBody'] = missing_request_body('unavailable')
            actions.append({
                'action': 'getRequestPostData',
                'session': session,
                'requestId': request_id,
                'itemId': item['id'],
            })
        else:
            item['requestBody'] = None

        while len(self.items) >= MAX_CAPTURE_ITEMS:
            self._evict_oldest()
        self.items[item['id']] = item
        self.pending[key] = item['id']
        self.by_request[key] = item['id']
        self._log_change(item['id'])
        self._evict_if_needed()
        return actions

    def _finalize_redirect(self, old_id, redirect_response, p, now):
        item = self.items.get(old_id)
        if item is None or not isinstance(redirect_response, dict):
            return None
        item['status'] = redirect_response.get('status')
        item['statusText'] = redirect_response.get('statusText') or ''
        headers = collapse_pairs(pairs_from_cdp(redirect_response.get('headers')))
        item['responseHeaders'] = headers
        item['responseBody'] = missing_response_body('redirect')
        item['state'] = 'done'
        item['error'] = ''
        elapsed = _elapsed_ms(item.get('_t0'), p.get('timestamp'))
        item['timeMs'] = elapsed if elapsed is not None else 0
        started = item.get('startedAt') or now
        item['endedAt'] = started + max(int(item.get('timeMs') or 0), 0)
        chain = item.get('redirect')
        if not isinstance(chain, dict):
            chain = {'chainId': '', 'index': 0, 'fromId': ''}
            item['redirect'] = chain
        if not chain.get('chainId'):
            chain['chainId'] = self._new_chain_id()
        if not isinstance(chain.get('index'), int):
            chain['index'] = 0
        self._drop_pending_for(old_id)
        self._log_change(old_id)
        return {
            'chainId': chain['chainId'],
            'index': chain['index'] + 1,
            'fromId': old_id,
        }

    def _on_request_extra_info(self, session, p):
        request_id = p.get('requestId')
        key = (session, request_id)
        item = self._find_by_request(session, request_id)
        pairs = pairs_from_cdp(p.get('headers'))
        if item is None:
            existing = self._orphan_req_extra.get(key) or []
            self._orphan_req_extra[key] = merge_extra_group(existing, pairs)
            if len(self._orphan_req_extra) > MAX_CAPTURE_ITEMS:
                self._orphan_req_extra.pop(next(iter(self._orphan_req_extra)))
            return []
        item['_reqExtra'] = merge_extra_group(item.get('_reqExtra') or [], pairs)
        item['requestHeaders'] = merge_header_pairs(item.get('_reqBase') or [], item['_reqExtra'])
        self._log_change(item['id'])
        return []

    def _on_response_received(self, session, p, now):
        item = self._find_by_pending(session, p.get('requestId'))
        if item is None:
            return []
        resp = p.get('response') if isinstance(p.get('response'), dict) else {}
        item['status'] = resp.get('status')
        item['statusText'] = resp.get('statusText') or ''
        item['mimeType'] = resp.get('mimeType') or ''
        item['_respBase'] = collapse_pairs(pairs_from_cdp(resp.get('headers')))
        item['responseHeaders'] = merge_header_pairs(item['_respBase'], item.get('_respExtra') or [])
        item['fromCache'] = bool(
            resp.get('fromDiskCache') or resp.get('fromPrefetchCache') or resp.get('fromMemoryCache')
        )
        item['fromServiceWorker'] = bool(resp.get('fromServiceWorker'))
        item['protocol'] = resp.get('protocol') or ''
        item['remoteIP'] = resp.get('remoteIPAddress') or ''
        item['_hadResp'] = True
        ts = p.get('timestamp')
        item['_tResp'] = ts if isinstance(ts, (int, float)) else None
        item['_respWall'] = now
        if item.get('type') in STREAM_TYPES:
            self._finalize_stream(item, now)
        else:
            self._log_change(item['id'])
        return []

    def _finalize_stream(self, item, now):
        item['state'] = 'done'
        item['error'] = ''
        item['responseBody'] = missing_response_body('stream')
        elapsed = _elapsed_ms(item.get('_t0'), item.get('_tResp'))
        if elapsed is None:
            elapsed = max(0, now - int(item.get('startedAt') or now))
        item['timeMs'] = elapsed
        started = item.get('startedAt') or now
        item['endedAt'] = started + max(elapsed, 0)
        self._drop_pending_for(item['id'])
        self._log_change(item['id'])

    def _on_response_extra_info(self, session, p):
        item = self._find_by_request(session, p.get('requestId'))
        if item is None:
            return []
        item['_respExtra'] = merge_extra_group(item.get('_respExtra') or [], pairs_from_cdp(p.get('headers')))
        item['responseHeaders'] = merge_header_pairs(item.get('_respBase') or [], item['_respExtra'])
        self._log_change(item['id'])
        return []

    def _on_loading_finished(self, session, p, now):
        key = (session, p.get('requestId'))
        item_id = self.pending.get(key)
        item = self.items.get(item_id) if item_id else None
        if item is None or item.get('state') != 'pending':
            # 被 30s 超时清扫提前收尾、随后才真正完成的条目：允许补拉一次响应体
            late = self._find_by_request(session, p.get('requestId'))
            if late is None or not late.pop('_sweptIncomplete', False):
                return []
            elapsed_late = _elapsed_ms(late.get('_t0'), p.get('timestamp'))
            if elapsed_late is not None:
                late['timeMs'] = elapsed_late
                late['endedAt'] = (late.get('startedAt') or now) + max(elapsed_late, 0)
            encoded_late = p.get('encodedDataLength')
            if isinstance(encoded_late, (int, float)) and encoded_late >= 0:
                late['sizeBytes'] = int(encoded_late)
            self.pending.pop(key, None)
            self._drop_pending_for(late['id'])
            late['responseBody'] = None
            self._log_change(late['id'])
            if not late.get('_hadResp'):
                return []
            return [{
                'action': 'getResponseBody',
                'session': session,
                'requestId': p.get('requestId'),
                'itemId': late['id'],
            }]
        elapsed = _elapsed_ms(item.get('_t0'), p.get('timestamp'))
        if elapsed is None:
            elapsed = max(0, now - int(item.get('startedAt') or now))
        item['timeMs'] = elapsed
        encoded = p.get('encodedDataLength')
        if isinstance(encoded, (int, float)) and encoded >= 0:
            item['sizeBytes'] = int(encoded)
        item['state'] = 'done'
        item['endedAt'] = (item.get('startedAt') or now) + max(elapsed, 0)
        if item.get('responseBody') is None and item.get('_hadResp'):
            item['responseBody'] = missing_response_body('unavailable')
        self.pending.pop(key, None)
        self._drop_pending_for(item['id'])
        self._log_change(item['id'])
        self._evict_if_needed()
        if not item.get('_hadResp'):
            return []
        return [{
            'action': 'getResponseBody',
            'session': session,
            'requestId': p.get('requestId'),
            'itemId': item['id'],
        }]

    def _on_loading_failed(self, session, p, now):
        key = (session, p.get('requestId'))
        item_id = self.pending.get(key)
        item = self.items.get(item_id) if item_id else None
        if item is None or item.get('state') != 'pending':
            return []
        canceled = bool(p.get('canceled'))
        item['state'] = 'canceled' if canceled else 'failed'
        item['error'] = 'canceled' if canceled else (p.get('errorText') or 'failed')
        elapsed = _elapsed_ms(item.get('_t0'), p.get('timestamp'))
        if elapsed is None:
            elapsed = max(0, now - int(item.get('startedAt') or now))
        item['timeMs'] = elapsed
        item['endedAt'] = (item.get('startedAt') or now) + max(elapsed, 0)
        self.pending.pop(key, None)
        self._drop_pending_for(item['id'])
        self._log_change(item['id'])
        if item.get('_hadResp') and not canceled:
            if item.get('responseBody') is None:
                item['responseBody'] = missing_response_body('unavailable')
            return [{
                'action': 'getResponseBody',
                'session': session,
                'requestId': p.get('requestId'),
                'itemId': item['id'],
            }]
        return []

    def _on_ws_handshake(self, session, p, now):
        item = self._find_by_pending(session, p.get('requestId'))
        if item is None or item.get('state') != 'pending' or item.get('_hadResp'):
            return []
        resp = p.get('response') if isinstance(p.get('response'), dict) else {}
        item['status'] = resp.get('status') or 101
        item['statusText'] = resp.get('statusText') or 'Switching Protocols'
        item['mimeType'] = resp.get('mimeType') or ''
        item['_respBase'] = collapse_pairs(pairs_from_cdp(resp.get('headers')))
        item['responseHeaders'] = merge_header_pairs(item['_respBase'], item.get('_respExtra') or [])
        item['_hadResp'] = True
        ts = p.get('timestamp')
        item['_tResp'] = ts if isinstance(ts, (int, float)) else None
        item['_respWall'] = now
        item['type'] = 'websocket'
        self._finalize_stream(item, now)
        return []

    # ---- 补数据回调 ----
    def apply_request_post_data(self, item_id, result):
        item = self.items.get(item_id)
        if item is None:
            return
        if isinstance(result, str):
            post_data, base64_encoded = result, False
        elif isinstance(result, dict):
            post_data = result.get('postData')
            base64_encoded = bool(result.get('base64Encoded'))
        else:
            post_data, base64_encoded = None, False
        if post_data is None:
            item['requestBody'] = missing_request_body('unavailable')
        else:
            content_type = content_type_of_headers(item.get('requestHeaders') or [])
            if not content_type:
                content_type = content_type_of_headers(item.get('_reqBase') or [])
            item['requestBody'] = normalize_request_body(post_data, base64_encoded, content_type, self.limit)
        self._log_change(item['id'])
        self._evict_if_needed()

    def apply_request_post_data_error(self, item_id, reason='unavailable'):
        item = self.items.get(item_id)
        if item is None:
            return
        item['requestBody'] = missing_request_body(reason)
        self._log_change(item['id'])

    def apply_response_body(self, item_id, body_text, base64_encoded=False, mime_type=None):
        item = self.items.get(item_id)
        if item is None:
            return
        mime = item.get('mimeType') if mime_type is None else mime_type
        body = normalize_response_body(body_text, base64_encoded, mime, self.limit)
        item['responseBody'] = body
        if not item.get('sizeBytes') and body.get('bytes'):
            item['sizeBytes'] = int(body['bytes'])
        self._log_change(item['id'])
        self._evict_if_needed()

    def apply_response_body_error(self, item_id, reason='unavailable'):
        item = self.items.get(item_id)
        if item is None:
            return
        item['responseBody'] = missing_response_body(reason)
        self._log_change(item['id'])

    # ---- 收尾 / 清理 ----
    def detach_session(self, session_id, now_ms_value=None):
        now = now_ms_value if now_ms_value is not None else now_ms()
        keys = [k for k in self.pending if k[0] == session_id]
        for key in keys:
            item_id = self.pending.pop(key, None)
            item = self.items.get(item_id) if item_id else None
            if item is None or item.get('state') != 'pending':
                continue
            if item.get('_hadResp'):
                item['state'] = 'done'
                item['responseBody'] = missing_response_body('incomplete')
                elapsed = _elapsed_ms(item.get('_t0'), item.get('_tResp'))
                item['timeMs'] = elapsed if elapsed is not None else max(0, now - int(item.get('startedAt') or now))
                item['endedAt'] = (item.get('startedAt') or now) + max(int(item.get('timeMs') or 0), 0)
            else:
                item['state'] = 'done'
                item['responseBody'] = None
                item['timeMs'] = 0
                item['endedAt'] = now
            self._log_change(item['id'])
        self.sessions.pop(session_id, None)
        return len(keys)

    def sweep(self, now_ms_value=None, response_timeout_ms=30000, pending_timeout_ms=300000):
        now = now_ms_value if now_ms_value is not None else now_ms()
        finalized = 0
        for key in list(self.pending.keys()):
            item_id = self.pending.get(key)
            item = self.items.get(item_id) if item_id else None
            if item is None or item.get('state') != 'pending':
                self.pending.pop(key, None)
                continue
            if item.get('_hadResp'):
                # SSE（含 fetch/XHR 形式的 text/event-stream）是长连接流，响应头到了
                # 之后 30s 没结束很正常，不能按超时收尾。
                mime = str(item.get('mimeType') or '').lower()
                if mime.startswith('text/event-stream'):
                    continue
                resp_wall = item.get('_respWall') or 0
                if resp_wall and now - resp_wall >= response_timeout_ms:
                    item['state'] = 'done'
                    # 标记是被超时清扫的：迟到的 loadingFinished 仍可补拉 body
                    item['_sweptIncomplete'] = True
                    item['responseBody'] = missing_response_body('incomplete')
                    elapsed = _elapsed_ms(item.get('_t0'), item.get('_tResp'))
                    if elapsed is None:
                        elapsed = max(0, now - int(item.get('startedAt') or now))
                    item['timeMs'] = elapsed
                    item['endedAt'] = (item.get('startedAt') or now) + max(elapsed, 0)
                    self.pending.pop(key, None)
                    self._log_change(item['id'])
                    finalized += 1
            else:
                started = item.get('startedAt') or now
                if now - started >= pending_timeout_ms:
                    item['state'] = 'done'
                    item['responseBody'] = None
                    item['error'] = ''
                    item['status'] = None
                    item['timeMs'] = 0
                    item['endedAt'] = now
                    self.pending.pop(key, None)
                    self._log_change(item['id'])
                    finalized += 1
        return finalized

    def clear(self):
        count = len(self.items)
        self.items.clear()
        self.pending.clear()
        self.by_request.clear()
        self._orphan_req_extra.clear()
        self.seq += 1
        self.change_log.append((self.seq, None))
        self.body_bytes = 0
        return count

    # ---- 查询 / 标记 ----
    def events(self, since_seq=None):
        result = {'seq': self.seq, 'reset': False, 'items': [], 'removed': []}
        if since_seq is None or since_seq > self.seq or since_seq < self.seq - MAX_CHANGE_LOG:
            result['reset'] = True
            result['items'] = [public_item(it) for it in self.items.values()]
            return result
        changed = {}
        for seq, item_id in self.change_log:
            if seq <= since_seq:
                continue
            if item_id is None:
                result['reset'] = True
                result['items'] = [public_item(it) for it in self.items.values()]
                result['removed'] = []
                return result
            changed[item_id] = seq
        for item_id in changed:
            item = self.items.get(item_id)
            if item is not None:
                result['items'].append(public_item(item))
            else:
                result['removed'].append(item_id)
        return result

    def get(self, item_id):
        return self.items.get(item_id)

    def set_saved_id(self, item_id, saved_id) -> bool:
        item = self.items.get(item_id)
        if item is None:
            return False
        if (item.get('savedId') or '') == (saved_id or ''):
            return False
        item['savedId'] = saved_id or ''
        self._log_change(item_id)
        return True

    def clear_saved_id_for_record(self, record_id) -> int:
        changed = 0
        for item in self.items.values():
            if item.get('savedId') == record_id:
                item['savedId'] = ''
                self._log_change(item['id'])
                changed += 1
        return changed

    def clear_all_saved_ids(self) -> int:
        changed = 0
        for item in self.items.values():
            if item.get('savedId'):
                item['savedId'] = ''
                self._log_change(item['id'])
                changed += 1
        return changed
