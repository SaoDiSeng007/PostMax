// ---------------------------------------------------------------------------
// 自动化步骤的单接口调试（frontend/js/store/stepDebug.js + PlanView 接线）
//
// 盯这几件事：
//   1. 发送的就是页面当前草稿（URL / 参数 / 断言 / 提取改完没保存也生效）；
//   2. 变量表按方案实际环境 / 账号 / 方案变量 / 测试数据列名合成；
//   3. 结果按步骤各存各的（响应 / 断言 / 提取 / 错误），不写历史、不写回环境；
//   4. PlanView 展开体里摆的是同一个 RequestEditor（带「发送」）和 ResponsePanel。
// ---------------------------------------------------------------------------
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);
const vue = await import('vue');
const { nextTick, reactive } = vue;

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

const S = await import('../frontend/js/store.js');
const { formatValue } = await import('../frontend/js/assert.js');
const PlanView = (await import('../frontend/js/components/PlanView.js')).default;
const RequestEditor = (await import('../frontend/js/components/RequestEditor.js')).default;
const ResponsePanel = (await import('../frontend/js/components/ResponsePanel.js')).default;

const jsonReply = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const proxyReply = (body = '{"data":{"token":"tok-abc"}}') => ({
  status: 200,
  statusText: 'OK',
  headers: [{ key: 'Content-Type', value: 'application/json' }, { key: 'X-Trace', value: 'tr-1' }],
  body,
  time: 5,
  size: body.length,
  request: { url: 'http://mock.test/echo', method: 'POST', headers: [], body: '{"q":"1"}' },
});

const viewExtracts = (items) =>
  items.map((item) => ({
    key: item.key,
    path: item.path,
    from: item.from || 'body',
    ok: item.ok,
    value: item.ok ? formatValue(item.value) : '',
    reason: item.reason || '',
  }));

const realFetch = globalThis.fetch;
const sent = [];
/** 覆盖某次 /api/execute 的响应；返回 null 走默认成功桩 */
let executeOverride = null;

globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes('/api/execute')) {
    const body = JSON.parse(init.body || '{}');
    sent.push(body);
    if (executeOverride) return executeOverride(body, init);
    if (body.request?.url?.includes('FAIL_PRE')) {
      return jsonReply({
        ok: false,
        phase: 'pre',
        error: '前置脚本执行失败：boom',
        pre: { ok: false, error: 'boom', logs: [], droppedLogs: 0, changes: {}, removals: [] },
        response: null,
        assertions: [],
        extracts: [],
      });
    }
    return jsonReply({
      ok: true,
      error: '',
      phase: '',
      pre: null,
      post: null,
      response: proxyReply(),
      unresolved: [],
      assertions: (body.request?.assertions || []).map((a) => ({
        ...a, ok: true, actual: 200, label: '状态码 等于 200',
      })),
      extracts: viewExtracts((body.request?.extracts || []).map((ex) => ({
        key: ex.to || ex.path, path: ex.path, from: ex.from || 'body', ok: true, value: 'tok-abc',
      }))),
      writes: [],
      writeStatus: { applied: false, persisted: false, message: '未关联项目，变量未写入环境' },
    });
  }
  return jsonReply({ revision: 1, entries: [], job: null });
};

after(() => {
  globalThis.fetch = realFetch;
  globalThis.setInterval = realSetInterval;
  if (RealBC) globalThis.BroadcastChannel = RealBC;
});

const blankRequest = (over = {}) => ({
  id: 'req-1', name: '步骤接口', method: 'GET', url: '{{baseUrl}}/echo',
  params: [], pathParams: [], headers: [], bodyType: 'json', body: '',
  bodyForm: [], script: '', afterScript: '', assertions: [], extracts: [],
  ...over,
});

