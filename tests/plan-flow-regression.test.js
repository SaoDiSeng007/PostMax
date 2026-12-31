// ---------------------------------------------------------------------------
// 方案自动化全流程走查发现的前端问题回归测试：
//   1. 报告组件 PlanRunResult 模板引用了 totalCount 但 setup 没返回 -> 「全部 / 只看失败」筛选条永远不渲染；
//      用「真实编译并执行模板 + 严格变量检查」抓这类「编译过但运行时静默 undefined」的问题。
//   2. 筛选按钮数字要和筛出的分组行一致；纯停止的运行不显示「只重跑失败的」（后端会 400），但筛选可点。
//   3. PlanRunPage：缺变量未执行的失败整轮显示「有未执行」而不是「全部通过」；预期遍数看运行快照行数。
//   4. rerunTargets 前插/删除步骤后按 stepId 定位，不拿同下标的其它步骤顶替。
//   5. persist.js flushEntities 结束后必须把 runtime.saving 清回 null，否则 checkRemote 的
//      `if (syncState.saving || runtime.saving) return` 在第一次保存环境/偏好后永久拦截自动增量同步。
// ---------------------------------------------------------------------------
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);
const vue = await import('vue');
const { nextTick, reactive, ref } = vue;

const windowListeners = {};
globalThis.window = {
  innerHeight: 900,
  innerWidth: 1280,
  addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
  removeEventListener() {},
};
globalThis.document = {
  documentElement: { dataset: {} },
  hidden: false,
  addEventListener() {},
  removeEventListener() {},
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {} }),
};
// 阻止 setInterval / BroadcastChannel 挂住 Node 测试进程；focus 回调已捕获，可手动触发 checkRemote
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const t = realSetInterval(...args);
  t.unref();
  return t;
};
const RealBC = globalThis.BroadcastChannel;
globalThis.BroadcastChannel = class {
  postMessage() {}
  close() {}
  addEventListener() {}
};

const { createFakeApi } = await import('./helpers/fake-api.js');
const api = createFakeApi();
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => api.fetch(url, init);

after(() => {
  globalThis.setInterval = realSetInterval;
  globalThis.fetch = realFetch;
  if (RealBC) globalThis.BroadcastChannel = RealBC;
});

const S = await import('../frontend/js/store.js');
const P = await import('../frontend/js/store/persist.js');
const { runtime } = await import('../frontend/js/store/runtime.js');
const { rerunTargets } = await import('../frontend/js/planSteps.js');
const PlanRunResult = (await import('../frontend/js/components/PlanRunResult.js')).default;
const PlanRunPage = (await import('../frontend/js/components/PlanRunPage.js')).default;
const PlanView = (await import('../frontend/js/components/PlanView.js')).default;
const KeyValueTable = (await import('../frontend/js/components/KeyValueTable.js')).default;

test('KeyValueTable 末尾空行写 key 或 value（writeBlank）不再抛 activeEntry ReferenceError', () => {
  const props = reactive({
    modelValue: [], keyPlaceholder: 'Key', valuePlaceholder: 'Value',
    vars: null, declared: undefined, declaredStatus: undefined, marks: undefined,
    readonly: false, autoAdd: true, showCheckbox: true,
  });
  const emitted = [];
  const bindings = KeyValueTable.setup(props, {
    emit: (ev, val) => {
      if (ev === 'update:modelValue') {
        emitted.push(val);
        props.modelValue = val;
      }
    },
  });

  // 模拟用户在末尾常驻空行敲下第一个 key
  const blankRow = bindings.displayRows.value[bindings.displayRows.value.length - 1];
  assert.equal(blankRow.blank, true);
  assert.doesNotThrow(() => bindings.onKeyInput(blankRow, { target: { value: 'Authorization' } }));
  assert.equal(props.modelValue.length, 1);
  assert.equal(props.modelValue[0].key, 'Authorization');
  assert.equal(props.modelValue[0].value, '');
  assert.equal(props.modelValue[0].enabled, true);

  // 再模拟从空行直接写 value（VarField commit 走的是 writeValue -> writeBlank('value')）
  props.modelValue = [];
  const bindings2 = KeyValueTable.setup(props, {
    emit: (ev, val) => { if (ev === 'update:modelValue') props.modelValue = val; },
  });
  const blankRow2 = bindings2.displayRows.value[0];
  assert.equal(blankRow2.blank, true);
  assert.doesNotThrow(() => bindings2.writeValue(blankRow2, 'Bearer token-value'));
  assert.equal(props.modelValue.length, 1);
  assert.equal(props.modelValue[0].value, 'Bearer token-value');
  assert.ok(emitted.length >= 1);
});

