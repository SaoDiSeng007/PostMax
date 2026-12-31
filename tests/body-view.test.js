// ---------------------------------------------------------------------------
// 响应体的三种看法：JSON（格式化文本，默认）/ 树形（可展开折叠）/ Raw（原文）
//
// 这里盯住几件容易回退的事：
//   1. 默认停在 JSON，不是一进来就给一坨压缩原文；三档真能切，且不是 JSON
//      时不会停在空白视图；
//   2. Raw 显示原文（空格、换行、字段顺序都不动），JSON 档才重新序列化；
//   3. JSON 档的着色先转义再拼标签 —— 响应体来自被测服务，不能拿来当 HTML 执行；
//   4. 三处看响应的地方接同一个组件；按节点搜索在默认档也不会变成摆设。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

register('./vue-loader.mjs', import.meta.url);

/*
 * 历史详情现在直接用接口页的请求编辑器，而编辑器会引到 store.js ——
 * 它在模块初始化时读一次 window.innerHeight（编辑区默认高度）。
 * 这里给它一个桩，别让「跑得起来的组件」变成「跑不起来的 import」。
 */
globalThis.window ??= {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};

const { reactive, nextTick } = await import('vue');
const BodyView = (await import('../frontend/js/components/BodyView.js')).default;
const ResponsePanel = (await import('../frontend/js/components/ResponsePanel.js')).default;
const HistoryDetail = (await import('../frontend/js/components/HistoryDetail.js')).default;
const { prettyJson, tooLargeForJson, highlightJson, JSON_VIEW_LIMIT, JSON_COLOR_LIMIT } =
  await import('../frontend/js/jsonView.js');

const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const component = src('../frontend/js/components/BodyView.js');
const panel = src('../frontend/js/components/ResponsePanel.js');
const history = src('../frontend/js/components/HistoryDetail.js');
const report = src('../frontend/js/components/PlanRunResult.js');
const search = src('../frontend/js/useJsonSearch.js');
const searchBar = src('../frontend/js/components/JsonSearchBar.js');
const css = src('../frontend/css/style.css');

/** 直接跑 setup：组件都是运行时编译模板，逻辑全在 setup 里，可不挂 DOM 测 */
function panelSetup(overrides = {}) {
  const props = reactive({
    response: { status: 200, statusText: 'OK', time: 1, size: 2, headers: [], body: '{"a":1}' },
    sending: false, error: '', cancelled: false, assertions: [], extracts: [], writes: [],
    scriptRan: false, consoleEntries: [], consoleDropped: 0, consoleReveal: 0,
    ...overrides,
  });
  return { props, s: ResponsePanel.setup(props, { emit: () => {} }) };
}

/** 拿一份 setup 的返回，props 用 reactive 好模拟「换了另一条响应」 */
const mount = (text, view) => {
  const props = reactive(view === undefined ? { text } : { text, view });
  const emitted = [];
  const s = BodyView.setup(props, { emit: (name, value) => emitted.push([name, value]) });
  return { props, s, emitted };
};

// ------------------------------- 默认 JSON -------------------------------

test('默认停在格式化 JSON，JSON 解析出来了才有这一档', () => {
  const { s } = mount('{"a":1,"b":{"c":2}}');
  assert.equal(s.canTree.value, true);
  assert.equal(s.active.value, 'json');
  assert.deepEqual(s.parsed.value, { a: 1, b: { c: 2 } });
  assert.equal(prettyJson('{"a":1,"b":{"c":2}}'), '{\n  "a": 1,\n  "b": {\n    "c": 2\n  }\n}');
});