const setupState = () => {
  S.state.planTabs = [];
  S.state.activePlanTabId = '';
  S.state.activeStepId = '';
  S.state.planStepDebug = {};
  S.state.planEnvOverride = '';
  S.state.planUserOverride = '';
  S.state.projects = [{
    id: 'p1', name: 'P', dirs: [], requests: [],
    plans: [{
      id: 'plan-1', name: '方案', envId: 'env-1', userId: 'u-1', onError: 'continue',
      concurrency: 1, intervalMs: 0, retry: 2, timeoutMs: 15000,
      vars: [{ enabled: true, key: 'mark', value: 'plan-value' }],
      data: { columns: ['colA'], rows: [['r1']] },
      dataLimit: 0, dataScope: 'step',
      steps: [
        { id: 's1', sourceId: '', enabled: true, repeat: 1, request: blankRequest() },
        {
          id: 's2', sourceId: '', enabled: true, repeat: 1,
          request: blankRequest({ id: 'req-2', name: '第二步', url: '{{baseUrl}}/other' }),
        },
      ],
    }],
    planGroups: [], publicScripts: [],
  }];
  S.state.activeProjectId = 'p1';
  S.state.environments = [
    {
      id: 'env-1', projectId: 'p1', name: 'E1',
      groups: [{ id: 'g1', name: '基础', vars: [{ enabled: true, key: 'baseUrl', value: 'http://mock.test' }] }],
      users: [{
        id: 'u-1', name: '张三', vars: [{ enabled: true, key: 'token', value: 'user-token' }],
      }],
    },
    {
      id: 'env-2', projectId: 'p1', name: 'E2',
      groups: [{ id: 'g2', name: '基础', vars: [{ enabled: true, key: 'baseUrl', value: 'http://other.test' }] }],
      users: [{ id: 'u-2', name: '李四', vars: [{ enabled: true, key: 'token', value: 'other-token' }] }],
    },
  ];
  S.state.activeEnvId = 'env-1';
  S.state.activeUserId = 'u-1';
  S.state.settings = { timeout: 30000, followRedirects: true, skipTlsVerify: false, theme: 'light', captureBrowserPath: '' };
  sent.length = 0;
  executeOverride = null;
  S.openPlanTab('plan-1');
};

beforeEach(setupState);

test('stepDebugVars：方案环境/账号/方案变量/测试数据列名合成，与运行设置覆盖一致', () => {
  const plan = S.planDraft.value;
  const vars = S.stepDebugVars(plan);
  assert.equal(vars.baseUrl, 'http://mock.test', '环境变量');
  assert.equal(vars.token, 'user-token', '账号变量');
  assert.equal(vars.mark, 'plan-value', '方案变量覆盖环境');
  assert.equal(vars.colA, '', '测试数据列名占位，不标成漏配');

  // 运行设置里把环境临时切到 E2：变量表跟着换，账号回落到 E2 第一个
  S.setPlanEnv('env-2');
  const switched = S.stepDebugVars(plan);
  assert.equal(switched.baseUrl, 'http://other.test');
  assert.equal(switched.token, 'other-token');
});

test('sendPlanStep：按页面当前草稿发送（参数/断言/提取改了没保存也生效），不写历史/不写回环境', async () => {
  const plan = S.planDraft.value;
  const step = plan.steps[0];
  step.request.url = '{{baseUrl}}/echo?case=edited';
  step.request.method = 'POST';
  step.request.headers = [{ enabled: true, key: 'X-Test', value: '{{mark}}' }];
  step.request.body = '{"k":"v"}';
  step.request.assertions = [{ target: 'status', op: 'eq', expect: '200' }];
  step.request.extracts = [{ from: 'body', path: 'data.token', to: 'gotToken' }];

  const ok = await S.sendPlanStep('s1');
  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  const payload = sent[0];
  assert.equal(payload.request.url, '{{baseUrl}}/echo?case=edited');
  assert.equal(payload.request.method, 'POST');
  assert.deepEqual(payload.request.headers, step.request.headers);
  assert.equal(payload.request.body, '{"k":"v"}');
  assert.deepEqual(payload.request.assertions, step.request.assertions);
  assert.deepEqual(payload.request.extracts, step.request.extracts);
  assert.equal(payload.meta.projectId, '', '不关联项目：不写历史、不写回环境变量');
  assert.equal(payload.vars.baseUrl, 'http://mock.test');
  assert.equal(payload.vars.mark, 'plan-value');
  assert.equal(payload.settings.timeout, 15000, '用方案自己的请求超时');

  const d = S.planStepDebugOf('plan-1', 's1');
  assert.equal(d.sending, false);
  assert.equal(d.error, '');
  assert.equal(d.response.status, 200);
  assert.equal(d.response.body, '{"data":{"token":"tok-abc"}}');
  assert.equal(d.assertions.length, 1);
  assert.equal(d.assertions[0].ok, true);
  assert.equal(d.extracts.length, 1);
  assert.equal(d.extracts[0].key, 'gotToken');
  assert.equal(d.extracts[0].value, 'tok-abc');
});

