"""脚本执行：QuickJS 进程内沙箱（对应 frontend/js/script.js + script-worker.js）。

每次执行新建一个 Context：没有网络、文件、模块加载能力，只有 prelude 暴露的
env / console / pm / response / request / CryptoJS。时间上限 5 秒、内存上限 256MB。
"""
from __future__ import annotations

import json
import os
import sys
import threading

import quickjs

SCRIPT_TIMEOUT_MS = 5000
SCRIPT_MEMORY_LIMIT = 256 * 1024 * 1024

_cache = {}
_cache_lock = threading.Lock()


def _project_root() -> str:
    if getattr(sys, 'frozen', False):
        return getattr(sys, '_MEIPASS', os.path.dirname(os.path.abspath(sys.executable)))
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def _asset(key: str, *parts) -> str:
    with _cache_lock:
        if key in _cache:
            return _cache[key]
    with open(os.path.join(_project_root(), *parts), 'r', encoding='utf-8') as f:
        text = f.read()
    with _cache_lock:
        _cache[key] = text
    return text


def _crypto_source() -> str:
    return _asset('crypto', 'frontend', 'vendor', 'crypto-js.min.js')


def _sandbox_source() -> str:
    if getattr(sys, 'frozen', False):
        return _asset('sandbox', 'backend', 'engine', 'sandbox.js')
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'sandbox.js')
    with _cache_lock:
        if 'sandbox' in _cache:
            return _cache['sandbox']
    with open(path, 'r', encoding='utf-8') as f:
        text = f.read()
    with _cache_lock:
        _cache['sandbox'] = text
    return text


def _empty_result() -> dict:
    return {'ok': True, 'error': '', 'logs': [], 'droppedLogs': 0, 'changes': {}, 'removals': []}


def pick_run(run: dict) -> dict:
    return {
        'ok': bool(run.get('ok')),
        'error': run.get('error') or '',
        'logs': run.get('logs') or [],
        'droppedLogs': run.get('droppedLogs') or 0,
        'changes': run.get('changes') or {},
        'removals': run.get('removals') or [],
    }


def run_script(code, vars_table=None, response=None, request=None, timeout_ms=None) -> dict:
    """跑一段已经过 {{变量}} 替换的脚本；返回结构同原 script.js 的 runScript。"""
    empty = _empty_result()
    if not code or not str(code).strip():
        return empty

    timeout = timeout_ms or SCRIPT_TIMEOUT_MS
    ctx = quickjs.Context()
    try:
        ctx.set_time_limit(timeout / 1000.0)
    except Exception:
        pass
    try:
        ctx.set_memory_limit(SCRIPT_MEMORY_LIMIT)
    except Exception:
        pass

    args = {
        'code': str(code),
        'vars': vars_table or {},
        'response': response,
        'request': request,
    }
    try:
        ctx.eval(_crypto_source())
        ctx.eval(_sandbox_source())
        raw = ctx.eval('__run(' + json.dumps(args, ensure_ascii=False) + ')')
    except BaseException as e:  # 超时 / 内存超限 / 沙箱自身错误都是这一层
        message = str(e)
        lowered = message.lower()
        if 'interrupted' in lowered:
            error = f'脚本执行超过 {timeout} ms 已被强制终止（可能是死循环或长时间阻塞）'
        elif 'out of memory' in lowered:
            error = '脚本执行内存超限已被终止'
        else:
            error = '脚本沙箱执行出错：' + message.strip().splitlines()[0] if message.strip() else '脚本沙箱执行出错'
        return {**empty, 'ok': False, 'error': error}

    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {**empty, 'ok': False, 'error': '脚本沙箱返回了无法解析的结果'}

    if not isinstance(data, dict):
        return {**empty, 'ok': False, 'error': '脚本沙箱返回了无法解析的结果'}

    return {
        'ok': bool(data.get('ok')),
        'error': data.get('error') or '',
        'logs': data.get('logs') or [],
        'droppedLogs': data.get('droppedLogs') or 0,
        'changes': data.get('changes') or {},
        'removals': data.get('removals') or [],
    }


def missing_vars_error(missing: list) -> str:
    return (
        f"脚本里的变量取不到值：{'、'.join(missing)}。"
        "先到环境里配好，或在脚本里改用 env.get('名字') 读"
    )


def run_pre_script(code, vars_table=None, request=None, timeout_ms=None) -> dict:
    return run_script(code, vars_table, None, request, timeout_ms)


def run_post_script(code, vars_table=None, response=None, request=None, timeout_ms=None) -> dict:
    return run_script(code, vars_table, response, request, timeout_ms)
