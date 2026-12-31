"""自动化测试模块·单个接口详情/编辑页 端到端测试（真实后端 + 真实浏览器）。

覆盖：
  1. 点击方案步骤（接口列表行）展开详情/编辑区：请求参数 / 请求头 / 请求体 /
     断言规则 / 数据提取规则均可编辑，并联动到当前步骤草稿（URL 与 Params 双向同步、
     行摘要实时更新）；
  2. 点击「发送」按页面当前配置生效（真实 HTTP 打到本地 mock 上游，核对
     方法 / 查询参数 / 请求头 / 请求体 / 断言与提取配置）；
  3. 发送后不跳转，同一页面展示响应状态码、响应头、响应体、错误信息、断言执行
     结果与数据提取结果；
  4. 修改断言后重发立即按新配置判定；切换步骤各自保留/隔离调试结果；
  5. 调试发送不写历史、不改环境变量（提取结果只在页面展示）。

运行（不要被 unittest discover 自动收进来，需要本机 Chrome）：
    python tests/e2e_automation_step_detail.py
"""
from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from backend.cdp import CDPConnection  # noqa: E402

CHROME_CANDIDATES = [
    os.environ.get('POSTMAX_E2E_CHROME', ''),
    r'C:\Program Files\Google\Chrome\Application\chrome.exe',
    r'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
    r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    r'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
]


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def find_chrome() -> str:
    for path in CHROME_CANDIDATES:
        if path and os.path.exists(path):
            return path
    raise RuntimeError('找不到本机 Chrome / Edge，可用 POSTMAX_E2E_CHROME 指定路径')


def wait_until(fn, timeout=12.0, interval=0.06, desc='条件'):
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        try:
            value = fn()
            if value:
                return value
        except Exception as e:  # noqa: BLE001 - 轮询期间页面可能还没挂好
            last_err = e
        time.sleep(interval)
    raise AssertionError(f'等待超时：{desc}（{last_err or "条件一直为假"}）')


# ---------------------------------------------------------------------------
# 本地 mock 上游
# ---------------------------------------------------------------------------

RECEIVED: list[dict] = []


class MockUpstream(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *args):  # noqa: D401 - 保持测试输出干净
        pass

    def _handle(self):
        length = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(length).decode('utf-8', 'replace') if length else ''
        parts = urlsplit(self.path)
        query = parse_qs(parts.query, keep_blank_values=True)
        headers = {k.lower(): v for k, v in self.headers.items()}
        RECEIVED.append({
            'method': self.command,
            'path': parts.path,
            'query': query,
            'headers': headers,
            'body': body,
        })
        payload = {
            'code': 0,
            'data': {
                'token': 'tok-e2e-123',
                'trace': 'trace-e2e-1',
                'echo': {
                    'method': self.command,
                    'path': parts.path,
                    'query': query,
                    'xDemo': headers.get('x-demo', ''),
                    'body': body,
                },
            },
            'ok': True,
        }
        raw = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('X-Trace', 'trace-e2e-1')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_GET = _handle
    do_POST = _handle


# ---------------------------------------------------------------------------
# HTTP 辅助
# ---------------------------------------------------------------------------

class Api:
    def __init__(self, base: str, token: str):
        self.base = base
        self.token = token

    def call(self, method: str, path: str, body=None):
        data = None if body is None else json.dumps(body).encode('utf-8')
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header('X-PostMax-Token', self.token)
        if data is not None:
            req.add_header('Content-Type', 'application/json')
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                raw = resp.read().decode('utf-8')
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            raise AssertionError(f'{method} {path} -> HTTP {e.code}: {e.read().decode("utf-8", "replace")}') from None


# ---------------------------------------------------------------------------
# 浏览器驱动（CDP）
# ---------------------------------------------------------------------------

