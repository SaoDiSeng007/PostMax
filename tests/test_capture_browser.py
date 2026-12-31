"""抓包浏览器探测、启动参数、等待逻辑、进程清理测试（不启动真实浏览器）。"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from unittest import mock

from backend import browser, config, storage


class FakeProc:
    def __init__(self, pid=4321, returncode=None):
        self.pid = pid
        self.returncode = returncode
        self.terminated = False
        self.killed = False
        self.waits = []

    def poll(self):
        return self.returncode

    def terminate(self):
        self.terminated = True
        self.returncode = 0

    def kill(self):
        self.killed = True
        self.returncode = -9

    def wait(self, timeout=None):
        self.waits.append(timeout)
        return self.returncode


class BrowserTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-browser-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)

    def make_exe(self, name: str) -> str:
        path = os.path.join(self.dir, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(b'MZ')
        # 测试造的是假 MZ 文件：给像浏览器的路径补上伪造版本信息，验证品牌校验逻辑
        fake_ver = (
            {'FileDescription': 'Google Chrome', 'ProductName': 'Google Chrome'}
            if os.path.basename(name).lower() in ('chrome.exe', 'msedge.exe', 'chromium-browser.exe')
            else {}
        )
        if not hasattr(self, '_ver_table'):
            self._ver_table = {}
            patcher = mock.patch.object(
                browser, '_windows_version_strings', side_effect=lambda p: self._ver_table.get(p, {})
            )
            patcher.start()
            self.addCleanup(patcher.stop)
        self._ver_table[path] = fake_ver
        return path


class TestDetection(BrowserTestBase):
    def test_resolve_explicit_missing(self):
        missing = os.path.join(self.dir, 'nope', 'chrome.exe')
        with self.assertRaises(browser.BrowserNotFound) as ctx:
            browser.resolve_browser(missing)
        self.assertIn(f'找不到浏览器：{missing}', str(ctx.exception))
        self.assertIn('设置 → 抓包', str(ctx.exception))

    def test_resolve_explicit_existing_name_from_filename(self):
        chrome = self.make_exe('Chrome/chrome.exe')
        self.assertEqual(browser.resolve_browser(chrome), {'name': 'Chrome', 'path': chrome})
        edge = self.make_exe('Edge/msedge.exe')
        self.assertEqual(browser.resolve_browser(edge), {'name': 'Edge', 'path': edge})
        other = self.make_exe('Other/chromium-browser.exe')
        self.assertEqual(browser.resolve_browser(other)['name'], 'Chromium')

    def test_resolve_explicit_rejects_non_browser_exe(self):
        notepad = self.make_exe('Other/notepad.exe')
        with self.assertRaises(browser.BrowserNotFound) as ctx:
            browser.resolve_browser(notepad)
        self.assertIn('Chromium 内核浏览器', str(ctx.exception))
        # 位于探测到的安装目录下的非标准文件名放行
        in_dir = self.make_exe('Edge/launcher.exe')
        with mock.patch.object(browser, '_candidate_paths', return_value=[{'name': 'Edge', 'path': os.path.join(self.dir, 'Edge', 'msedge.exe')}]):
            self.assertEqual(browser.resolve_browser(in_dir)['path'], in_dir)

    def test_resolve_auto_first_existing_in_order(self):
        missing = os.path.join(self.dir, 'missing.exe')
        existing = self.make_exe('found/chrome.exe')
        candidates = [
            {'name': 'Chrome', 'path': missing},
            {'name': 'Edge', 'path': existing},
        ]
        with mock.patch.object(browser, '_candidate_paths', return_value=candidates):
            self.assertEqual(browser.resolve_browser(''), {'name': 'Edge', 'path': existing})

    def test_resolve_auto_none_found(self):
        with mock.patch.object(browser, '_candidate_paths', return_value=[{'name': 'Chrome', 'path': os.path.join(self.dir, 'no.exe')}]):
            with self.assertRaises(browser.BrowserNotFound) as ctx:
                browser.resolve_browser('')
        self.assertEqual(str(ctx.exception), '没找到 Chrome 或 Edge，请到「设置 → 抓包」里指定浏览器路径')

    @unittest.skipUnless(os.name == 'nt', 'Windows 探测顺序')
    def test_windows_detection_order_and_exists(self):
        pf = os.path.join(self.dir, 'pf')
        pf86 = os.path.join(self.dir, 'pf86')
        local = os.path.join(self.dir, 'local')
        with mock.patch.dict(os.environ, {'ProgramFiles': pf, 'ProgramFiles(x86)': pf86, 'LocalAppData': local}):
            with mock.patch.object(browser, '_registry_browser_paths', return_value=[]):
                # 只创建 Edge 的 ProgramFiles(x86) 和 Chrome 的 LocalAppData
                edge = os.path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
                chrome_local = os.path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')
                for path in (edge, chrome_local):
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                    with open(path, 'wb') as f:
                        f.write(b'MZ')
                entries = browser.detect_browsers()
        paths = [e['path'] for e in entries]
        expected_chrome = [
            os.path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            os.path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            chrome_local,
        ]
        expected_edge = [
            edge,
            os.path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        ]
        self.assertEqual(paths[:5], expected_chrome + expected_edge)
        by_path = {e['path']: e for e in entries}
        self.assertTrue(by_path[chrome_local]['exists'])
        self.assertTrue(by_path[edge]['exists'])
        self.assertFalse(by_path[expected_chrome[0]]['exists'])
        self.assertEqual(by_path[edge]['name'], 'Edge')
        self.assertEqual(by_path[chrome_local]['name'], 'Chrome')
        # 自动探测顺序：Chrome 优先于 Edge（按候选顺序，chrome_local 在 Edge 之前）
        with mock.patch.dict(os.environ, {'ProgramFiles': pf, 'ProgramFiles(x86)': pf86, 'LocalAppData': local}):
            with mock.patch.object(browser, '_registry_browser_paths', return_value=[]):
                resolved = browser.resolve_browser('')
        self.assertEqual(resolved, {'name': 'Chrome', 'path': chrome_local})

    def test_registry_paths_non_windows_returns_empty(self):
        with mock.patch.object(browser.os, 'name', 'posix'):
            self.assertEqual(browser._registry_browser_paths(), [])


class TestLaunchArgsAndPorts(BrowserTestBase):
    def test_build_launch_args(self):
        args = browser.build_launch_args('/path/chrome', 5555, '/tmp/profile')
        self.assertEqual(args[0], '/path/chrome')
        self.assertIn('--remote-debugging-port=5555', args)
        self.assertIn('--remote-allow-origins=http://127.0.0.1:5555', args)
        self.assertIn('--user-data-dir=/tmp/profile', args)
        for flag in ('--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble'):
            self.assertIn(flag, args)
        self.assertIn('--disable-features=msEdgeFRE,msEdgeSidebarV2,msUndersideButton', args)
        self.assertEqual(args[-1], 'about:blank')
        self.assertNotIn('--headless', args)
        # 端口 0 启动
        args0 = browser.build_launch_args('/path/chrome', 0, '/tmp/profile')
        self.assertIn('--remote-debugging-port=0', args0)
        self.assertIn('--remote-allow-origins=http://127.0.0.1:0', args0)

    def test_read_devtools_active_port(self):
        profile = os.path.join(self.dir, 'profile')
        os.makedirs(profile, exist_ok=True)
        self.assertIsNone(browser.read_devtools_active_port(profile))
        with open(os.path.join(profile, 'DevToolsActivePort'), 'w', encoding='utf-8') as f:
            f.write('51234\n/devtools/browser/abc\n')
        self.assertEqual(browser.read_devtools_active_port(profile), 51234)
        with open(os.path.join(profile, 'DevToolsActivePort'), 'w', encoding='utf-8') as f:
            f.write('not-a-port\n')
        self.assertIsNone(browser.read_devtools_active_port(profile))

    def test_wait_devtools_active_port(self):
        profile = os.path.join(self.dir, 'profile')
        os.makedirs(profile, exist_ok=True)
        with self.assertRaises(browser.BrowserLaunchError) as ctx:
            browser.wait_devtools_active_port(profile, FakeProc(), timeout=0.05, poll_interval=0.01)
        self.assertEqual(str(ctx.exception), '等待调试端口超时')
        with self.assertRaises(browser.BrowserLaunchError) as ctx:
            browser.wait_devtools_active_port(profile, FakeProc(returncode=3), timeout=0.05, poll_interval=0.01)
        self.assertEqual(str(ctx.exception), '进程已退出（退出码 3）')

    def test_wait_version(self):
        answers = [None, None, {'webSocketDebuggerUrl': 'ws://127.0.0.1:1/devtools/browser/x'}]
        calls = []

        def getter(port):
            calls.append(port)
            return answers.pop(0) if answers else None

        version = browser.wait_version(5555, FakeProc(), timeout=1.0, poll_interval=0.01, version_getter=getter)
        self.assertEqual(version['webSocketDebuggerUrl'], 'ws://127.0.0.1:1/devtools/browser/x')
        self.assertEqual(calls, [5555, 5555, 5555])

    def test_wait_version_timeout_and_exit(self):
        with self.assertRaises(browser.BrowserLaunchError) as ctx:
            browser.wait_version(1, FakeProc(), timeout=0.05, poll_interval=0.01, version_getter=lambda p: None)
        self.assertEqual(str(ctx.exception), '等待调试端口超时')
        with self.assertRaises(browser.BrowserLaunchError) as ctx:
            browser.wait_version(1, FakeProc(returncode=7), timeout=0.05, poll_interval=0.01, version_getter=lambda p: None)
        self.assertEqual(str(ctx.exception), '进程已退出（退出码 7）')

    def test_pick_free_port(self):
        port = browser.pick_free_port()
        self.assertTrue(1024 <= port <= 65535)


class TestLaunchFlow(BrowserTestBase):
    def test_launch_port_zero_success(self):
        exe = self.make_exe('Chrome/chrome.exe')
        profile = os.path.join(self.dir, 'capture', 'profile')
        os.makedirs(profile, exist_ok=True)
        with open(os.path.join(profile, 'DevToolsActivePort'), 'w', encoding='utf-8') as f:
            f.write('1\nstale\n')
        procs = []
        calls = []

        def fake_popen(args, **kwargs):
            proc = FakeProc(pid=4321)
            procs.append(proc)
            calls.append((args, kwargs))
            return proc

        seen_ports = []

        def getter(port):
            seen_ports.append(port)
            return {'webSocketDebuggerUrl': f'ws://127.0.0.1:{port}/devtools/browser/abc'}

        info = browser.launch(
            exe, profile, startup_timeout=0.5, popen=fake_popen,
            version_getter=getter, port_reader=lambda p: 5555, poll_interval=0.01,
        )
        self.assertEqual(info['port'], 5555)
        self.assertEqual(info['ws_url'], 'ws://127.0.0.1:5555/devtools/browser/abc')
        self.assertEqual(info['pid'], 4321)
        self.assertEqual(info['proc'], procs[0])
        self.assertEqual(seen_ports, [5555])
        self.assertEqual(len(calls), 1)
        args = calls[0][0]
        self.assertIn('--remote-debugging-port=0', args)
        self.assertIn(f'--user-data-dir={profile}', args)
        self.assertEqual(calls[0][1]['stdout'], __import__('subprocess').DEVNULL)
        if os.name == 'nt':
            self.assertTrue(calls[0][1]['creationflags'] & getattr(__import__('subprocess'), 'CREATE_NO_WINDOW', 0))

    def test_launch_falls_back_to_fixed_port(self):
        exe = self.make_exe('Edge/msedge.exe')
        profile = os.path.join(self.dir, 'profile')
        procs = []
        calls = []

        def fake_popen(args, **kwargs):
            proc = FakeProc(pid=100 + len(procs))
            procs.append(proc)
            calls.append(args)
            return proc

        def getter(port):
            return {'webSocketDebuggerUrl': f'ws://127.0.0.1:{port}/devtools/browser/abc'}

        info = browser.launch(
            exe, profile, startup_timeout=0.05, popen=fake_popen,
            version_getter=getter, port_reader=lambda p: None,
            poll_interval=0.01, port_picker=lambda: 6123,
        )
        self.assertEqual(info['port'], 6123)
        self.assertEqual(len(calls), 2)
        self.assertIn('--remote-debugging-port=0', calls[0])
        self.assertIn('--remote-debugging-port=6123', calls[1])
        self.assertIn('--remote-allow-origins=http://127.0.0.1:6123', calls[1])
        self.assertTrue(procs[0].terminated)
        self.assertEqual(info['proc'], procs[1])

    def test_launch_process_exit_early_no_fallback(self):
        exe = self.make_exe('Chrome/chrome.exe')
        profile = os.path.join(self.dir, 'profile')
        calls = []

        def fake_popen(args, **kwargs):
            calls.append(args)
            return FakeProc(pid=999, returncode=3)

        with self.assertRaises(browser.BrowserLaunchError) as ctx:
            browser.launch(exe, profile, startup_timeout=0.5, popen=fake_popen, poll_interval=0.01)
        self.assertEqual(str(ctx.exception), '进程已退出（退出码 3）')
        self.assertEqual(len(calls), 1)

    def test_launch_fixed_port_retries_when_port_stolen(self):
        # 固定端口被别的进程抢走：浏览器进程立刻退出，换一个端口再试
        exe = self.make_exe('Chrome/chrome.exe')
        profile = os.path.join(self.dir, 'profile')
        calls = []
        ports = [6123, 6124]
        procs = []

        def fake_popen(args, **kwargs):
            calls.append(args)
            port = int(next(a for a in args if a.startswith('--remote-debugging-port=')).split('=')[1])
            if port == 6123:
                proc = FakeProc(pid=500, returncode=21)
            else:
                proc = FakeProc(pid=501)
            procs.append(proc)
            return proc

        def getter(port):
            return {'webSocketDebuggerUrl': f'ws://127.0.0.1:{port}/devtools/browser/abc'}

        info = browser.launch(
            exe, profile, startup_timeout=0.05, popen=fake_popen,
            version_getter=getter, port_reader=lambda p: None,
            poll_interval=0.01, port_picker=lambda: ports.pop(0),
        )
        self.assertEqual(info['port'], 6124)
        self.assertEqual(len(calls), 3, 'port=0 一次 + 6123 失败 + 6124 成功')
        self.assertEqual(info['proc'], procs[-1])

    def test_launch_popen_exception(self):
        exe = self.make_exe('Chrome/chrome.exe')
        profile = os.path.join(self.dir, 'profile')

        def fake_popen(args, **kwargs):
            raise OSError('access denied')

        with self.assertRaises(browser.BrowserLaunchError) as ctx:
            browser.launch(exe, profile, startup_timeout=0.1, popen=fake_popen, poll_interval=0.01)
        self.assertIn('启动浏览器进程失败', str(ctx.exception))

    def test_launch_missing_exe(self):
        with self.assertRaises(browser.BrowserLaunchError) as ctx:
            browser.launch(os.path.join(self.dir, 'no.exe'), os.path.join(self.dir, 'p'))
        self.assertIn('找不到浏览器', str(ctx.exception))

    def test_launch_second_attempt_failure_terminates_proc(self):
        exe = self.make_exe('Chrome/chrome.exe')
        profile = os.path.join(self.dir, 'profile')
        procs = []

        def fake_popen(args, **kwargs):
            proc = FakeProc(pid=10 + len(procs))
            procs.append(proc)
            return proc

        with self.assertRaises(browser.BrowserLaunchError) as ctx:
            browser.launch(
                exe, profile, startup_timeout=0.03, popen=fake_popen,
                version_getter=lambda port: None, port_reader=lambda p: None,
                poll_interval=0.005, port_picker=lambda: 6123,
            )
        self.assertEqual(str(ctx.exception), '等待调试端口超时')
        self.assertEqual(len(procs), 2)
        self.assertTrue(procs[0].terminated)
        self.assertTrue(procs[1].terminated)


class TestSessionAndProcess(BrowserTestBase):
    def test_session_roundtrip(self):
        self.assertIsNone(browser.read_session())
        browser.write_session({'pid': 1, 'port': 2, 'exe': 'x'})
        self.assertEqual(browser.read_session(), {'pid': 1, 'port': 2, 'exe': 'x'})
        self.assertTrue(os.path.exists(browser.session_file()))
        browser.clear_session()
        self.assertIsNone(browser.read_session())
        browser.clear_session()  # 幂等

    def test_process_alive_basics(self):
        self.assertFalse(browser.process_alive(0))
        self.assertFalse(browser.process_alive(None))
        self.assertTrue(browser.process_alive(os.getpid()))

    def test_terminate_recorded_pid_refuses_mismatched_exe(self):
        with mock.patch.object(browser, 'process_alive', return_value=True):
            with mock.patch.object(browser, 'process_exe', return_value=r'C:\Other\chrome.exe'):
                with mock.patch.object(browser.subprocess, 'run') as run:
                    self.assertFalse(browser.terminate_recorded_pid(1234, r'C:\Program Files\Chrome\chrome.exe'))
                    run.assert_not_called()
            with mock.patch.object(browser, 'process_exe', return_value=None):
                with mock.patch.object(browser.subprocess, 'run') as run:
                    self.assertFalse(browser.terminate_recorded_pid(1234, r'C:\Program Files\Chrome\chrome.exe'))
                    run.assert_not_called()

    @unittest.skipUnless(os.name == 'nt', 'Windows taskkill 路径')
    def test_terminate_recorded_pid_matching_exe(self):
        exe = r'C:\Program Files\Chrome\chrome.exe'
        with mock.patch.object(browser, 'process_alive', side_effect=[True, False, False]):
            with mock.patch.object(browser, 'process_exe', return_value=exe):
                with mock.patch.object(browser.subprocess, 'run') as run:
                    self.assertTrue(browser.terminate_recorded_pid(1234, exe))
                    self.assertEqual(run.call_args[0][0], ['taskkill', '/PID', '1234', '/T', '/F'])

    def test_close_browser_gracefully_sends_browser_close(self):
        calls = []

        class FakeCDP:
            closed = False

            def call(self, session, method, params=None, timeout=5.0):
                calls.append((session, method, params))

        browser.write_session({'pid': 0, 'port': 1, 'exe': 'x'})
        result = browser.close_browser_gracefully(FakeCDP(), 0, 'x', wait=0.05)
        self.assertTrue(result)
        self.assertEqual(calls, [(None, 'Browser.close', {})])
        self.assertIsNone(browser.read_session())

    def test_close_browser_gracefully_handles_closed_cdp(self):
        class ClosedCDP:
            closed = True

            def call(self, *args, **kwargs):
                raise AssertionError('closed cdp 不应再调用')

        self.assertTrue(browser.close_browser_gracefully(ClosedCDP(), 0, '', wait=0.01))


if __name__ == '__main__':
    unittest.main()
