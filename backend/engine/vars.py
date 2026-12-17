"""变量规则：内置变量、过滤器、插值、URL 组装（对应 frontend/js/api.js + varsuggest.js 的解析部分）。"""
from __future__ import annotations

import datetime
import hashlib
import json
import re
from urllib.parse import quote, parse_qsl, urlsplit

from .jsutil import UNDEFINED, js_str, js_json_dumps
from .jsscan import escape_js_string_body, scan_js
from .vartoken import EXPR, VAR_TOKEN_RE, parse_var_expr, var_name_of

# ---------------------------------------------------------------------------
# 内置变量
# ---------------------------------------------------------------------------

_DATETIME_VAR = re.compile(r'^\$datetime(?:([+-])((?:\d+[mhd])+))?$')
_ORDERID_VAR = re.compile(r'^\$orderId(?:-(.+))?$')
_UNIT_MS = {'m': 60 * 1000, 'h': 60 * 60 * 1000, 'd': 24 * 60 * 60 * 1000}
_OFFSET_PART = re.compile(r'(\d+)([mhd])')
_MIN_YEAR = 1000
_MAX_YEAR = 9999


def format_datetime(date: datetime.datetime) -> str:
    return (
        f'{date.year:04d}-{date.month:02d}-{date.day:02d} '
        f'{date.hour:02d}:{date.minute:02d}:{date.second:02d}'
    )


def format_utc_compact(date: datetime.datetime) -> str:
    u = date.astimezone(datetime.timezone.utc)
    return (
        f'{u.year:04d}{u.month:02d}{u.day:02d}'
        f'{u.hour:02d}{u.minute:02d}{u.second:02d}'
    )


def _offset_ms(sign: str, body: str) -> int:
    total = sum(int(n) * _UNIT_MS[unit] for n, unit in _OFFSET_PART.findall(str(body)))
    return -total if sign == '-' else total


def _datetime_from_offset(sign: str, body: str, now: datetime.datetime | None = None):
    base = now or datetime.datetime.now()
    try:
        date = base + datetime.timedelta(milliseconds=_offset_ms(sign, body))
    except (OverflowError, ValueError):
        return None
    if date.year < _MIN_YEAR or date.year > _MAX_YEAR:
        return None
    return date


def resolve_builtin(name, now: datetime.datetime | None = None):
    """算一个内置变量的值；不是内置变量返回 None。"""
    key = '' if name is None else str(name)
    base = now or datetime.datetime.now()
    if key == '$timestamp':
        return str(int(base.timestamp()))
    if key == '$timestampMs':
        return str(int(base.timestamp() * 1000))
    if key == '$utcdatetime':
        return format_utc_compact(base)

    m = _DATETIME_VAR.match(key)
    if m:
        date = _datetime_from_offset(m.group(1) or '+', m.group(2) or '', base)
        return format_datetime(date) if date else None

    om = _ORDERID_VAR.match(key)
    if om:
        prefix = (om.group(1) or '').strip() or '3701'
        return f'{prefix}{format_utc_compact(base)}'

    return None


def is_builtin_var(name) -> bool:
    key = '' if name is None else str(name)
    return key in ('$timestamp', '$timestampMs', '$utcdatetime') or bool(
        _DATETIME_VAR.match(key) or _ORDERID_VAR.match(key)
    )


# ---------------------------------------------------------------------------
# 过滤器
# ---------------------------------------------------------------------------


def sha256_hex(value) -> str:
    return hashlib.sha256(js_str(value).encode('utf-8')).hexdigest()


VAR_FILTERS = {
    'sha256': sha256_hex,
}


# ---------------------------------------------------------------------------
# 插值
# ---------------------------------------------------------------------------


def _text(value) -> str:
    if value is None or value is UNDEFINED:
        return ''
    return value if isinstance(value, str) else js_str(value)


def base_value(name, vars_table, source: str, offset: int, match_length: int):
    builtin = resolve_builtin(name)
    if builtin is not None:
        return builtin

    table = vars_table or {}
    if name not in table:
        return None
    value = table[name]
    if value is None or value is UNDEFINED or value == '':
        return None

    out = js_str(value)
    if out.endswith('/') and offset + match_length < len(source) and source[offset + match_length] == '/':
        out = out[:-1]
    return out


