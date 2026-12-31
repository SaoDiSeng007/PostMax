"""单请求执行原语：前置脚本 → 转发 → 断言 → 提取 → 后置脚本（对应 store.js 的 sendThrough）。"""
from __future__ import annotations

import re

from .. import proxy
from . import assertions as assertions_mod
from . import scripts as scripts_mod
from .jsutil import UNDEFINED, js_number, js_str, json_clean
from .plan_steps import request_var_names
from .vars import (
    active_headers,
    body_type_of,
    build_body,
    final_url,
    interpolate_script,
    is_builtin_var,
    request_info,
)

DEFAULT_TIMEOUT_MS = 30000


def pre_error_hint(message) -> str:
    """前置脚本报错里最常见的一条：想拿响应（对应 store.js 的 preErrorHint）。"""
    text = str(message or '')
    if '前置脚本拿不到响应' in text:
        return text
    if re.search('response', text, re.IGNORECASE):
        return text + '（前置脚本拿不到响应；要用响应里的值得写到「后置脚本」）'
    return text


def _prep_script(code, vars_table) -> dict:
    """脚本执行前的 {{变量}} 替换。返回 run 形态（失败时 ok=False，不进沙箱）。"""
    prepared = interpolate_script(code, vars_table)
    if prepared['missing']:
        return {
            'ok': False,
            'error': scripts_mod.missing_vars_error(prepared['missing']),
            'logs': [],
            'droppedLogs': 0,
            'changes': {},
            'removals': [],
            'code': prepared['code'],
            'missing': prepared['missing'],
        }
    return {'code': prepared['code'], 'missing': []}


def _apply_changes(run: dict, table: dict) -> None:
    """把脚本写下的变量并进变量表。

    失败即无副作用：脚本报错前 env.set / env.unset 过的那些是半成品状态，
    写进共享环境库会污染后续所有请求。这里再判一次成败 —— 不依赖上游
    是否已经归零，多一道防线。
    """
    if not run.get('ok'):
        return
    for key, value in (run.get('changes') or {}).items():
        table[key] = value
    for key in run.get('removals') or []:
        table.pop(key, None)


def build_payload(request, vars_table, settings) -> dict:
    req = request or {}
    body = build_body(req, vars_table)
    headers = active_headers(req, vars_table)
    if body and not any(str(h.get('key') or '').lower() == 'content-type' for h in headers):
        headers.append({'key': 'Content-Type', 'value': body_type_of(req.get('bodyType'))['contentType']})

    timeout = js_number((settings or {}).get('timeout'))
    if not (timeout > 0):
        timeout = DEFAULT_TIMEOUT_MS
    settings = settings or {}
    return {
        'method': req.get('method'),
        'url': final_url(req, vars_table),
        'headers': headers,
        'body': body,
        'timeout': timeout,
        'verifyTls': settings.get('skipTlsVerify') is not True,
        'followRedirects': settings.get('followRedirects') is not False,
    }


def _shell_quote(value) -> str:
    """bash 单引号包裹；内部单引号按 `'\\''` 写法转义（与前端 curl.js 的 quote 一致）。"""
    return "'" + str(value if value is not None else '').replace("'", "'\\''") + "'"


def to_curl(prepared) -> str:
    """把 build_payload 组装出的 {method,url,headers,body} 生成单行 bash curl 命令。"""
    p = prepared or {}
    parts = [f"curl -X {p.get('method') or 'GET'} {_shell_quote(p.get('url') or '')}"]
    for h in p.get('headers') or []:
        if not isinstance(h, dict) or h.get('enabled') is False:
            continue
        key = str(h.get('key') or '')
        if not key.strip():
            continue
        parts.append(f"-H {_shell_quote(key + ': ' + str(h.get('value') if h.get('value') is not None else ''))}")
    body = p.get('body')
    body = body if isinstance(body, str) else (js_str(body) if body else '')
    if body and body.strip():
        parts.append(f'-d {_shell_quote(body)}')
    # 单行输出：与前端 curl.js 的 toCurl 同口径，避免续行符在 Windows cmd 等环境不兼容
    return ' '.join(parts)


def unresolved_before(request, vars_table, public_scripts=None) -> list:
    """发送前仍没有值的变量（缺口盘点，对应 store.js 的 unresolvedBeforeSend）。

    只看真正会发出去的行（enabledOnly）；内置变量不算缺。前置脚本的写入已经合进
    vars_table 之后才调用，所以它写过的不会出现在名单里。
    """
    out = []
    seen = set()
    for name in request_var_names(request, True, public_scripts):
        if name in seen:
            continue
        seen.add(name)
        if is_builtin_var(name):
            continue
        value = (vars_table or {}).get(name, UNDEFINED)
        if value is UNDEFINED or value is None or js_str(value) == '':
            out.append({
                'name': name,
                'status': 'missing',
                'desc': '当前环境和账号里都没有这个名字',
            })
    return out


