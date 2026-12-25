"""断言与提取的正则执行：在 QuickJS 沙箱里跑原生 JS RegExp。

不用 Python re 的原因：
1. 方言一致：前端 assert.js 用 JS RegExp，后端也在 JS 引擎里编译，不再出现 \\d、
   Unicode、反向引用或 flags 两边各说各话的问题。
2. 超时可控：QuickJS Context 的 set_time_limit 能强制中断灾难性回溯（ReDoS），
   而 Python re 在 C 层死循环时无法安全掐断。

一个 RegexMatcher 生命周期内复用一个 Context（每次匹配前重置时间预算），
用完即弃，不跨请求共享可变状态。
"""
from __future__ import annotations

import json
import re

import quickjs

from .jsutil import UNDEFINED, js_str

# 单条正则最长允许执行 200ms（正常文本匹配是微秒级，200ms 只杀病态回溯）
REGEX_TIMEOUT_SECONDS = 0.2

_LITERAL_RE = re.compile(r'^/([\s\S]*)/([a-z]*)$')

# 单次匹配：与 JS `re.exec(text)` 完全一致；忽略 g / y（避免 g 把结果变成所有完整匹配列表），
# 其余 flag（i / m / s / u）原样交给 RegExp 构造器校验（非法或重复 flag 由 JS 引擎抛错）。
_RUNNER_FN = r"""
(function (pattern, flags, text, mode) {
  try {
    var cleanFlags = String(flags || '').replace(/[gy]/g, '');
    var re = new RegExp(String(pattern), cleanFlags);
    if (mode === 'test') {
      return JSON.stringify({ ok: true, matched: re.test(String(text)) });
    }
    var m = re.exec(String(text));
    if (!m) return JSON.stringify({ ok: true, found: false });
    if (m.length > 1) {
      return JSON.stringify({
        ok: true,
        found: true,
        isGroup: true,
        value: m[1] === undefined ? null : m[1],
        groupMissing: m[1] === undefined,
      });
    }
    return JSON.stringify({ ok: true, found: true, isGroup: false, value: m[0], groupMissing: false });
  } catch (e) {
    return JSON.stringify({ ok: false, error: (e && e.message) ? String(e.message) : String(e) });
  }
})
"""


class RegexError(ValueError):
    """正则语法错误、非法 flag 或执行超时的统一异常。"""


def split_literal(text) -> tuple[str, str]:
    """把 `/pattern/flags` 或裸模式拆成 (pattern, flags)。"""
    raw = '' if (text is None or text is UNDEFINED) else js_str(text).strip()
    m = _LITERAL_RE.match(raw)
    if m:
        return m.group(1), m.group(2)
    return raw, ''


class RegexMatcher:
    """一个批次（一次断言 / 一次提取 / 一次 schema 校验）共用的正则执行器。"""

    def __init__(self) -> None:
        self._ctx: quickjs.Context | None = None
        self._fn = None

    def _ensure_fn(self):
        if self._fn is None:
            ctx = quickjs.Context()
            ctx.set_memory_limit(64 * 1024 * 1024)
            self._ctx = ctx
            self._fn = ctx.eval(_RUNNER_FN)
        return self._fn

    def run(self, pattern, flags: str, text, mode: str = 'test') -> dict:
        try:
            fn = self._ensure_fn()
        except Exception as e:  # pragma: no cover - 引擎初始化失败极少见
            raise RegexError(f'正则引擎初始化失败：{e}') from e
        try:
            # 每次调用前重置墙钟预算（set_time_limit 会重置内部计时起点）
            self._ctx.set_time_limit(REGEX_TIMEOUT_SECONDS)
            raw = fn(str(pattern), str(flags or ''), '' if text is None else str(text), mode)
            data = json.loads(raw)
        except BaseException as e:
            msg = str(e)
            if 'interrupted' in msg.lower():
                raise RegexError(
                    f'正则执行超过 {int(REGEX_TIMEOUT_SECONDS * 1000)} ms 已中止（请简化嵌套量词或写法）'
                ) from e
            raise RegexError(msg.strip().splitlines()[0] if msg.strip() else '正则执行失败') from e
        if not data.get('ok'):
            raise RegexError(str(data.get('error') or '正则执行失败'))
        return data

    def test_literal(self, pattern_text, text) -> bool:
        pattern, flags = split_literal(pattern_text)
        return bool(self.run(pattern, flags, text, 'test')['matched'])

    def test_pattern(self, pattern, text) -> bool:
        """schema pattern 用裸模式（与前端 new RegExp(schema.pattern) 一致）。"""
        return bool(self.run(str(pattern or ''), '', text, 'test')['matched'])

    def extract_literal(self, pattern_text, text):
        """正文提取：有捕获组取第一组（未命中返回 None 哨兵由调用方映射 UNDEFINED），无组取整段。

        返回 ('missing' | 'no_match' | 'value', value)。
        """
        pattern, flags = split_literal(pattern_text)
        data = self.run(pattern, flags, text, 'match')
        if not data.get('found'):
            return 'no_match', None
        if data.get('isGroup'):
            if data.get('groupMissing'):
                return 'missing_group', None
            return 'value', data.get('value')
        return 'value', data.get('value')