def resolve_var(expr, vars_table, source: str = '', offset: int = 0, match_length: int = 0):
    parsed = parse_var_expr(expr)
    if not parsed:
        return None

    if parsed['literal'] is not None:
        value = parsed['literal']
    else:
        value = base_value(parsed['name'], vars_table, source, offset, match_length)
        if value is None:
            return None

    filt_name = parsed['filter']
    if not filt_name:
        return value

    fn = VAR_FILTERS.get(filt_name)
    return fn(value) if fn else None


def can_resolve_var(expr, vars_table=None) -> bool:
    return resolve_var(expr, vars_table or {}, '', -1, 0) is not None


def interpolate(text, vars_table=None) -> str:
    source = _text(text)
    table = vars_table or {}

    def repl(m):
        value = resolve_var(m.group(1), table, source, m.start(), len(m.group(0)))
        return m.group(0) if value is None else value

    return VAR_TOKEN_RE.sub(repl, source)


def _is_json_literal(text: str) -> bool:
    def bad(_const):
        raise ValueError('invalid constant')

    try:
        json.loads(text, parse_constant=bad)
        return True
    except (ValueError, TypeError):
        return False


def interpolate_json(text, vars_table=None) -> str:
    source = _text(text)
    table = vars_table or {}

    def repl(m):
        value = resolve_var(m.group(1), table, source, m.start(), len(m.group(0)))
        if value is None:
            return m.group(0)
        before = source[: m.start()]
        after = source[m.end():]
        if re.search(r'"\s*$', before) and re.match(r'^\s*"', after):
            return value
        if _is_json_literal(value):
            return value
        return js_json_dumps(value)

    return VAR_TOKEN_RE.sub(repl, source)


def strip_json_comments(text) -> str:
    source = _text(text)
    out = []
    in_string = False
    escaped = False
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if in_string:
            out.append(ch)
            if escaped:
                escaped = False
            elif ch == '\\':
                escaped = True
            elif ch == '"':
                in_string = False
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == '/' and i + 1 < n and source[i + 1] == '/':
            while i < n and source[i] != '\n':
                i += 1
            if i < n:
                out.append('\n')
            i += 1
            continue
        out.append(ch)
        i += 1
    return ''.join(out)


def interpolate_script(code, vars_table=None) -> dict:
    """脚本专用的变量替换：{{变量}} → 能直接写进 JS 的字面量。"""
    source = _text(code)
    table = vars_table or {}
    tokens = scan_js(source)
    missing = []
    out = []
    offset = 0
    quote = None

    for token in tokens:
        cls = token.get('cls') or ''
        text = token.get('text') or ''
        if cls == 'string':
            if quote is None:
                first = text[0] if text else ''
                is_quote = first in ('"', "'", '`')
                if is_quote and not (len(text) > 1 and text.endswith(first)):
                    quote = first
            elif text.endswith(quote):
                quote = None

        if cls != 'var':
            out.append(text)
            offset += len(text)
            continue

        match = text
        value = resolve_var(token.get('expr'), table, source, offset, len(match))
        if value is None:
            name = var_name_of(token.get('expr')) or str(token.get('expr') or '').strip()
            if name not in missing:
                missing.append(name)
            out.append(match)
        elif quote:
            out.append(escape_js_string_body(value, quote))
        else:
            if _is_json_literal(value):
                out.append(value)
            else:
                out.append(js_json_dumps(value))
        offset += len(match)

    return {'code': ''.join(out), 'missing': missing}


# ---------------------------------------------------------------------------
# URL
# ---------------------------------------------------------------------------

_URL_TOKEN = re.compile(
    r'(?:\{\{\s*(' + EXPR + r')\s*\}\})'
    r'|\{([A-Za-z_$][A-Za-z0-9_$.-]*)\}'
)


def path_param_names(url) -> list:
    names = []
    for m in _URL_TOKEN.finditer(_text(url)):
        name = m.group(2)
        if name and name not in names:
            names.append(name)
    return names


def fill_path_params(url, rows) -> str:
    table = {}
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        key = str(row.get('key') or '').strip()
        value = row.get('value')
        table[key] = '' if value is None else js_str(value)

    def repl(m):
        if m.group(1):
            return m.group(0)
        value = table.get(m.group(2))
        if value is None or value == '':
            return m.group(0)
        return value

    return _URL_TOKEN.sub(repl, _text(url))


def final_url(request, vars_table=None) -> str:
    req = request or {}
    return interpolate(fill_path_params(req.get('url'), req.get('pathParams')), vars_table)


