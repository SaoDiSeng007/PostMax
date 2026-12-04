// ---------------------------------------------------------------------------
// 历史详情的两块「手感」：请求区能拖高、重发入口在该在的位置
//
// 这里只做源码级断言（和 ui-resize.test.js 一个路数）：真正应用尺寸的 ui.js 要碰
// store.js，而 store 依赖 vue，node 的测试进程里起不了界面。拖拽的算术另有测试，
// 这边钉住「有没有接上」—— 接漏了就是一条拖不动的分隔条。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../frontend/${p}`, import.meta.url), 'utf8');

const detail = read('js/components/HistoryDetail.js');
const editor = read('js/components/RequestEditor.js');
const css = read('css/style.css');
const ui = read('js/ui.js');
const store = read('js/store/base.js');

test('历史详情的请求区和响应区之间有一条能拖的分隔条', () => {
  // 和接口页同一个组件、同一套键盘调整
  assert.match(detail, /class="splitter-h"/);
  assert.match(detail, /@mousedown="beginResizeResponse\(\$event, 'historyEditorHeight'\)"/);
  assert.match(detail, /@keydown="resizeByKey\('response', \$event, 'historyEditorHeight'\)"/);
  // 高度要真落到编辑器上：只给分隔条不接 style，拖了也不动
  assert.match(detail, /:style="\{ height: state\.historyEditorHeight \+ 'px' \}"/);

  // 尺寸存自己的字段（存到窗口级 / 不存，切走再回来就跳回默认）
  // 默认值和接口页同一套「按窗口收敛」的公式，不再封死在 360
  assert.match(store, /historyEditorHeight:\s*Math\.max\(200,\s*Math\.min\(window\.innerHeight/);
  // 窗口缩放收敛和拖拽共用 resizeBounds（ui.js 里按字段收敛），不再是另写一份算术
  assert.match(ui, /clampTo\('historyEditorHeight', document\.querySelector\('\.hist-workspace'\)\)/);

  // 写死高度会让拖拽白拖：CSS 里不该再有那条 360
  assert.ok(!/\.hist-workspace > \.card-editor\s*\{[^}]*height:\s*360/.test(css));
});

test('历史详情是只读快照：发送在 URL 后面，没有编辑 / 载入 / 复制', () => {
  // 编辑器只负责「看」，发送也不在外面另起一栏 —— 它就在 URL 后面，和接口页同一个位置
  assert.match(detail, /hide-actions/);
  assert.match(detail, /hide-script-run/);
  assert.match(detail, /send-in-bar/);
  assert.match(detail, /:preview="true"/);
  assert.match(detail, /@send="resend"/);
  assert.match(detail, /@stop="stop"/);
  // 三个无用入口不该再回来
  assert.ok(!/载入到新请求/.test(detail));
  assert.ok(!/复制完整记录/.test(detail));
  assert.ok(!/toggleEdit/.test(detail));
  // 顶部窄栏（时间 / 接口名 / 编辑徽标）也拆掉了：这些在左栏列表里已经有了
  assert.ok(!/hist-bar/.test(detail));
  assert.ok(!/fullTime/.test(detail));

  // 发送按钮长在编辑器的 URL 栏里（sendInBar 分支），不是历史页另做的一颗
  assert.match(editor, /v-if="sendInBar"/);
  assert.match(editor, />发送<\/button>/);
  // 失败 / 取消时原响应不被顶掉，说明单独一行，响应区照旧显示 detail
  assert.match(detail, /class="hist-send-note"/);
  assert.match(css, /\.hist-send-note\s*\{/);
  assert.ok(!/:error="sendState\.error"/.test(detail));

  // 「实际地址」一行：只读预览里用后端那份真实 URL，长地址要能换行读全
  assert.match(editor, /class="hint final-line actual-line"/);
  assert.match(editor, /v-if="preview && sentUrl && sentUrl !== request\.url"/);
  // 后置脚本页也要看到当时发的地址，别再用 !isScriptPage 藏起来
  assert.ok(!/sentUrl\s*&&\s*sentUrl !== request\.url\s*&&\s*!isScriptPage/.test(editor));
  assert.match(css, /\.final-line\.actual-line\s*\{[^}]*word-break:\s*break-all/);
  // 只读页里回车也发（和接口页一致）
  assert.match(editor, /if \(props\.preview && !props\.sendInBar\) return;/);
});

test('历史预览不替现在的环境答话：body 的 JSON 校验整段跳过', () => {
  /*
   * 只读快照里的 {{account}} 当时有没有值，现在无从知道 —— 预览里一律不判变量，
   * URL（urlHasMissing）、整条漏配告示（missingVars）、脚本提示三处都放行了，
   * 只有 body 的 JSON 校验还在照常跑：Body 页签于是挂着一句红字
   * 「格式有问题：变量未赋值：account」，把一条正常的旧记录画成错的。
   *
   * 结构上钉住：preview 的早退必须排在「是不是 JSON」那句之前，否则非 JSON 的
   * body 先返回，断言就失去意义了。
   */
  const block = editor.slice(editor.indexOf('const bodyCheck = computed'));
  const guard = block.indexOf("if (props.preview) return { ok: true, msg: '' };");
  const jsonOnly = block.indexOf("if (currentBodyType.value.id !== 'json')");

  assert.ok(guard > 0, 'bodyCheck 里要有 preview 早退');
  assert.ok(jsonOnly > guard, 'preview 早退要排在 JSON 判断前面');
});
