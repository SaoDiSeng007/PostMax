// ---------------------------------------------------------------------------
// 历史里的断言 / 提取结果：发送当时由后端算好存下来，老记录由后端按留存响应补算
//
// 起因是「接口调用历史记录里没有显示提取的变量」。根因不在展示组件：历史条目
// 只有 request + detail，断言 / 提取结果只挂在会话态 historySend.run 上 —— 只有
// 「在这页刚重发过」才看得见。现在计算都在后端（backend/history.py with_checks），
// 前端只负责把 entry 上的结果递给详情页。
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

const jsonReply = (data) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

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
    { target: 'json', path: 'token', op: 'eq', expect: 'NOPE' },
  ],
  extracts: [
    { from: 'body', path: 'token', to: 'token' },
    { from: 'body', path: 'missing', to: 'missing' },
    { from: 'header', path: 'x-id', to: 'rid' },
  ],
};

/** 后端 /api/execute 会返回的结果（形状以 engine/assertions.py 为准） */
const backendAssertions = [
  { index: 0, label: '状态码 等于 200', ok: true, actual: 200, expect: '200' },
  { index: 1, label: 'JSON token 等于 NOPE', ok: false, actual: 'T0K', expect: 'NOPE' },
];
const backendExtracts = [
  { key: 'token', path: 'token', from: 'body', ok: true, value: 'T0K', reason: '' },
  { key: 'missing', path: 'missing', from: 'body', ok: false, value: '', reason: '路径取不到值' },
  { key: 'rid', path: 'x-id', from: 'header', ok: true, value: 'abc', reason: '' },
];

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
let replyChecks = () => ({ assertions: backendAssertions, extracts: backendExtracts });
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/api/execute')) {
    const body = JSON.parse(init.body);
    sent.push(body);
    const checks = replyChecks(body);
    return jsonReply({
      ok: true,
      error: '',
      phase: '',
      pre: null,
      post: null,
      response: proxyReply,
      assertions: checks.assertions,
      extracts: checks.extracts,
      writes: [],
      statePatch: null,
      unresolved: [],
      historyId: 'h-' + sent.length,
    });
  }
  return jsonReply({ revision: 1 });
};
after(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  replyChecks = () => ({ assertions: backendAssertions, extracts: backendExtracts });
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

test('发送一条就把后端返回的断言 / 提取结果存进历史', async () => {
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
  replyChecks = () => ({ assertions: [], extracts: [] });
  S.state.tabs[0].draft.assertions = [];
  S.state.tabs[0].draft.extracts = [];

  await S.sendRequest();

  const entry = S.state.history[0];
  assert.deepEqual(entry.assertions, []);
  assert.deepEqual(entry.extracts, []);
  assert.equal(S.historyChecks(entry).rebuilt, false);
});

// ---------------------------------------------------------------------------
// 二、回看：前端只读后端给的结果，不再自己重算
// ---------------------------------------------------------------------------

test('新记录直接返回后端存的结果，不拿现在的规则重算', () => {
  const entry = {
    request: request(),
    detail: proxyReply,
    assertions: [{ label: '当时存下的', ok: true }],
    extracts: [{ key: 'token', ok: true, value: 'OLD' }],
    checksRebuilt: false,
  };

  assert.deepEqual(S.historyChecks(entry), {
    assertions: entry.assertions,
    extracts: entry.extracts,
    rebuilt: false,
  });
});

test('老记录用后端补算好的结果，并带上「已补算」标记', () => {
  const entry = {
    request: request(),
    detail: proxyReply,
    assertions: backendAssertions,
    extracts: backendExtracts,
    checksRebuilt: true,
  };

  const checks = S.historyChecks(entry);
  assert.equal(checks.rebuilt, true);
  assert.equal(checks.assertions, backendAssertions);
  assert.equal(checks.extracts, backendExtracts);
  assert.equal(checks.extracts[0].value, 'T0K');
  assert.equal(checks.extracts[1].reason, '路径取不到值');
});

test('缺字段 / 非数组的老记录按空处理，交给界面说「没有」', () => {
  assert.deepEqual(S.historyChecks(null), { assertions: [], extracts: [], rebuilt: false });
  assert.deepEqual(S.historyChecks({ request: request() }), {
    assertions: [], extracts: [], rebuilt: false,
  });
  assert.deepEqual(S.historyChecks({ assertions: 'bad', extracts: null }), {
    assertions: [], extracts: [], rebuilt: false,
  });
});

test('前端不再自己补算断言 / 提取，计算统一在后端 history.py', () => {
  const store = ['send.js', 'history.js']
    .map((f) => readFileSync(new URL(`../frontend/js/store/${f}`, import.meta.url), 'utf8'))
    .join('\n');
  assert.ok(
    !/from ['"][^'"]*assert\.js['"]/.test(store),
    'store/send.js 不能为了补算再引 assert.js 的执行实现'
  );
  assert.ok(!/function extractResultsForView/.test(store), '展示口径那份拷贝已由后端返回');

  const hist = readFileSync(new URL('../backend/history.py', import.meta.url), 'utf8');
  assert.match(hist, /def with_checks\(/);
  assert.match(hist, /assertions_mod\.run_assertions\(/);
  assert.match(hist, /assertions_mod\.extract_results_for_view\(/);
  assert.match(hist, /\[with_checks\(_hydrate\(row\)\) for row in rows\]/);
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

// ---------------------------------------------------------------------------
// 四、摘要刷新与懒加载详情：不把已加载的字段弄丢、不串项目
// ---------------------------------------------------------------------------

test('摘要刷新保留已加载条目的 assertions / extracts，openHistory 不会拿空结果糊弄', async () => {
  const H = await import('../frontend/js/store/history.js');
  S.state.activeProjectId = 'p1';
  const full = {
    id: 'h-keep-1', projectId: 'p1', at: 100, requestId: 'r1', name: '原名',
    method: 'GET', url: 'http://example.test/x', status: 200, time: 3,
    request: request(), detail: proxyReply,
    assertions: backendAssertions, extracts: backendExtracts, checksRebuilt: false,
  };
  S.state.history = [full];
  S.state.activeHistoryId = '';

  const requestedUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url));
    if (String(url).includes('summary=1')) {
      // 后端摘要：名字和状态变了，但没有 detail / request / assertions / extracts
      return jsonReply({
        entries: [{
          id: 'h-keep-1', projectId: 'p1', at: 101, requestId: 'r1', name: '别的窗口后发的',
          method: 'GET', url: 'http://example.test/x', status: 200, time: 4, bodyClipped: false,
        }],
      });
    }
    throw new Error('不该重新拉详情：' + url);
  };
  try {
    await H.loadHistory('p1');
    const item = S.state.history.find((h) => h.id === 'h-keep-1');
    assert.equal(item.at, 101, '索引字段以最新摘要为准');
    assert.deepEqual(item.detail, proxyReply, '响应体仍保留');
    assert.deepEqual(item.assertions, backendAssertions, '断言结果不被摘要抹掉');
    assert.deepEqual(item.extracts, backendExtracts, '提取结果不被摘要抹掉');
    assert.equal(S.historyChecks(item).extracts[0].value, 'T0K');

    H.openHistory(item);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(!requestedUrls.some((u) => u.includes('/api/history/h-keep-1')), '已有完整条目直接看，不再请求详情');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('历史详情懒加载：跨项目迟到响应丢弃，连点乱序只留当前这条的详情', async () => {
  const H = await import('../frontend/js/store/history.js');
  const origFetch = globalThis.fetch;
  const pending = [];
  globalThis.fetch = (url) => new Promise((resolve) => {
    pending.push({ url: String(url), resolve });
  });
  const fullEntry = (id, pid, tag) => ({
    id, projectId: pid, url: `http://example.test/${tag}`,
    request: { ...request(), id, url: `http://example.test/${tag}` },
    detail: { ...proxyReply, body: tag },
    assertions: [{ ok: true }], extracts: [],
  });

  try {
    // A：P1 点开详情还没回来就切到 P2，P1 的响应晚到
    S.state.activeProjectId = 'p1';
    S.state.history = [{ id: 'h-p1', projectId: 'p1', at: 1, url: 'http://example.test/p1' }];
    S.state.activeHistoryId = '';
    H.openHistory(S.state.history[0]);
    const reqP1 = pending.shift();

    S.state.activeProjectId = 'p2';
    S.state.history = [{ id: 'h-p2', projectId: 'p2', at: 2, url: 'http://example.test/p2' }];
    reqP1.resolve(jsonReply({ entry: fullEntry('h-p1', 'p1', 'P1') }));
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(S.state.history.map((h) => h.id), ['h-p2'], 'P1 的详情不能塞进 P2 的历史列表');

    // B：同项目快速连点 A、B，B 先回 A 后回；随后再点已缓存的 C，旧在飞响应也不能落地
    S.state.activeProjectId = 'p1';
    S.state.history = [
      { id: 'h-a', projectId: 'p1', at: 3, url: 'http://example.test/a' },
      { id: 'h-b', projectId: 'p1', at: 2, url: 'http://example.test/b' },
    ];
    S.state.activeHistoryId = '';
    H.openHistory(S.state.history[0]); // A 在飞
    const reqA = pending.shift();
    H.openHistory(S.state.history[1]); // B 在飞
    const reqB = pending.shift();

    reqB.resolve(jsonReply({ entry: fullEntry('h-b', 'p1', 'B') }));
    await new Promise((r) => setTimeout(r, 10));
    reqA.resolve(jsonReply({ entry: fullEntry('h-a', 'p1', 'A') }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(S.state.activeHistoryId, 'h-b');
    assert.deepEqual(S.state.history.filter((h) => h.detail).map((h) => h.id), ['h-b']);

    // C：点了在飞的 C1，随后点已缓存的 C2，C1 迟到后也不能把详情塞回列表
    S.state.history.push({ id: 'h-c1', projectId: 'p1', at: 1, url: 'http://example.test/c1' });
    const c2 = { ...fullEntry('h-c2', 'p1', 'C2'), at: 0 };
    S.state.history.push(c2);
    H.openHistory(S.state.history.find((h) => h.id === 'h-c1'));
    const reqC1 = pending.shift();
    H.openHistory(S.state.history.find((h) => h.id === 'h-c2'));
    reqC1.resolve(jsonReply({ entry: fullEntry('h-c1', 'p1', 'C1') }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(S.state.activeHistoryId, 'h-c2');
    assert.deepEqual(
      S.state.history.filter((h) => h.detail).map((h) => h.id),
      ['h-c2'],
      '切到已缓存的 C2 后，h-b 与迟到的 h-c1 详情都已收掉'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
