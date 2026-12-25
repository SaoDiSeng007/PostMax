"""脚本执行：QuickJS 进程内沙箱（对应前端脚本引擎）。

每次执行新建一个 Context：没有网络、文件、模块加载能力，只有 prelude 暴露的
env / console / pm / response / request / CryptoJS。时间上限 5 秒、内存上限 256MB。
CryptoJS 与 sandbox.js 的源码只编译一次（字节码缓存），每次执行直接加载字节码。
"""
from __future__ import annotations

import json
import logging
import os
import sys
import threading

import quickjs

logger = logging.getLogger(__name__)

SCRIPT_TIMEOUT_MS = 5000
SCRIPT_MEMORY_LIMIT = 256 * 1024 * 1024

_cache = {}
_cache_lock = threading.Lock()

# 引导脚本的字节码缓存（key -> bytes）。字节码只来自本仓库自带的受信任源码
_bc_cache = {}
_bc_lock = threading.Lock()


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


def _bytecode(key: str, source: str) -> bytes:
    with _bc_lock:
        cached = _bc_cache.get(key)
    if cached is not None:
        return cached
    data = quickjs.Context().compile(source)
    with _bc_lock:
        _bc_cache[key] = data
    return data


def _eval_bootstrap(ctx, key: str, source: str) -> None:
    """优先执行缓存的字节码；当前 quickjs 构建没有字节码接口时退回源码。"""
    loader = getattr(ctx, 'eval_bytecode', None)
    if loader is not None:
        try:
            loader(_bytecode(key, source))
            return
        except Exception:
            pass
    ctx.eval(source)


def _empty_result() -> dict:
    return {'ok': True, 'error': '', 'logs': [], 'droppedLogs': 0, 'changes': {}, 'removals': []}


def pick_run(run: dict) -> dict:
    """脚本运行结果的对外形态。

    失败时**不带上任何变量改动**：报错前 env.set / env.unset 过的那些是半成品状态，
    落进共享环境库会污染后续所有请求，而界面上只看得见一句「脚本执行失败」。
    归零在这里做一次，下游（执行器、方案引擎、写回落库）就都拿不到它们了。
    """
    ok = bool(run.get('ok'))
    return {
        'ok': ok,
        'error': run.get('error') or '',
        'logs': run.get('logs') or [],
        'droppedLogs': run.get('droppedLogs') or 0,
        'changes': (run.get('changes') or {}) if ok else {},
        'removals': (run.get('removals') or []) if ok else [],
    }


def run_script(code, vars_table=None, response=None, request=None, timeout_ms=None) -> dict:
    """跑一段已经过 {{变量}} 替换的脚本；返回结构同前端脚本引擎的 runScript。"""
    empty = _empty_result()
    if not code or not str(code).strip():
        return empty

    timeout = timeout_ms or SCRIPT_TIMEOUT_MS
    ctx = quickjs.Context()
    try:
        ctx.set_time_limit(timeout / 1000.0)
    except Exception as e:  # noqa: BLE001
        logger.warning('QuickJS 时间限制设置失败，本次脚本缺少超时保护：%s', e)
    try:
        ctx.set_memory_limit(SCRIPT_MEMORY_LIMIT)
    except Exception as e:  # noqa: BLE001
        logger.warning('QuickJS 内存限制设置失败，本次脚本缺少内存上限保护：%s', e)

    args = {
        'code': str(code),
        'vars': vars_table or {},
        'response': response,
        'request': request,
    }
    try:
        _eval_bootstrap(ctx, 'crypto', _crypto_source())
        _eval_bootstrap(ctx, 'sandbox', _sandbox_source())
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

    # 失败即无副作用：脚本在报错之前已经 env.set / env.unset 过的那些变量，
    # 属于「半成品状态」，绝不能写进共享环境库 —— 否则一次失败会污染后续
    # 所有请求和窗口，而界面上只看得见一句「脚本执行失败」。
    # 这里归零 changes / removals，单次发送 / 单独运行脚本 / 方案运行三条链路
    # 同时受益（都经过 run_script）。
    ok = bool(data.get('ok'))
    return {
        'ok': ok,
        'error': data.get('error') or '',
        'logs': data.get('logs') or [],
        'droppedLogs': data.get('droppedLogs') or 0,
        'changes': (data.get('changes') or {}) if ok else {},
        'removals': (data.get('removals') or []) if ok else [],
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
