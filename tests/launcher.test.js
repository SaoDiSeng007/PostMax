// ---------------------------------------------------------------------------
// 浏览器版的启动方式：这几条字面量决定了「关掉窗口，进程是不是真的退出」
//
// 早先后端打的是 --windowed（GUI 子系统），黑窗口其实只是外面的 cmd：关掉它，
// postmax-backend.exe 还在后台跑着、占着端口，用户看到的就是「程序明明关了，
// 任务管理器里还挂着，还得手动结束」。这类毛病没法用单测复现（要真开一个控制台
// 再点 X），但根因就是几个写死的参数，所以照 tests/push-script.test.js 的老办法，
// 直接从源码里核这几条。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const build = readFileSync(at('packaging/build-backend.mjs'), 'utf8');
const browserPkg = readFileSync(at('packaging/make-browser-package.mjs'), 'utf8');
const runPy = readFileSync(at('run.py'), 'utf8');

test('后端打成控制台子系统 —— 浏览器版靠「关窗口」结束进程', () => {
  assert.match(build, /'--console'/, '没有控制台，关窗口只关掉外面的 cmd，服务会变成孤儿进程');
  assert.doesNotMatch(build, /'--windowed'/, '--windowed 是 GUI 子系统，收不到控制台的关闭事件');
});

test('启动脚本把 exe 跑在前台，不用 start 甩手', () => {
  assert.match(browserPkg, /postmax-backend\.exe %\*/, 'bat 里要直接跑 exe，cmd 才会等它、窗口才会一直开着');
  assert.doesNotMatch(browserPkg, /['"]start\b/, 'start 会立刻返回，窗口关掉后服务还在');
});

test('单文件 exe 里层盯着外层 —— 任务管理器里结束一个就够', () => {
  assert.match(runPy, /def wrapper_pid\(\)/, '要认得出 PyInstaller 单文件的外层引导进程');
  assert.match(runPy, /watch_parent\(wrapper/, '认出来之后得真的盯上，否则外层被杀、里层照样变孤儿');
});

// 根目录的 bat 跑在用户机器上：缺 Python / 缺依赖不能一句「启动失败」了事，
// 得把选项摆出来让用户选。文件本身必须是 GBK + CRLF —— cmd 按 OEM 代码页读批处理，
// UTF-8 会在中文行中间断行（实测「不是内部或外部命令」）。
const rootBat = readFileSync(at('启动PostMax.bat'));

test('根目录 bat 是 GBK + CRLF，避免 cmd 解析 UTF-8 时断行', () => {
  assert.ok(rootBat.includes(Buffer.from([0xc6, 0xf4, 0xb6, 0xaf])), '「启动」应为 GBK 字节，不能存成 UTF-8');
  assert.equal(rootBat[0] === 0xef && rootBat[1] === 0xbb, false, '不能带 UTF-8 BOM');
  const bin = rootBat.toString('latin1');
  assert.equal(/[^\r]\n/.test(bin), false, '换行必须是 CRLF');
});

test('根目录 bat 缺 Python / 缺依赖时给出选项，并可代装', () => {
  const text = rootBat.toString('latin1');
  assert.match(text, /:find_python/, '要找可用的 Python：py -3 / python / python3 + 常见安装目录');
  assert.match(text, /"py" -3 -c "import sys"/);
  assert.match(text, /'flask', 'requests', 'urllib3', 'quickjs'/, '依赖检查要覆盖 requirements.txt 里的四个包');
  assert.match(text, /choice \/c 123/, '缺东西时用 choice 列出选项');
  assert.match(text, /-m pip install -r requirements\.txt/, '选项 1 走 pip 安装依赖');
  assert.match(text, /winget install -e --id Python\.Python\.3\.12/, '缺 Python 时优先 winget 安装');
  assert.match(text, /ms-windows-store:\/\/search\/\?query=Python/, 'winget 不行再打开应用商店');
  assert.match(text, /https:\/\/www\.python\.org\/downloads\/windows\//, '也可打开官网下载页');
  assert.match(text, /run\.py %\*/, '参数透传给 run.py');
});