class Browser:
    def __init__(self):
        self.chrome = find_chrome()
        self.port = free_port()
        self.profile = tempfile.mkdtemp(prefix='postmax-e2e-chrome-')
        self.proc = subprocess.Popen(
            [
                self.chrome,
                '--headless=new',
                f'--remote-debugging-port={self.port}',
                f'--user-data-dir={self.profile}',
                '--no-first-run', '--no-default-browser-check', '--disable-gpu',
                '--disable-extensions', '--disable-background-networking',
                '--window-size=1440,1000', '--lang=zh-CN', 'about:blank',
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.conn = None

    def __enter__(self):
        def page_ws():
            with urllib.request.urlopen(f'http://127.0.0.1:{self.port}/json/list', timeout=2) as r:
                targets = json.loads(r.read().decode('utf-8'))
            for t in targets:
                if t.get('type') == 'page' and t.get('webSocketDebuggerUrl'):
                    return t['webSocketDebuggerUrl']
            return ''
        ws = wait_until(page_ws, timeout=15, desc='Chrome 调试端口就绪')
        self.conn = CDPConnection(ws)
        self.conn.start()
        self.conn.call(None, 'Page.enable', {})
        self.conn.call(None, 'Runtime.enable', {})
        return self

    def __exit__(self, *exc):
        try:
            if self.conn:
                self.conn.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.proc.terminate()
            self.proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            pass
        try:
            if os.name == 'nt':
                subprocess.run(['taskkill', '/F', '/T', '/PID', str(self.proc.pid)],
                               capture_output=True, timeout=10)
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.3)
        shutil.rmtree(self.profile, ignore_errors=True)

    def js(self, expression: str, timeout: float = 15.0):
        res = self.conn.call(
            None, 'Runtime.evaluate',
            {'expression': expression, 'returnByValue': True, 'awaitPromise': True},
            timeout=timeout,
        )
        if res.get('exceptionDetails'):
            det = res['exceptionDetails']
            text = det.get('exception', {}).get('description') or det.get('text') or str(det)
            raise AssertionError(f'页面脚本执行出错：{text}\n表达式：{expression[:400]}')
        return res.get('result', {}).get('value')

    def goto(self, url: str):
        self.conn.call(None, 'Page.navigate', {'url': url}, timeout=15)
        wait_until(lambda: self.js('document.readyState') == 'complete', desc='页面加载完成')

    def wait(self, expression: str, desc='', timeout=12.0):
        return wait_until(lambda: self.js(f'Boolean({expression})'), timeout=timeout, desc=desc or expression)

    def wait_text(self, selector: str, text: str, desc='', timeout=12.0):
        expr = (
            '(() => { const el = document.querySelector(%s); '
            'return !!el && el.innerText.includes(%s); })()'
        ) % (json.dumps(selector), json.dumps(text))
        return wait_until(lambda: self.js(expr), timeout=timeout, desc=desc or f'{selector} 包含 {text!r}')

    def click_text(self, scope_selector: str, text: str, tag='button'):
        expr = """
        (() => {
          const root = document.querySelector(%s);
          if (!root) return 'no-root';
          const els = [...root.querySelectorAll(%s)];
          const hit = els.find((el) => (el.innerText || el.textContent || '').replace(/\\s+/g, '').includes(%s));
          if (!hit) return 'no-match';
          hit.click();
          return 'ok';
        })()
        """ % (json.dumps(scope_selector), json.dumps(tag), json.dumps(text.replace(' ', '')))
        result = self.js(expr)
        if result != 'ok':
            raise AssertionError(f'没找到 {scope_selector} 里文字为 {text!r} 的 {tag}：{result}')

    def click_selector(self, selector: str):
        result = self.js("""
        (() => {
          const el = document.querySelector(%s);
          if (!el) return 'no-match';
          el.click();
          return 'ok';
        })()
        """ % json.dumps(selector))
        if result != 'ok':
            raise AssertionError(f'没找到 {selector}')

    def set_value(self, selector: str, value: str):
        expr = """
        (() => {
          const el = document.querySelector(%s);
          if (!el) return { ok: false, why: 'no-element' };
          const tag = el.tagName;
          const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype
            : tag === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
          setter.call(el, %s);
          el.dispatchEvent(new Event(tag === 'SELECT' ? 'change' : 'input', { bubbles: true }));
          if (tag !== 'SELECT') el.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, value: el.value };
        })()
        """ % (json.dumps(selector), json.dumps(value))
        result = self.js(expr)
        if not result or not result.get('ok'):
            raise AssertionError(f'填值失败 {selector}: {result}')

    def set_custom(self, expr: str):
        result = self.js(expr)
        if result is not True:
            raise AssertionError(f'JS 操作失败：{result}\n{expr[:400]}')

    def url(self) -> str:
        return self.js('location.href')

    def body_text(self) -> str:
        return self.js('document.body.innerText')

    def screenshot(self, path: str):
        try:
            res = self.conn.call(None, 'Page.captureScreenshot', {'format': 'png'}, timeout=15)
            import base64
            with open(path, 'wb') as f:
                f.write(base64.b64decode(res.get('data', '')))
        except Exception:  # noqa: BLE001
            pass


def row_by_key(scope: str, key: str) -> str:
    return (
        '[...document.querySelectorAll(%s)].find((r) => { const k = r.querySelector("input.key"); '
        'return k && k.value === %s; })'
    ) % (json.dumps(scope), json.dumps(key))


def set_row_value(b: Browser, row_selector: str, value: str):
    result = b.js("""
    (() => {
      const row = %s;
      if (!row) return false;
      const input = row.querySelector('.kv-value input');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, %s);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()
    """ % (row_selector, json.dumps(value)))
    if result is not True:
        raise AssertionError(f'写入键值行失败：{row_selector}')


def add_kv_row(b: Browser, pane_selector: str, key: str, value: str):
    """在 KeyValueTable 末尾常驻空行里写入 key + value。"""
    result = b.js("""
    (() => {
      const pane = document.querySelector(%s);
      if (!pane) return false;
      const rows = [...pane.querySelectorAll('.kv-row')];
      const blank = rows[rows.length - 1];
      if (!blank) return false;
      const input = blank.querySelector('input.key');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, %s);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()
    """ % (json.dumps(pane_selector), json.dumps(key)))
    if result is not True:
        raise AssertionError(f'在 {pane_selector} 末尾空行写入 key 失败')
    b.wait(f'{row_by_key(pane_selector + " .kv-row", key)}', desc=f'新键值行 {key} 出现')
    set_row_value(b, f'{row_by_key(pane_selector + " .kv-row", key)}', value)


def set_select(b: Browser, selector: str, value: str):
    b.set_value(selector, value)


def check(cond, message: str):
    if not cond:
        raise AssertionError(message)


def main() -> int:
    data_dir = tempfile.mkdtemp(prefix='postmax-e2e-data-')
    upstream = ThreadingHTTPServer(('127.0.0.1', 0), MockUpstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    mock_base = f'http://127.0.0.1:{upstream.server_address[1]}'

    port = free_port()
    env = os.environ.copy()
    env['POSTMAX_DATA_DIR'] = data_dir
    env['POSTMAX_NO_BROWSER'] = '1'
    server = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, 'run.py'), '--port', str(port), '--no-browser'],
        cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    base = f'http://127.0.0.1:{port}'
    steps_done: list[str] = []

    try:
        # ---- 等后端起来，取页面里注入的访问令牌 ----
        def server_ready():
            try:
                with urllib.request.urlopen(base + '/api/health', timeout=1) as r:
                    return r.status == 200
            except Exception:  # noqa: BLE001
                return False
        wait_until(server_ready, timeout=25, desc='PostMax 后端启动')
        with urllib.request.urlopen(base + '/', timeout=5) as r:
            html = r.read().decode('utf-8')
        m = re.search(r'name="postmax-token"\s+content="([^"]+)"', html)
        if not m:
            raise AssertionError('页面里找不到 postmax-token meta')
        api = Api(base, m.group(1))

        # ---- 通过实体接口造一份真实数据：项目 + 环境/账号 + 两步方案 ----
        project = api.call('POST', '/api/projects', {'name': 'E2E自动化项目'})['project']
        pid = project['id']
        environment = api.call('POST', f'/api/projects/{pid}/environments', {
            'name': 'E2E测试环境',
            'groups': [{
                'id': 'g-base', 'name': '基础配置',
                'vars': [{'enabled': True, 'key': 'baseUrl', 'value': mock_base}],
            }],
            'users': [{'id': 'u-e2e', 'name': 'E2E账号', 'vars': []}],
        })['environment']
        plan = api.call('POST', f'/api/projects/{pid}/plans', {
            'name': 'E2E方案',
            'envId': environment['id'],
            'userId': 'u-e2e',
            'vars': [{'enabled': True, 'key': 'mark', 'value': 'plan-var'}],
            'steps': [
                {
                    'id': 'step-one', 'sourceId': '', 'enabled': True, 'repeat': 1,
                    'request': {
                        'id': 'req-e2e-1', 'name': '回显接口', 'method': 'POST',
                        'url': '{{baseUrl}}/echo?from=initial',
                        'params': [], 'pathParams': [], 'headers': [],
                        'bodyType': 'json', 'body': '{"seed":1}', 'bodyForm': [],
                        'script': '', 'afterScript': '', 'assertions': [], 'extracts': [],
                    },
                },
                {
                    'id': 'step-two', 'sourceId': '', 'enabled': True, 'repeat': 1,
                    'request': {
                        'id': 'req-e2e-2', 'name': '第二步接口', 'method': 'GET',
                        'url': '{{baseUrl}}/second',
                        'params': [], 'pathParams': [], 'headers': [],
                        'bodyType': 'json', 'body': '', 'bodyForm': [],
                        'script': '', 'afterScript': '', 'assertions': [], 'extracts': [],
                    },
                },
            ],
        })['plan']

        with Browser() as b:
            b.goto(base + '/')
            b.wait("document.querySelector('.project-card')", desc='项目列表页渲染')
            # 打开项目
            b.click_text('body', 'E2E自动化项目', tag='.project-card')
            b.wait("document.querySelector('.rail-item')", desc='进入工作区')
            # 进自动化测试，打开方案
            b.click_selector('.rail-item[title="自动化测试"]')
            b.wait("document.querySelectorAll('.plan-item').length >= 1", desc='方案列表渲染')
            b.click_text('.sidebar', 'E2E方案', tag='.plan-item')
            b.wait("document.querySelectorAll('.flow-step').length === 2", desc='方案两步渲染')
            steps_done.append('打开自动化方案，看到接口步骤列表')

            # ---- 1. 点击第一个接口（步骤）展开详情/编辑页 ----
            b.click_selector('.flow-step .flow-line')
            b.wait("document.querySelector('.flow-step.open .flow-body .card-editor')", desc='步骤展开出请求编辑器')
            b.wait_text('.step-debug', '还没有响应', desc='同页响应区空态')
            check('发送' in b.js("document.querySelector('.flow-step.open .urlbar').innerText"),
                  'URL 栏里应有「发送」按钮')
            steps_done.append('点击接口行展开详情/编辑页，含发送按钮与同页响应区')

            # 编辑 URL（环境变量 baseUrl + 页面查询参数）
            url_sel = '.flow-step.open .urlbar input.url-input'
            check(b.js(f"document.querySelector({json.dumps(url_sel)}).value") == '{{baseUrl}}/echo?from=initial',
                  '初始 URL 未被保留')
            b.set_value(url_sel, '{{baseUrl}}/echo?from=page')
            # URL -> Params 联动 + 在 Params 表格里补一条请求参数
            b.wait("""[...document.querySelectorAll('.flow-step.open .pane .kv-row input.key')]
                       .some((i) => i.value === 'from')""", desc='URL 参数同步到 Params 表格')
            add_kv_row(b, '.flow-step.open .pane', 'extra', '42')
            b.wait(f"document.querySelector({json.dumps(url_sel)}).value.includes('extra=42')",
                   desc='Params 表格修改回写到 URL')
            steps_done.append('编辑 URL 与 Params：双向联动，新增参数 extra=42')

            # Headers：新增 X-Demo: {{mark}}（方案变量）
            b.click_text('.flow-step.open .card-editor > .tabs', 'Headers')
            b.wait("document.querySelector('.flow-step.open .pane').innerText.includes('快捷添加')",
                   desc='切到 Headers 页')
            add_kv_row(b, '.flow-step.open .pane', 'X-Demo', '{{mark}}')
            steps_done.append('编辑请求头：新增 X-Demo={{mark}}')

            # Body：改成 JSON
            b.click_text('.flow-step.open .card-editor > .tabs', 'Body')
            b.wait("document.querySelector('.flow-step.open .pane textarea.json-editor')", desc='切到 Body 页')
            b.set_value('.flow-step.open .pane textarea.json-editor', '{"from":"page"}')
            b.wait_text('.flow-step.open .pane', 'JSON 格式正确', desc='Body JSON 校验通过')
            steps_done.append('编辑请求体 JSON')

            # 断言：JSON 路径包含 + 状态码等于
            b.click_text('.flow-step.open .card-editor > .tabs', '断言')
            b.wait("document.querySelector('.flow-step.open .pane .assert-row') === null", desc='断言页初始为空')
            b.click_text('.flow-step.open .pane', '添加断言')
            b.wait("document.querySelectorAll('.flow-step.open .pane .assert-row').length === 1",
                   desc='出现一条断言')
            b.set_custom("""
            (() => {
              const row = document.querySelector('.flow-step.open .pane .assert-row');
              const selects = row.querySelectorAll('select');
              selects[0].value = 'json';
              selects[0].dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()
            """)
            b.wait("""!document.querySelector('.flow-step.open .pane .assert-row input.kv-input:not(.key)')?.disabled""",
                   desc='JSON 路径输入框启用')
            b.set_custom("""
            (() => {
              const row = document.querySelector('.flow-step.open .pane .assert-row');
              const inputs = row.querySelectorAll('input');
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
              setter.call(inputs[0], 'data.token');
              inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
              const selects = row.querySelectorAll('select');
              selects[1].value = 'contains';
              selects[1].dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()
            """)
            b.wait("""(() => { const row = document.querySelector('.flow-step.open .pane .assert-row');
                       const inputs = row.querySelectorAll('input'); return inputs.length >= 2; })()""",
                   desc='断言行保留两个输入框')
            b.set_custom("""
            (() => {
              const row = document.querySelector('.flow-step.open .pane .assert-row');
              const inputs = row.querySelectorAll('input');
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
              setter.call(inputs[1], 'tok-e2e');
              inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()
            """)
            b.click_text('.flow-step.open .pane', '添加断言')
            b.wait("document.querySelectorAll('.flow-step.open .pane .assert-row').length === 2",
                   desc='第二条断言出现（状态码 200）')
            steps_done.append('配置断言规则：JSON data.token 包含 tok-e2e + 状态码 200')

            # 提取：正文 data.token -> token；响应头 X-Trace -> trace
            b.click_text('.flow-step.open .card-editor > .tabs', '提取变量')
            b.click_text('.flow-step.open .pane', '添加提取')
            b.wait("document.querySelectorAll('.flow-step.open .pane .extract-row').length === 1",
                   desc='出现一条提取规则')
            b.set_custom("""
            (() => {
              const row = document.querySelector('.flow-step.open .pane .extract-row');
              const inputs = row.querySelectorAll('input');
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
              setter.call(inputs[0], 'data.token');
              inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
              const to = row.querySelector('input.key');
              setter.call(to, 'token');
              to.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()
            """)
            b.click_text('.flow-step.open .pane', '添加提取')
            b.wait("document.querySelectorAll('.flow-step.open .pane .extract-row').length === 2",
                   desc='第二条提取规则出现')
            b.set_custom("""
            (() => {
              const rows = document.querySelectorAll('.flow-step.open .pane .extract-row');
              const row = rows[1];
              const sel = row.querySelector('select');
              sel.value = 'header';
              sel.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()
            """)
            b.wait("""(() => { const rows = document.querySelectorAll('.flow-step.open .pane .extract-row');
                       return rows[1].querySelector('input:not(.key)')?.placeholder?.includes('响应头名'); })()""",
                   desc='第二条提取切到响应头来源')
            b.set_custom("""
            (() => {
              const rows = document.querySelectorAll('.flow-step.open .pane .extract-row');
              const row = rows[1];
              const inputs = row.querySelectorAll('input');
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
              setter.call(inputs[0], 'X-Trace');
              inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
              const to = row.querySelector('input.key');
              setter.call(to, 'trace');
              to.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()
            """)
            steps_done.append('配置数据提取规则：body data.token→token，header X-Trace→trace')

            # 行摘要跟着草稿联动
            b.wait("""(() => { const el = document.querySelector('.flow-step.open .flow-sum');
                       return el && el.innerText.includes('断言 2 条') && el.innerText.includes('token') && el.innerText.includes('trace'); })()""",
                   desc='步骤行摘要实时显示断言 2 条 / 提取 token、trace')

            # ---- 2. 发送（URL 后的「发送」按钮） ----
            page_before = b.url()
            b.click_text('.flow-step.open .urlbar', '发送')
            b.wait("""(() => {
              const badge = document.querySelector('.flow-step.open .step-debug .card-response .badge');
              return badge && badge.innerText.includes('200');
            })()""", desc='响应状态码 200 出现', timeout=20)
            b.wait_text('.flow-step.open .step-debug .card-response', 'tok-e2e-123', desc='响应体展示')
            check(b.url() == page_before, '发送后页面不能跳转')
            check(b.js("!!document.querySelector('.plan-view')"), '仍停留在自动化页面')
            steps_done.append('点击发送：同页出现响应，未跳转')

            # 上游收到的确实是页面当前配置
            check(len(RECEIVED) >= 1, 'mock 上游应收到请求')
            got = RECEIVED[-1]
            check(got['method'] == 'POST', f"请求方法应为 POST：{got['method']}")
            check(got['path'] == '/echo', f"请求路径应为 /echo：{got['path']}")
            check(got['query'].get('from') == ['page'], f"URL 参数 from=page 未生效：{got['query']}")
            check(got['query'].get('extra') == ['42'], f"Params 表格新增的 extra=42 未生效：{got['query']}")
            check(got['headers'].get('x-demo') == 'plan-var',
                  f"请求头 X-Demo 未按方案变量解析：{got['headers'].get('x-demo')}")
            check(got['body'] == '{"from":"page"}', f"请求体未按页面配置发出：{got['body']!r}")
            steps_done.append('按页面当前配置发送：方法/URL参数/Params/请求头(方案变量)/Body 全部生效')

            # ---- 3. 同页展示状态码 / 响应头 / 响应体 / 断言 / 提取 ----
            badge_text = b.js("document.querySelector('.flow-step.open .step-debug .card-response .badge').innerText")
            check('200' in badge_text, f'状态码展示不对：{badge_text!r}')
            check('OK' in badge_text, f'状态文案缺失：{badge_text!r}')
            body_text = b.js("document.querySelector('.flow-step.open .step-debug .card-response').innerText")
            check('tok-e2e-123' in body_text and 'ok' in body_text, '响应体 JSON 未展示')
            check('from' in body_text and 'page' in body_text, '响应体里的回显参数未展示')

            # 响应头页
            b.click_text('.flow-step.open .step-debug .card-response .tabs', 'Headers')
            b.wait_text('.flow-step.open .step-debug .card-response .pane', 'X-Trace', desc='响应头列表')
            b.wait_text('.flow-step.open .step-debug .card-response .pane', 'trace-e2e-1', desc='响应头值')
            b.wait_text('.flow-step.open .step-debug .card-response .pane', 'Content-Type', desc='Content-Type 头')
            steps_done.append('同页展示：状态码 200 OK、响应头（X-Trace/Content-Type）、响应体 JSON')

            # 断言结果页
            b.click_text('.flow-step.open .step-debug .card-response .tabs', '断言')
            b.wait("document.querySelectorAll('.flow-step.open .step-debug .assert-result').length === 2",
                   desc='断言结果两条')
            assert_text = b.js("[...document.querySelectorAll('.flow-step.open .step-debug .assert-result')].map((e) => e.innerText).join('\\n')")
            check(assert_text.count('通过') == 2, f'两条断言都应通过：{assert_text!r}')
            check('data.token' in assert_text, f'断言结果应展示 JSON 路径：{assert_text!r}')
            steps_done.append('同页展示断言执行结果：2 条全部通过')

            # 提取结果页
            b.click_text('.flow-step.open .step-debug .card-response .tabs', '提取变量')
            b.wait("document.querySelectorAll('.flow-step.open .step-debug .extract-result').length === 2",
                   desc='提取结果两条')
            ext_text = b.js("[...document.querySelectorAll('.flow-step.open .step-debug .extract-result')].map((e) => e.innerText).join('\\n')")
            check('token' in ext_text and 'tok-e2e-123' in ext_text, f'正文提取结果缺失：{ext_text!r}')
            check('trace' in ext_text and 'trace-e2e-1' in ext_text, f'响应头提取结果缺失：{ext_text!r}')
            steps_done.append('同页展示数据提取结果：token=tok-e2e-123、trace=trace-e2e-1')

            # 调试发送不写历史、不改环境变量
            hist = api.call('GET', f'/api/history?projectId={pid}')['entries']
            check(len(hist) == 0, f'调试发送不应写历史：{len(hist)} 条')
            envs = api.call('GET', f'/api/projects/{pid}/environments')['environments']
            env_now = next(e for e in envs if e['id'] == environment['id'])
            user_now = env_now['users'][0]
            runtime_vars = [
                v.get('key') for g in (user_now.get('runtime') or {}).get('groups') or [] for v in g.get('vars') or []
            ]
            check('token' not in runtime_vars, f'调试发送不应把提取变量写回环境：{runtime_vars}')
            steps_done.append('调试发送不写历史、不改变环境变量')

            # ---- 4. 改断言后重发：按新配置立即生效（失败） ----
            b.click_text('.flow-step.open .card-editor > .tabs', '断言')
            b.set_custom("""
            (() => {
              const rows = document.querySelectorAll('.flow-step.open .pane .assert-row');
              const row = rows[1];
              const inputs = row.querySelectorAll('input');
              const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
              setter.call(inputs[1], '201');
              inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()
            """)
            b.click_text('.flow-step.open .urlbar', '发送')
            b.wait("""(() => {
              const badge = document.querySelector('.flow-step.open .step-debug .card-response .badge');
              return badge && badge.innerText.includes('200');
            })()""", desc='第二次响应 200 回来', timeout=20)
            # 响应区之前停在「提取变量」页，切回断言页看本次重发的判定
            b.click_text('.flow-step.open .step-debug .card-response .tabs', '断言')
            b.wait("""(() => {
              const rows = [...document.querySelectorAll('.flow-step.open .step-debug .assert-result')];
              return rows.length === 2 && rows.some((r) => r.querySelector('.badge.err'));
            })()""", desc='重发后断言结果出现失败', timeout=15)
            fail_text = b.js("[...document.querySelectorAll('.flow-step.open .step-debug .assert-result')].map((e) => e.innerText).join('\\n')")
            check('失败' in fail_text and '201' in fail_text, f'失败断言应说明期望/原因：{fail_text!r}')
            check('通过' in fail_text, '另一条断言仍应通过')
            check(len(RECEIVED) == 2, f'应发出第二次请求：{len(RECEIVED)}')
            steps_done.append('修改断言后重发：按新配置判定，同页显示通过/失败')

            # ---- 5. 切换接口步骤：各自独立，第二步显示错误信息 ----
            b.click_selector('.flow-step:nth-child(2) .flow-line')
            b.wait("document.querySelector('.flow-step.open .flow-name').innerText.includes('第二步接口')",
                   desc='切到第二步展开')
            b.wait_text('.flow-step.open .step-debug', '还没有响应', desc='第二步不串第一步的响应')
            b.set_value('.flow-step.open .urlbar input.url-input', 'http://127.0.0.1:1/unreachable')
            b.click_text('.flow-step.open .urlbar', '发送')
            b.wait("document.querySelector('.flow-step.open .step-debug .empty-bad')",
                   desc='第二步发送失败提示', timeout=25)
            err_text = b.js("document.querySelector('.flow-step.open .step-debug .empty-bad').innerText")
            check('发送失败' in err_text, f'错误态标题缺失：{err_text!r}')
            check(len(err_text.strip()) > 8, f'错误信息应说清原因：{err_text!r}')
            steps_done.append(f'第二步发送失败：同页展示错误信息（{err_text.strip().splitlines()[-1][:60]}）')

            # 切回第一步：之前的结果还在
            b.click_selector('.flow-step:nth-child(1) .flow-line')
            b.wait("document.querySelector('.flow-step.open .flow-name').innerText.includes('回显接口')",
                   desc='切回第一步')
            b.wait("""(() => {
              const badge = document.querySelector('.flow-step.open .step-debug .card-response .badge');
              return badge && badge.innerText.includes('200');
            })()""", desc='第一步上次响应仍在')
            steps_done.append('切步骤：各自保留/隔离响应与结果，不串数据')

            b.screenshot(os.path.join(tempfile.gettempdir(), 'postmax-e2e-step-detail.png'))

        print('E2E 全部通过：')
        for i, text in enumerate(steps_done, 1):
            print(f'  {i}. {text}')
        return 0
    finally:
        try:
            upstream.shutdown()
            upstream.server_close()
        except Exception:  # noqa: BLE001
            pass
        try:
            server.terminate()
            server.wait(timeout=5)
        except Exception:  # noqa: BLE001
            pass
        if os.name == 'nt':
            try:
                subprocess.run(['taskkill', '/F', '/T', '/PID', str(server.pid)],
                               capture_output=True, timeout=10)
            except Exception:  # noqa: BLE001
                pass
        time.sleep(0.2)
        shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001
        print(f'E2E 失败：{e}', file=sys.stderr)
        raise

