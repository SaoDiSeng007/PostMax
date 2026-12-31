"""安全加固：只接受本机来源（Host / Origin）的请求，抓包浏览器路径白名单。"""
from __future__ import annotations

import os
import shutil
import tempfile
import unittest
from unittest import mock

from backend import browser, config, jobs, proxy
from backend.repo import projects as projects_repo
from backend.app import create_app, host_of_header, origin_allowed
from backend.engine import executor


class SecurityTestBase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix='posmax-sec-')
        patcher = mock.patch.object(config, 'base_dir', lambda: self.dir)
        patcher.start()
        self.addCleanup(patcher.stop)
        jobs.reset_manager()
        self.addCleanup(jobs.reset_manager)
        self.addCleanup(shutil.rmtree, self.dir, ignore_errors=True)
        self.client = create_app().test_client()


class TestLocalOriginGuard(SecurityTestBase):
    def test_foreign_host_is_rejected(self):
        # DNS rebinding：攻击者域名解析到 127.0.0.1 后，Host 头带的是攻击者域名
        out = self.client.get('/api/bootstrap', headers={'Host': 'evil.test'})
        self.assertEqual(out.status_code, 403)
        self.assertIn('本机', out.get_json()['error'])
        out2 = self.client.put('/api/state', json={'force': True, 'projects': []}, headers={'Host': 'evil.test:5000'})
        self.assertEqual(out2.status_code, 403)

    def test_foreign_origin_is_rejected(self):
        with mock.patch.object(executor, 'execute_request') as run:
            out = self.client.post(
                '/api/execute', json={'request': {'url': 'http://x.test/'}},
                headers={'Origin': 'http://evil.test'},
            )
        self.assertEqual(out.status_code, 403)
        self.assertEqual(out.get_json()['error'], '不接受跨站请求')
        run.assert_not_called()

    def test_opaque_origin_is_rejected(self):
        # file:// / sandbox iframe 发出来的 Origin 是字符串 null
        out = self.client.post(
            '/api/execute', json={'request': {'url': 'http://x.test/'}},
            headers={'Origin': 'null'},
        )
        self.assertEqual(out.status_code, 403)

    def test_local_host_and_origin_pass(self):
        self.assertEqual(self.client.get('/api/bootstrap', headers={'Host': 'localhost:5000'}).status_code, 200)
        self.assertEqual(self.client.get('/api/bootstrap', headers={'Host': '127.0.0.1:5000'}).status_code, 200)
        self.assertEqual(self.client.get('/api/bootstrap', headers={'Host': '[::1]:5000'}).status_code, 200)
        fake = {'status': 200, 'statusText': 'OK', 'headers': [], 'body': '', 'time': 1, 'size': 0, 'request': {}}
        out_body = {'response': fake, 'assertions': [], 'extracts': [], 'error': '', 'phase': '', 'pre': None, 'post': None}
        with mock.patch.object(executor, 'execute_request', return_value=out_body):
            for origin in ('http://127.0.0.1:5000', 'http://localhost:5000', 'http://[::1]:5000'):
                out = self.client.post(
                    '/api/execute', json={'request': {'url': 'http://x.test/'}},
                    headers={'Origin': origin, 'Host': '127.0.0.1:5000'},
                )
                self.assertEqual(out.status_code, 200, origin)
            # 同主机不同端口的网页 Origin 也要挡掉
            out_bad_port = self.client.post(
                '/api/execute', json={'request': {'url': 'http://x.test/'}},
                headers={'Origin': 'http://127.0.0.1:9999', 'Host': '127.0.0.1:5000'},
            )
            self.assertEqual(out_bad_port.status_code, 403)

    def test_missing_or_wrong_token_is_rejected(self):
        out = self.client.get('/api/bootstrap', headers={'X-PostMax-Token': 'wrong'})
        self.assertEqual(out.status_code, 401)
        self.assertEqual(out.get_json()['code'], 'unauthorized')
        out2 = self.client.get('/api/health', headers={'X-PostMax-Token': ''})
        self.assertEqual(out2.status_code, 200)

    def test_index_html_injects_token_meta_and_csp(self):
        page = self.client.get('/index.html')
        self.assertEqual(page.status_code, 200)
        self.assertIn('name="postmax-token"', page.get_data(as_text=True))
        csp = page.headers.get('Content-Security-Policy', '')
        self.assertIn("script-src 'self' 'sha256-", csp)
        self.assertNotIn("script-src 'unsafe-inline'", csp)
        # 无构建前端：Vue 运行时编译模板需要 new Function，缺了会白屏
        self.assertIn("'unsafe-eval'", csp)

    def test_host_header_parsing(self):
        self.assertEqual(host_of_header('LOCALHOST:5000'), 'localhost')
        self.assertEqual(host_of_header('[::1]:5000'), '::1')
        self.assertEqual(host_of_header('127.0.0.1'), '127.0.0.1')
        self.assertEqual(host_of_header(''), '')
        self.assertEqual(host_of_header('evil.test'), 'evil.test')

    def test_origin_parsing(self):
        self.assertTrue(origin_allowed('http://127.0.0.1:5000'))
        self.assertTrue(origin_allowed('https://localhost'))
        self.assertFalse(origin_allowed('http://evil.test'))
        self.assertFalse(origin_allowed('http://127.0.0.1.evil.test'))
        self.assertFalse(origin_allowed('null'))
        self.assertFalse(origin_allowed(''))
        self.assertFalse(origin_allowed('file:///C:/x.html'))


