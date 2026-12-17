// ---------------------------------------------------------------------------
// 历史里的断言 / 提取结果：发送当时就存下来，老记录按留存的响应补算
//
// 起因是「接口调用历史记录里没有显示提取的变量」。根因不在展示组件：历史条目
// 只有 request + detail，断言 / 提取结果只挂在会话态 historySend.run 上 —— 只有
// 「在这页刚重发过」才看得见。这里钉住两条路：接口页发送要存，老记录要看得出。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

register('./vue-loader.mjs', import.meta.url);

await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = { documentElement: { dataset: {} } };

const S = await import('../frontend/js/store.js');
const { runAssertions, runExtracts, formatValue } = await import('../frontend/js/assert.js');

const jsonReply = (data) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

/** 后端提取结果给界面看的那份（和后端 extract_results_for_view 一个口径） */
const viewExtracts = (items) =>
  items.map((item) => ({
    key: item.key,
    path: item.path,
    from: item.from || 'body',
    ok: item.ok,
    value: item.ok ? formatValue(item.value) : '',
    reason: item.reason || '',
  }));

const proxyReply = {
  status: 200,
  statusText: 'OK',
  headers: [{ key: 'x-id', value: 'abc' }],
  body: '{"token":"T0K","data":{"n":1}}',
  time: 3,
  size: 30,
  request: { url: 'http://example.test/x', method: 'GET' },
};

const rules = {
  assertions: [
    { target: 'status', op: 'eq', expect: '200' },
    { target: 'body', path: 'token', op: 'eq', expect: 'NOPE' },
  ],
  extracts: [
    { from: 'body', path: 'token', to: 'token' },
    { from: 'body', path: 'missing', to: 'missing' },
    { from: 'header', path: 'x-id', to: 'rid' },
  ],
};

const request = () => ({
  id: 'r1',
  name: '登录',
  method: 'GET',
  url: 'http://example.test/x',
  headers: [],
  params: [],
  pathParams: [],
  bodyType: 'json',
  body: '',
  bodyForm: [],
  script: '',
  afterScript: '',
  ...JSON.parse(JSON.stringify(rules)),
});

const realFetch = globalThis.fetch;
const sent = [];
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/api/execute')) {
    const body = JSON.parse(init.body);
    sent.push(body);
    const req = body.request || {};
    const rawExtracts = runExtracts(req.extracts || [], proxyReply);
    return jsonReply({
      ok: true,
      error: '',
      phase: '',
      pre: null,
      post: null,
      response: proxyReply,
      assertions: runAssertions(req.assertions || [], proxyReply),
      extracts: viewExtracts(rawExtracts),
      historyId: 'h-' + sent.length,
    });
  }
  return jsonReply({ revision: 1 });
};
after(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  S.state.projects = [{ id: 'p1', name: 'P', dirs: [], requests: [], plans: [], auths: [] }];
  S.state.activeProjectId = '';
  S.state.environments = [];
  S.state.activeEnvId = '';
  S.state.activeUserId = '';
  S.openProject('p1');
  S.state.history = [];
  S.state.historySend = { entryId: '', sending: false, error: '', cancelled: false, run: null };
  const draft = request();
  S.state.tabs = [{
    id: 'tab1', requestId: 'r1', draft, baseline: JSON.parse(JSON.stringify(draft)),
    response: null, error: '', assertionResults: [], extractResults: [],
    scriptWrites: [], scriptWriteAt: 0, scriptRun: null,
  }];
  S.state.activeTabId = 'tab1';
  S.state.activeRequestId = 'r1';
  sent.length = 0;
});

// ---------------------------------------------------------------------------
// 一、接口页发送：结果随记录落盘
// ---------------------------------------------------------------------------

test('发送一条就把断言 / 提取结果存进历史', async () => {
  await S.sendRequest();

  assert.equal(sent.length, 1);
  assert.equal(S.state.history.length, 1);
  const entry = S.state.history[0];
  assert.equal(entry.assertions.length, 2);
  assert.equal(entry.assertions[0].ok, true);
  assert.equal(entry.assertions[1].ok, false, '断言失败也要照实留下来');
  assert.equal(entry.extracts.length, 3);
  assert.deepEqual(
    entry.extracts.map((x) => [x.key, x.ok, x.value, x.reason]),
    [
      ['token', true, 'T0K', ''],
      ['missing', false, '', '路径取不到值'],
      ['rid', true, 'abc', ''],
    ]
  );
  // 界面那一份和历史那一份是同一批结果，不是两套算法
  assert.deepEqual(entry.assertions, S.state.assertionResults);
  assert.deepEqual(entry.extracts, S.state.extractResults);
});