test('JSON 档显示的是重新序列化后的文本，Raw 才是原文', () => {
  const raw = '{\n  "b" :  2,   "a": 1\n}';
  assert.equal(prettyJson(raw), '{\n  "b": 2,\n  "a": 1\n}');
  const { s } = mount(raw);
  assert.equal(s.active.value, 'json');
  s.setView('raw');
  assert.equal(s.active.value, 'raw');
  // 模板直接插值 text；一旦改成 JSON.stringify 空格和字段顺序就没了
  assert.match(component, /<pre class="jt selectable"[^>]*>\{\{ text \}\}<\/pre>/);
  assert.doesNotMatch(component, /\{\{[^}]*JSON\.stringify/);
});

test('三档都能切，并把选择告诉父组件（搜索框跟着联动）', () => {
  const { s, emitted } = mount('{"a":1}');
  s.setView('tree');
  assert.equal(s.active.value, 'tree');
  s.setView('raw');
  assert.equal(s.active.value, 'raw');
  s.setView('json');
  assert.equal(s.active.value, 'json');
  assert.deepEqual(emitted, [
    ['update:view', 'tree'], ['update:view', 'raw'], ['update:view', 'json'],
  ]);
});

test('不是 JSON 时 JSON / 树两格禁掉、视图落回 Raw，点了也不生效', () => {
  const { s, emitted } = mount('<html lang="zh"><body>hi</body></html>');
  assert.equal(s.canTree.value, false);
  assert.equal(s.active.value, 'raw', '停在 JSON / 树视图会是一片空白');
  s.setView('json');
  s.setView('tree');
  assert.equal(s.active.value, 'raw');
  assert.deepEqual(emitted, [], '禁用的按钮不该改状态');
});

test('上一发是 JSON、这一发是 HTML：视图自动回落，不会留下空白', () => {
  const { props, s } = mount('{"a":1}');
  assert.equal(s.active.value, 'json');
  props.text = '服务暂时不可用';
  assert.equal(s.active.value, 'raw');
});

test('外部传 view="tree" / "raw" 也认（v-model:view）', async () => {
  assert.equal(mount('{"a":1}', 'tree').s.active.value, 'tree');
  assert.equal(mount('{"a":1}', 'raw').s.active.value, 'raw');
  const { props, s } = mount('{"a":1}', 'raw');
  props.view = 'tree';
  await nextTick();
  assert.equal(s.active.value, 'tree');
});

// ------------------------------- 着色与安全 -------------------------------

test('着色先转义：响应里的 HTML 不会被当成标签执行', () => {
  const pretty = prettyJson('{"html":"<img src=x onerror=alert(1)>"}');
  const html = highlightJson(pretty);
  assert.match(html, /&lt;img/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /class="tk-key"/);
  // token 拼回去要和原文一字不差（去掉标签、还原实体）
  const back = html
    .replace(/<span class="tk-[^"]*">|<\/span>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  assert.equal(back, pretty);
});

test('超长 JSON 不上色但内容不丢：别往 DOM 里铺十几万个 span', () => {
  const big = '{"a":' + JSON.stringify(Array.from({ length: 60000 }, (_, i) => i)) + '}';
  assert.ok(big.length > JSON_COLOR_LIMIT);
  const html = highlightJson(big);
  assert.equal(html, big, '这段没有需要转义的字符，降级后应一字不差');
  assert.doesNotMatch(html, /<span/);
});

test('特别大的 JSON 跳过格式化与扫描，但仍停在 JSON 档并说明原因', () => {
  const big = '{"a":"' + 'x'.repeat(JSON_VIEW_LIMIT) + '"}';
  assert.equal(prettyJson(big), null);
  assert.equal(tooLargeForJson(big), true);
  const { s } = mount(big);
  assert.equal(s.active.value, 'json');
  assert.equal(s.jsonHtml.value, '', '连扫描都别做，否则主线程照样卡住');
  assert.match(component, /响应较大，格式化已跳过/);
});

// ------------------------------- 界面接线 -------------------------------

test('三颗按钮都在，JSON / 树在不可格式化时 disabled', () => {
  assert.match(component, />JSON<\/button>/);
  assert.match(component, />展开折叠<\/button>/);
  assert.match(component, />Raw<\/button>/);
  assert.match(component, /:disabled="!canTree"/);
  assert.match(component, /响应不是 JSON，只能看原文/);
});

test('看响应的地方都走同一个组件，不再各写一遍树 / 原文', () => {
  for (const [name, text] of [['响应面板', panel], ['方案报告', report]]) {
    assert.match(text, /import BodyView from '.\/BodyView.js'/, `${name} 得引组件`);
    assert.match(text, /<BodyView/, `${name} 模板里得真的用上`);
    assert.doesNotMatch(text, /JsonNode/, `${name} 不该再自己渲染 JSON 树`);
  }
  /*
   * 历史详情不再自己摆一遍响应：整块交给响应面板。
   * 以前它在自己的页签里又写了一套「响应 / 响应头」，接口页改了什么，
   * 历史里看到的还是老样子 —— 同一个响应在两处的长相不该分头维护。
   */
  assert.match(history, /import ResponsePanel from '.\/ResponsePanel.js'/);
  assert.match(history, /<ResponsePanel/);
  assert.doesNotMatch(history, /JsonNode|BodyView|JsonSearchBar/, '响应体不该再在历史详情里另写一遍');
  assert.ok(
    HistoryDetail.components.RequestEditor && HistoryDetail.components.ResponsePanel,
    '历史详情挂的就是接口页那两个组件'
  );
});

test('搜索不再自动切到展开折叠：在 JSON / Raw 档原地高亮并给出计数', async () => {
  assert.equal(panelSetup().s.bodyView.value, 'json');
  // 搜索框本身抽成了公共件：禁用态、占位文案都在那一份里
  assert.match(searchBar, /:disabled="!canSearch"/);
  assert.doesNotMatch(search, /bodyView\.value = 'tree'/, '输入关键词不能再改视图');
  assert.match(panel, /:show-nav="canSearch && !!jt\.keyword\.trim\(\)"/);
  assert.match(panel, /v-model:view="bodyView"/);
  assert.match(panel, /:keyword="jt\.keyword"/);
  assert.match(panel, /:current-index="currentIndex"/);

  const { s } = panelSetup({ response: {
    status: 200, statusText: 'OK', time: 1, size: 20, headers: [], body: '{"msg":"时间：12:34"}',
  } });
  s.searchInput.value = '时间:12:34';
  await nextTick();
  assert.equal(s.bodyView.value, 'json', '输入搜索词后仍停在 JSON 档，不跳视图');
  s.jt.keyword = '时间:12:34';
  await nextTick();
  assert.equal(s.bodyView.value, 'json', '关键词生效后也不跳视图');
  assert.equal(s.matchTotal.value, 1, '文本视图按原始消息命中 1 处');
  assert.equal(s.textMatches.value.length, 1);
  assert.equal(s.matchPaths.value.length, 1, '树节点匹配仍可用（用户手动切到展开折叠时用）');
});

test('JSON 档 / Raw 档在原文里高亮命中片段，切视图后各算各的', async () => {
  const { s, props } = panelSetup({ response: {
    status: 200, statusText: 'OK', time: 1, size: 30, headers: [], body: '{"msg":"时间：12:34"}',
  } });
  s.jt.keyword = '时间:12:34';
  await nextTick();
  const bodyProps = reactive({
    text: props.response.body, view: 'json', keyword: '时间:12:34', currentIndex: 0,
  });
  const body = BodyView.setup(bodyProps, { emit: () => {} });
  assert.match(body.jsonHtml.value, /<mark class="jt-current">时间：12:34<\/mark>/);
  assert.doesNotMatch(body.jsonHtml.value, /class="tk-string">时间/, '命中段由 mark 接管');

  s.bodyView.value = 'raw';
  await nextTick();
  assert.equal(s.matchTotal.value, 1, 'Raw 档同样能搜到原文');
  bodyProps.view = 'raw';
  bodyProps.currentIndex = 0;
  assert.match(body.rawHtml.value, /<mark class="jt-current">时间：12:34<\/mark>/);

  // 切回树视图：只用节点命中，不再算文本命中
  s.bodyView.value = 'tree';
  await nextTick();
  assert.equal(s.textMatches.value.length, 0);
  assert.equal(s.matchTotal.value, 1);
  assert.equal(s.jt.currentPath, 'msg');
});

test('历史里的响应也带「按节点搜索」：因为用的就是响应面板那一只', () => {
  // 以前只有接口页有搜索框，历史里同一个响应区缺一块。现在历史详情直接摆响应面板，
  // 搜索框、自动切树、上下条都跟着一起过来，不会再出现「一边有、一边没有」。
  assert.match(panel, /import JsonSearchBar from '.\/JsonSearchBar\.js'/);
  assert.match(panel, /<JsonSearchBar/);
  assert.match(panel, /useJsonSearch\(/);
  assert.match(history, /<ResponsePanel[^>]*:response="detail"/, '历史详情的响应区就是响应面板');
  assert.match(history, /const detail = computed\(/, '这条记录回来的那份响应');
});

test('切换条吸顶，不然长响应切视图得先滚回顶部', () => {
  assert.match(css, /\.body-view-bar\s*\{[^}]*position:\s*sticky/s);
  assert.match(css, /\.body-view-bar\s*\{[^}]*z-index:\s*\d+/s);
});
