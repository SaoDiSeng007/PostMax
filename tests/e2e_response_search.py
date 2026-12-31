"""响应体搜索（带标点 / 不带标点）真浏览器端到端回归。

起真实后端 + 本地 mock 上游 + headless Chrome：
  1. 造项目/接口并发送一次请求，响应体里是多条带标点的字幕消息；
  2. 不带标点的搜索词仍能命中多条并正常上下条切换（原有行为不变）；
  3. 带中文标点 / 英文标点 / 引号 / 反斜杠 / 括号的搜索词都能命中并高亮；
  4. 带引号的命中片段高亮出来的内容就是搜索词本身（修复前会定位到但不高亮）；
  5. 无命中的带标点搜索词仍正确显示 0 / 0。

运行：python tests/e2e_response_search.py
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import e2e_automation_step_detail as E  # noqa: E402

SUBS = {
    'code': 0,
    'data': {
        'subtitles': [
            {'text': '你好，世界！这是第一句字幕。'},
            {'text': 'Hello, world! This is a "quoted" subtitle (2024).'},
            {'text': '第二句：带“引号”和（括号）、分号；问号？'},
            {'text': '第四句字幕：路径 C:\\Users\\demo，继续播放。'},
            {'text': '00:00:07,000 --> 00:00:09,000', 'content': '带时间轴的第五句。'},
            {'content': '时间：12:34，第六句对白。\n下一行: 12:34'},
        ]
    },
}


class SubtitleUpstream(E.MockUpstream):
    def _handle(self):
        raw = json.dumps(SUBS, ensure_ascii=False).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_GET = _handle
    do_POST = _handle


def main() -> int:
    upstream = ThreadingHTTPServer(('127.0.0.1', 0), SubtitleUpstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    mock_base = f'http://127.0.0.1:{upstream.server_address[1]}'
    data_dir = tempfile.mkdtemp(prefix='postmax-e2e-search-')
    port = E.free_port()
    env = os.environ.copy()
    env['POSTMAX_DATA_DIR'] = data_dir
    env['POSTMAX_NO_BROWSER'] = '1'
    server = subprocess.Popen(
        [sys.executable, os.path.join(E.ROOT, 'run.py'), '--port', str(port), '--no-browser'],
        cwd=E.ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    base = f'http://127.0.0.1:{port}'
    checks: list[str] = []
    try:
        E.wait_until(lambda: urllib.request.urlopen(base + '/api/health', timeout=1).status == 200,
                     timeout=25, desc='后端启动')
        html = urllib.request.urlopen(base + '/', timeout=5).read().decode('utf-8')
        m = re.search(r'name="postmax-token"\s+content="([^"]+)"', html)
        api = E.Api(base, m.group(1))
        pid = api.call('POST', '/api/projects', {'name': 'SearchE2E'})['project']['id']
        api.call('POST', f'/api/projects/{pid}/requests', {'request': {
            'name': '字幕接口', 'method': 'GET', 'url': mock_base + '/subs',
            'headers': [], 'params': [], 'pathParams': [], 'bodyType': 'json', 'body': '',
            'assertions': [], 'extracts': [], 'script': '', 'afterScript': '',
        }})

        with E.Browser() as b:
            b.goto(base + '/')
            b.wait("document.querySelector('.project-card')", desc='项目列表')
            b.click_text('body', 'SearchE2E', tag='.project-card')
            b.wait("document.querySelector('.req-name')", desc='接口树')
            b.click_text('.sidebar', '字幕接口', tag='.req-name')
            b.wait("document.querySelector('.card-editor')", desc='接口编辑器')
            sent = b.js("""(() => {
              const h = [...document.querySelectorAll('.card-editor button')]
                .find((x) => (x.innerText || '').trim() === '发送');
              if (!h) return false;
              h.click();
              return true;
            })()""")
            if not sent:
                raise AssertionError('找不到接口页的「发送」按钮')
            b.wait("document.querySelector('.card-response .badge')", desc='响应到达', timeout=20)
            b.wait_text('.card-response', '第一句字幕', desc='响应体渲染')

            def active_view():
                return b.js("""
                  (() => {
                    const on = document.querySelector('.body-view-bar .seg .on');
                    return on ? on.innerText.trim() : '';
                  })()
                """)

            def click_view(label: str):
                ok = b.js("""(() => {
                  const btn = [...document.querySelectorAll('.body-view-bar .seg button')]
                    .find((x) => (x.innerText || '').trim() === %s);
                  if (!btn) return false;
                  btn.click();
                  return true;
                })()""" % json.dumps(label))
                if not ok:
                    raise AssertionError('找不到视图按钮：' + label)
                time.sleep(0.25)

            def search(keyword: str):
                b.set_value('.card-response .search-sm', keyword)
                time.sleep(0.45)
                return b.js("""(() => {
                  const p = document.querySelector('.card-response');
                  const hintEl = p.querySelector('.tabs-end .hint');
                  const hits = [...p.querySelectorAll('.jt-hit, .jt-current')].map((x) => x.textContent);
                  const curLine = p.querySelector('.jt-line-current');
                  const curMark = p.querySelector('mark.jt-current');
                  const currentText = curLine
                    ? [...curLine.querySelectorAll('.jt-hit, .jt-current')].map((x) => x.textContent).join('')
                    : (curMark ? curMark.textContent : '');
                  const viewOn = p.querySelector('.body-view-bar .seg .on');
                  const view = viewOn ? viewOn.innerText.trim() : '';
                  return {
                    count: hintEl ? hintEl.textContent.trim() : '',
                    hits,
                    view,
                    cur: curLine ? curLine.innerText : '',
                    curHits: currentText,
                    currentText,
                  };
                })()""")

            # 0) 默认停在格式化 JSON；输入搜索词不会自动跳到「展开折叠」
            E.check(active_view() == 'JSON', f"响应默认应停在 JSON 档：{active_view()}")
            r = search('字幕')
            E.check(r['view'] == 'JSON', f"输入搜索词后视图不能跳走：{r['view']}")
            E.check(r['count'] == '1 / 2', f"普通搜索应命中两处字幕：{r}")
            E.check(r['hits'] == ['字幕', '字幕'], f"JSON 文本里的命中应原地高亮：{r['hits']}")
            b.click_selector('.card-response .tabs-end button[title="下一个匹配"]')
            time.sleep(0.15)
            cnt = b.js("document.querySelector('.card-response .tabs-end .hint').textContent.trim()")
            E.check(cnt == '2 / 2', f"下一条应切到第 2 条：{cnt}")
            E.check(active_view() == 'JSON', '点下一条也不切换视图')
            checks.append('search stays in JSON view, highlights in place, next navigation works')

            # 1) 中文标点（含整句）
            r = search('你好，世界！')
            E.check(r['count'] == '1 / 1' and r['currentText'] == '你好，世界！', f"中文标点高亮：{r}")
            r = search('“引号”和（括号）、分号；问号？')
            E.check(r['count'] == '1 / 1' and r['currentText'] == '“引号”和（括号）、分号；问号？', f"整句中文标点：{r}")
            checks.append('Chinese punctuation exact match + highlight in JSON view')

            # 2) 英文标点 / 括号
            r = search('Hello, world!')
            E.check(r['count'] == '1 / 1' and r['currentText'] == 'Hello, world!', f"英文标点：{r}")
            r = search('subtitle (2024).')
            E.check(r['count'] == '1 / 1' and r['currentText'] == 'subtitle (2024).', f"括号句点：{r}")
            checks.append('English punctuation / brackets match + highlight in JSON view')

            # 3) 引号：JSON 文本里显示成转义后的 \"，搜原值仍能命中并亮整段转义文本
            r = search('This is a "quoted" subtitle')
            E.check(r['count'] == '1 / 1', f"引号搜索应命中：{r}")
            E.check(r['currentText'] == 'This is a \\"quoted\\" subtitle', f"引号高亮片段：{r['currentText']}")
            checks.append('quoted keyword matched in JSON view and highlighted with escaped display')

            # 4) 反斜杠：JSON 文本里是 \\，搜原值命中并亮出显示里的双反斜杠
            r = search('C:\\Users\\demo')
            E.check(r['count'] == '1 / 1', f"反斜杠应命中：{r}")
            E.check('Users' in r['currentText'] and '\\\\' in r['currentText'], f"反斜杠高亮：{r['currentText']}")
            checks.append('backslash keyword matched and highlighted in JSON view')

            # 5) 无命中的带标点搜索仍显示 0 / 0，视图不跳
            r = search('不存在的，字幕！')
            E.check(r['count'] == '0 / 0' and not r['hits'] and r['view'] == 'JSON', f"无命中应 0 / 0：{r}")
            r = search('字幕')
            E.check(r['count'] == '1 / 2' and r['view'] == 'JSON', f"改回普通搜索应恢复：{r}")
            checks.append('no-match punctuation 0 / 0 and plain search unchanged')

            # 6) 冒号：消息里的时间码 / 全角冒号 / 跨换行，在原地 JSON 档直接搜到
            r = search('00:00:07')
            E.check(r['count'] == '1 / 1' and '00:00:07' in r['currentText'], f"时间码里的冒号：{r}")

            r = search('时间:12:34')
            E.check(r['count'] == '1 / 1', f"半角冒号无空格应命中全角冒号消息：{r}")
            E.check(r['currentText'] == '时间：12:34', f"高亮应落回原文的全角冒号段：{r['currentText']}")
            r = search('时间：12:34')
            E.check(r['count'] == '1 / 1', f"全角冒号原文写法应命中：{r}")
            r = search('时间 ： 12:34')
            E.check(r['count'] == '1 / 1', f"冒号两侧带空格仍应命中：{r}")
            r = search('对白。下一行:12:34')
            E.check(r['count'] == '1 / 1' and '对白。' in r['currentText'] and '下一行: 12:34' in r['currentText'],
                    f"跨换行且省略空格的搜索应命中并高亮：{r}")
            E.check(r['view'] == 'JSON', '消息里的冒号搜索全程留在 JSON 档')
            checks.append('message colon normalization in JSON view: full/half width, spaces, line breaks')

            # 7) 从 JSON 文本复制的 key + 冒号 + value，JSON 档直接命中
            r = search('"text": "00:00:07')
            E.check(r['count'] == '1 / 1' and r['currentText'] == '"text": "00:00:07', f"JSON 文本写法应命中：{r}")
            r = search('"content": "带时间轴')
            E.check(r['count'] == '1 / 1' and r['currentText'] == '"content": "带时间轴', f"key+冒号+中文：{r}")
            r = search(':')
            E.check(r['count'] != '0 / 0' and r['view'] == 'JSON', f"裸冒号应能高亮 JSON 文本里的冒号：{r}")
            checks.append('JSON-text copied keyword with colon matches in JSON view; bare colon works')

            # 8) 手动切到「展开折叠」：树视图的节点/跨段搜索仍正常，且不会因为搜索自己跳视图
            click_view('展开折叠')
            E.check(active_view() == '展开折叠', f"手动切到树视图：{active_view()}")
            r = search('"text": "00:00:07')
            E.check(r['count'] == '1 / 1' and 'text: "00:00:07' in r['curHits'], f"树里跨 key/冒号/value：{r}")
            E.check(bool(r['cur']) and r['view'] == '展开折叠', f"树里应定位到节点行：{r}")
            r = search('text: "00:00:07')
            E.check(r['count'] == '1 / 1' and 'text: "00:00:07' in r['curHits'], f"树里写法（不带引号 key）：{r}")
            r = search('"content": "带时间轴')
            E.check(r['count'] == '1 / 1' and 'content: "带时间轴' in r['curHits'], f"树里 key+冒号+中文：{r}")
            r = search('"text":"00:00:07')
            E.check(r['count'] == '1 / 1', f"树里紧凑写法应命中：{r}")
            r = search(':')
            E.check(r['count'] != '0 / 0' and bool(r['cur']) and ':' in r['curHits'], f"树里裸冒号应高亮冒号：{r}")
            r = search('时间:12:34')
            E.check(r['count'] == '1 / 1' and '时间：12:34' in r['curHits'], f"树里消息冒号归一：{r}")
            r = search('对白。下一行:12:34')
            E.check(r['count'] == '1 / 1' and '对白。' in r['curHits'] and '下一行: 12:34' in r['curHits'],
                    f"树里跨换行消息：{r}")
            r = search('字幕')
            E.check(r['count'] == '1 / 2' and r['view'] == '展开折叠', f"树里普通搜索：{r}")
            checks.append('manual tree view: node/colon/message search still works without auto-switching')

            # 9) 手动切 Raw：原文视图里同样原地高亮，不跳视图
            click_view('Raw')
            E.check(active_view() == 'Raw', f"手动切到 Raw：{active_view()}")
            r = search('时间:12:34')
            E.check(r['count'] == '1 / 1' and r['currentText'] == '时间：12:34' and r['view'] == 'Raw',
                    f"Raw 档原地高亮：{r}")
            checks.append('manual Raw view: in-place highlight without switching')

        print('Response search E2E passed:')
        for i, c in enumerate(checks, 1):
            print(f'  {i}. {c}')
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
        print(f'Response search E2E failed: {e}', file=sys.stderr)
        raise
