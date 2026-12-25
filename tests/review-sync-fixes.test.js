// 代码审查修复的前端回归测试：R1（跨窗口覆盖丢本地未保存环境）、O1（瞬时失败后 flushSave 卡死）、
// O2（三方合并把本地已删变量复活）、O9（测试数据并发 PATCH 乱序覆盖/失败不重试/远端回声整包重拉）、O4（前端插值）。
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import vm from 'node:vm';

register('./vue-loader.mjs', import.meta.url);
const { nextTick } = await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
// 故意不挂 document.addEventListener：startPersistence 仍会注册数据 watcher，
// 但不会启动 BroadcastChannel / setInterval 轮询而拖住 Node 退出。
globalThis.document = {
  documentElement: { dataset: {} },
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {} }),
};

const { createFakeApi } = await import('./helpers/fake-api.js');
const api = createFakeApi();
globalThis.fetch = api.fetch;

const S = await import('../frontend/js/store.js');
const P = await import('../frontend/js/store/persist.js');
const { interpolateScript } = await import('../frontend/js/api.js');
const { scanJs } = await import('../frontend/js/jsscan.js');

const realFetch = api.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const makeReq = (id, name, url = '/orig') => ({
  id, name, method: 'GET', url,
  headers: [], params: [], pathParams: [], bodyType: 'none', body: '', bodyForm: [],
  assertions: [], extracts: [], script: '', afterScript: '', scriptDrafts: {},
  dirId: '', sort: 0,
});

const makePlan = (id, rows) => ({
  id, name: '方案一', groupId: '', envId: '', userId: '', sort: 0, rev: 1,
  steps: [], vars: [], onError: 'stop', dataLimit: 0,
  data: { columns: [{ key: 'c1', name: 'c1' }], rows },
});

const makeEnv = (vars) => ({
  id: 'e1', projectId: 'p1', name: '默认环境', rev: 1,
  groups: [{ id: 'g-base', name: '基础配置', vars: vars.map(([key, value]) => ({ enabled: true, key, value })) }],
  users: [],
});

beforeEach(async () => {
  api.reset();
  S.state.projects = [
    {
      id: 'p1', name: '项目一', description: '', dirs: [],
      requests: [makeReq('r1', '接口一')], plans: [makePlan('pl1', [['row0']])],
      planGroups: [], publicScripts: [],
    },
  ];
  S.state.environments = [makeEnv([['k1', 'v1'], ['k2', 'v2'], ['k3', 'v3']])];
  S.state.activeProjectId = '';
  S.state.activeEnvId = 'e1';
  S.state.activeUserId = '';
  S.state.tabs = [];
  S.state.planTabs = [];
  S.state.activeTabId = '';
  S.state.history = [];
  S.state.planRuns = {};
  S.syncState.conflict = false;
  S.syncState.conflictReason = '';
  S.syncState.error = '';
  S.syncState.stale = false;
  S.syncState.readOnly = false;
  S.syncState.pending = false;
  api.seedFromState(S.state);
  S.syncState.ready = false;
  await S.loadState();
  await S.openProject('p1');
  await nextTick();
  await sleep(15);
  await nextTick();
});

// ------------------------------- R1 -------------------------------

test('R1: 远端变更触发重拉环境时，本地未保存的环境修改不被旧快照覆盖，且能保存落库', async () => {
  const localEnv = S.state.environments.find((e) => e.id === 'e1');
  localEnv.groups[0].vars.find((v) => v.key === 'k1').value = 'LOCAL_UNSAVED';
  await nextTick();

  // 另一个窗口直接改了项目接口（触发 entity=request 变更 → 本窗口 pullChanges 走 loadProjectData → loadProjectEnvs）
  const res = await api.fetch('/api/requests/r1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ request: makeReq('r1', '远端窗口改的名字'), baseRev: 1 }),
  });
  assert.equal(res.status, 200);

  await P.pullChanges();
  await nextTick();

  const afterEnv = S.state.environments.find((e) => e.id === 'e1');
  const v1 = afterEnv.groups[0].vars.find((v) => v.key === 'k1');
  assert.equal(v1.value, 'LOCAL_UNSAVED', '拉取远端项目变更后，本地未保存的 k1 修改必须还在');

  const ok = await P.flushSave();
  assert.equal(ok, true);
  const serverEnv = api.db.environments.find((e) => e.id === 'e1');
  assert.equal(serverEnv.groups[0].vars.find((v) => v.key === 'k1').value, 'LOCAL_UNSAVED');
});

