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
