"""请求脚本解析：单次发送 / 单独运行脚本 / 方案运行共用这一处。

对应前端 store.js 的 scriptOf（界面显示仍在用同一规则）：
  引用了公共脚本 → request.scriptDrafts[id]（检出时的本地草稿，可能改过）
  草稿缺失 → 公共脚本库里的本体；库也没了才回落到自定义脚本
  没引用 → 自定义脚本 request.script / request.afterScript
"""
from __future__ import annotations


def script_of(request, phase: str = 'pre', public_scripts=None) -> str:
    if not isinstance(request, dict):
        return ''
    post = phase == 'post'
    script_id = request.get('postScriptId' if post else 'preScriptId')
    if script_id:
        drafts = request.get('scriptDrafts')
        if isinstance(drafts, dict) and isinstance(drafts.get(script_id), str):
            return drafts[script_id]
        for item in public_scripts or []:
            if isinstance(item, dict) and item.get('id') == script_id:
                return str(item.get('script') or '')
    text = request.get('afterScript') if post else request.get('script')
    return str(text or '')


def request_scripts(request, public_scripts=None) -> dict:
    """一次执行的 {pre, post} 脚本，空串不放进去。"""
    out = {}
    for phase in ('pre', 'post'):
        code = script_of(request, phase, public_scripts)
        if code:
            out[phase] = code
    return out