test('R1b: 远端同时改了环境里的另一项变量，本地未保存修改与远端新值三方合并都保留', async () => {
  const localEnv = S.state.environments.find((e) => e.id === 'e1');
  localEnv.groups[0].vars.find((v) => v.key === 'k1').value = 'LOCAL_K1';
  await nextTick();

  // 另一窗口改同环境的 k2（rev 1 → 2）
  const other = JSON.parse(JSON.stringify(api.db.environments[0]));
  other.groups[0].vars.find((v) => v.key === 'k2').value = 'REMOTE_K2';
  const res = await api.fetch('/api/environments/e1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ env: other, baseRev: 1 }),
  });
  assert.equal(res.status, 200);

  await P.pullChanges();
  await nextTick();
  const env = S.state.environments.find((e) => e.id === 'e1');
  assert.equal(env.groups[0].vars.find((v) => v.key === 'k1').value, 'LOCAL_K1');
  assert.equal(env.groups[0].vars.find((v) => v.key === 'k2').value, 'REMOTE_K2');
  assert.equal(env.rev, 2);

  assert.equal(await P.flushSave(), true);
  const serverEnv = api.db.environments[0];
  assert.equal(serverEnv.groups[0].vars.find((v) => v.key === 'k1').value, 'LOCAL_K1');
  assert.equal(serverEnv.groups[0].vars.find((v) => v.key === 'k2').value, 'REMOTE_K2');
});

// ------------------------------- O1 -------------------------------

test('O1: 环境保存一次 500 后，再次 flushSave 重试成功且清掉陈旧 error', async () => {
  const env = S.state.environments.find((e) => e.id === 'e1');
  env.groups[0].vars.find((v) => v.key === 'k1').value = 'will-succeed-on-retry';
  await nextTick();

  let failNext = true;
  const orig = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (failNext && String(url).includes('/api/environments/e1') && init?.method === 'PUT') {
      failNext = false;
      return Promise.resolve(jsonRes({ error: '模拟瞬时故障' }, 500));
    }
    return orig(url, init);
  };
  try {
    const first = await P.flushSave();
    assert.equal(first, false, '第一次保存 500 应返回 false');
    assert.ok(S.syncState.error, '失败后应有 error');

    const second = await P.flushSave();
    assert.equal(second, true, '第二次 flushSave 重试成功必须返回 true');
    assert.equal(S.syncState.error, '', '重试成功后不应残留上次的 error 拦截后续发送');
    assert.equal(S.syncState.pending, false);
    const serverEnv = api.db.environments.find((e) => e.id === 'e1');
    assert.equal(serverEnv.groups[0].vars.find((v) => v.key === 'k1').value, 'will-succeed-on-retry');
  } finally {
    globalThis.fetch = orig;
  }
});

// ------------------------------- O2 -------------------------------

test('O2: 三方合并不复活本地已删除的未改动变量，同时尊重远端删除与本地修改', async () => {
  // 基线 vars: k1, k2, k3（刚 load 完，savedEnvJson 快照即当前内容）
  const localEnv = S.state.environments.find((e) => e.id === 'e1');
  // 本地删 k1、改 k3；k2 不动
  localEnv.groups[0].vars = localEnv.groups[0].vars
    .filter((v) => v.key !== 'k1')
    .map((v) => (v.key === 'k3' ? { ...v, value: 'local3' } : v));
  await nextTick();

  // 服务端删 k2，k1 与 k3 相对 base 未动
  const serverEnv = JSON.parse(JSON.stringify(api.db.environments[0]));
  serverEnv.groups[0].vars = serverEnv.groups[0].vars.filter((v) => v.key !== 'k2');
  serverEnv.rev = 2;

  P.applyBackendPatch({ projectId: 'p1', environments: [serverEnv], seq: S.state.sync.seq + 100 }, 'p1');
  const env = S.state.environments.find((e) => e.id === 'e1');
  const keys = env.groups[0].vars.map((v) => `${v.key}=${v.value}`);
  assert.deepEqual(keys, ['k3=local3'], `k1 不应复活、k2 远端删除应生效、k3 本地修改应保留，实际 ${keys}`);
  await P.flushSave();
});

