"""断言与变量提取（对应 frontend/js/assert.js 的执行部分）。"""
from __future__ import annotations

import json
import re

from .jsutil import UNDEFINED, is_undefined, js_get, js_json_dumps, js_number, js_str

# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------


def get_by_path(source, path):
    """按路径取值，支持 data.token、items[0].id、$.data.token 几种写法。"""
    if path is None or path is UNDEFINED or path == '':
        return UNDEFINED

    text = js_str(path)
    text = re.sub(r'^\$\.?', '', text)
    text = re.sub(r'\[(\d+)\]', r'.\1', text)
    keys = [part.strip() for part in text.split('.') if part.strip() != '']

    current = source
    for key in keys:
        if current is None or current is UNDEFINED:
            return UNDEFINED
        current = js_get(current, key)
    return current


def parse_body(response):
    if not response:
        return UNDEFINED
    body = response.get('body')
    if body is None:
        body = ''
    if not isinstance(body, str):
        body = js_str(body)
    try:
        return json.loads(body)
    except (ValueError, TypeError):
        return UNDEFINED


def type_name(value) -> str:
    if value is UNDEFINED:
        return 'undefined'
    if value is None:
        return 'null'
    if isinstance(value, bool):
        return 'boolean'
    if isinstance(value, list):
        return 'array'
    if isinstance(value, (int, float)):
        return 'integer' if float(value).is_integer() else 'number'
    if isinstance(value, str):
        return 'string'
    return 'object'


_TYPE_ALIASES = {
    'str': 'string', 'string': 'string',
    'num': 'number', 'number': 'number', 'int': 'integer', 'integer': 'integer',
    'bool': 'boolean', 'boolean': 'boolean',
    'obj': 'object', 'object': 'object',
    'arr': 'array', 'array': 'array',
    'null': 'null',
}


def matches_type(value, expect) -> dict:
    shown = js_str(expect)
    key = ('' if expect is None or expect is UNDEFINED else shown).strip().lower()
    want = _TYPE_ALIASES.get(key)
    if not want:
        return {
            'ok': False,
            'reason': f'认不出类型「{shown}」。可写：string / number / integer / boolean / object / array / null',
        }
    actual = type_name(value)
    if want == 'number':
        return {'ok': actual in ('number', 'integer')}
    return {'ok': actual == want}


def _length_of(value):
    if value is None or value is UNDEFINED:
        return None
    if isinstance(value, (str, list)):
        return len(value)
    if isinstance(value, dict):
        return len(value)
    return None


def _compare_length(actual, expect) -> dict:
    length = _length_of(actual)
    if length is None:
        return {'ok': False, 'reason': f'这个值没有长度（实际是 {type_name(actual)}）'}
    raw = '' if expect is None or expect is UNDEFINED else js_str(expect)
    m = re.match(r'^(>=|<=|>|<|=)?\s*(\d+)$', raw.strip())
    if not m:
        return {'ok': False, 'reason': '长度要写数字，或者 >0 / >=2 这样的比较'}
    want = int(m.group(2))
    op = m.group(1) or '='
    if op == '=':
        passed = length == want
    elif op == '>':
        passed = length > want
    elif op == '<':
        passed = length < want
    elif op == '>=':
        passed = length >= want
    else:
        passed = length <= want
    return {'ok': bool(passed), 'reason': '' if passed else f'实际长度 {length}'}


def parse_regex(text):
    raw = ('' if text is None or text is UNDEFINED else js_str(text)).strip()
    m = re.match(r'^/([\s\S]*)/([a-z]*)$', raw)
    if m:
        pattern, flags_text = m.group(1), m.group(2)
    else:
        pattern, flags_text = raw, ''
    flags = 0
    for ch in flags_text:
        if ch == 'i':
            flags |= re.IGNORECASE
        elif ch == 'm':
            flags |= re.MULTILINE
        elif ch == 's':
            flags |= re.DOTALL
        elif ch in ('g', 'u', 'y'):
            continue
        else:
            raise ValueError(f'Invalid flags supplied to RegExp constructor \'{flags_text}\'')
    return re.compile(pattern, flags)


_SCHEMA_DEPTH_LIMIT = 12


def _js_strict_equal(a, b) -> bool:
    if a is UNDEFINED or b is UNDEFINED:
        return a is b
    if a is None or b is None:
        return a is b
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    return a is b