// ---------------- 通用：严格编译执行模板（任何模板变量未在 props/setup 提供就抛错） ----------------

function compileRender(comp) {
  return vue.compile(comp.template, {
    decodeEntities: (s) => s,
    onError: (e) => { throw e; },
  });
}

function renderStrict(comp, render, props, bindings, extra = {}) {
  const cache = [];
  const target = { ...props, ...bindings, ...extra, _cache: cache, $emit: () => {} };
  const proxy = new Proxy(target, {
    has: (t, k) => k !== Symbol.unscopables && k !== 'eval' && k !== 'arguments',
    get(t, k) {
      if (k === Symbol.unscopables) return undefined;
      if (k === '_Vue') return vue;
      if (k in t) return vue.unref(t[k]);
      if (k in vue) return vue[k];
      if (typeof k === 'string' && (k.startsWith('_') || k.startsWith('$'))) return undefined;
      if (typeof k === 'string' && k in globalThis) return globalThis[k];
      throw new Error(`模板引用了未提供的变量（setup 漏 return 或拼错）：${String(k)}`);
    },
    set(t, k, v) {
      // 对齐 Vue proxyRefs：对 ref 属性赋值写进 .value（模板里 @click="onlyFailed = true" 走的就是这条）
      if (k in t && vue.isRef(t[k])) t[k].value = v;
      else t[k] = v;
      return true;
    },
  });
  return render(proxy, cache);
}

function textOf(n) {
  if (n === null || n === undefined || typeof n === 'boolean') return '';
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(textOf).join('');
  if (typeof n === 'object') return textOf(n.children);
  return '';
}

function findByTag(vn, tag, out = []) {
  if (!vn || typeof vn !== 'object') return out;
  if (Array.isArray(vn)) { vn.forEach((x) => findByTag(x, tag, out)); return out; }
  if (vn.type === tag) out.push(vn);
  if (vn.children && typeof vn.children !== 'function') findByTag(vn.children, tag, out);
  return out;
}

function withUnrefTimers(fn) {
  const orig = globalThis.setInterval;
  globalThis.setInterval = (...args) => {
    const t = orig(...args);
    t.unref();
    return t;
  };
  try { return fn(); } finally { globalThis.setInterval = orig; }
}

const makeReportRun = () => ({
  jobId: 'job-1', at: 10000, finishedAt: 11000, status: 'failed', totals: { steps: 2 },
  rows: [
    { no: 1, status: 'ok', steps: [
      { stepId: 'ok1', no: 1, name: '通过步骤', method: 'GET', status: 'ok', httpStatus: 200, time: 5, assertions: [] },
    ] },
    { no: 2, status: 'failed', steps: [
      { stepId: 'bad1', no: 2, name: '失败步骤', method: 'POST', status: 'failed', httpStatus: 422, time: 5, error: 'HTTP 422', assertions: [] },
    ] },
  ],
  shared: [],
});

