// ---------------------------------------------------------------------------
// 响应区的两个默认行为：
//   1. Body 里的 JSON 树默认**全展开**（以前只开前两层，list / 嵌套对象都得手点），
//      同时给大响应留一道按行数计的预算，别把浏览器铺死；
//   2. 单独点「运行」跑脚本、这次有 console 输出时，响应区自动切到「控制台」；
//      点「发送」走的不是这条路，默认仍看 Body。
//
// 需要 DOM 桩 + vue（见 tests/vue-loader.mjs 的说明）。跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

register('./vue-loader.mjs', import.meta.url);

const { reactive, nextTick } = await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = { documentElement: { dataset: {} } };

const JsonNode = (await import('../frontend/js/components/JsonNode.js')).default;
const BodyView = (await import('../frontend/js/components/BodyView.js')).default;
const ResponsePanel = (await import('../frontend/js/components/ResponsePanel.js')).default;
const {
  AUTO_EXPAND_ROWS, CHILD_BATCH, newExpandBudget, takeExpandBudget,
} = await import('../frontend/js/expandBudget.js');
const S = await import('../frontend/js/store.js');

const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const jsonNodeSrc = src('../frontend/js/components/JsonNode.js');
const bodyViewSrc = src('../frontend/js/components/BodyView.js');
const panelSrc = src('../frontend/js/components/ResponsePanel.js');
const consoleSrc = src('../frontend/js/components/ConsolePanel.js');
const editorSrc = src('../frontend/js/components/RequestEditor.js');
const scriptEditorSrc = src('../frontend/js/components/ScriptEditor.js');
// 响应区挂在接口页主区里（main.js 只管装配，模板已按布局拆分）
const mainSrc = src('../frontend/js/components/ApiWorkspace.js');
const storeSrc = src('../frontend/js/store/send.js');

/** 直接跑 setup：这个项目的组件都是运行时编译模板，逻辑全在 setup 里，可不挂 DOM 测 */
const nodeSetup = (data, budget = newExpandBudget()) =>
  JsonNode.setup(reactive({ data, label: '', path: '', budget }), { emit: () => {} });

const panelSetup = (overrides = {}) => {
  const props = reactive({
    response: null,
    sending: false,
    error: '',
    cancelled: false,
    assertions: [],
    extracts: [],
    writes: [],
    scriptRan: false,
    consoleEntries: [],
    consoleDropped: 0,
    consoleReveal: 0,
    ...overrides,
  });
  return { props, s: ResponsePanel.setup(props, { emit: () => {} }) };
};

const log = (id) => ({ id, at: 1, source: '测试接口', phase: 'pre', level: 'log', args: ['hi'] });
const response = () => ({
  status: 200, statusText: 'OK', time: 12, size: 2, headers: [], body: '{}',
});

// ------------------------------- 默认全展开 -------------------------------

test('预算：不限时全开，按行扣，超了就折起来', () => {
  assert.equal(takeExpandBudget(null, 99999), true, '没预算（控制台里的小对象）不限');
  const b = newExpandBudget();
  assert.equal(b.left, AUTO_EXPAND_ROWS);
  assert.equal(takeExpandBudget(b, 3), true);
  assert.equal(b.left, AUTO_EXPAND_ROWS - 3);
  const tight = { left: 2 };
  assert.equal(takeExpandBudget(tight, CHILD_BATCH), false, '一层就超过剩余预算');
  assert.equal(tight.left, 0);
  assert.equal(takeExpandBudget(tight, 0), true, '空分支不该被算成超支');
});

test('嵌套分支默认展开（原来第 3 层起就折着）', () => {
  // 顺着 5 层逐层 setup，共用同一只预算：每一层都该是开着的
  const budget = newExpandBudget();
  let data = { d: 1 };
  for (let i = 0; i < 5; i += 1) data = { ['level' + i]: data };
  for (let i = 0; i < 5; i += 1) {
    const s = nodeSetup(data, budget);
    assert.equal(s.open.value, true, '第 ' + i + ' 层');
    data = Object.values(data)[0];
  }
  assert.doesNotMatch(jsonNodeSrc, /props\.depth\s*<\s*2/, '别把「只开两层」写回来');
  assert.match(jsonNodeSrc, /const open = ref\(defaultOpen\(\)\)/);
});

test('响应体换一份就换一只新预算，手动收起的节点重新按默认展开', async () => {
  const budget = newExpandBudget();
  const props = reactive({ data: { a: 1 }, label: '', path: '', budget });
  const s = JsonNode.setup(props, { emit: () => {} });
  s.open.value = false;
  assert.equal(s.open.value, false);

  props.budget = newExpandBudget();
  await nextTick();
  assert.equal(s.open.value, true, '新响应不该带着上一发的折叠状态');
});

test('预算要传给子节点，整棵树才共用同一份', () => {
  assert.match(jsonNodeSrc, /:budget="budget"/);
  assert.match(bodyViewSrc, /:budget="expandBudget"/);
});

