"""PostMax 后端应用。

一个进程同时干三件事：转发请求、读写数据文件、把前端静态文件发出去。
因为前后端同源，前端直接 fetch('/api/...') 就行，不用处理跨域。
"""
from __future__ import annotations

import os
import select
import socket
import sys
import time

from flask import Flask, jsonify, request, send_from_directory

from . import history, jobs, proxy, storage
from .engine import executor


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

    # 启动时做一次数据迁移（v1 → v2）：把旧 data.json 里的 planRuns / history
    # 搬到各自文件。幂等：没有可搬的键时什么都不做。
    try:
        storage.migrate()
    except Exception:
        app.logger.exception('数据迁移失败（继续启动，旧数据仍在 data.json 里）')

    @app.after_request
    def disable_cache(resp):
        """静态文件禁用缓存。

        前端是无构建的，改完代码直接 F5 —— 没有构建步骤帮你换文件名打断缓存，
        那就只能靠禁缓存，否则改了没生效还得怀疑人生。
        接口响应不做这个处理。
        """
        if not request.path.startswith('/api/'):
            resp.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate'
            resp.headers['Pragma'] = 'no-cache'
            resp.headers['Expires'] = '0'
        return resp

    @app.get('/api/health')
    def health():
        return jsonify({'ok': True, 'dataFile': storage.data_file()})

    @app.get('/api/state')
    def get_state():
        try:
            return jsonify(storage.load())
        except Exception as e:
            app.logger.exception('读取数据失败')
            return jsonify({'error': f'读取数据失败：{e}'}), 500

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
            return jsonify({'error': f'读取版本信息失败：{e}'}), 500

    @app.put('/api/state')
    def put_state():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        try:
            result = storage.save(payload)
        except storage.Conflict as e:
            # 409 的两种具体原因：说清楚是「哪几个字段」还是「文件被绕过接口改过」，
            # 前端才能给出对应的出路（载入磁盘 / 用我的覆盖），而不是一句「冲突了」
            message = (
                '这份数据被另一个窗口改过，这几个字段对不上'
                if e.reason == 'keys'
                else '数据文件在程序背后被改过（手工编辑或别的程序写入）'
            )
            return jsonify({
                'error': message,
                'conflict': True,
                'reason': e.reason,
                'keys': e.keys,
            }), 409
        except Exception as e:
            # 落盘失败意味着这次改动丢了，更得把真实原因说清楚，
            # 而不是让 Flask 回一张前端解析不了的 HTML 500
            app.logger.exception('写入数据失败')
            return jsonify({'error': f'写入数据失败：{e}'}), 500

        if result is None:
            # 盘上的 revision 比这次提交的基线新 —— 另一个实例改过。
            # 这里不写，让前端决定「载入磁盘」还是「用我的覆盖」（带 force 重发）
            return jsonify({'error': '这份数据被另一个窗口改过', 'conflict': True, 'reason': 'revision'}), 409

        return jsonify(result)

    @app.post('/api/execute')
    def do_execute():
        """单次执行（无状态）：前置脚本 → 转发 → 断言 → 提取 → 后置脚本。

        成功后由后端写一条历史；变量写回仍由前端按现有 setEnvVar 规则处理。
        """
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        req = payload.get('request')
        if not isinstance(req, dict):
            return jsonify({'error': '缺少 request'}), 400
        scripts = payload.get('scripts')
        if scripts is not None and not isinstance(scripts, dict):
            return jsonify({'error': 'scripts 必须是对象'}), 400
        vars_table = payload.get('vars')
        if vars_table is not None and not isinstance(vars_table, dict):
            return jsonify({'error': 'vars 必须是对象'}), 400
        settings = payload.get('settings')
        if settings is not None and not isinstance(settings, dict):
            return jsonify({'error': 'settings 必须是对象'}), 400
        try:
            out = executor.execute_request(
                req,
                scripts or {},
                vars_table or {},
                settings or {},
                client_check=client_gone,
            )
        except (proxy.ClientGone, proxy.RunCancelled):
            return jsonify({'error': '客户端已断开，本次请求已终止'}), 499
        except Exception as e:  # noqa: BLE001
            app.logger.exception('执行请求时出现未预期的错误')
            return jsonify({'error': f'后端处理出错：{e}'}), 500

        response = out.get('response')
        meta = payload.get('meta')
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
                    'request': snapshot,
                    'detail': response,
                    'assertions': out.get('assertions') or [],
                    'extracts': out.get('extracts') or [],
                }
                out['historyId'] = history.add(entry)
            except Exception:  # noqa: BLE001 - 历史落盘失败不影响这次发送结果
                app.logger.exception('写入历史失败')
        return jsonify(out)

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
        vars_table = payload.get('vars')
        if vars_table is not None and not isinstance(vars_table, dict):
            return jsonify({'error': 'vars 必须是对象'}), 400
        req = payload.get('request')
        if req is not None and not isinstance(req, dict):
            return jsonify({'error': 'request 必须是对象'}), 400
        resp = payload.get('response')
        if resp is not None and not isinstance(resp, dict):
            resp = None
        try:
            out = executor.run_script_endpoint(phase, code or '', vars_table or {}, req, resp)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('执行脚本时出现未预期的错误')
            return jsonify({'error': f'后端处理出错：{e}'}), 500
        return jsonify(out)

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
        try:
            entries = history.list_entries(request.args.get('projectId') or None)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('读取历史失败')
            return jsonify({'error': f'读取历史失败：{e}'}), 500
        return jsonify({'entries': entries})

    @app.delete('/api/history')
    def clear_history():
        project_id = request.args.get('projectId') or None
        try:
            removed = history.clear(project_id)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('清空历史失败')
            return jsonify({'error': f'清空历史失败：{e}'}), 500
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
            return jsonify({'error': f'导入历史失败：{e}'}), 500
        return jsonify({'ok': True, 'added': added})

    @app.get('/api/history/export')
    def export_history():
        project_id = request.args.get('projectId') or None
        try:
            entries = history.list_entries(project_id)
        except Exception as e:  # noqa: BLE001
            app.logger.exception('导出历史失败')
            return jsonify({'error': f'导出历史失败：{e}'}), 500
        return jsonify({'entries': entries})

    @app.post('/api/proxy')
    def do_proxy():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({'error': '请求体必须是 JSON 对象'}), 400
        try:
            return jsonify(proxy.forward(payload, client_check=client_gone))
        except proxy.ClientGone:
            # 客户端自己走了（多半是点了「终止」）。上游连接已经掐掉，这一轮到此为止；
            # 响应没人在等，回什么都不重要，但别让它落进下面那个兜底 500 里报成「工具出错」
            return jsonify({'error': '客户端已断开，本次请求已终止'}), 499
        except proxy.ProxyError as e:
            # 502：是上游请求失败，不是这个服务本身出错
            return jsonify({'error': str(e)}), 502
        except Exception as e:
            # 兜底：任何没预料到的异常也回 JSON。
            # 否则 Flask 默认返回一张 HTML 错误页，前端拿去 JSON.parse 会报出
            # 一个和真实原因毫无关系的错，白白浪费排查时间。
            app.logger.exception('转发时出现未预期的错误')
            return jsonify({'error': f'后端处理出错：{e}'}), 500

    @app.get('/')
    def index():
        return send_from_directory(frontend_dir(), 'index.html')

    @app.get('/<path:filename>')
    def assets(filename):
        # 上面没有匹配到的 /api/xxx 明确回 404，不去静态目录里瞎找 —— 
        # 否则一个拼错的接口会返回 HTML，前端解析 json 时报的错会非常难懂
        if filename == 'api' or filename.startswith('api/'):
            return jsonify({'error': f'没有这个接口：/{filename}'}), 404
        return send_from_directory(frontend_dir(), filename)

    return app