def _validate_schema(schema, value, path: str, depth: int) -> dict:
    if depth > _SCHEMA_DEPTH_LIMIT:
        return {'ok': True}
    if not isinstance(schema, dict):
        return {'ok': False, 'reason': 'schema 要写成 JSON 对象'}

    if 'type' in schema and not matches_type(value, schema['type'])['ok']:
        return {
            'ok': False,
            'reason': f'{path} 的类型不是 {js_str(schema["type"])}（实际 {type_name(value)}）',
        }

    enum = schema.get('enum')
    if isinstance(enum, list) and not any(_js_strict_equal(v, value) for v in enum):
        return {'ok': False, 'reason': f'{path} 不在 enum 列举的值里'}

    if isinstance(value, (int, float)) and not isinstance(value, bool):
        minimum = schema.get('minimum')
        maximum = schema.get('maximum')
        if isinstance(minimum, (int, float)) and not isinstance(minimum, bool) and value < minimum:
            return {'ok': False, 'reason': f'{path} 小于 {js_str(minimum)}'}
        if isinstance(maximum, (int, float)) and not isinstance(maximum, bool) and value > maximum:
            return {'ok': False, 'reason': f'{path} 大于 {js_str(maximum)}'}

    if isinstance(value, str):
        min_len = schema.get('minLength')
        max_len = schema.get('maxLength')
        if isinstance(min_len, (int, float)) and not isinstance(min_len, bool) and len(value) < min_len:
            return {'ok': False, 'reason': f'{path} 比 {js_str(min_len)} 个字短'}
        if isinstance(max_len, (int, float)) and not isinstance(max_len, bool) and len(value) > max_len:
            return {'ok': False, 'reason': f'{path} 比 {js_str(max_len)} 个字长'}
        pattern = schema.get('pattern')
        if isinstance(pattern, str):
            try:
                compiled = re.compile(pattern)
            except re.error as e:
                return {'ok': False, 'reason': 'schema 里的 pattern 正则写错了：' + (e.msg or str(e))}
            if not compiled.search(value):
                return {'ok': False, 'reason': f'{path} 不匹配 pattern'}

    required = schema.get('required')
    if isinstance(required, list) and value and isinstance(value, (dict, list)):
        for key in required:
            if isinstance(value, dict):
                if key not in value:
                    return {'ok': False, 'reason': f'{path} 缺字段 {key}'}
            elif isinstance(key, str) and key.isdigit():
                if int(key) >= len(value):
                    return {'ok': False, 'reason': f'{path} 缺字段 {key}'}

    properties = schema.get('properties')
    if isinstance(properties, dict) and isinstance(value, dict):
        for key, sub in properties.items():
            if key not in value:
                continue
            result = _validate_schema(sub, value[key], f'{path}.{key}', depth + 1)
            if not result.get('ok'):
                return result

    items = schema.get('items')
    if items and isinstance(value, list):
        for i, item in enumerate(value):
            sub = items[i] if isinstance(items, list) and i < len(items) else items
            if isinstance(items, list) and i >= len(items):
                sub = None
            if not sub:
                continue
            result = _validate_schema(sub, item, f'{path}[{i}]', depth + 1)
            if not result.get('ok'):
                return result

    return {'ok': True}


def _run_schema(actual, expect) -> dict:
    raw = '' if expect is None or expect is UNDEFINED else js_str(expect)
    text = raw.strip()
    if not text:
        return {'ok': False, 'reason': 'schema 是空的'}
    if actual is UNDEFINED:
        return {'ok': False, 'reason': '这个路径取不到值，没法校验'}
    try:
        schema = json.loads(text)
    except ValueError as e:
        return {'ok': False, 'reason': 'schema 不是合法 JSON：' + str(e)}
    return _validate_schema(schema, actual, '$', 0)


OP_LABELS = {
    'eq': '等于',
    'neq': '不等于',
    'contains': '包含',
    'exists': '存在',
    'lt': '小于',
    'gt': '大于',
    'matches': '正则匹配',
    'type': '类型是',
    'length': '长度',
    'schema': '符合 schema',
}

_TARGET_LABELS = {
    'status': '状态码',
    'time': '响应耗时',
    'size': '响应大小',
    'header': '响应头',
    'json': 'JSON',
}


def _describe_target(assertion) -> str:
    target = assertion.get('target') or 'status'
    if target == 'json':
        return f"JSON {assertion.get('path') or '(未填路径)'}"
    if target == 'header':
        return f"响应头 {assertion.get('path') or '(未填头名)'}"
    return _TARGET_LABELS.get(target, str(target))


def header_value(response, name):
    key = str(name or '').strip().lower()
    if not key:
        return UNDEFINED
    for h in (response or {}).get('headers') or []:
        if isinstance(h, dict) and str(h.get('key') or '').lower() == key:
            value = h.get('value')
            return UNDEFINED if value is None else value
    return UNDEFINED


def _actual_of(target: str, path, response):
    if target == 'status':
        return response.get('status', UNDEFINED)
    if target == 'time':
        return response.get('time', UNDEFINED)
    if target == 'size':
        return response.get('size', UNDEFINED)
    if target == 'header':
        return header_value(response, path)
    return get_by_path(parse_body(response), path)


