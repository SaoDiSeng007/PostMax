"""脚本静态扫描（对应 frontend/js/varCatalog.js 的引擎子集）。"""
from __future__ import annotations

import re

from .vartoken import VAR_NAME_ONLY

_SET_CALL = re.compile(
    r'\b(?:env|variables|environment)\s*\.\s*set\s*\(\s*([\'"`])([^\'"`]+)\1\s*[,)]'
)
_SET_ANY = re.compile(r'\b(?:env|variables|environment)\s*\.\s*set\s*\(')


def _valid_name(name) -> bool:
    return bool(name) and bool(VAR_NAME_ONLY.match(str(name)))


def var_names_of_script(text) -> list:
    out = []
    seen = set()
    for m in _SET_CALL.finditer(str(text if text is not None else '')):
        name = m.group(2).strip()
        if not _valid_name(name) or name in seen:
            continue
        seen.add(name)
        out.append(name)
    return out


def has_dynamic_script_writes(text) -> bool:
    source = str(text if text is not None else '')
    calls = len(_SET_ANY.findall(source))
    return calls > len(var_names_of_script(source))


def script_text_of(request, phase: str = 'pre') -> str:
    """这一段真正会跑的脚本（公共脚本引用取草稿）。对应 planSteps.scriptTextOf。"""
    r = request or {}
    post = phase == 'post'
    key = 'postScriptId' if post else 'preScriptId'
    script_id = r.get(key)
    if script_id:
        drafts = r.get('scriptDrafts')
        if isinstance(drafts, dict) and isinstance(drafts.get(script_id), str):
            return drafts[script_id]
        return ''
    text = r.get('afterScript') if post else r.get('script')
    return str(text or '')


def step_produces(step) -> set:
    """这一步会产出哪些变量名：提取配置的 key + 脚本里 env.set('x') 写死的那些。"""
    out = set()
    request = (step or {}).get('request') or {}
    for e in request.get('extracts') or []:
        if isinstance(e, dict) and e.get('to'):
            out.add(e['to'])
    for phase in ('pre', 'post'):
        for name in var_names_of_script(script_text_of(request, phase)):
            out.add(name)
    return out
