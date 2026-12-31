"""PostMax 后端应用。

一个进程同时干三件事：转发请求、读写数据文件、把前端静态文件发出去。
因为前后端同源，前端直接 fetch('/api/...') 就行，不用处理跨域。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
import select
import secrets
import socket
import sys
import threading
import time
from urllib.parse import urlsplit

from flask import Flask, Response, jsonify, request, send_from_directory
from flask.testing import FlaskClient

from . import capture, db, history, jobs, proxy, routes_data, script_source, storage
from .engine import executor
from .engine import vars as engine_vars
from .repo import envs as envs_repo
from .repo import projects as projects_repo

# 本机工具只认这几个主机名（服务本身只监听 127.0.0.1）
LOCAL_HOSTS = ('127.0.0.1', 'localhost', '::1')
TOKEN_HEADER = 'X-PostMax-Token'
TOKEN_ENV = 'POSTMAX_TOKEN'
_META_CHARSET = '<meta charset="UTF-8" />'


def host_of_header(value: str) -> str:
    """从 Host 头里取主机名（去掉端口，IPv6 字面量去括号），统一小写。"""
    text = str(value or '').strip().lower()
    if not text:
        return ''
    if text.startswith('['):
        end = text.find(']')
        return text[1:end] if end > 0 else ''
    if text.count(':') == 1:
        return text.split(':', 1)[0]
    return text


def port_of_host_header(value: str) -> int | None:
    """从 Host 头里取端口；没带端口按 http 默认 80 算（https 场景由 Origin 端口再判）。"""
    text = str(value or '').strip().lower()
    if not text:
        return None
    if text.startswith('['):
        end = text.find(']')
        if end > 0 and len(text) > end + 1 and text[end + 1] == ':':
            try:
                return int(text[end + 2:])
            except ValueError:
                return None
        return 80
    if text.count(':') == 1:
        try:
            return int(text.split(':', 1)[1])
        except ValueError:
            return None
    return 80


def origin_allowed(origin: str, expected_port: int | None = None) -> bool:
    """Origin 头是不是本机页面发出来的。

    给了 expected_port 时还要求端口与当前服务端口一致——挡住本机其它端口上
    运行的网页（它们也是 localhost，但不是你打开的这个 PostMax 页面）。
    """
    try:
        parts = urlsplit(str(origin or '').strip())
        port = parts.port
    except ValueError:
        return False
    if parts.scheme not in ('http', 'https'):
        return False
    if (parts.hostname or '').lower() not in LOCAL_HOSTS:
        return False
    if expected_port is not None:
        actual_port = port if port is not None else (443 if parts.scheme == 'https' else 80)
        if actual_port != expected_port:
            return False
    return True


class _TokenTestClient(FlaskClient):
    """测试客户端默认自动带会话令牌；传空 token 可显式测鉴权拒绝。"""

    def open(self, *args, **kwargs):
        headers = kwargs.pop('headers', None)
        merged = dict(headers) if headers else {}
        overrides = kwargs.get('environ_overrides') or {}
        if 'HTTP_X_POSTMAX_TOKEN' not in overrides:
            merged.setdefault(TOKEN_HEADER, self.application.config.get('POSTMAX_TOKEN', ''))
        kwargs['headers'] = merged
        return super().open(*args, **kwargs)


def _script_hashes_csp(html: str) -> str:
    """收集 HTML 中所有无 src 的内联 <script>（含 importmap）的 SHA-256 源。

    这样既能写 'script-src self'（挡注入脚本），又不会把 Vue 用的 importmap 和
    兜底错误提示脚本拦掉，无需放开 'unsafe-inline'。
    'unsafe-eval' 必须保留：前端是无构建方案，Vue 运行时编译模板走 new Function，
    没有它页面直接 EvalError 白屏（内联脚本仍被 hash 卡住，注入面没变大）。
    """
    sources = ["'self'"]
    for m in re.finditer(r'<script\b([^>]*)>([\s\S]*?)</script\s*>', html, re.IGNORECASE):
        attrs, body = m.group(1), m.group(2)
        if re.search(r'\bsrc\s*=', attrs, re.IGNORECASE):
            continue
        digest = hashlib.sha256(body.encode('utf-8')).digest()
        sources.append(f"'sha256-{base64.b64encode(digest).decode('ascii')}'")
    return (
        "default-src 'self'; script-src " + ' '.join(sources + ["'unsafe-eval'"]) + '; '
        "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
        "font-src 'self' data:; connect-src 'self'; object-src 'none'; "
        "base-uri 'self'; frame-ancestors 'none'"
    )


def frontend_dir() -> str:
    """前端目录。

    打包后它在 PyInstaller 的临时解包目录里（只读），
    所以这里和生产数据的目录是两回事，别混用。
    """
    if getattr(sys, 'frozen', False):
        root = getattr(sys, '_MEIPASS', os.path.dirname(os.path.abspath(sys.executable)))
    else:
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    return os.path.join(root, 'frontend')


def client_gone() -> bool:
    """浏览器是不是已经断开了这次请求 —— 用户点「终止」时就是这个样子。

    werkzeug 的服务器会把客户端 socket 放进 environ（`werkzeug.socket`）。请求体
    早就读完了，这时候它还可读，只可能是对端把连接关了；用 MSG_PEEK 看一眼即可，
    数据不会被取走，也不会影响后面的响应。

    拿不到 socket（换成别的 WSGI 服务器了）就一律当成「还在」，行为退回改动之前：
    终止仍能停住前端的等待，只是后端不会去掐上游那一条连接。
    """
    sock = request.environ.get('werkzeug.socket')
    if sock is None:
        return False
    try:
        readable, _, _ = select.select([sock], [], [], 0)
        if not readable:
            return False
        return sock.recv(1, socket.MSG_PEEK) == b''
    except (OSError, ValueError):
        return True


def create_app() -> Flask:
    app = Flask(__name__, static_folder=None)
    # 每次进程启动随机生成访问令牌：写进页面 meta，API 请求必须带 X-PostMax-Token。
    # 本机其它进程/其它 localhost 端口的网页拿不到它，不能再直接调接口。
    token = os.environ.get(TOKEN_ENV) or secrets.token_hex(32)
    app.config['POSTMAX_TOKEN'] = token
    app.test_client_class = _TokenTestClient
    execute_sem = threading.BoundedSemaphore(16)
    script_sem = threading.BoundedSemaphore(8)
    csp_cache: dict[str, str] = {}

    # 启动时把数据库准备好：库不存在就建（发现旧 JSON 存档会先自动迁移进来），
    # 库结构版本更高就进只读。失败直接抛出、不拿空库顶替 —— 免得用户以为数据全没了。
    try:
        db.ensure_ready()
    except Exception:
        app.logger.exception('数据库初始化失败')
        raise

    @app.errorhandler(db.ReadOnlyError)
    def handle_read_only(e):
        """库由更新版本的程序写入：所有写接口统一回 409（前端按 conflict/reason 处理）。"""
        return jsonify({
            'error': str(e),
            'conflict': True,
            'reason': 'newer',
        }), 409

    @app.errorhandler(Exception)
    def handle_unexpected_api_error(e):
        """/api/ 兜底错误契约：/api 未预期异常回 JSON 500；HTTP 异常（404/405 等）按原状态返回。

        非 /api 的静态资源 404/405 不能在 handler 里重抛：Flask 会再次路由回这个通用
        handler 形成递归重抛，最终变成 500 并刷屏日志。非 HTTP 的内部异常对非 /api 页面
        也不重抛成 HTML 500，统一走 HTTPException 或固定 JSON 错误结构。
        """
        from werkzeug.exceptions import HTTPException

        if isinstance(e, HTTPException):
            if request.path.startswith('/api/'):
                return jsonify({'error': e.description, 'code': f'http-{e.code}'}), e.code
            return e
        if not request.path.startswith('/api/'):
            app.logger.exception('页面/静态资源处理未预期的错误')
            return 'Internal Server Error', 500
        app.logger.exception('接口未预期的错误')
        return jsonify({'error': '后端处理异常，请稍后重试'}), 500

    @app.before_request
    def guard_local_origin():
        """只接受本机来源的请求。

        服务只监听 127.0.0.1，但用户浏览器里打开的任何网页都能往 127.0.0.1 发请求：
        - Host 不是本机：DNS rebinding 把攻击者域名解析到 127.0.0.1 后，浏览器会带着
          攻击者的域名当 Host 过来，不挡的话同源策略形同虚设；
        - Origin 不是本机：跨站页面能直接调 /api/execute（等于一个本机 SSRF 入口）
          或改存档，挡掉跨站请求。
        本机页面（http://127.0.0.1:端口 / http://localhost:端口）不受影响。
        """
        host_header = request.headers.get('Host', '')
        if host_of_header(host_header) not in LOCAL_HOSTS:
            return jsonify({'error': '只接受来自本机的访问'}), 403
        origin = request.headers.get('Origin')
        if origin is not None and not origin_allowed(origin, port_of_host_header(host_header)):
            return jsonify({'error': '不接受跨站请求'}), 403
        if request.path.startswith('/api/') and request.path != '/api/health':
            provided = request.headers.get(TOKEN_HEADER, '')
            if not provided or not hmac.compare_digest(str(provided), str(token)):
                return jsonify({'error': '缺少或无效的访问令牌', 'code': 'unauthorized'}), 401
        # 写请求落库前按需做一次整库在线备份（内部有 5 分钟最小间隔节流，失败只告警）
        # 备份在后台线程里跑，这个请求不等它（见 storage.backup_if_due）
        if (
            request.path.startswith('/api/')
            and request.method in ('POST', 'PUT', 'PATCH', 'DELETE')
            and request.path not in ('/api/request/preview', '/api/shutdown')
        ):
            storage.backup_if_due()
        return None

    @app.after_request
    def disable_cache(resp):
        """静态文件禁用缓存并加安全响应头；接口响应不做禁缓存处理。"""
        resp.headers['X-Content-Type-Options'] = 'nosniff'
        if not request.path.startswith('/api/'):
            resp.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate'
            resp.headers['Pragma'] = 'no-cache'
            resp.headers['Expires'] = '0'
            if not resp.headers.get('Content-Security-Policy'):
                path = os.path.join(frontend_dir(), 'index.html')
                try:
                    key = str(os.path.getmtime(path))
                except OSError:
                    key = 'static'
                if key not in csp_cache:
                    try:
                        with open(path, 'r', encoding='utf-8') as f:
                            csp_cache[key] = _script_hashes_csp(f.read())
                    except OSError:
                        csp_cache[key] = _script_hashes_csp('')
                resp.headers['Content-Security-Policy'] = csp_cache[key]
        return resp

    @app.get('/api/health')
    def health():
        return jsonify({'ok': True, 'dataFile': storage.data_file(), 'dbFile': db.db_file()})

    @app.post('/api/shutdown')
    def shutdown_server():
        """桌面外壳退出时调用：在后台线程做完抓包收尾和 WAL checkpoint 再退出进程。

        必须先回响应再退出（延迟 0.2s 让响应写回外壳），且放在后台线程里做收尾，
        避免 Flask 请求线程被关闭时卡住。鉴权与来源校验由 guard_local_origin 统一保证。
        """
        def _quit():
            time.sleep(0.2)
            try:
                capture.shutdown()
            except Exception:
                pass
            try:
                db.checkpoint()
            except Exception:
                pass
            os._exit(0)

        threading.Thread(target=_quit, name='postmax-shutdown', daemon=True).start()
        return jsonify({'ok': True})

    # 实体数据接口：项目 / 目录 / 接口 / 方案 / 环境 / 脚本 / 偏好 / 变更流
    routes_data.register(app)

    @app.get('/api/state/meta')
    def get_state_meta():
        """只回「现在是第几版、文件指纹多少」，给前端轮询用。

        单独一个接口而不是让前端轮询 /api/state：整份存档可能几百 KB，
        而这边要的只是「变没变」。轮询每 30 秒一次，别拿全量数据换这个问题。
        """
        try:
            return jsonify(storage.meta())
        except Exception as e:
            app.logger.exception('读取版本信息失败')
            return jsonify({'error': '读取版本信息失败'}), 500

    @app.put('/api/state')
    def put_state():
        """整份存档写入接口已下线：写操作改走实体接口（/api/projects、/api/requests 等）。"""
        return jsonify({
            'error': '整份保存接口已停用，请使用实体接口（/api/projects/<id>、/api/requests/<id> 等）',
            'code': 'gone',
        }), 410

    @app.post('/api/request/preview')
    def preview_request():
        """按后端实际发送口径组装 URL / 请求头 / Body 并生成 curl（不发请求、不写库）。"""
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        req = payload.get('request')
        if not isinstance(req, dict):
            return jsonify({'error': '缺少 request'}), 400
        vars_table = payload.get('vars')
        if vars_table is not None and not isinstance(vars_table, dict):
            return jsonify({'error': 'vars 必须是对象'}), 400
        settings = payload.get('settings')
        if settings is not None and not isinstance(settings, dict):
            return jsonify({'error': 'settings 必须是对象'}), 400
        prepared = executor.build_payload(req, vars_table or {}, settings or {})
        return jsonify({
            'method': prepared.get('method') or 'GET',
            'url': prepared['url'],
            'headers': prepared['headers'],
            'body': prepared['body'],
            'curl': executor.to_curl(prepared),
        })

    def _write_back(project_id, ops, env_id=None, user_id=None):
        """把变量操作写回 environments 行（不改全局 activeEnvId / activeUserId）。

        返回 (writes, statePatch, writeStatus)。库只读或写失败时不打断执行结果，但
        writeStatus 会明确告知前端是否真正落库（persisted），前端不必靠时序猜测。
        """
        if not project_id or not ops:
            ok = not ops
            return [], None, {
                'applied': ok,
                'persisted': ok,
                'message': '' if ok else '未关联项目，变量未写入环境',
            }
        try:
            writes, patch = envs_repo.apply_var_ops(project_id, ops, env_id, user_id)
        except db.ReadOnlyError:
            return [], None, {'applied': False, 'persisted': False, 'message': '数据库为只读模式，变量未落盘'}
        except Exception:  # noqa: BLE001 - 写回失败不打断这次执行
            app.logger.exception('写入变量失败')
            return [], None, {'applied': False, 'persisted': False, 'message': '变量写回数据库失败'}
        set_ops = sum(1 for op in ops if op and op[0] == 'set')
        if set_ops and not writes:
            # 环境/用户 id 失效或环境没有账号时，set 操作一个落点都没有
            return writes, None, {
                'applied': False,
                'persisted': False,
                'message': '当前环境或账号已失效（或没有可用账号），变量未落库',
            }
        status = {'applied': True, 'persisted': True, 'message': ''}
        if patch is None:
            return writes, None, status
        patch = dict(patch)
        patch['projectId'] = project_id
        patch['revision'] = patch.get('seq', 0)
        return writes, patch, status

    def _execution_ops(out):
        """一次执行里按发生顺序排好的变量操作：前置 → 提取 → 后置。

        只取**成功**那段的改动：脚本报错前 env.set 过的那些是半成品状态，
        落进共享环境库会污染后续所有请求，而界面上只看得见一句「执行失败」。
        """
        ops = []
        pre = out.get('pre')
        if isinstance(pre, dict) and pre.get('ok'):
            for key, value in (pre.get('changes') or {}).items():
                ops.append(('set', key, value, 'script', 'pre'))
            for key in pre.get('removals') or []:
                ops.append(('unset', key))
        if out.get('response') is not None:
            for item in out.get('extracts') or []:
                if not isinstance(item, dict) or not item.get('ok'):
                    continue
                raw_key = item.get('key')
                if raw_key is None or not str(raw_key).strip():
                    continue
                ops.append(('set', raw_key, item.get('value', ''), 'extract', 'extract'))
        post = out.get('post')
        if isinstance(post, dict) and post.get('ok'):
            for key, value in (post.get('changes') or {}).items():
                ops.append(('set', key, value, 'script', 'post'))
            for key in post.get('removals') or []:
                ops.append(('unset', key))
        return ops

    @app.post('/api/execute')
    def do_execute():
        """单次执行：解析脚本 → 前置 → 转发 → 断言 → 提取 → 后置 → 变量写回。

        成功后写一条历史。变量写回按归属规则由后端直接落库，前端只展示返回的
        writes / statePatch。
        """
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        req = payload.get('request')
        if not isinstance(req, dict):
            return jsonify({'error': '缺少 request'}), 400
        public_scripts = payload.get('publicScripts')
        if public_scripts is not None and not isinstance(public_scripts, list):
            return jsonify({'error': 'publicScripts 必须是数组'}), 400
        if 'scripts' in payload and payload.get('scripts') is not None:
            scripts = payload.get('scripts')
            if not isinstance(scripts, dict):
                return jsonify({'error': 'scripts 必须是对象'}), 400
        else:
            scripts = script_source.request_scripts(req, public_scripts)
        vars_table = payload.get('vars')
        if vars_table is not None and not isinstance(vars_table, dict):
            return jsonify({'error': 'vars 必须是对象'}), 400
        settings = payload.get('settings')
        if settings is not None and not isinstance(settings, dict):
            return jsonify({'error': 'settings 必须是对象'}), 400
        if not execute_sem.acquire(timeout=30):
            return jsonify({'error': '同时执行的请求过多，请稍后重试', 'code': 'too-many-executions'}), 429
        # 并发槽位覆盖「执行 + 变量写回 + 历史落盘」整段，避免信号量提前释放后大量线程同时挤写库、
        # 在 busy_timeout 之后静默丢写回
        try:
            try:
                out = executor.execute_request(
                    req,
                    scripts or {},
                    vars_table or {},
                    settings or {},
                    client_check=client_gone,
                    public_scripts=public_scripts,
                )
            except (proxy.ClientGone, proxy.RunCancelled):
                return jsonify({'error': '客户端已断开，本次请求已终止'}), 499
            except Exception:  # noqa: BLE001
                app.logger.exception('执行请求时出现未预期的错误')
                return jsonify({'error': '后端处理出错，请稍后重试', 'code': 'internal-error'}), 500

            meta = payload.get('meta')
            project_id = meta.get('projectId') if isinstance(meta, dict) else ''
            writes, patch, wstatus = _write_back(
                project_id,
                _execution_ops(out),
                payload.get('envId') if 'envId' in payload else None,
                payload.get('userId') if 'userId' in payload else None,
            )
            out['writes'] = writes
            out['writeStatus'] = wstatus
            if patch is not None:
                out['statePatch'] = patch

            response = out.get('response')
            if response is not None and isinstance(meta, dict) and meta.get('projectId'):
                try:
                    snapshot = meta.get('requestSnapshot')
                    if not isinstance(snapshot, dict):
                        snapshot = req
                    info = response.get('request') if isinstance(response.get('request'), dict) else {}
                    entry = {
                        'at': int(time.time() * 1000),
                        'projectId': meta.get('projectId'),
                        'requestId': meta.get('requestId') or snapshot.get('id') or '',
                        'name': meta.get('name') or snapshot.get('name') or '',
                        'method': info.get('method') or '',
                        'url': info.get('url') or '',
                        'status': response.get('status'),
                        'time': response.get('time'),
                        'request': history.clip_request_doc(snapshot),
                        'detail': history.clip_result(response),
                        'assertions': out.get('assertions') or [],
                        'extracts': out.get('extracts') or [],
                    }
                    history_id, history_seq = history.add_with_seq(entry)
                    out['historyId'] = history_id
                    # 变更序号：前端据此认出「这条历史是我自己写的」，
                    # 多窗口同步时只推游标、不重拉（见 store/persist.js 的 ownSeqs）
                    out['historySeq'] = history_seq
                    stored = dict(entry)
                    stored['id'] = history_id
                    out['historyEntry'] = stored
                    # 历史也进变更流，所以全局版本号又前进了一格：
                    # 补丁里的「当前版本」要跟上（seq 仍留着变量写回那一条，
                    # 前端靠它认出「这一条是我自己写的」）
                    patch = out.get('statePatch')
                    if isinstance(patch, dict) and history_seq:
                        patch['revision'] = max(
                            int(patch.get('revision') or 0), int(patch.get('seq') or 0), history_seq
                        )
                except db.ReadOnlyError:
                    pass  # 库由更新版本写入：本次照常返回结果，只是不记历史
                except Exception:  # noqa: BLE001 - 历史落盘失败不影响这次发送结果
                    app.logger.exception('写入历史失败')
            return jsonify(out)
        finally:
            execute_sem.release()

    @app.post('/api/script/run')
    def do_script_run():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        phase = payload.get('phase') or 'pre'
        if phase not in ('pre', 'post'):
            return jsonify({'error': 'phase 只能是 pre 或 post'}), 400
        code = payload.get('code')
        if code is not None and not isinstance(code, str):
            return jsonify({'error': 'code 必须是字符串'}), 400
        public_scripts = payload.get('publicScripts')
        if public_scripts is not None and not isinstance(public_scripts, list):
            return jsonify({'error': 'publicScripts 必须是数组'}), 400
        vars_table = payload.get('vars')
        if vars_table is not None and not isinstance(vars_table, dict):
            return jsonify({'error': 'vars 必须是对象'}), 400
        req = payload.get('request')
        if req is not None and not isinstance(req, dict):
            return jsonify({'error': 'request 必须是对象'}), 400
        source = payload.get('requestSource')
        if source is not None and not isinstance(source, dict):
            return jsonify({'error': 'requestSource 必须是对象'}), 400
        resp = payload.get('response')
        if resp is not None and not isinstance(resp, dict):
            resp = None
        # 脚本里的 request（路径、查询串）**由后端算**，与 /api/execute 发送时同源：
        # 前端自己算的那份在 query 编码上与后端不同，同一段签名脚本在「单独运行」
        # 和「实际发送」时会算出两个签名，一个通一个不通。带了 requestSource 就用
        # 它重算；没带（老调用方）才退回前端传来的那份。
        if isinstance(source, dict) and source:
            req = engine_vars.request_info(source, vars_table or {})
        if code is None:
            # 没直接给代码：按请求引用的公共脚本 / 自定义脚本在后端解析（与发送同一处规则）
            code = script_source.script_of(source if source is not None else req, phase, public_scripts)
        if not script_sem.acquire(timeout=15):
            return jsonify({'error': '同时运行的脚本过多，请稍后重试', 'code': 'too-many-scripts'}), 429
        try:
            try:
                out = executor.run_script_endpoint(phase, code or '', vars_table or {}, req, resp)
            except Exception:  # noqa: BLE001
                app.logger.exception('执行脚本时出现未预期的错误')
                return jsonify({'error': '后端处理出错，请稍后重试', 'code': 'internal-error'}), 500

            ops = []
            # 失败即无副作用：脚本失败时它 env.set 过的那些是半成品状态，不写回。
            if out.get('ok'):
                for key, value in (out.get('changes') or {}).items():
                    ops.append(('set', key, value, 'script', phase))
                for key in out.get('removals') or []:
                    ops.append(('unset', key))
            writes, patch, wstatus = _write_back(
                payload.get('projectId') or '',
                ops,
                payload.get('envId') if 'envId' in payload else None,
                payload.get('userId') if 'userId' in payload else None,
            )
            out['writes'] = writes
            out['writeStatus'] = wstatus
            if patch is not None:
                out['statePatch'] = patch
            return jsonify(out)
        finally:
            script_sem.release()

    def _job_response(e: jobs.JobError):
        body = dict(e.extra)
        body['error'] = e.message
        return jsonify(body), e.status

    @app.post('/api/plan-runs')
    def start_plan_run():
        payload = request.get_json(silent=True)
        try:
            out = jobs.get_manager().start_plan_run(payload)
        except jobs.JobError as e:
            return _job_response(e)
        return jsonify(out), 201

    @app.get('/api/plan-runs')
    def list_plan_runs():
        project_id = request.args.get('projectId') or None
        plan_id = request.args.get('planId') or None
        try:
            return jsonify(jobs.get_manager().list_runs(project_id, plan_id))
        except jobs.JobError as e:
            return _job_response(e)

    @app.get('/api/plan-runs/active')
    def active_plan_run():
        project_id = request.args.get('projectId') or None
        plan_id = request.args.get('planId') or None
        if not project_id and not plan_id:
            return jsonify({'error': '缺少 projectId 或 planId'}), 400
        try:
            return jsonify(jobs.get_manager().active_for(project_id, plan_id))
        except jobs.JobError as e:
            return _job_response(e)

    @app.get('/api/plan-runs/<job_id>')
    def get_plan_run(job_id):
        since_raw = request.args.get('sinceSeq')
        since_seq = None
        if since_raw not in (None, ''):
            try:
                since_seq = int(since_raw)
            except ValueError:
                return jsonify({'error': 'sinceSeq 必须是整数'}), 400
        include = (request.args.get('include') or '').split(',')
        include_responses = 'responses' in include
        try:
            return jsonify(
                jobs.get_manager().get_run(job_id, since_seq=since_seq,
                                           include_responses=include_responses)
            )
        except jobs.JobError as e:
            return _job_response(e)

    @app.post('/api/plan-runs/<job_id>/pause')
    def pause_plan_run(job_id):
        try:
            return jsonify(jobs.get_manager().pause(job_id))
        except jobs.JobError as e:
            return _job_response(e)

    @app.post('/api/plan-runs/<job_id>/resume')
    def resume_plan_run(job_id):
        try:
            return jsonify(jobs.get_manager().resume(job_id))
        except jobs.JobError as e:
            return _job_response(e)

    @app.post('/api/plan-runs/<job_id>/cancel')
    def cancel_plan_run(job_id):
        try:
            return jsonify(jobs.get_manager().cancel(job_id))
        except jobs.JobError as e:
            return _job_response(e)

    @app.delete('/api/plan-runs')
    def delete_plan_runs():
        plan_id = request.args.get('planId') or None
        project_id = request.args.get('projectId') or None
        if not plan_id and not project_id:
            return jsonify({'error': '要指定 planId 或 projectId'}), 400
        keep_active = (request.args.get('keepActive') or '').lower() in ('1', 'true')
        try:
            removed = jobs.get_manager().delete_runs(
                plan_id=plan_id, project_id=project_id, keep_active=keep_active
            )
        except jobs.JobError as e:
            return _job_response(e)
        return jsonify({'ok': True, 'removed': removed})

    @app.post('/api/plan-runs/import')
    def import_plan_runs():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        try:
            added = jobs.get_manager().import_runs(payload.get('runs'))
        except jobs.JobError as e:
            return _job_response(e)
        return jsonify({'ok': True, 'added': added})

    @app.get('/api/history')
    def list_history():
        """列历史。

        默认给完整条目（带响应体）—— 导出项目包要用的就是这份。
        带 summary=1 时只给索引列的摘要：列表页用这个，
        否则 200 条记录光响应体就是几十兆（每条最大 256KB）。
        """
        project_id = request.args.get('projectId') or None
        summary = str(request.args.get('summary') or '').lower() in ('1', 'true', 'yes')
        try:
            entries = (
                history.list_summaries(project_id)
                if summary
                else history.list_entries(project_id)
            )
        except Exception as e:  # noqa: BLE001
            app.logger.exception('读取历史失败')
            return jsonify({'error': '读取历史失败'}), 500
        return jsonify({'entries': entries})

    @app.delete('/api/history')
    def clear_history():
        project_id = request.args.get('projectId') or None
        try:
            removed = history.clear(project_id)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('清空历史失败')
            return jsonify({'error': '清空历史失败'}), 500
        return jsonify({'ok': True, 'removed': removed})

    @app.post('/api/history/import')
    def import_history():
        payload = request.get_json(silent=True)
        if isinstance(payload, dict):
            entries = payload.get('entries')
        else:
            entries = None
        if not isinstance(entries, list):
            return jsonify({'error': 'entries 必须是数组'}), 400
        try:
            added = history.merge_import(entries)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('导入历史失败')
            return jsonify({'error': '导入历史失败'}), 500
        return jsonify({'ok': True, 'added': added})

    @app.get('/api/history/export')
    def export_history():
        project_id = request.args.get('projectId') or None
        try:
            entries = history.list_entries(project_id)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('导出历史失败')
            return jsonify({'error': '导出历史失败'}), 500
        return jsonify({'entries': entries})

    @app.get('/api/history/<entry_id>')
    def get_history_entry(entry_id):
        """按 id 取一条完整历史（含响应体）。列表只拉摘要，点开哪条才取哪条。"""
        try:
            entry = history.get_entry(entry_id)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('读取历史详情失败')
            return jsonify({'error': '读取历史详情失败'}), 500
        if entry is None:
            return jsonify({'error': '历史记录不存在，可能已被清理', 'code': 'not-found'}), 404
        return jsonify({'entry': entry})

    # ------------------------------------------------------------------
    # 抓包
    # ------------------------------------------------------------------
    def _capture_error(e: capture.CaptureError):
        body = {'error': e.message}
        if e.code:
            body['code'] = e.code
        return jsonify(body), e.status

    def _configured_browser_path() -> str:
        try:
            settings = projects_repo.get_prefs().get('settings')
            if isinstance(settings, dict):
                value = settings.get('captureBrowserPath')
                return value if isinstance(value, str) else ''
        except Exception:
            pass
        return ''

    @app.get('/api/capture/browsers')
    def capture_browsers():
        try:
            browsers = capture.browser.detect_browsers()
        except Exception as e:  # noqa: BLE001
            app.logger.exception('探测抓包浏览器失败')
            return jsonify({'error': '探测抓包浏览器失败'}), 500
        return jsonify({'browsers': browsers, 'configured': _configured_browser_path()})

    @app.post('/api/capture/start')
    def capture_start():
        payload = request.get_json(silent=True)
        if payload is not None and not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        if isinstance(payload, dict) and 'browserPath' in payload:
            browser_path = payload.get('browserPath')
            if browser_path is None:
                browser_path = ''
            if not isinstance(browser_path, str):
                return jsonify({'error': 'browserPath 必须是字符串'}), 400
        else:
            browser_path = _configured_browser_path()
        try:
            out = capture.get_manager().start(browser_path)
        except capture.CaptureError as e:
            return _capture_error(e)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('启动抓包失败')
            return jsonify({'error': '启动抓包失败'}), 500
        return jsonify({'ok': True, 'reusedBrowser': bool(out.get('reusedBrowser')), 'status': out.get('status')})

    @app.get('/api/capture/status')
    def capture_status():
        project_id = request.args.get('projectId') or None
        try:
            return jsonify(capture.get_manager().status(project_id))
        except Exception as e:  # noqa: BLE001
            app.logger.exception('读取抓包状态失败')
            return jsonify({'error': '读取抓包状态失败'}), 500

    @app.post('/api/capture/stop')
    def capture_stop():
        try:
            return jsonify(capture.get_manager().stop())
        except Exception as e:  # noqa: BLE001
            app.logger.exception('停止抓包失败')
            return jsonify({'error': '停止抓包失败'}), 500

    @app.post('/api/capture/clear')
    def capture_clear():
        try:
            return jsonify(capture.get_manager().clear())
        except Exception as e:  # noqa: BLE001
            app.logger.exception('清空抓包列表失败')
            return jsonify({'error': '清空抓包列表失败'}), 500

    @app.post('/api/capture/browser/close')
    def capture_browser_close():
        try:
            return jsonify(capture.get_manager().close_browser())
        except Exception as e:  # noqa: BLE001
            app.logger.exception('关闭抓包浏览器失败')
            return jsonify({'error': '关闭抓包浏览器失败'}), 500

    @app.get('/api/capture/events')
    def capture_events():
        raw = request.args.get('sinceSeq')
        since_seq = None
        if raw not in (None, ''):
            try:
                since_seq = int(str(raw).strip())
            except (TypeError, ValueError):
                return jsonify({'error': 'sinceSeq 必须是整数'}), 400
        try:
            return jsonify(capture.get_manager().events(since_seq))
        except Exception as e:  # noqa: BLE001
            app.logger.exception('读取抓包事件失败')
            return jsonify({'error': '读取抓包事件失败'}), 500

    @app.get('/api/capture/saved')
    def capture_saved_list():
        project_id = request.args.get('projectId') or ''
        if not project_id:
            return jsonify({'error': '缺少 projectId'}), 400
        try:
            records = capture.get_manager().saved_list(project_id)
        except capture.CaptureError as e:
            return _capture_error(e)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('读取抓包保存记录失败')
            return jsonify({'error': '读取抓包保存记录失败'}), 500
        return jsonify({'records': records})

    @app.get('/api/capture/saved/<record_id>')
    def capture_saved_get(record_id):
        project_id = request.args.get('projectId') or None
        try:
            record = capture.get_manager().saved_get(record_id, project_id)
        except capture.CaptureError as e:
            return _capture_error(e)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('读取抓包保存记录失败')
            return jsonify({'error': '读取抓包保存记录失败'}), 500
        return jsonify({'record': record})

    @app.post('/api/capture/saved')
    def capture_saved_create():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        try:
            out = capture.get_manager().saved_create(payload)
        except capture.CaptureError as e:
            return _capture_error(e)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('保存抓包记录失败')
            return jsonify({'error': '保存抓包记录失败'}), 500
        created = bool(out.pop('created', False))
        return jsonify(out), (201 if created else 200)

    @app.put('/api/capture/saved/<record_id>')
    def capture_saved_update(record_id):
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        if not payload.get('projectId'):
            query_project = request.args.get('projectId')
            if query_project:
                payload = dict(payload)
                payload['projectId'] = query_project
        try:
            out = capture.get_manager().saved_update(record_id, payload)
        except capture.CaptureError as e:
            return _capture_error(e)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('更新抓包保存记录失败')
            return jsonify({'error': '更新抓包保存记录失败'}), 500
        return jsonify(out)

    @app.delete('/api/capture/saved/<record_id>')
    def capture_saved_delete(record_id):
        project_id = request.args.get('projectId') or ''
        if not project_id:
            return jsonify({'error': '缺少 projectId'}), 400
        try:
            out = capture.get_manager().saved_delete(record_id, project_id)
        except capture.CaptureError as e:
            return _capture_error(e)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('删除抓包保存记录失败')
            return jsonify({'error': '删除抓包保存记录失败'}), 500
        return jsonify(out)

    @app.delete('/api/capture/saved')
    def capture_saved_clear_project():
        project_id = request.args.get('projectId') or ''
        if not project_id:
            return jsonify({'error': '缺少 projectId'}), 400
        try:
            removed = capture.get_manager().saved_clear_project(project_id)
        except capture.CaptureError as e:
            return _capture_error(e)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('清空项目抓包保存记录失败')
            return jsonify({'error': '清空项目抓包保存记录失败'}), 500
        return jsonify({'ok': True, 'removed': removed})

    def _index_html_response():
        path = os.path.join(frontend_dir(), 'index.html')
        with open(path, 'r', encoding='utf-8') as f:
            html = f.read()
        meta = f'<meta name="postmax-token" content="{token}">'
        if _META_CHARSET in html:
            html = html.replace(_META_CHARSET, _META_CHARSET + '\n  ' + meta, 1)
        else:
            html = meta + html
        return Response(html, mimetype='text/html; charset=utf-8')

    @app.get('/')
    def index():
        return _index_html_response()

    @app.get('/<path:filename>')
    def assets(filename):
        # 上面没有匹配到的 /api/xxx 明确回 404，不去静态目录里瞎找 —— 
        # 否则一个拼错的接口会返回 HTML，前端解析 json 时报的错会非常难懂
        if filename == 'api' or filename.startswith('api/'):
            return jsonify({'error': f'没有这个接口：/{filename}'}), 404
        if filename == 'index.html':
            return _index_html_response()
        return send_from_directory(frontend_dir(), filename)

    return app