test('结果按步骤各存各的：切到第二步不受第一步影响，互不串响应', async () => {
  await S.sendPlanStep('s1');
  assert.equal(S.planStepDebugOf('plan-1', 's1').response.status, 200);
  assert.equal(S.planStepDebugOf('plan-1', 's2').response, null, '没发过的步骤是空占位');

  executeOverride = () => jsonReply({
    ok: true, error: '', phase: '', pre: null, post: null,
    response: { ...proxyReply('{"which":"two"}'), status: 201, statusText: 'Created' },
    unresolved: [], assertions: [], extracts: [],
  });
  await S.sendPlanStep('s2');
  assert.equal(S.planStepDebugOf('plan-1', 's2').response.status, 201);
  assert.equal(S.planStepDebugOf('plan-1', 's2').response.body, '{"which":"two"}');
  assert.equal(S.planStepDebugOf('plan-1', 's1').response.body, '{"data":{"token":"tok-abc"}}',
    '第一步的结果不能被第二步盖掉');
});

test('发送后继续改草稿不影响已拿到的结果；发送中的重入被挡住', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  executeOverride = async () => {
    await gate;
    return jsonReply({
      ok: true, error: '', phase: '', pre: null, post: null,
      response: proxyReply('{"first":1}'), assertions: [], extracts: [],
    });
  };
  const pending = S.sendPlanStep('s1');
  assert.equal(S.planStepDebugOf('plan-1', 's1').sending, true);
  assert.equal(S.planStepDebugOf('plan-1', 's1').response, null);
  const again = await S.sendPlanStep('s1');
  assert.equal(again, false, '发送中不允许重入');
  assert.equal(sent.length, 1);

  release();
  assert.equal(await pending, true);
  const d = S.planStepDebugOf('plan-1', 's1');
  assert.equal(d.sending, false);
  assert.equal(d.response.body, '{"first":1}');

  // 改草稿不会改已经摆出来的结果
  S.planDraft.value.steps[0].request.url = 'http://changed.test/x';
  assert.equal(d.response.body, '{"first":1}');
});

test('前置脚本失败 / 发送异常：错误信息写进该步骤，不跳转也不记成有响应', async () => {
  S.planDraft.value.steps[0].request.url = 'http://FAIL_PRE/x';
  const ok = await S.sendPlanStep('s1');
  assert.equal(ok, false);
  const d = S.planStepDebugOf('plan-1', 's1');
  assert.equal(d.response, null);
  assert.ok(d.error.includes('前置脚本执行失败'), d.error);
  assert.equal(d.sending, false);

  executeOverride = async () => { throw new TypeError('Failed to fetch'); };
  await S.sendPlanStep('s1');
  const d2 = S.planStepDebugOf('plan-1', 's1');
  assert.equal(d2.response, null);
  assert.ok(d2.error.includes('连不上本地后端'), d2.error);
});

test('停止当前发送：记成已取消，不当成失败也不留半截结果', async () => {
  let sawSignal = false;
  executeOverride = (_body, init) => new Promise((resolve, reject) => {
    sawSignal = !!init.signal;
    init.signal.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    });
  });
  const pending = S.sendPlanStep('s1');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sawSignal, true, '发出时带 AbortSignal');
  S.stopPlanStep('s1', 'plan-1');
  assert.equal(await pending, false);
  const d = S.planStepDebugOf('plan-1', 's1');
  assert.equal(d.sending, false);
  assert.equal(d.cancelled, true);
  assert.equal(d.error, '');
  assert.equal(d.response, null);
});