test('报告页筛选条真实渲染出来，全部/只看失败数字与行数一致且点击能筛选', () => {
  const run = reactive(makeReportRun());
  const props = reactive({ run, running: false, readonly: false, planName: '方案', history: [], runIndex: 0 });
  const bindings = withUnrefTimers(() => PlanRunResult.setup(props, { emit: () => {} }));
  assert.ok(bindings.totalCount, 'setup 必须返回 totalCount');
  assert.equal(bindings.totalCount.value, 2);
  assert.equal(bindings.badGroupCount.value, 1);

  const render = compileRender(PlanRunResult);
  let vnode = renderStrict(PlanRunResult, render, props, bindings);
  let buttons = findByTag(vnode, 'button');
  const allBtn = buttons.find((b) => textOf(b).includes('全部'));
  const badBtn = buttons.find((b) => textOf(b).includes('只看失败'));
  assert.ok(allBtn && badBtn, '报告页必须渲染出 全部 / 只看失败 筛选按钮');
  assert.equal(textOf(allBtn).replace(/\s+/g, ' ').trim(), '全部 2');
  assert.equal(textOf(badBtn).replace(/\s+/g, ' ').trim(), '只看失败 1');
  assert.equal(bindings.visibleGroups.value.length, 2);

  // 真实调用按钮 onClick 处理器切到「只看失败」
  badBtn.props.onClick({ stopPropagation() {} });
  assert.equal(bindings.onlyFailed.value, true);
  assert.equal(bindings.visibleGroups.value.length, 1);
  vnode = renderStrict(PlanRunResult, render, props, bindings);
  assert.equal(bindings.visibleGroups.value[0].name, '失败步骤');

  // 全通过的运行：只看失败按钮禁用，「只重跑失败的」不出现
  props.run = reactive({
    jobId: 'job-ok', at: 1, finishedAt: 2, status: 'done', totals: { steps: 1 },
    rows: [{ no: 1, status: 'ok', steps: [
      { stepId: 'ok1', no: 1, name: '通过步骤', method: 'GET', status: 'ok', httpStatus: 200, time: 1, assertions: [] },
    ] }], shared: [],
  });
  bindings.onlyFailed.value = false;
  vnode = renderStrict(PlanRunResult, render, props, bindings);
  buttons = findByTag(vnode, 'button');
  const badBtn2 = buttons.find((b) => textOf(b).includes('只看失败'));
  assert.equal(badBtn2.props.disabled, true, '全通过时只看失败应禁用');
  assert.ok(!buttons.some((b) => textOf(b).includes('只重跑失败的')), '全通过时不显示重跑失败按钮');

  // 纯手动停止的运行：「只重跑失败的」不显示（后端不重跑 stopped），但筛选按钮不该被误禁用
  props.run = reactive({
    jobId: 'job-stop', at: 1, finishedAt: 2, status: 'stopped', totals: { steps: 1 },
    rows: [{ no: 1, status: 'stopped', steps: [
      { stepId: 'st1', no: 1, name: '停止步骤', method: 'GET', status: 'stopped', httpStatus: 0, time: 0, assertions: [] },
    ] }], shared: [],
  });
  vnode = renderStrict(PlanRunResult, render, props, bindings);
  buttons = findByTag(vnode, 'button');
  assert.ok(!buttons.some((b) => textOf(b).includes('只重跑失败的')), '纯停止不该提供重跑失败（后端只重跑 failed/missing）');
  const badBtn3 = buttons.find((b) => textOf(b).includes('只看失败'));
  assert.ok(!badBtn3.props.disabled, '有已停止的分组时只看失败可点');
});

test('运行页缺变量未执行显示「有未执行」而非全部通过，且预期遍数看运行快照行数', () => {
  const run = {
    jobId: 'j-miss', at: 1, finishedAt: 2, status: 'failed', totals: { steps: 2 },
    rows: [
      { no: 1, status: 'missing', steps: [
        { stepId: 's1', no: 1, name: '缺参步', method: 'GET', status: 'missing', httpStatus: 0, time: 0, error: '缺 x', assertions: [] },
      ] },
      { no: 2, status: 'pending', steps: [] },
    ],
    shared: [],
    schedule: { shared: [], perRow: [0] },
    stepIds: ['s1'],
    dataScope: 'step',
  };
  const plan = { id: 'p1', name: '方案', dataLimit: 50, data: { columns: ['x'], rows: Array.from({ length: 50 }, () => ['x']) }, steps: [] };
  const props = reactive({ planName: '方案', plan, run, running: true, paused: false });
  const bindings = withUnrefTimers(() => PlanRunPage.setup(props, { emit: () => {} }));
  assert.notEqual(bindings.stateText.value, '全部通过');
  // 还在 running 时跑着的组提示「跑着呢 1 / N 遍」：N 应取 run.rows 的 2 行，而非事后改成的 dataLimit=50
  const render = compileRender(PlanRunPage);
  const text = textOf(renderStrict(PlanRunPage, render, props, bindings));
  assert.ok(text.includes('跑着呢 1 / 2 遍'), `预期遍数没用运行快照：${text.slice(0, 400)}`);

  props.running = false;
  assert.equal(bindings.stateText.value, '有未执行', '只有缺变量未执行时状态词应有未执行，不能是全部通过');
});