def execute_request(
    request,
    scripts=None,
    vars_table=None,
    settings=None,
    *,
    upstream=None,
    cancel_event=None,
    client_check=None,
    timeout_ms=None,
    public_scripts=None,
) -> dict:
    """无状态执行一次：不读写存档、不记历史。

    @returns {ok, error, phase, pre, post, response, assertions, extracts}
        pre / post 是 pickRun 形态（没写脚本就是 None）。
    """
    req = request or {}
    scripts = scripts or {}
    vars_now = dict(vars_table or {})
    send = upstream or proxy.forward

    out = {
        'ok': True,
        'error': '',
        'phase': '',
        'pre': None,
        'post': None,
        'response': None,
        'assertions': [],
        'extracts': [],
        'unresolved': [],
    }

    # 1) 前置脚本
    pre_code = scripts.get('pre') or ''
    prepared_pre = _prep_script(pre_code, vars_now) if pre_code else None
    if pre_code:
        if prepared_pre['missing']:
            pre_run = {k: prepared_pre[k] for k in ('ok', 'error', 'logs', 'droppedLogs', 'changes', 'removals')}
        else:
            pre_run = scripts_mod.run_script(
                prepared_pre['code'],
                vars_now,
                None,
                request_info(req, vars_now),
                timeout_ms,
            )
        out['pre'] = scripts_mod.pick_run(pre_run)
        _apply_changes(pre_run, vars_now)
        if not pre_run['ok']:
            out['phase'] = 'pre'
            out['error'] = '前置脚本执行失败：' + pre_error_hint(pre_run.get('error'))
            out['ok'] = False
            return json_clean(out)

    # 2) 转发
    out['unresolved'] = unresolved_before(req, vars_now, public_scripts)
    try:
        payload = build_payload(req, vars_now, settings)
        result = send(payload, client_check=client_check, cancel_event=cancel_event)
    except proxy.RunCancelled:
        raise
    except proxy.ProxyError as e:
        out['phase'] = 'send'
        out['error'] = str(e)
        out['ok'] = False
        return json_clean(out)
    out['response'] = result

    # 3) 断言
    assertions = assertions_mod.run_assertions(req.get('assertions') or [], result)
    out['assertions'] = assertions

    # 4) 提取（先写回变量表，后置脚本要能读到）
    raw_extracts = assertions_mod.run_extracts(req.get('extracts') or [], result)
    for item in raw_extracts:
        if item.get('ok'):
            vars_now[item.get('key')] = assertions_mod.format_value(item.get('value'))
    out['extracts'] = assertions_mod.extract_results_for_view(raw_extracts)

    # 5) 后置脚本
    post_code = scripts.get('post') or ''
    if post_code:
        prepared_post = _prep_script(post_code, vars_now)
        if prepared_post['missing']:
            post_run = {k: prepared_post[k] for k in ('ok', 'error', 'logs', 'droppedLogs', 'changes', 'removals')}
        else:
            post_run = scripts_mod.run_script(
                prepared_post['code'],
                vars_now,
                result,
                request_info(req, vars_now),
                timeout_ms,
            )
        out['post'] = scripts_mod.pick_run(post_run)
        _apply_changes(post_run, vars_now)
        if not post_run['ok']:
            out['phase'] = 'post'
            out['error'] = '后置脚本执行失败：' + (post_run.get('error') or '')
            out['ok'] = False

    return json_clean(out)


def run_script_endpoint(phase: str, code: str, vars_table=None, request=None, response=None, timeout_ms=None) -> dict:
    """POST /api/script/run 的实现：替换 {{变量}} 后在沙箱里执行。"""
    empty = scripts_mod._empty_result()
    if not str(code or '').strip():
        return empty

    prepared = interpolate_script(code, vars_table or {})
    if prepared['missing']:
        return {
            **empty,
            'ok': False,
            'error': scripts_mod.missing_vars_error(prepared['missing']),
        }

    if phase == 'post':
        return scripts_mod.run_script(prepared['code'], vars_table, response, request, timeout_ms)
    return scripts_mod.run_script(prepared['code'], vars_table, None, request, timeout_ms)