test('大响应：铺到行数上限后，更深的分支自动折起来（仍可手点开）', () => {
  const budget = newExpandBudget();
  // 每层 200 个子项，只沿第一个往下走：模拟组件按深度优先逐层 setup 时扣预算
  let data = null;
  for (let i = 0; i < 25; i += 1) {
    const wide = {};
    for (let k = 0; k < CHILD_BATCH; k += 1) wide['k' + k] = null;
    wide.k0 = data;
    data = wide;
  }
  const opens = [];
  for (let i = 0; i < 25; i += 1) {
    opens.push(nodeSetup(data, budget).open.value);
    data = data.k0;
  }
  const affordable = AUTO_EXPAND_ROWS / CHILD_BATCH;
  assert.ok(opens.slice(0, affordable).every(Boolean), '预算内每层都该展开');
  assert.equal(opens[affordable], false, '预算花完的下一层该折起来');
});

test('BodyView 换响应 / 切 Raw 再回来，都发一只没花过的新预算', () => {
  const props = reactive({ text: '{"a":1}', view: 'tree' });
  const s = BodyView.setup(props, { emit: () => {} });
  const first = s.expandBudget.value;
  assert.equal(first.left, AUTO_EXPAND_ROWS);
  first.left = 1;
  assert.equal(s.expandBudget.value.left, 1, '同一份响应复用同一只预算');

  props.text = '{"a":2}';
  assert.notEqual(s.expandBudget.value, first, '换响应要换预算');
  assert.equal(s.expandBudget.value.left, AUTO_EXPAND_ROWS);

  const second = s.expandBudget.value;
  s.setView('raw');
  assert.notEqual(s.expandBudget.value, second, '切回树视图时树是重新挂的');
  assert.equal(s.expandBudget.value.left, AUTO_EXPAND_ROWS);
});

// ------------------------------- 自动打开控制台 -------------------------------

test('响应区初始停在 Body；单独跑脚本有 console 输出才自动切到控制台', async () => {
  const { props, s } = panelSetup({ response: response() });
  assert.equal(s.tab.value, 'body');

  props.consoleEntries = [log(1)];
  props.consoleReveal = 1;
  await nextTick();
  assert.equal(s.tab.value, 'console');
});

test('只发请求、脚本也输出了日志，不带 reveal 信号就不抢 Body', async () => {
  const { props, s } = panelSetup({ response: response() });
  props.consoleEntries = [log(1), log(2)];
  await nextTick();
  assert.equal(s.tab.value, 'body', '点「发送」默认看响应体');
});

test('reveal 有变化但一条日志都没有，不切空白控制台', async () => {
  const { props, s } = panelSetup({ response: response() });
  props.consoleReveal = 1;
  await nextTick();
  assert.equal(s.tab.value, 'body');
});

test('自动打开控制台后，下一次「发送」回来的响应把页签退回 Body', async () => {
  const { props, s } = panelSetup({ response: null });
  props.consoleEntries = [log(1)];
  props.consoleReveal = 1;
  await nextTick();
  assert.equal(s.tab.value, 'console');

  props.response = response();
  await nextTick();
  assert.equal(s.tab.value, 'body');
});

test('用户手点的页签是明确选择，新响应不把它抢回 Body', async () => {
  const { props, s } = panelSetup({ response: null });
  props.consoleEntries = [log(1)];
  props.consoleReveal = 1;
  await nextTick();
  s.chooseTab('headers');
  props.response = response();
  await nextTick();
  assert.equal(s.tab.value, 'headers');
});

test('清空控制台不动 reveal（不然发请求清日志会被当成一次新信号）', () => {
  S.consoleLog.entries = [log(1)];
  S.consoleLog.reveal = 7;
  S.clearConsole();
  assert.deepEqual(S.consoleLog.entries, []);
  assert.equal(S.consoleLog.dropped, 0);
  assert.equal(S.consoleLog.reveal, 7, 'reveal 是单调计数，不随日志清空归零');
});

test('信号只在「单独运行脚本」那条路上自增，发送流程不打这个标记', () => {
  const manual = storeSrc.slice(storeSrc.indexOf('export async function runActiveScript'));
  const send = manual.slice(0, manual.indexOf('export async function sendRequest'));
  assert.match(send, /consoleLog\.reveal \+= 1/);
  assert.match(send, /pushConsole\(/, '得先把日志放进去再通知，界面才不会看到空列表');
  const sendBody = manual.slice(manual.indexOf('export async function sendRequest'));
  assert.doesNotMatch(sendBody, /consoleLog\.reveal \+= 1/);
  assert.match(mainSrc, /:console-reveal="consoleLog\.reveal"/);
});

test('控制台刚挂上就滚到最新一条，别停在上次跑的旧日志上', () => {
  assert.match(consoleSrc, /onMounted\(\(\) => \{/);
  assert.match(consoleSrc, /if \(!props\.inline && stick\.value && count\.value\) scrollToEnd\(\)/);
});

test('脚本结果里把「已自动打开控制台」说清楚，发送跑的仍指路', () => {
  assert.match(scriptEditorSrc, /已自动打开响应区的「控制台」/);
  assert.match(scriptEditorSrc, /见响应区的「控制台」/);
});