test('方案步骤展开：循环次数输入与折叠行「循环 ×N」标记；非法值本地拦下不提交', () => {
  const req = {
    name: '天气', method: 'GET', url: 'http://up.test/w',
    headers: [], params: [], pathParams: [], bodyType: 'json', body: '', bodyForm: [],
    assertions: [], extracts: [], script: '', afterScript: '',
  };
  const plan = reactive({
    id: 'plan-loop', name: '方案', envId: '', userId: '', onError: 'continue',
    concurrency: 1, intervalMs: 0, retry: 0, timeoutMs: 0,
    steps: [{ id: 's1', enabled: true, repeat: 3, request: req }],
    vars: [], data: null, dataLimit: 0, dataScope: 'step',
  });
  const props = reactive({
    plan, step: plan.steps[0], view: 'steps', dirty: false,
    environments: [], users: [], stepVars: {}, urlVars: {},
    run: null, sessionRun: null, running: false, planRunHistory: [], runIndex: 0,
    changed: () => false, missing: () => false, editorHeight: 200,
  });
  const emitted = [];
  const bindings = PlanView.setup(props, { emit: (ev, val) => emitted.push([ev, val]) });
  const render = compileRender(PlanView);
  let text = textOf(renderStrict(PlanView, render, props, bindings));
  assert.ok(text.includes('循环 ×3'), `折叠行要显示 循环 ×3：${text.slice(0, 300)}`);
  assert.ok(text.includes('循环次数'), '展开体要有循环次数输入框');

  // 合法值 → emit set-step-repeat
  bindings.onRepeatChange(plan.steps[0], { target: { value: '10' } });
  assert.deepEqual(emitted.at(-1), ['set-step-repeat', { stepId: 's1', value: 10 }]);

  // 非法值 → 本地标红提示、不 emit
  const before = emitted.length;
  bindings.onRepeatChange(plan.steps[0], { target: { value: '0' } });
  assert.equal(emitted.length, before, '非法值不能提交');
  assert.ok(bindings.repeatErrorOf('s1'), '非法值要显示错误文案');

  // 留空按 1，错误提示清掉
  bindings.onRepeatChange(plan.steps[0], { target: { value: '' } });
  assert.deepEqual(emitted.at(-1), ['set-step-repeat', { stepId: 's1', value: 1 }]);
  assert.equal(bindings.repeatErrorOf('s1'), '');

  // 循环 1 时折叠行不显示标记
  plan.steps[0].repeat = 1;
  text = textOf(renderStrict(PlanView, render, props, bindings));
  assert.ok(!text.includes('循环 ×'), '循环 1 次不显示标记');
});

test('运行页：预期遍数与落点按 run.loops / loop 算，旧记录按 1', () => {
  const cell = (loop, status = 'ok') => ({
    stepId: 's1', no: 1, loop, name: '天气', method: 'GET', status,
    httpStatus: 200, time: 1, assertions: [],
  });
  const run = {
    jobId: 'j-loop', at: 1, finishedAt: 2, status: 'done', totals: { steps: 4 },
    loops: [2], schedule: { shared: [], perRow: [0] }, stepIds: ['s1'], dataScope: 'step',
    rows: [
      { no: 1, status: 'ok', steps: [cell(1), cell(2)] },
      { no: 2, status: 'ok', steps: [cell(1), cell(2)] },
    ],
    shared: [],
  };
  const props = reactive({ planName: '方案', plan: null, run, running: false, paused: false });
  const bindings = withUnrefTimers(() => PlanRunPage.setup(props, { emit: () => {} }));
  let groups = bindings.stepGroups.value;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].expected, 4, '2 行 × 循环 2 = 预期 4 遍');
  assert.deepEqual(groups[0].runs.map((r) => r.where), [
    '第 1 行', '第 1 行 · 第 2 次', '第 2 行', '第 2 行 · 第 2 次',
  ]);

  // 跑完再把方案循环次数改大：历史报告仍认开跑快照 run.loops
  props.plan = reactive({
    id: 'p1', name: '方案', data: { columns: ['x'], rows: [['a'], ['b']] },
    steps: [{ id: 's1', enabled: true, repeat: 9, request: { url: '/x?i={{x}}' } }],
  });
  assert.equal(bindings.stepGroups.value[0].expected, 4, '不能读当前方案的 repeat=9');

  // 整轮步骤循环 2 次：落点写「整轮 · 第 k 次」，循环 1 次保持「整轮一遍」
  props.run = reactive({
    jobId: 'j-loop-shared', at: 1, finishedAt: 2, status: 'done', totals: { steps: 2 },
    loops: [2], schedule: { shared: [0], perRow: [] }, stepIds: ['w'], dataScope: 'step',
    rows: [{ no: 1, status: 'pending', steps: [null, null] }],
    shared: [
      { stepId: 'w', no: 1, loop: 1, name: '天气', method: 'GET', status: 'ok', httpStatus: 200, time: 1, assertions: [] },
      { stepId: 'w', no: 1, loop: 2, name: '天气', method: 'GET', status: 'ok', httpStatus: 200, time: 1, assertions: [] },
    ],
  });
  groups = bindings.stepGroups.value;
  assert.equal(groups[0].expected, 2);
  assert.deepEqual(groups[0].runs.map((r) => r.where), ['整轮一遍', '整轮 · 第 2 次']);
  const text = textOf(renderStrict(PlanRunPage, compileRender(PlanRunPage), props, bindings));
  assert.ok(text.includes('2 遍'), '整轮循环 2 次要显示 2 遍而不是「整轮一遍」');

  // 旧记录没有 loops / loop：预期遍数 = 行数，落点不带次数
  props.run = reactive({
    jobId: 'j-old', at: 1, finishedAt: 2, status: 'done', totals: { steps: 2 },
    schedule: { shared: [], perRow: [0] }, stepIds: ['s1'], dataScope: 'step',
    rows: [
      { no: 1, status: 'ok', steps: [cell(undefined)] },
      { no: 2, status: 'ok', steps: [cell(undefined)] },
    ],
    shared: [],
  });
  groups = bindings.stepGroups.value;
  assert.equal(groups[0].expected, 2);
  assert.deepEqual(groups[0].runs.map((r) => r.where), ['第 1 行', '第 2 行']);
});