// ------------------------------- O9 -------------------------------

test('O9a: 慢的旧测试数据请求在飞时再次修改并保存：同方案最多 1 笔在飞且最终落库最新值', async () => {
  S.openPlanTab('pl1');
  await nextTick();
  const draft = S.planDraft.value;
  assert.ok(draft);

  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  let dataCalls = 0;
  let inflight = 0;
  let maxInflight = 0;

  const orig = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (String(url).includes('/api/plans/pl1/data') && init?.method === 'PATCH') {
      dataCalls += 1;
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      const finish = () => orig(url, init).finally(() => { inflight -= 1; });
      if (dataCalls === 1) return gate.then(finish);
      return finish();
    }
    return orig(url, init);
  };

  try {
    draft.data.rows[0][0] = 'first';
    const f1 = P.flushSave();
    await sleep(20);
    assert.equal(dataCalls, 1, '第一笔 PATCH 已发出但还在飞');

    draft.data.rows[0][0] = 'second';
    const f2 = P.flushSave();
    await sleep(20);
    assert.equal(dataCalls, 1, '第一笔未返回前不得并发发第二笔同方案 PATCH');

    releaseFirst();
    const [r1, r2] = await Promise.all([f1, f2]);
    assert.equal(r1, true);
    assert.equal(r2, true);
    assert.equal(maxInflight, 1, `最大并发 PATCH 数应为 1，实际 ${maxInflight}`);
    assert.ok(dataCalls >= 2);
    const saved = api.db.projects[0].plans.find((p) => p.id === 'pl1');
    assert.equal(saved.data.rows[0][0], 'second', '最终落库的必须是最新的 second，而不是慢请求里的 first');
    assert.equal(draft.data.rows[0][0], 'second');
  } finally {
    globalThis.fetch = orig;
  }
});

test('O9b: 测试数据自动保存 500 失败后，再次 flushSave 无需再编辑即可重试成功', async () => {
  S.openPlanTab('pl1');
  await nextTick();
  const draft = S.planDraft.value;

  let failNext = true;
  const orig = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (failNext && String(url).includes('/api/plans/pl1/data') && init?.method === 'PATCH') {
      failNext = false;
      return Promise.resolve(jsonRes({ error: '模拟 data 保存失败' }, 500));
    }
    return orig(url, init);
  };
  try {
    draft.data.rows[0][0] = 'retry-me';
    assert.equal(await P.flushSave(), false, '首次 500 应返回 false');
    assert.ok(S.syncState.error);

    assert.equal(await P.flushSave(), true, '再次 flushSave 应重试成功并返回 true');
    assert.equal(S.syncState.error, '');
    const saved = api.db.projects[0].plans.find((p) => p.id === 'pl1');
    assert.equal(saved.data.rows[0][0], 'retry-me');
  } finally {
    globalThis.fetch = orig;
  }
});