def _apply_op(op: str, actual, expect) -> dict:
    if op == 'matches':
        try:
            value = '' if actual is None or actual is UNDEFINED else js_str(actual)
            return {'ok': bool(parse_regex(expect).search(value))}
        except (re.error, ValueError) as e:
            msg = getattr(e, 'msg', None) or str(e)
            return {'ok': False, 'reason': '正则写错了：' + msg}
    if op == 'type':
        return matches_type(actual, expect)
    if op == 'length':
        return _compare_length(actual, expect)
    if op == 'schema':
        return _run_schema(actual, expect)

    if op == 'eq':
        return {'ok': js_str(actual) == js_str(expect)}
    if op == 'neq':
        return {'ok': js_str(actual) != js_str(expect)}
    if op == 'contains':
        left = '' if actual is None or actual is UNDEFINED else js_str(actual)
        return {'ok': js_str(expect) in left}
    if op == 'exists':
        return {'ok': actual is not UNDEFINED and actual is not None}
    if op == 'lt':
        return {'ok': js_number(actual) < js_number(expect)}
    if op == 'gt':
        return {'ok': js_number(actual) > js_number(expect)}
    return {'ok': False, 'reason': '未知操作符'}


def _nullable_text(value) -> str:
    return '' if value is None or value is UNDEFINED else js_str(value)


def run_assertions(assertions, response) -> list:
    out = []
    for index, a in enumerate(assertions or []):
        if not isinstance(a, dict):
            a = {}
        target = a.get('target') or 'status'
        op = a.get('op') or 'eq'
        shown = _nullable_text(a.get('expect'))
        suffix = '' if op == 'exists' else f" {shown[:60] + '…' if len(shown) > 60 else shown}"
        label = f"{_describe_target({**a, 'target': target})} {OP_LABELS.get(op, op)}{suffix}"

        if not response:
            out.append({'index': index, 'label': label, 'ok': False, 'actual': None, 'reason': '没有响应'})
            continue

        actual = _actual_of(target, a.get('path'), response)
        result = _apply_op(op, actual, a.get('expect'))
        entry = {
            'index': index,
            'label': label,
            'ok': bool(result.get('ok')),
            'actual': actual,
            'expect': a.get('expect', UNDEFINED),
        }
        if result.get('reason') is not None:
            entry['reason'] = result.get('reason')
        out.append(entry)
    return out


# ---------------------------------------------------------------------------
# 提取
# ---------------------------------------------------------------------------


def _read_from(source: str, path, response) -> dict:
    if source == 'status':
        return {'value': response.get('status')}

    if source == 'header':
        name = str(path or '').strip()
        if not name:
            return {'reason': '没填响应头名'}
        value = header_value(response, name)
        if value is UNDEFINED:
            return {'reason': f'响应里没有 {name} 这个头'}
        return {'value': value}

    if source == 'text':
        pattern = _nullable_text(path).strip()
        if not pattern:
            return {'reason': '没填正则'}
        try:
            compiled = parse_regex(pattern)
            body = _nullable_text(response.get('body'))
            m = compiled.search(body)
        except (re.error, ValueError) as e:
            msg = getattr(e, 'msg', None) or str(e)
            return {'reason': '正则写错了：' + msg}
        if not m:
            return {'reason': '正文里没匹配到'}
        if compiled.groups > 0:
            return {'value': m.group(1) if m.group(1) is not None else UNDEFINED}
        return {'value': m.group(0)}

    value = get_by_path(parse_body(response), path)
    if value is UNDEFINED or value is None:
        return {'reason': '路径取不到值'}
    return {'value': value}


def run_extracts(extracts, response) -> list:
    out = []
    for x in extracts or []:
        if not isinstance(x, dict):
            x = {}
        source = x.get('from') or 'body'
        key = x.get('to', UNDEFINED)
        base = {'path': x.get('path', UNDEFINED), 'key': key, 'from': source}

        if not response:
            out.append({**base, 'ok': False, 'value': UNDEFINED, 'reason': '没有响应'})
            continue
        if not str(key or '').strip():
            out.append({**base, 'ok': False, 'value': UNDEFINED, 'reason': '没填变量名'})
            continue

        read = _read_from(source, x.get('path'), response)
        reason = read.get('reason')
        value = read.get('value', UNDEFINED)
        ok = (not reason) and value is not UNDEFINED and value is not None
        out.append({
            **base,
            'ok': bool(ok),
            'value': value,
            'reason': reason or '',
        })
    return out


def format_value(value) -> str:
    if value is UNDEFINED:
        return 'undefined'
    if value is None:
        return 'null'
    if isinstance(value, (dict, list)):
        try:
            return js_json_dumps(value)
        except (TypeError, ValueError):
            return js_str(value)
    return js_str(value)


def extract_results_for_view(items) -> list:
    return [
        {
            'key': item.get('key', UNDEFINED),
            'path': item.get('path', UNDEFINED),
            'from': item.get('from') or 'body',
            'ok': item.get('ok'),
            'value': format_value(item.get('value', UNDEFINED)) if item.get('ok') else '',
            'reason': item.get('reason') or '',
        }
        for item in (items or [])
    ]