test('rerunTargets 前插步骤后按 stepId 找回原失败与依赖；已删步骤不拿同位置顶替', () => {
  const steps = [
    { id: 'new', request: { url: '/new', headers: [] } },
    { id: 'login', request: { url: '/login?u={{userId}}', headers: [], extracts: [{ to: 'token' }] } },
    { id: 'order', request: { url: '/order', headers: [{ key: 'Authorization', value: '{{token}}' }] } },
  ];
  const run = {
    stepIds: ['login', 'order'],
    rows: [{ no: 1, steps: [
      { stepId: 'login', status: 'ok' },
      { stepId: 'order', status: 'failed' },
    ] }],
  };
  const marks = rerunTargets(run, steps, ['userId']);
  assert.equal(marks.get('0:2'), 'target', '原失败 order 当前下标是 2');
  assert.equal(marks.get('0:1'), 'dep', '上游 login 当前下标是 1，要作为依赖带上');
  assert.equal(marks.has('0:0'), false, '新插入在 0 的位置不能被误当成失败目标');

  // 删掉 order 后：重跑目标是空，而不是拿现在下标 1 的别的步骤顶替
  const afterDelete = [steps[0], steps[1]];
  const marksDel = rerunTargets(run, afterDelete, ['userId']);
  assert.equal(marksDel.size, 0, '失败的步骤删掉后不应重跑任何其它步骤');
});

test('保存环境后 runtime.saving 必须清空，自动增量同步 checkRemote 不被永久卡死', async () => {
  api.reset();
  const env = {
    id: 'env-sync-1', projectId: 'p1', name: '同步环境', rev: 1,
    groups: [{ id: 'g1', name: '默认', vars: [{ enabled: true, key: 'k', value: 'v1' }] }],
    users: [],
  };
  S.state.projects = [{ id: 'p1', name: '项目一', dirs: [], requests: [], plans: [], planGroups: [], publicScripts: [] }];
  S.state.environments = [env];
  S.state.activeEnvId = 'env-sync-1';
  S.state.activeUserId = '';
  api.seedFromState(S.state);
  S.syncState.ready = false;
  await S.loadState();
  await S.openProject('p1');
  await nextTick();

  // 触发一次环境修改并落盘（走真实的防抖/flushSave 链路）
  S.state.environments[0].groups[0].vars[0].value = 'v2-after-save';
  await nextTick();
  assert.equal(await P.flushSave(), true, '环境修改应保存成功');
  assert.equal(S.syncState.saving, false);
  assert.equal(runtime.saving, null, '落盘结束后 runtime.saving 必须回到 null（之前留着已完成的 Promise 导致恒真）');

  // 现在后端出现了远端变更（meta.revision 变大），模拟窗口重新获得焦点触发 checkRemote
  const targetSeq = S.state.sync.seq + 50;
  let metaHits = 0;
  let changesHits = 0;
  api.on('GET', '/api/state/meta', () => {
    metaHits += 1;
    return new Response(JSON.stringify({ revision: targetSeq, mtime: String(Date.now()), size: 0 }), { status: 200 });
  });
  api.on('GET', '/api/changes', ({ query }) => {
    changesHits += 1;
    const since = Number(query.get('since')) || 0;
    return new Response(JSON.stringify({ changes: [], latestSeq: Math.max(since, targetSeq), hasMore: false }), { status: 200 });
  });

  assert.ok((windowListeners.focus || []).length > 0, 'startPersistence 应注册 window focus 同步监听');
  for (const fn of windowListeners.focus) await fn();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(metaHits, 1, '落盘完成后 checkRemote 必须真的去拉 /api/state/meta（修复前被 runtime.saving 恒真直接 return）');
  assert.ok(changesHits >= 1, 'meta 落后后应拉取 /api/changes 消费远端变更');
  assert.equal(S.state.sync.seq, targetSeq, '增量游标推进到远端最新版本');
});