test('O9c: 远端 plan_data 变更只局部更新测试数据，不整包重拉项目、不覆盖本地脏方案草稿', async () => {
  S.openPlanTab('pl1');
  await nextTick();
  const tab = S.state.planTabs.find((t) => t.planId === 'pl1');
  assert.equal(tab.draftRev, tab.savedRev);

  const fullLoadsBefore = api.calls.filter((c) => c.method === 'GET' && c.path === '/api/projects/p1').length;

  // 远端窗口改测试数据（不经过本窗口 store 的 ownSeqs）
  await api.fetch('/api/plans/pl1/data', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: { columns: [{ key: 'c1', name: 'c1' }], rows: [['from-remote']] } }),
  });
  await P.pullChanges();
  await nextTick();

  const fullLoadsAfter = api.calls.filter((c) => c.method === 'GET' && c.path === '/api/projects/p1').length;
  assert.equal(fullLoadsAfter, fullLoadsBefore, '纯测试数据变更不应触发 GET /api/projects/p1 整包重拉');
  assert.equal(tab.draft.data.rows[0][0], 'from-remote', '干净草稿应跟随远端测试数据更新');
  assert.equal(tab.draftRev, tab.savedRev, '干净草稿更新测试数据后仍保持干净（方案数据本来就不算脏）');

  // 本地改方案正文（非 data 字段）形成未保存草稿，远端再改测试数据不应覆盖本地正文草稿
  tab.draft.name = '本地未保存的方案名';
  await nextTick();
  assert.notEqual(tab.draftRev, tab.savedRev);

  await api.fetch('/api/plans/pl1/data', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: { columns: [{ key: 'c1', name: 'c1' }], rows: [['from-remote-2']] } }),
  });
  await P.pullChanges();
  await nextTick();
  assert.equal(tab.draft.name, '本地未保存的方案名', '本地未保存正文草稿不能被远端测试数据同步冲掉');
  assert.equal(tab.draft.data.rows[0][0], 'from-remote-2', '测试数据仍同步到本地打开的标签页');

  // 收敛验证：本地触发一次幂等回写后，seq 不再继续增长（无跨窗口回声死循环）
  await sleep(320);
  await P.flushSave();
  const seqAfter = api.db.seq;
  await sleep(320);
  await P.pullChanges();
  assert.equal(api.db.seq, seqAfter, '相同数据回写后端幂等跳过，不得产生跨窗口回声循环');
});

// ------------------------------- O4 前端 -------------------------------

test('O4(前端): interpolateScript 在嵌套模板中安全转义注入值，普通模板不产生多余拆分', () => {
  const src = 'globalThis.out = `p {{k}} q`;';
  assert.deepEqual(
    scanJs('var t = `a ${b} c`').map((t) => t.text).join(''),
    'var t = `a ${b} c`',
  );
  const tokens = scanJs(src);
  assert.equal(tokens.map((t) => t.text).join(''), src);

  const interp = interpolateScript(src, { k: 'x`; globalThis.__pwn = 1; //' });
  const ctx = vm.createContext({ __pwn: 0 });
  vm.runInContext(interp.code, ctx);
  assert.equal(ctx.out, 'p x`; globalThis.__pwn = 1; // q');
  assert.equal(ctx.__pwn, 0, '注入的反引号已被转义，不能在模板外执行 JS');

  // 普通模板无 {{}} 时保持单个 string token 的契约由 jsscan 单测锁定，这里验证嵌套代码块变量按代码位置插入
  const codePos = interpolateScript('const v = `n=${ {{num}} }`;', { num: '7' });
  assert.equal(vm.runInContext(codePos.code + '\n v', vm.createContext({})), 'n=7');
});

// ------------------------------- historySeq 回声认领与 history/plan_run 过期提示 -------------------------------