test('没有规则时存空数组 —— 这也是结果，别当成老记录去补算', async () => {
  S.state.tabs[0].draft.assertions = [];
  S.state.tabs[0].draft.extracts = [];

  await S.sendRequest();

  const entry = S.state.history[0];
  assert.deepEqual(entry.assertions, []);
  assert.deepEqual(entry.extracts, []);
  assert.equal(S.historyChecks(entry).rebuilt, false);
});

// ---------------------------------------------------------------------------
// 二、回看：新记录用存下来的，老记录按留存响应补算
// ---------------------------------------------------------------------------

test('新记录直接返回当时存的结果，不拿现在的规则重算', () => {
  const entry = {
    request: request(),
    detail: proxyReply,
    assertions: [{ label: '当时存下的', ok: true }],
    extracts: [{ key: 'token', ok: true, value: 'OLD' }],
  };

  assert.deepEqual(S.historyChecks(entry), {
    assertions: entry.assertions,
    extracts: entry.extracts,
    rebuilt: false,
  });
});

test('老记录按当时留存的响应补算：成功给值、失败给原因', () => {
  const entry = { request: request(), detail: proxyReply };

  const checks = S.historyChecks(entry);
  assert.equal(checks.rebuilt, true);
  assert.equal(checks.assertions.length, 2);
  assert.equal(checks.assertions[0].ok, true);
  assert.equal(checks.assertions[1].ok, false);
  assert.equal(checks.extracts.length, 3);
  assert.equal(checks.extracts[0].value, 'T0K');
  assert.equal(checks.extracts[1].reason, '路径取不到值');
  assert.equal(checks.extracts[2].value, 'abc', '响应头提取也要能补算');
});

test('半新半旧的数据：存了断言就别动它，只补缺的提取', () => {
  const saved = [{ label: '当时存下的', ok: false }];
  const checks = S.historyChecks({
    request: request(),
    detail: proxyReply,
    assertions: saved,
  });

  assert.equal(checks.assertions, saved);
  assert.equal(checks.extracts[0].value, 'T0K');
  assert.equal(checks.rebuilt, true);
});

test('摘要记录 / 空记录不硬算，交给界面说「没有」', () => {
  assert.deepEqual(S.historyChecks(null), { assertions: [], extracts: [], rebuilt: false });
  assert.deepEqual(S.historyChecks({ request: request() }), {
    assertions: [], extracts: [], rebuilt: false,
  });
  assert.deepEqual(S.historyChecks({ detail: proxyReply }), {
    assertions: [], extracts: [], rebuilt: false,
  });
});

// ---------------------------------------------------------------------------
// 三、接线：历史详情要把这份结果递给响应区
// ---------------------------------------------------------------------------

test('历史详情用 checks 给响应区，不再只看刚重发那一次', () => {
  const detail = readFileSync(
    new URL('../frontend/js/components/HistoryDetail.js', import.meta.url),
    'utf8'
  );
  assert.match(detail, /historyChecks[^\n]*from '\.\.\/store\.js'/);
  assert.match(detail, /const checks = computed\(/);
  assert.match(detail, /:assertions="checks\.assertions"/);
  assert.match(detail, /:extracts="checks\.extracts"/);
  assert.match(detail, /:checks-rebuilt="checks\.rebuilt"/);
  assert.ok(!/:assertions="sendRun \?/.test(detail), '只认 sendRun 的老接线要断掉');
});

test('响应区收到补算标记时，在断言页和提取页各说明一句', () => {
  const panel = readFileSync(
    new URL('../frontend/js/components/ResponsePanel.js', import.meta.url),
    'utf8'
  );
  assert.match(panel, /checksRebuilt: \{ type: Boolean/);
  const assertPane = panel.slice(
    panel.indexOf('<template v-else-if="tab === \'assert\'">'),
    panel.indexOf('<template v-else-if="tab === \'extract\'">')
  );
  const extractPane = panel.slice(
    panel.indexOf('<template v-else-if="tab === \'extract\'">')
  );
  assert.match(assertPane, /v-if="checksRebuilt"/);
  assert.match(extractPane, /v-if="checksRebuilt"/);
});
