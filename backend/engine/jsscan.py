"""JS 语法扫描（对应 frontend/js/jsscan.js）。

`{{变量}}` 在脚本里会在执行前被替换成值，插值要按 token 上下文决定转义方式；
这里是扫描器本身的 Python 版，token 序列和 JS 版一一对应。
"""
from __future__ import annotations

import re

from .vartoken import VAR_TOKEN_RE

_KEYWORDS = set(
    'var let const function return if else for while do switch case default break continue '
    'new delete typeof instanceof in of void try catch finally throw class extends super this '
    'import export from as async await yield static debugger'.split()
)
_LITERALS = {'true', 'false'}
_NULLISH = {'null', 'undefined', 'NaN', 'Infinity'}
_BUILTINS = {
    'env', 'pm', 'response', 'request', 'console', 'CryptoJS',
    'JSON', 'Math', 'Date', 'String', 'Number', 'Boolean', 'Array', 'Object',
    'RegExp', 'Promise', 'Error', 'parseInt', 'parseFloat', 'isNaN',
    'encodeURIComponent', 'decodeURIComponent', 'setTimeout',
}
_REGEX_AFTER = {
    'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
    'case', 'do', 'else', 'yield', 'await', 'throw',
}

_IDENT_START = re.compile(r'[A-Za-z_$]')
_IDENT_PART = re.compile(r'[A-Za-z0-9_$]')
_DIGIT = re.compile(r'[0-9]')
_NUMBER = re.compile(
    r'(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)'
)
_WS = re.compile(r'\s')
_FLAGS = re.compile(r'[a-z]', re.IGNORECASE)


def scan_js(src) -> list:
    """把一段 JS 扫成一串 {text, cls, expr?}。text 依次拼接与输入一字不差。"""
    text = str(src or '')
    out = []
    plain = []
    i = 0
    last_sig = ''
    regex_allowed = True

    def flush():
        nonlocal plain
        if plain:
            out.append({'text': ''.join(plain), 'cls': ''})
            plain = []

    def push(cls, value):
        flush()
        out.append({'text': value, 'cls': cls})

    def push_var(token, expr):
        flush()
        out.append({'text': token, 'cls': 'var', 'expr': expr})

    def push_literal(literal):
        cursor = 0
        for m in VAR_TOKEN_RE.finditer(literal):
            if m.start() > cursor:
                push('string', literal[cursor:m.start()])
            push_var(m.group(0), m.group(1))
            cursor = m.end()
        if cursor < len(literal):
            push('string', literal[cursor:])

    n = len(text)
    while i < n:
        c = text[i]
        nxt = text[i + 1] if i + 1 < n else ''

        # 行注释
        if c == '/' and nxt == '/':
            j = i + 2
            while j < n and text[j] != '\n':
                j += 1
            push('comment', text[i:j])
            i = j
            last_sig = ''
            regex_allowed = True
            continue

        # 块注释
        if c == '/' and nxt == '*':
            end = text.find('*/', i + 2)
            j = n if end < 0 else end + 2
            push('comment', text[i:j])
            i = j
            continue

        # 字符串
        if c == '"' or c == "'":
            j = i + 1
            while j < n:
                ch = text[j]
                if ch == '\\':
                    j += 2
                    continue
                if ch == c:
                    j += 1
                    break
                if ch == '\n':
                    break
                j += 1
            push_literal(text[i:j])
            i = j
            last_sig = c
            regex_allowed = False
            continue

        # 模板字符串
        if c == '`':
            j = i + 1
            while j < n:
                if text[j] == '\\':
                    j += 2
                    continue
                if text[j] == '`':
                    j += 1
                    break
                j += 1
            push_literal(text[i:j])
            i = j
            last_sig = '`'
            regex_allowed = False
            continue

        # 独立的 {{变量}}
        if c == '{' and nxt == '{':
            m = VAR_TOKEN_RE.match(text, i)
            if m:
                push_var(m.group(0), m.group(1))
                i = m.end()
                last_sig = 'a'
                regex_allowed = False
                continue

        # 数字
        if _DIGIT.match(c) or (c == '.' and nxt and _DIGIT.match(nxt)):
            m = _NUMBER.match(text, i)
            if m:
                push('number', m.group(0))
                i = m.end()
                last_sig = '0'
                regex_allowed = False
                continue

        # 标识符 / 关键字 / 内建
        if _IDENT_START.match(c):
            j = i + 1
            while j < n and _IDENT_PART.match(text[j]):
                j += 1
            word = text[i:j]
            member = last_sig == '.'

            cls = ''
            if not member:
                if word in _KEYWORDS:
                    cls = 'keyword'
                elif word in _LITERALS:
                    cls = 'literal'
                elif word in _NULLISH:
                    cls = 'null'
                elif word in _BUILTINS:
                    cls = 'builtin'

            if cls:
                push(cls, word)
            else:
                plain.append(word)

            i = j
            last_sig = 'a'
            regex_allowed = cls == 'keyword' and word in _REGEX_AFTER
            continue

        # 正则字面量
        if c == '/' and regex_allowed:
            j = i + 1
            in_class = False
            closed = False
            while j < n:
                ch = text[j]
                if ch == '\\':
                    j += 2
                    continue
                if ch == '\n':
                    break
                if ch == '[':
                    in_class = True
                    j += 1
                    continue
                if ch == ']':
                    in_class = False
                    j += 1
                    continue
                if ch == '/' and not in_class:
                    j += 1
                    closed = True
                    break
                j += 1
            if closed:
                while j < n and _FLAGS.match(text[j]):
                    j += 1
                push('regex', text[i:j])
                i = j
                last_sig = '/'
                regex_allowed = False
                continue

        # 其余字符
        plain.append(c)
        i += 1

        if _WS.match(c):
            continue

        if c == ')' or c == ']':
            last_sig = c
            regex_allowed = False
        elif c == '}':
            last_sig = c
            regex_allowed = True
        elif c == '.':
            last_sig = c
        else:
            last_sig = c
            regex_allowed = True

    flush()
    return out


def escape_js_string_body(value, quote: str) -> str:
    """把变量值当成字符串内容放进 JS 字面量（对应 api.js 的 escapeJsStringBody）。"""
    out = str(value)
    out = out.replace('\\', '\\\\').replace('\r', '\\r').replace('\n', '\\n').replace('\t', '\\t')
    if quote == '"':
        out = out.replace('"', '\\"')
    elif quote == "'":
        out = out.replace("'", "\\'")
    else:
        out = out.replace('`', '\\`').replace('${', '\\${')
    return out
