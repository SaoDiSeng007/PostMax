"""{{变量}} 的唯一语法定义（对应 frontend/js/vartoken.js）。"""
from __future__ import annotations

import re

# 名字允许的字符：任意语言的字母数字（Python 的 \w 默认 Unicode）、下划线、点、$、加号、减号
NAME = r"[\w.$\-+]"

# 明文：单引号包起来，里面可以用 \' 和 \\ 转义
LITERAL = r"'(?:[^'\\]|\\.)*'"

# 引用型源：单引号里包一个完整的 {{变量名}}，如 '{{account}}'
REF = r"'\{\{\s*" + NAME + r"+\s*\}\}'"

# 源：变量名 / 引用型源 / 明文
SOURCE = r"(?:" + NAME + r"+|" + REF + r"|" + LITERAL + r")"

# 过滤器：sha256 或 sha('sha256')
FILTER = r"[A-Za-z][A-Za-z0-9_]*(?:\(\s*'[^']*'\s*\))?"

EXPR = SOURCE + r"(?:\s*\|\s*" + FILTER + r")?"

VAR_TOKEN_SRC = r"\{\{\s*(" + EXPR + r")\s*\}\}"

VAR_TOKEN_RE = re.compile(VAR_TOKEN_SRC)
VAR_UNRESOLVED_RE = re.compile(r"\{\{\s*" + EXPR + r"\s*\}\}")
VAR_NAME_ONLY = re.compile(r"^" + NAME + r"*$")
VAR_EXPR_ONLY = re.compile(r"^" + EXPR + r"$")

_EXPR_PARSE = re.compile(r"^(" + SOURCE + r")(?:\s*\|\s*(" + FILTER + r"))?$")
_REF_PARSE = re.compile(r"^'\{\{\s*(" + NAME + r"+)\s*\}\}'$")
_FILTER_CALL = re.compile(r"^[A-Za-z][A-Za-z0-9_]*\(\s*'([^']*)'\s*\)$")


def _normalize_filter(text: str) -> str:
    if not text:
        return ''
    m = _FILTER_CALL.match(text)
    return m.group(1) if m else text


def parse_var_expr(expr):
    """拆一个 {{}} 里的表达式。

    @returns dict|None: {name: str|None, literal: str|None, filter: str}
    """
    m = _EXPR_PARSE.match(str(expr if expr is not None else '').strip())
    if not m:
        return None
    raw = m.group(1)
    filt = _normalize_filter(m.group(2))

    ref = _REF_PARSE.match(raw)
    if ref:
        return {'name': ref.group(1), 'literal': None, 'filter': filt}

    is_literal = raw.startswith("'")
    literal = None
    if is_literal:
        literal = re.sub(r"\\(['\\])", r'\1', raw[1:-1])
    return {'name': None if is_literal else raw, 'literal': literal, 'filter': filt}


def var_name_of(expr):
    parsed = parse_var_expr(expr)
    if not parsed or parsed['literal'] is not None:
        return None
    return parsed['name']


def collect_var_names(text) -> list:
    names = []
    seen = set()
    for m in VAR_TOKEN_RE.finditer(str(text if text is not None else '')):
        name = var_name_of(m.group(1))
        if name and name not in seen:
            seen.add(name)
            names.append(name)
    return names


def split_unresolved(text):
    source = str(text if text is not None else '')
    parts = []
    last = 0
    for m in VAR_UNRESOLVED_RE.finditer(source):
        if m.start() > last:
            parts.append({'text': source[last:m.start()], 'miss': False})
        parts.append({'text': m.group(0), 'miss': True})
        last = m.end()
    if last < len(source):
        parts.append({'text': source[last:], 'miss': False})
    return parts