test('PlanView 展开体复用 RequestEditor（发送）与 ResponsePanel，结果按步骤绑定', async () => {
  const plan = reactive(S.planDraft.value);
  const step = plan.steps[0];
  const props = reactive({
    plan, step, view: 'steps', dirty: false,
    environments: [], users: [], stepVars: {}, urlVars: {},
    run: null, sessionRun: null, running: false, planRunHistory: [], runIndex: 0,
    changed: () => false, missing: () => false, editorHeight: 200,
  });
  const emitted = [];
  const bindings = PlanView.setup(props, { emit: (ev, val) => emitted.push([ev, val]) });
  const render = vue.compile(PlanView.template, {
    decodeEntities: (s) => s,
    onError: (e) => { throw e; },
  });
  const cache = [];
  const target = { ...props, ...bindings, _cache: cache, $emit: () => {} };
  const proxy = new Proxy(target, {
    has: (t, k) => k !== Symbol.unscopables && k !== 'eval' && k !== 'arguments',
    get(t, k) {
      if (k === Symbol.unscopables) return undefined;
      if (k === '_Vue') return vue;
      if (k in t) return vue.unref(t[k]);
      if (k in vue) return vue[k];
      if (typeof k === 'string' && (k.startsWith('_') || k.startsWith('$'))) return undefined;
      if (typeof k === 'string' && k in globalThis) return globalThis[k];
      throw new Error(`模板引用了未提供的变量：${String(k)}`);
    },
    set(t, k, v) {
      if (k in t && vue.isRef(t[k])) t[k].value = v;
      else t[k] = v;
      return true;
    },
  });
  const findAll = (vn, pred, out = []) => {
    if (!vn || typeof vn !== 'object') return out;
    if (Array.isArray(vn)) { vn.forEach((x) => findAll(x, pred, out)); return out; }
    if (pred(vn)) out.push(vn);
    if (vn.children && typeof vn.children !== 'function') findAll(vn.children, pred, out);
    return out;
  };
  const renderOnce = () => render(proxy, cache);

  // 展开体的编辑器：复用 RequestEditor，发送按钮就在 URL 后面，字是「发送」
  const editors = findAll(renderOnce(), (vn) => vn.props && 'send-label' in vn.props);
  assert.equal(editors.length, 1, '展开体里挂一个 RequestEditor');
  assert.ok('send-in-bar' in editors[0].props, '发送按钮摆在 URL 后（sendInBar）');
  assert.equal(editors[0].props['send-label'], '发送');
  assert.equal(editors[0].props.sending, false);
  assert.equal(typeof editors[0].props.onSend, 'function', '发送事件接到 sendPlanStep');

  // 同页响应区：复用 ResponsePanel，空态也指明结果落点
  const panels = findAll(renderOnce(), (vn) => vn.props && 'empty-hint' in vn.props);
  assert.equal(panels.length, 1, '展开体里挂一个 ResponsePanel');
  assert.equal(panels[0].props.response, null);
  assert.equal(panels[0].props['empty-hint'], '点 URL 后面的「发送」，响应、断言和提取结果会显示在这里');
  assert.equal(RequestEditor.props.sendLabel.default, '发送');
  assert.match(RequestEditor.template, /\{\{ sendLabel \}\}/);

  // 发送后模板按步骤读到的就是该步骤的调试结果（PlanView 调的 sendPlanStep）
  await bindings.sendStep('s1');
  await nextTick();
  const debug = bindings.debugOf('s1');
  assert.equal(debug.response.status, 200);
  assert.equal(bindings.debugOf('s2').response, null);
  const afterSend = findAll(renderOnce(), (vn) => vn.props && 'empty-hint' in vn.props)[0];
  assert.equal(afterSend.props.response.status, 200);
  assert.equal(afterSend.props.sending, false);
});
