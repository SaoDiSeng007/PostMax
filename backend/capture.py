"""抓包会话：浏览器进程 / CDP 连接 / 事件泵 / 内存状态机联动。

保存记录的校验与落库在 capture_store.py；这里只保留会话生命周期，
并把保存记录相关调用转发给 SavedRecordStore（旧 API 不变）。
"""
from __future__ import annotations

import copy
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from . import browser, config
from .capture_parse import (
    CaptureState,
    map_body_error,
    now_ms,
)
from .capture_store import (
    CaptureError,
    SavedRecordStore,
    _unique_record_name,  # noqa: F401 —— 测试 / 迁移脚本仍从 capture 取
    default_record_name,  # noqa: F401
    normalize_record_name,  # noqa: F401
    normalize_request,  # noqa: F401
    normalize_stored_record,  # noqa: F401
    summary_of,
)
from .cdp import CDPClosed, CDPConnection, CDPError, CDPTimeout


# ---------------------------------------------------------------------------
# CaptureManager
# ---------------------------------------------------------------------------

class CaptureManager:
    def __init__(self):
        self.lock = threading.RLock()
        self.store = SavedRecordStore()
        self.state = CaptureState()
        self.running = False
        self.browser_alive = False
        self.browser_path = ''
        self.browser_name = ''
        self.profile_dir = ''
        self.browser_pid = 0
        self.started_at = 0
        self.last_error = ''
        self.cdp = None
        self.reader = None
        self.processor = None
        self.watcher = None
        self._body_pool = None
        self._proc = None
        self._starting = False
        self._session_gen = 0
        self._stop_event = threading.Event()
        self._port = 0
        self._ws_url = ''
        self._page_sessions = set()
        self._target_to_session = {}

    # 便于测试 / 文档对应：把状态机里的字段挂到 Manager 上读
    @property
    def items(self):
        return self.state.items

    @property
    def seq(self):
        return self.state.seq

    @property
    def change_log(self):
        return self.state.change_log

    @property
    def pending(self):
        return self.state.pending

    @property
    def sessions(self):
        return self.state.sessions

    @property
    def body_bytes(self):
        return self.state.body_bytes

    # ---- 状态 / 事件 ----
    def status(self, project_id=None) -> dict:
        with self.lock:
            data = {
                'running': bool(self.running),
                'browserAlive': bool(self.browser_alive),
                'browserName': self.browser_name,
                'browserPath': self.browser_path,
                'profileDir': self.profile_dir,
                'browserPid': int(self.browser_pid or 0),
                'startedAt': int(self.started_at or 0),
                'seq': int(self.state.seq),
                'total': len(self.state.items),
                'lastError': self.last_error or '',
            }
        data['savedCount'] = self._saved_count(project_id) if project_id else 0
        return data

    def events(self, since_seq=None) -> dict:
        with self.lock:
            snap = self.state.events(since_seq)
            snap['running'] = bool(self.running)
            snap['browserAlive'] = bool(self.browser_alive)
            snap['startedAt'] = int(self.started_at or 0)
            snap['lastError'] = self.last_error or ''
            return snap

    # ---- 启动 / 停止 / 清理 ----
    def _open_cdp(self, ws_url: str):
        # 通过构造函数直接传入 on_close，避免先 start() 再赋值私有属性之间的断连漏回调窗口
        holder = {'cdp': None}

        def _closed(reason):
            conn = holder['cdp']
            if conn is not None:
                self._on_cdp_closed(conn, reason)

        cdp = CDPConnection(
            ws_url,
            on_warning=lambda msg: config.warn(msg),
            on_close=_closed,
        )
        holder['cdp'] = cdp
        cdp.start()
        try:
            self._init_targets(cdp)
        except Exception:
            try:
                cdp.close()
            except Exception:
                pass
            raise
        return cdp

    def _init_targets(self, cdp) -> None:
        with self.lock:
            self._page_sessions = set()
            self._target_to_session = {}
        try:
            cdp.call(None, 'Target.setDiscoverTargets', {'discover': True}, timeout=5.0)
        except CDPError:
            pass
        try:
            targets = cdp.call(None, 'Target.getTargets', {}, timeout=5.0)
        except CDPError:
            targets = {}
        infos = targets.get('targetInfos') if isinstance(targets, dict) else None
        for info in infos or []:
            if not isinstance(info, dict) or info.get('type') != 'page':
                continue
            target_id = info.get('targetId') or ''
            if not target_id:
                continue
            try:
                attached = cdp.call(
                    None,
                    'Target.attachToTarget',
                    {'targetId': target_id, 'flatten': True},
                    timeout=5.0,
                )
            except CDPError:
                continue
            session_id = attached.get('sessionId') if isinstance(attached, dict) else ''
            if session_id:
                self._register_page_session(cdp, session_id, target_id)
        try:
            cdp.call(
                None,
                'Target.setAutoAttach',
                {'autoAttach': True, 'waitForDebuggerOnStart': False, 'flatten': True},
                timeout=5.0,
            )
        except CDPError as e:
            config.warn(f'Target.setAutoAttach 失败：{e}')

    def _register_page_session(self, cdp, session_id: str, target_id: str = '') -> None:
        if not session_id:
            return
        with self.lock:
            if session_id in self._page_sessions:
                return
            if target_id:
                existing = self._target_to_session.get(target_id)
                if existing and existing != session_id and existing in self._page_sessions:
                    # 同一个页面已经由别的会话在抓了。真实 Chrome 里 _init_targets 手动
                    # attach 过的已有页面，Target.setAutoAttach 还会再送一次
                    # attachedToTarget；两个会话都开 Network.enable 的话，每个请求会被
                    # 上报两遍，列表里每条都出现两次。这里直接忽略重复会话。
                    return
                self._target_to_session[target_id] = session_id
            self._page_sessions.add(session_id)
            self.state._tab_alias(session_id)
        if cdp is not None:
            try:
                cdp.call(
                    session_id,
                    'Network.enable',
                    {
                        'maxTotalBufferSize': 33554432,
                        'maxResourceBufferSize': 4194304,
                        'maxPostDataSize': 2097152,
                    },
                    timeout=5.0,
                )
            except CDPError as e:
                config.warn(f'Network.enable 失败：{e}')
            except Exception as e:  # noqa: BLE001
                config.warn(f'Network.enable 失败：{e}')

    def start(self, browser_path: str = '') -> dict:
        with self.lock:
            if self.running or self._starting:
                raise CaptureError(409, '抓包已经在进行中')
            self._starting = True
        try:
            try:
                resolved = browser.resolve_browser(browser_path or '')
            except browser.BrowserNotFound as e:
                raise CaptureError(400, str(e)) from e
            profile = browser.profile_dir()
            exe = resolved['path']
            pid = 0
            port = 0
            ws_url = ''
            proc = None
            cdp = None
            reused = False

            # 1) 内存里还有停止但存活的浏览器：直接重连
            with self.lock:
                old_pid = int(self.browser_pid or 0)
                old_port = int(self._port or 0)
                old_exe = self.browser_path
                old_ws = self._ws_url
                old_alive = bool(self.browser_alive)
            if old_alive and old_pid and browser.process_alive(old_pid):
                candidate_ws = old_ws
                candidate_port = old_port
                if old_port:
                    version = browser.probe_version(old_port, timeout=1.0)
                    if version:
                        candidate_ws = version.get('webSocketDebuggerUrl') or candidate_ws
                        candidate_port = old_port
                if candidate_ws:
                    try:
                        cdp = self._open_cdp(candidate_ws)
                        reused = True
                        pid = old_pid
                        port = candidate_port
                        ws_url = candidate_ws
                        exe = old_exe or exe
                    except Exception:
                        cdp = None
                        try:
                            cdp and cdp.close()
                        except Exception:
                            pass

            # 2) session.json 记录的浏览器（后端重启后仍在）
            if not reused:
                sess = browser.read_session()
                if isinstance(sess, dict):
                    s_pid = sess.get('pid')
                    s_port = sess.get('port')
                    s_exe = str(sess.get('exe') or '')
                    s_ws = ''
                    try:
                        s_pid = int(s_pid or 0)
                        s_port = int(s_port or 0)
                    except (TypeError, ValueError):
                        s_pid, s_port = 0, 0
                    if s_port:
                        version = browser.probe_version(s_port, timeout=1.0)
                        if version:
                            s_ws = version.get('webSocketDebuggerUrl') or ''
                    if s_ws:
                        try:
                            cdp = self._open_cdp(s_ws)
                            reused = True
                            pid = s_pid
                            port = s_port
                            ws_url = s_ws
                            exe = s_exe or exe
                            if isinstance(sess.get('profileDir'), str) and sess.get('profileDir'):
                                profile = sess['profileDir']
                        except Exception:
                            if cdp is not None:
                                try:
                                    cdp.close()
                                except Exception:
                                    pass
                            cdp = None
                    if not reused:
                        try:
                            browser.close_browser_gracefully(
                                None, s_pid, s_exe, wait=0.5,
                                profile_dir=sess.get('profileDir') or None,
                            )
                        except Exception:
                            browser.clear_session()
                        # 用户手动指定了另一个浏览器路径时，重新解析出的 exe 优先
                        if browser_path:
                            exe = resolved['path']

            # 3) 全新启动
            if not reused:
                try:
                    info = browser.launch(exe, profile)
                except browser.BrowserNotFound as e:
                    raise CaptureError(400, str(e)) from e
                except browser.BrowserLaunchError as e:
                    raise CaptureError(502, f'抓包浏览器启动失败：{e}') from e
                proc = info.get('proc')
                port = int(info.get('port') or 0)
                ws_url = info.get('ws_url') or ''
                pid = int(info.get('pid') or 0)
                exe = info.get('exe') or exe
                try:
                    cdp = self._open_cdp(ws_url)
                except Exception as e:  # noqa: BLE001
                    try:
                        browser.close_browser_gracefully(None, pid, exe, wait=0.5, profile_dir=profile or None)
                    except Exception:
                        pass
                    try:
                        browser.terminate_process(proc)
                    except Exception:
                        pass
                    raise CaptureError(502, f'抓包浏览器启动失败：{e}') from e
                try:
                    browser.write_session({
                        'pid': pid,
                        'port': port,
                        'exe': exe,
                        'profileDir': profile,
                        'startedAt': now_ms(),
                    })
                except Exception as e:  # noqa: BLE001
                    config.warn(f'写入抓包浏览器 session.json 失败：{e}')

            with self.lock:
                self._session_gen += 1
                gen = self._session_gen
                self.cdp = cdp
                self.running = True
                self.browser_alive = True
                self.browser_path = exe
                self.browser_name = browser.name_from_path(exe)
                self.profile_dir = profile
                self.browser_pid = pid
                self._port = port
                self._ws_url = ws_url
                self._proc = proc
                self.started_at = now_ms()
                self.last_error = ''
                self._stop_event = threading.Event()
                self._body_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix='capture-body')
                # 注意：_page_sessions / _target_to_session 已在 _open_cdp -> _init_targets
                # 里填好（包括已有的页面会话），这里不能重置，否则启动瞬间正在进行的请求
                # 和后续事件会因为 session 不在集合里被漏抓 / 重复 Network.enable。
            self._start_processor(cdp, gen)
            self._start_watcher(pid, proc, gen)
            return {'reusedBrowser': reused, 'status': self.status()}
        except CaptureError:
            raise
        except Exception as e:  # noqa: BLE001
            raise CaptureError(500, f'启动抓包失败：{e}') from e
        finally:
            with self.lock:
                self._starting = False

    def _start_processor(self, cdp, gen: int) -> None:
        stop_event = self._stop_event

        def loop():
            last_sweep = time.monotonic()
            while not stop_event.is_set():
                with self.lock:
                    if self._session_gen != gen:
                        break
                event = cdp.get_event(timeout=0.2)
                if event is not None:
                    session_id, method, params = event
                    try:
                        self._handle_cdp_event(session_id, method, params, cdp)
                    except Exception as e:  # noqa: BLE001
                        config.warn(f'处理 CDP 事件失败（{method}）：{e}')
                now = time.monotonic()
                if now - last_sweep >= 1.0:
                    last_sweep = now
                    with self.lock:
                        try:
                            self.state.sweep()
                        except Exception as e:  # noqa: BLE001
                            config.warn(f'抓包条目超时收尾失败：{e}')
                if cdp.closed and cdp.events.empty():
                    break

        thread = threading.Thread(target=loop, name='capture-processor', daemon=True)
        self.processor = thread
        thread.start()

    def _start_watcher(self, pid: int, proc, gen: int) -> None:
        def loop():
            while True:
                with self.lock:
                    if self._session_gen != gen or not self.browser_alive or self.browser_pid != pid:
                        return
                if proc is not None:
                    try:
                        alive = proc.poll() is None
                    except Exception:
                        alive = False
                else:
                    alive = browser.process_alive(pid) if pid else False
                if not alive:
                    self._handle_browser_exit(gen, pid)
                    return
                time.sleep(1.0)

        thread = threading.Thread(target=loop, name='capture-watcher', daemon=True)
        self.watcher = thread
        thread.start()

    # ---- 会话收尾 ----
    def _reset_locked(self, *, mark_closed_error: bool = False) -> dict:
        """持锁复位会话字段，返回收尾需要的快照；IO / join 由调用方在锁外做。"""
        cdp = self.cdp
        pid = int(self.browser_pid or 0)
        exe = self.browser_path
        proc = self._proc
        stop_event = self._stop_event
        was_running = self.running
        self.running = False
        self.browser_alive = False
        self.browser_pid = 0
        self._proc = None
        self.cdp = None
        self._port = 0
        self._ws_url = ''
        self._session_gen += 1
        body_pool = self._body_pool
        self._body_pool = None
        if mark_closed_error and was_running:
            self.last_error = '浏览器已关闭'
        return {'cdp': cdp, 'pid': pid, 'exe': exe, 'proc': proc, 'stop_event': stop_event, 'body_pool': body_pool,
                'profile_dir': self.profile_dir}

    @staticmethod
    def _shutdown_pool(pool) -> None:
        if pool is None:
            return
        try:
            pool.shutdown(wait=False, cancel_futures=True)
        except Exception:
            pass

    def _run_action_guarded(self, action: dict, cdp, gen: int) -> None:
        # 后台工作线程执行慢 body 拉取前复核会话代次与运行状态，避免写回已停止/已重启会话
        with self.lock:
            if self._session_gen != gen or not self.running or self.cdp is not cdp:
                return
        self._run_action(action, cdp)

    def _join_threads(self, *, reader: bool = False) -> None:
        for name in ('processor', 'reader') if reader else ('processor',):
            thread = getattr(self, name, None)
            if thread is not None and thread is not threading.current_thread():
                thread.join(timeout=2.0)

    def _finish_teardown(self, snap: dict, *, close_browser: bool, wait: float = 2.0,
                         terminate_proc: bool = False, reader: bool = False) -> None:
        stop_event = snap.get('stop_event')
        try:
            stop_event.set()
        except Exception:
            pass
        self._shutdown_pool(snap.get('body_pool'))
        cdp = snap.get('cdp')
        pid = int(snap.get('pid') or 0)
        exe = snap.get('exe') or ''
        proc = snap.get('proc')
        if close_browser:
            if cdp is not None or pid:
                try:
                    browser.close_browser_gracefully(cdp, pid, exe, wait=wait, profile_dir=snap.get('profile_dir') or None)
                except Exception:
                    browser.clear_session()
            else:
                browser.clear_session()
        else:
            # 浏览器进程已经没了：不用再发 Browser.close，清掉连接和 session.json 即可
            if cdp is not None:
                try:
                    cdp.close()
                except Exception:
                    pass
            browser.clear_session()
        if terminate_proc and proc is not None:
            try:
                if proc.poll() is None:
                    browser.terminate_process(proc)
            except Exception:
                pass
        if cdp is not None:
            try:
                cdp.close()
            except Exception:
                pass
        self._join_threads(reader=reader)

    def _handle_browser_exit(self, gen: int, pid: int) -> None:
        with self.lock:
            if self._session_gen != gen:
                return
            snap = self._reset_locked(mark_closed_error=True)
        self._finish_teardown(snap, close_browser=False)

    def _on_cdp_closed(self, conn, reason: str) -> None:
        with self.lock:
            if self.cdp is not conn:
                return
            snap = self._reset_locked(mark_closed_error=True)
        self._finish_teardown(snap, close_browser=True, wait=1.0)

    def stop(self) -> dict:
        with self.lock:
            cdp = self.cdp
            self.running = False
            self.cdp = None
            stop_event = self._stop_event
            body_pool = self._body_pool
            self._body_pool = None
            proc = self._proc
            pid = int(self.browser_pid or 0)
            if self.browser_alive and pid:
                try:
                    alive = proc.poll() is None if proc is not None else browser.process_alive(pid)
                except Exception:
                    alive = False
                if not alive:
                    self.browser_alive = False
                    self.browser_pid = 0
                    self._proc = None
                    browser.clear_session()
        try:
            stop_event.set()
        except Exception:
            pass
        self._shutdown_pool(body_pool)
        if cdp is not None:
            try:
                cdp.close()
            except Exception:
                pass
        self._join_threads(reader=True)
        with self.lock:
            alive = bool(self.browser_alive)
        return {'ok': True, 'running': False, 'browserAlive': alive}

    def clear(self) -> dict:
        with self.lock:
            cleared = self.state.clear()
        return {'ok': True, 'cleared': cleared}

    def close_browser(self) -> dict:
        with self.lock:
            snap = self._reset_locked()
        self._finish_teardown(snap, close_browser=True, wait=2.0, terminate_proc=True)
        return {'ok': True, 'running': False, 'browserAlive': False}

    def shutdown(self) -> None:
        try:
            self._shutdown_inner()
        except Exception as e:  # noqa: BLE001
            config.warn(f'退出时关闭抓包浏览器失败：{e}')

    def _shutdown_inner(self) -> None:
        with self.lock:
            snap = self._reset_locked()
        # 进程重启后内存里没有 cdp / pid，只能靠 session.json 找回浏览器
        sess = browser.read_session()
        if isinstance(sess, dict):
            try:
                s_pid = int(sess.get('pid') or 0)
            except (TypeError, ValueError):
                s_pid = 0
            if not snap['pid']:
                snap['pid'] = s_pid
            if not snap['exe']:
                snap['exe'] = str(sess.get('exe') or '')
            cdp = snap['cdp']
            if cdp is None or getattr(cdp, 'closed', False):
                try:
                    s_port = int(sess.get('port') or 0)
                except (TypeError, ValueError):
                    s_port = 0
                if s_port:
                    version = browser.probe_version(s_port, timeout=0.5)
                    if version and version.get('webSocketDebuggerUrl'):
                        try:
                            temp = CDPConnection(version['webSocketDebuggerUrl'])
                            temp.start()
                            temp.call(None, 'Browser.close', {}, timeout=1.5)
                            temp.close()
                        except Exception:
                            pass
        self._finish_teardown(snap, close_browser=True, wait=2.0, terminate_proc=True)

    # ---- CDP 事件 ----
    def _handle_cdp_event(self, session_id, method, params, cdp=None) -> None:
        if method == 'Target.attachedToTarget':
            info = params.get('targetInfo') if isinstance(params.get('targetInfo'), dict) else {}
            sid = params.get('sessionId') or ''
            if sid and info.get('type') == 'page':
                self._register_page_session(cdp or self.cdp, sid, info.get('targetId') or '')
            return
        if method == 'Target.detachedFromTarget':
            sid = params.get('sessionId') or ''
            if sid:
                self._handle_detach(sid)
            return
        if method == 'Target.targetDestroyed':
            tid = params.get('targetId') or ''
            with self.lock:
                sid = self._target_to_session.get(tid)
            if sid:
                self._handle_detach(sid)
            return
        self.on_cdp_event(session_id, method, params, cdp=cdp)

    def _handle_detach(self, session_id: str) -> None:
        with self.lock:
            self._page_sessions.discard(session_id)
            for tid in [k for k, v in self._target_to_session.items() if v == session_id]:
                self._target_to_session.pop(tid, None)
            self.state.detach_session(session_id)

    def on_cdp_event(self, session_id, method, params, cdp=None) -> None:
        if not isinstance(method, str):
            return
        params = params if isinstance(params, dict) else {}
        if method == 'Target.attachedToTarget' or method == 'Target.detachedFromTarget' or method == 'Target.targetDestroyed':
            self._handle_cdp_event(session_id, method, params, cdp)
            return
        with self.lock:
            actions = self.state.handle_event(session_id, method, params)
            pool = self._body_pool
            gen = self._session_gen
        if not actions:
            return
        conn = cdp if cdp is not None else self.cdp
        for action in actions:
            if pool is None:
                # 未开启抓包会话的直接单测调用：保持同步行为
                self._run_action(action, conn)
                continue
            # 抓包会话中：把会阻塞等待浏览器的 cdp.call 放到有界工作池，
            # processor 线程只消费事件入内存状态机，杜绝被慢响应卡住导致 CDP 事件队列溢出丢包。
            try:
                pool.submit(self._run_action_guarded, action, conn, gen)
            except RuntimeError:
                pass  # 会话停止、线程池已关闭：直接丢弃本次拉 body 任务

    def _run_action(self, action: dict, cdp) -> None:
        kind = action.get('action')
        item_id = action.get('itemId')
        request_id = action.get('requestId')
        session_id = action.get('session') or None
        if kind == 'getRequestPostData':
            try:
                if cdp is None:
                    raise CDPClosed('CDP 连接不可用')
                result = cdp.call(session_id, 'Network.getRequestPostData', {'requestId': request_id}, timeout=5.0)
            except CDPTimeout:
                with self.lock:
                    self.state.apply_request_post_data_error(item_id, 'unavailable')
                return
            except Exception:  # noqa: BLE001
                with self.lock:
                    self.state.apply_request_post_data_error(item_id, 'unavailable')
                return
            with self.lock:
                self.state.apply_request_post_data(item_id, result)
            return
        if kind == 'getResponseBody':
            with self.lock:
                item = self.state.get(item_id)
                from_cache = bool(item and item.get('fromCache'))
            try:
                if cdp is None:
                    raise CDPClosed('CDP 连接不可用')
                result = cdp.call(session_id, 'Network.getResponseBody', {'requestId': request_id}, timeout=5.0)
            except CDPTimeout:
                with self.lock:
                    self.state.apply_response_body_error(item_id, 'timeout')
                return
            except Exception as e:  # noqa: BLE001
                reason = map_body_error(str(e), from_cache)
                with self.lock:
                    self.state.apply_response_body_error(item_id, reason)
                return
            if isinstance(result, dict):
                body_text = result.get('body')
                base64_encoded = bool(result.get('base64Encoded'))
            else:
                body_text, base64_encoded = None, False
            with self.lock:
                self.state.apply_response_body(item_id, body_text, base64_encoded)

    # ---- 保存记录（落库在 capture_store.SavedRecordStore；这里只管内存条目的 savedId 联动） ----

    def _saved_count(self, project_id) -> int:
        return self.store.count(project_id)

    def saved_list(self, project_id) -> list:
        return [summary_of(r) for r in self.store.list(project_id)]

    def saved_get(self, record_id: str, project_id=None) -> dict:
        return self.store.get(record_id, project_id)

    def saved_create(self, payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise CaptureError(400, '请求体必须是 JSON 对象')
        source_item_id = payload.get('sourceItemId')
        if source_item_id is None:
            source_item_id = ''
        if not isinstance(source_item_id, str):
            raise CaptureError(400, 'sourceItemId 必须是字符串')

        raw = None
        item_saved_id = ''
        if source_item_id:
            with self.lock:
                item = self.state.get(source_item_id)
                if item is not None:
                    raw = copy.deepcopy(item)
                    item_saved_id = item.get('savedId') or ''
        out = self.store.create(payload, raw_item=raw, item_saved_id=item_saved_id)
        if source_item_id:
            with self.lock:
                self.state.set_saved_id(source_item_id, out['itemSavedId'])
        return out

    def saved_update(self, record_id: str, payload: dict) -> dict:
        return self.store.update(record_id, payload)

    def saved_delete(self, record_id: str, project_id: str) -> dict:
        result = self.store.delete(record_id, project_id)
        if result['removed'] or not result['remainsElsewhere']:
            with self.lock:
                self.state.clear_saved_id_for_record(record_id)
        return {'ok': True}

    def saved_clear_project(self, project_id: str) -> int:
        removed_records = self.store.clear_project(project_id)
        removed_ids = {r.get('id') for r in removed_records if isinstance(r, dict)}
        if removed_ids:
            with self.lock:
                for item in self.state.items.values():
                    if item.get('savedId') in removed_ids:
                        item['savedId'] = ''
                        self.state._log_change(item['id'])
        return len(removed_records)


# ---------------------------------------------------------------------------
# 单例
# ---------------------------------------------------------------------------

_manager = None
_manager_lock = threading.Lock()


def get_manager() -> CaptureManager:
    global _manager
    with _manager_lock:
        if _manager is None:
            _manager = CaptureManager()
        return _manager


def reset_manager() -> CaptureManager:
    global _manager
    with _manager_lock:
        _manager = CaptureManager()
        return _manager


def shutdown() -> None:
    global _manager
    with _manager_lock:
        mgr = _manager
    if mgr is None:
        mgr = CaptureManager()
    mgr.shutdown()