test('historySeq 透传：sendRequest / resendHistory 认领自己的历史变更号，拉增量不重拉也不误报 stale', async () => {
  S.state.view = 'workspace';
  S.state.nav = 'api';
  S.state.history = [];
  S.state.historySend = { entryId: '', sending: false, error: '', cancelled: false, run: null };
  const draft = makeReq('r1', '接口一', 'http://x.test/a');
  S.state.tabs = [{
    id: 'tab1', requestId: 'r1', draft, baseline: JSON.parse(JSON.stringify(draft)),
    draftRev: 0, savedRev: 0, response: null,
  }];
  S.state.activeTabId = 'tab1';
  S.state.activeRequestId = 'r1';

  const proxyResponse = {
    status: 200, statusText: 'OK', headers: [], body: '{"token":"T1"}', time: 5, size: 14,
    request: { method: 'GET', url: 'http://x.test/a', headers: [] },
  };
  let executeSeq = 5001;
  api.on('POST', '/api/execute', () => {
    const seq = executeSeq;
    return jsonRes({
      ok: true, response: proxyResponse, assertions: [{ ok: true }], extracts: [],
      writes: [], writeStatus: { applied: true, persisted: true },
      historyId: 'h-own-' + seq, historySeq: seq,
      historyEntry: {
        id: 'h-own-' + seq, projectId: 'p1', at: Date.now(), requestId: 'r1', name: '接口一',
        method: 'GET', url: 'http://x.test/a', status: 200, time: 5,
        request: draft, detail: proxyResponse, assertions: [{ ok: true }], extracts: [],
      },
    });
  });

  let stream = [];
  api.on('GET', '/api/changes', ({ query }) => {
    const since = Number(query.get('since')) || 0;
    const page = stream.filter((c) => c.seq > since).slice(0, 500);
    return jsonRes({ changes: page, latestSeq: page.length ? page[page.length - 1].seq : since, hasMore: false });
  });
  const summaryCalls = () => api.calls.filter((c) => c.method === 'GET' && c.path === '/api/history').length;

  // 1) 接口页发送
  S.state.sync.seq = 5000;
  stream = [{ seq: 5001, entity: 'history', entityId: 'h-own-5001', projectId: 'p1', op: 'upsert' }];
  const beforeSend = summaryCalls();
  await S.sendRequest();
  assert.equal(S.state.history[0]?.id, 'h-own-5001');
  // 发送后模拟用户有未保存草稿
  S.state.tabs[0].draftRev = 2;
  S.state.tabs[0].savedRev = 1;
  await P.pullChanges();
  await sleep(80); // 连 syncSeq 排的 60ms 定时拉取一起覆盖
  assert.equal(summaryCalls(), beforeSend, '自己写的 historySeq 不该触发 loadHistory 重拉');
  assert.equal(S.state.sync.seq, 5001, '游标仍跨过自己的变更，不漏后面的远端变更');
  assert.equal(S.syncState.stale, false, '自己发的历史不亮磁盘已更新');

  // 2) 历史详情里再发一次
  S.state.tabs[0].draftRev = 1;
  S.state.tabs[0].savedRev = 1;
  S.state.sync.seq = 5010;
  executeSeq = 5011;
  stream = [{ seq: 5011, entity: 'history', entityId: 'h-own-5011', projectId: 'p1', op: 'upsert' }];
  const beforeResend = summaryCalls();
  const ok = await S.resendHistory(S.state.history[0], draft);
  assert.equal(ok, true);
  S.state.tabs[0].draftRev = 2;
  await P.pullChanges();
  await sleep(80);
  assert.equal(summaryCalls(), beforeResend, '历史重发同样认领 historySeq');
  assert.equal(S.state.sync.seq, 5011);
  assert.equal(S.syncState.stale, false);
});

test('远端只有 history / plan_run 变更时局部刷新但不误亮 stale，远端正文变更仍会提醒', async () => {
  S.state.tabs = [{
    id: 'tab1', draft: { id: 'r1' }, baseline: {}, draftRev: 2, savedRev: 1,
  }];
  S.state.planTabs = [];
  S.state.sync.seq = 6000;
  S.syncState.stale = false;
  api.history = [];
  api.planRuns = { pl1: [{ planId: 'pl1', at: 12345, status: 'done', rows: [] }] };

  let stream = [
    { seq: 6001, entity: 'history', entityId: 'h-other', projectId: 'p1', op: 'upsert' },
    { seq: 6002, entity: 'plan_run', entityId: 'pl1', projectId: 'p1', op: 'upsert' },
  ];
  api.on('GET', '/api/changes', ({ query }) => {
    const since = Number(query.get('since')) || 0;
    const page = stream.filter((c) => c.seq > since).slice(0, 500);
    return jsonRes({ changes: page, latestSeq: page.length ? page[page.length - 1].seq : since, hasMore: false });
  });
  const histBefore = api.calls.filter((c) => c.path === '/api/history').length;
  await P.pullChanges();

  assert.ok(api.calls.filter((c) => c.path === '/api/history').length > histBefore, '远端新历史仍会拉到列表');
  assert.ok(api.calls.some((c) => c.path === '/api/plan-runs'), '远端新运行记录仍会拉到列表');
  assert.equal(S.state.tabs[0].draftRev, 2, '本地草稿不动');
  assert.equal(S.syncState.stale, false, '已局部同步好的附属表变更不该触发磁盘已更新横幅');

  // 对照：真正的远端接口正文变更仍然要提醒（不把 stale 机制改残）
  stream = [{ seq: 6003, entity: 'request', entityId: 'r1', projectId: 'p1', op: 'upsert' }];
  await P.pullChanges();
  assert.equal(S.syncState.stale, true, '远端改了接口正文且有本地草稿时仍应提示');
});
