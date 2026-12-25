"""JavaScript 语义辅助：Python 和 JS 在「字符串化 / JSON 化 / undefined」上
有很多不一致，而规则移植要对齐的是 JS 的行为，所以集中在这里处理。"""
from __future__ import annotations

import json
import math


class _Undefined:
    """JS 的 undefined。和 None（null）必须区分开。"""

    __slots__ = ()

    def __bool__(self):
        return False

    def __repr__(self):
        return 'undefined'


UNDEFINED = _Undefined()


def is_undefined(value) -> bool:
    return value is UNDEFINED


def js_str(value) -> str:
    """JS 的 String(value)。"""
    if value is UNDEFINED:
        return 'undefined'
    if value is None:
        return 'null'
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, str):
        return value
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if math.isnan(value):
            return 'NaN'
        if math.isinf(value):
            return 'Infinity' if value > 0 else '-Infinity'
        if value == 0:
            return '0'
        if value.is_integer():
            return str(int(value))
        text = repr(value)
        if 'e' in text:
            mantissa, exp = text.split('e')
            sign = '-' if exp.startswith('-') else '+'
            digits = exp.lstrip('+-').lstrip('0') or '0'
            text = f'{mantissa}e{sign}{digits}'
        return text
    if isinstance(value, list):
        return ','.join('' if v is None or v is UNDEFINED else js_str(v) for v in value)
    if isinstance(value, dict):
        return '[object Object]'
    return str(value)


def js_number(value) -> float:
    """JS 的 Number(value)（够用版）。"""
    if value is UNDEFINED:
        return math.nan
    if value is None:
        return 0.0
    if value is True:
        return 1.0
    if value is False:
        return 0.0
    if isinstance(value, (int, float)):
        try:
            return float(value)
        except OverflowError:
            # Python 任意精度 int 超过 double 上限时，JS Number() 得到 Infinity，不能抛 OverflowError 打穿请求
            return math.inf if value > 0 else -math.inf
    if isinstance(value, str):
        text = value.strip()
        if text == '':
            return 0.0
        low = text.lower()
        if low in ('infinity', '+infinity'):
            return math.inf
        if low == '-infinity':
            return -math.inf
        try:
            if text.lower().startswith(('0x', '+0x', '-0x')):
                return float(int(text, 16))
            if text.lower().startswith(('0b', '+0b', '-0b')):
                return float(int(text, 2))
            if text.lower().startswith(('0o', '+0o', '-0o')):
                return float(int(text, 8))
            return float(text)
        except OverflowError:
            return -math.inf if text.startswith('-') else math.inf
        except ValueError:
            return math.nan
    if isinstance(value, list):
        if len(value) == 0:
            return 0.0
        if len(value) == 1:
            return js_number(js_str(value[0]))
        return math.nan
    return math.nan


def js_json_dumps(value) -> str:
    """JSON.stringify 的等价实现（紧凑、不转义非 ASCII、整数值浮点按整数输出）。"""
    if value is UNDEFINED:
        return 'null'
    if value is None:
        return 'null'
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return 'null'
        if value == 0:
            return '0'
        if value.is_integer():
            return str(int(value))
        return js_str(value)
    if isinstance(value, (list, tuple)):
        return '[' + ','.join(js_json_dumps(v) for v in value) + ']'
    if isinstance(value, dict):
        items = []
        for key, val in value.items():
            if val is UNDEFINED:
                continue
            items.append(json.dumps(str(key), ensure_ascii=False) + ':' + js_json_dumps(val))
        return '{' + ','.join(items) + '}'
    return json.dumps(str(value), ensure_ascii=False)


def json_clean(value):
    """把结构里的 UNDEFINED 按 JSON.stringify 的规则处理：对象里删键，数组里变 null。"""
    if value is UNDEFINED:
        return None
    if isinstance(value, dict):
        return {k: json_clean(v) for k, v in value.items() if v is not UNDEFINED}
    if isinstance(value, (list, tuple)):
        return [json_clean(v) for v in value]
    return value


def js_truthy(value) -> bool:
    if value is UNDEFINED or value is None or value is False:
        return False
    if value is True:
        return True
    if isinstance(value, (int, float)):
        if isinstance(value, float) and math.isnan(value):
            return False
        return value != 0
    if isinstance(value, str):
        return value != ''
    return True


def js_get(obj, key):
    """JS 的 obj[key] 读取：dict 用键查，list 用数字下标，越界/缺键返回 undefined。"""
    if obj is None or obj is UNDEFINED:
        raise TypeError('Cannot read properties of null')
    if isinstance(obj, dict):
        return obj.get(key, UNDEFINED)
    if isinstance(obj, (list, tuple)):
        if isinstance(key, int) or (isinstance(key, str) and key.lstrip('-').isdigit()):
            try:
                idx = int(key)
            except ValueError:
                return UNDEFINED
            if idx < 0 or idx >= len(obj):
                return UNDEFINED
            return obj[idx]
        return UNDEFINED
    if isinstance(obj, str):
        if isinstance(key, int) or (isinstance(key, str) and key.isdigit()):
            idx = int(key)
            return obj[idx] if 0 <= idx < len(obj) else UNDEFINED
    return UNDEFINED
