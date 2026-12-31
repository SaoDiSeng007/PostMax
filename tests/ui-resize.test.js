// ---------------------------------------------------------------------------
// 分隔条调尺寸的算术（frontend/js/resize.js）
//
// 盯的是两件事：方向键真的挪了对应的那一维，以及挪到头会停在边界上。
// 鼠标拖拽和键盘共用同一份边界，所以这里也在间接盯住拖拽的口径。
//
// 只测纯逻辑：真正应用尺寸的 ui.js 要碰 store.js，而 store 依赖 vue
// （浏览器里走 importmap 指到 vendor），node 的测试进程加载不了。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { RESIZE_STEP, nextSize, resizeBounds } from '../frontend/js/resize.js';

const host = { clientWidth: 1000, clientHeight: 800 };

test('边界：侧栏 220 起、跟着容器宽走；响应区顶到编辑区上限时仍留 160', () => {
  assert.deepEqual(resizeBounds('sidebar', host), { min: 220, max: 616 });
  // 800 高的工作区：编辑区最多 630（扣掉 10px 分隔带，响应区还剩 160）
  assert.deepEqual(resizeBounds('response', host), { min: 200, max: 630 });
  // 容器很窄时上限仍有 300 的兜底，不至于算出一个比下限还小的区间
  assert.deepEqual(resizeBounds('sidebar', { clientWidth: 320, clientHeight: 300 }), {
    min: 220,
    max: 300,
  });
});

test('侧栏：← / → 各挪一步，上下键不归它管', () => {
  assert.equal(nextSize('sidebar', 393, 'ArrowRight', host), 393 + RESIZE_STEP);
  assert.equal(nextSize('sidebar', 393, 'ArrowLeft', host), 393 - RESIZE_STEP);
  assert.equal(nextSize('sidebar', 393, 'ArrowUp', host), null);
  assert.equal(nextSize('sidebar', 393, 'ArrowDown', host), null);
  assert.equal(nextSize('sidebar', 393, 'Enter', host), null);
});

test('侧栏：撞到上下限就停住', () => {
  assert.equal(nextSize('sidebar', 220, 'ArrowLeft', host), 220, '下限 220');
  // 离下限只差不到一步时，落点就是下限本身（夹住，不是原样不动）
  assert.equal(nextSize('sidebar', 230, 'ArrowLeft', host), 220);
  assert.equal(nextSize('sidebar', 616, 'ArrowRight', host), 616, '上限跟着容器宽走');
});

test('响应区：↑ / ↓ 各挪一步，编辑区下限 200（URL / 发送 / 页签永不消失）', () => {
  assert.equal(nextSize('response', 300, 'ArrowDown', host), 300 + RESIZE_STEP);
  assert.equal(nextSize('response', 300, 'ArrowUp', host), 300 - RESIZE_STEP);
  assert.equal(nextSize('response', 210, 'ArrowUp', host), 200);
  assert.equal(nextSize('response', 630, 'ArrowDown', host), 630, '顶到上限就停住，响应区至少留 160');
  assert.equal(nextSize('response', 300, 'ArrowLeft', host), null);
});

test('编辑区初始高度跟着窗口走，大屏不再封死在 360', () => {
  const store = readFileSync(new URL('../frontend/js/store/base.js', import.meta.url), 'utf8');
  const line = /editorHeight:\s*([^\n]+)/.exec(store);
  assert.ok(line, '初始高度得是按窗口收敛的表达式 —— 改了写法就同步改这个测试');
  const expr = line[1];
  assert.match(expr, /window\.innerHeight/, '得跟着窗口高走');
  assert.match(expr, /\*\s*0\.\d/, '得按比例把大部分高度给编辑区，而不是封顶常数');
  assert.match(expr, /window\.innerHeight\s*-\s*\d+/, '同时要给最下面的响应区留一段，不能只按比例');
  assert.ok(!/,\s*(360|560|620),/.test(expr), '不能再写死一个常数上限');
});