def request_info(request, vars_table=None) -> dict:
    req = request or {}
    url = final_url(req, vars_table)
    head, _, search = url.partition('?')

    parsed = None
    if '://' in url:
        try:
            parts = urlsplit(url)
            if parts.scheme and parts.netloc:
                parsed = parts
        except ValueError:
            parsed = None

    query = {}
    if parsed is not None:
        for key, value in parse_qsl(search, keep_blank_values=True):
            query[key] = value
    else:
        for pair in search.split('&'):
            if not pair:
                continue
            at = pair.find('=')
            if at < 0:
                query[pair] = ''
            else:
                query[pair[:at]] = pair[at + 1:]

    return {
        'method': str(req.get('method') or 'GET').upper(),
        'url': url,
        'host': f'{parsed.scheme}://{parsed.netloc}' if parsed is not None else '',
        'path': (parsed.path or '/') if parsed is not None else head,
        'query': query,
    }


# ---------------------------------------------------------------------------
# 请求组装
# ---------------------------------------------------------------------------

BODY_TYPES = [
    {'id': 'json', 'label': 'JSON', 'contentType': 'application/json'},
    {'id': 'text', 'label': 'Text', 'contentType': 'text/plain'},
    {'id': 'xml', 'label': 'XML', 'contentType': 'application/xml'},
    {'id': 'form', 'label': 'Form', 'contentType': 'application/x-www-form-urlencoded'},
]


def body_type_of(type_id) -> dict:
    for item in BODY_TYPES:
        if item['id'] == type_id:
            return item
    return BODY_TYPES[0]


def build_form_body(rows, vars_table=None) -> str:
    out = []
    for row in rows or []:
        if not isinstance(row, dict) or not row.get('enabled'):
            continue
        if not str(row.get('key') or '').strip():
            continue
        key = interpolate(row.get('key'), vars_table).strip()
        value = interpolate(row.get('value'), vars_table)
        out.append(quote(key, safe="-_.!~*'()") + '=' + quote(value, safe="-_.!~*'()"))
    return '&'.join(out)


def build_body(request, vars_table=None) -> str:
    req = request or {}
    btype = body_type_of(req.get('bodyType'))
    if btype['id'] == 'form':
        return build_form_body(req.get('bodyForm'), vars_table)
    if btype['id'] == 'json':
        return interpolate_json(strip_json_comments(req.get('body')), vars_table)
    return interpolate(req.get('body'), vars_table)


def active_headers(request, vars_table=None) -> list:
    out = []
    for h in (request or {}).get('headers') or []:
        if not isinstance(h, dict) or not h.get('enabled'):
            continue
        if not str(h.get('key') or '').strip():
            continue
        out.append({
            'key': interpolate(h.get('key'), vars_table),
            'value': interpolate(h.get('value'), vars_table),
        })
    return out


# ---------------------------------------------------------------------------
# 变量表合成（单次发送用；方案运行的多层合成在 plan_runner 里）
# ---------------------------------------------------------------------------


def env_vars_of(env) -> dict:
    """环境级手配分组（跳过旧的自动分组 g-script / g-extract）。"""
    out = {}
    if not isinstance(env, dict):
        return out
    for group in env.get('groups') or []:
        if not isinstance(group, dict):
            continue
        if group.get('id') in ('g-script', 'g-extract'):
            continue
        for v in group.get('vars') or []:
            if not isinstance(v, dict):
                continue
            key = str(v.get('key') or '').strip()
            if v.get('enabled') and key:
                out[key] = v.get('value', '')
    return out


def vars_of_state(data: dict, project_id: str, env_id: str, user_id: str) -> dict:
    """按 data.json 的结构合成「当前生效变量表」（环境 → 用户认证 → 用户运行时）。"""
    out = {}
    env = None
    for item in data.get('environments') or []:
        if isinstance(item, dict) and item.get('id') == env_id and item.get('projectId') == project_id:
            env = item
            break
    if env is None:
        return out
    out.update(env_vars_of(env))

    users = env.get('users') or []
    user = next((u for u in users if isinstance(u, dict) and u.get('id') == user_id), None)
    if user is None and users:
        user = users[0] if isinstance(users[0], dict) else None
    if user is not None:
        for v in user.get('vars') or []:
            if not isinstance(v, dict):
                continue
            key = str(v.get('key') or '').strip()
            if v.get('enabled') and key:
                out[key] = v.get('value', '')
        for group in (user.get('runtime') or {}).get('groups') or []:
            if not isinstance(group, dict):
                continue
            for v in group.get('vars') or []:
                if not isinstance(v, dict):
                    continue
                key = str(v.get('key') or '').strip()
                if v.get('enabled') and key:
                    out[key] = v.get('value', '')
    return out