class TestBrowserPathWhitelist(SecurityTestBase):
    def make_exe(self, rel: str) -> str:
        path = os.path.join(self.dir, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'wb') as f:
            f.write(b'MZ')
        base = os.path.basename(rel).lower()
        ver = (
            {'FileDescription': 'Google Chrome', 'OriginalFilename': 'chrome.exe'}
            if base == 'chrome.exe' and not rel.startswith('renamed/')
            else {}
        )
        table = getattr(self, '_ver_table', None)
        if table is None:
            table = {}
            self._ver_table = table
            patcher = mock.patch.object(browser, '_windows_version_strings', side_effect=lambda p: self._ver_table.get(p, {}))
            patcher.start()
            self.addCleanup(patcher.stop)
        table[path] = ver
        return path

    def test_api_rejects_arbitrary_executable(self):
        other = self.make_exe('tools/notepad.exe')
        out = self.client.post('/api/capture/start', json={'browserPath': other})
        self.assertEqual(out.status_code, 400)
        self.assertIn('Chromium 内核浏览器', out.get_json()['error'])

    def test_api_accepts_chrome_exe(self):
        chrome = self.make_exe('Chrome/chrome.exe')
        with mock.patch.object(browser, 'launch', side_effect=browser.BrowserLaunchError('等待调试端口超时')):
            out = self.client.post('/api/capture/start', json={'browserPath': chrome})
        self.assertEqual(out.status_code, 502)

    def test_configured_path_from_settings_also_checked(self):
        projects_repo.save_prefs({'settings': {'captureBrowserPath': self.make_exe('tools/cmd.exe')}})
        out = self.client.post('/api/capture/start', json={})
        self.assertEqual(out.status_code, 400)

    def test_renamed_executable_with_non_browser_version_info_rejected(self):
        fake = self.make_exe('renamed/chrome.exe')
        with mock.patch.object(
            browser, '_windows_version_strings',
            return_value={'FileDescription': 'Windows Command Processor', 'OriginalFilename': 'cmd.exe'},
        ):
            if os.name == 'nt':
                with self.assertRaises(browser.BrowserNotFound):
                    browser.resolve_browser(fake)
            else:
                self.assertEqual(browser.resolve_browser(fake)['path'], fake)


if __name__ == '__main__':
    unittest.main()