/*
 * 多根节点 = Vue 把组件当 fragment，父级传下来的 `:style="{ height }"` 会被**静默丢掉**
 * —— 编辑区就退回「内容多高就多高」：参数 / 请求头一多，卡片一路长下去，
 * 把最下面的响应区压成一条缝（实测 15 行参数就只剩 119px）。
 *
 * 这个坑无声无息：不报错、不警告，只有长得像「底部被盖住了」。所以钉在测试里。
 */
test('编辑器模板只有一个根节点（父级传的高度才落得下来）', () => {
  const src = readFileSync(
    new URL('../frontend/js/components/RequestEditor.js', import.meta.url),
    'utf8'
  );
  const m = /template:\s*`([\s\S]*)`,\s*\}\);/.exec(src);
  assert.ok(m, '模板得能取出来 —— 改了写法就同步改这个测试');

  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const tagRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)\b[^>]*?(\/?)>/g;
  const roots = [];
  let depth = 0;
  let t;
  while ((t = tagRe.exec(m[1]))) {
    if (t[0].startsWith('<!--')) continue;
    if (t[1]) {
      depth -= 1;
      continue;
    }
    const tag = t[2].toLowerCase();
    if (depth === 0) roots.push(tag);
    if (!t[3] && !VOID.has(tag)) depth += 1;
  }

  assert.ok(depth === 0, '标签得配平，否则上面的计数不可信');
  assert.deepEqual(roots, ['div'], '只能有一个根元素；弹窗（Teleport）要放进根 div 里');
});

test('脚本页是弹性列：编辑框吃剩余高度，片段栏跟着一起长', () => {
  const editor = readFileSync(
    new URL('../frontend/js/components/RequestEditor.js', import.meta.url),
    'utf8'
  );
  const css = readFileSync(new URL('../frontend/css/style.css', import.meta.url), 'utf8');
  assert.match(editor, /:class="\{ 'pane-script': tab === 'script' \|\| tab === 'afterScript' \}"/);
  assert.match(css, /\.pane\.pane-script\s*\{[^}]*flex-direction:\s*column/);
  // 编辑列：编辑框 flex 长高，片段栏和它并排、一起长到同高
  assert.match(css, /\.script-body\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.script-main > \.var-anchor\.script-anchor\s*\{[^}]*flex:\s*1/);
  assert.match(
    css,
    /\.script-main > \.var-anchor\.script-anchor > textarea\.script-editor\s*\{[^}]*height:\s*100%/
  );
});

test('脚本页做减法：缺变量只报脚本里的，URL 预览照常显示，API 速查挪进片段栏', () => {
  const editor =
    readFileSync(new URL('../frontend/js/components/RequestEditor.js', import.meta.url), 'utf8') +
    readFileSync(new URL('../frontend/js/components/ScriptEditor.js', import.meta.url), 'utf8');
  const panel = readFileSync(
    new URL('../frontend/js/components/SnippetPanel.js', import.meta.url),
    'utf8'
  );

  // 缺变量大告示只在「发请求」的页出现，脚本页收进工具带的小红标
  assert.match(editor, /v-if="missingVars.length && !isScriptPage"/, '缺变量大告示不在脚本页出现');
  // 实际请求地址在所有页签都显示 —— 写脚本时也知道这次发到哪儿。接口页是解析预览，
  // 历史里是「实际地址」，两处都不能再带 !isScriptPage
  assert.match(editor, /v-if="showFinalUrl"/, 'URL 解析预览在脚本页也显示');
  assert.ok(!/showFinalUrl\s*&&\s*!isScriptPage/.test(editor), 'URL 预览不再按页签隐藏');
  // 脚本页只报这一段脚本里取不到值的变量：URL 里缺参数不影响跑脚本
  assert.match(editor, /const scriptMissingVars = computed/, '缺变量按脚本单独算一份');
  assert.match(editor, /:text="scriptMissingTip"/, '红标解释的是脚本里的变量');
  assert.ok(!/apiTipText/.test(editor), 'API 速查不再挂在「?」气泡上');
  // 速查折进片段栏底部：一个看得见名字的折叠块，比悬停才展开的气泡好找
  assert.match(panel, /<details class="snip-api"/);
  assert.match(panel, /脚本能用的 API/);
  assert.match(panel, /v-for="h in hints"/);
});
