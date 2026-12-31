// ---------------------------------------------------------------------------
// 历史记录里「再发一次」（frontend/js/store.js 的 resendHistory）
//
// 盯三件事：
//   1. 发的就是历史详情里那份**改过的**草稿（不是 entry.request 原文）；
//   2. 结果记成一条**新的**历史记录并选中它，原来那条一个字都不动；
//   3. 断言 / 提取结果跟着这一次走（改完断言总得看见过没过），没发出去就不记空记录。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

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
const { formatValue } = await import('../frontend/js/assert.js');

const jsonReply = (data) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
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

/** 后端 /api/proxy 的返回形状（见 api.js 末尾） */
const proxyReply = {
  status: 200,
  statusText: 'OK',
  headers: [],
  body: '{"token":"t"}',
  time: 3,
  size: 13,
  request: { url: 'http://example.test/x?a=1', method: 'GET' },
};

const realFetch = globalThis.fetch;
const sent = [];

globalThis.fetch = async (url, init) => {
  if (String(url).includes('/api/execute')) {
    const body = JSON.parse(init.body);
    sent.push(body);
    const req = body.request || {};
    // 前置脚本抛错：和后端 execute 一样回 ok:false / phase:'pre'、没有 response
    // （脚本解析在后端，前端请求体里只带原始请求和公共脚本库）
    if (String(req.script || '').includes("throw new Error('boom')")) {
      return jsonReply({
        ok: false,
        error: '前置脚本执行失败：boom',
        phase: 'pre',
        pre: { ok: false, error: 'boom', logs: [], droppedLogs: 0, changes: {}, removals: [] },
        post: null,
        response: null,
        assertions: [],
        extracts: [],
      });
    }
    // 断言 / 提取由后端执行（后端语义见 tests/test_assertions.py），这里只桩后端返回形状
    const rawExtracts = (req.extracts || []).map((ex) => ({
      key: ex.to || ex.path || '',
      path: ex.path || '',
      from: ex.from || 'body',
      ok: true,
      value: 't',
    }));
    return jsonReply({
      ok: true,
      error: '',
      phase: '',
      pre: null,
      post: null,
      response: proxyReply,
      unresolved: [],
      assertions: (req.assertions || []).map((a) => ({ ...a, ok: true, actual: 200 })),
      extracts: viewExtracts(rawExtracts),
      historyId: 'h-' + sent.length,
    });
  }
  // /api/state、/api/history 之类的存档读写，回一个空壳就够
  return jsonReply({ revision: 1, entries: [] });
};

after(() => {
  globalThis.fetch = realFetch;
});

/** 一条历史记录：当时填的是 {{baseUrl}}/x，没带参数、没配断言 */
const historyEntry = () => ({
  id: 'h-old',
  at: 1700000000000,
  projectId: 'p1',
  requestId: 'r1',
  name: '登录',
  method: 'GET',
  url: 'http://example.test/x',
  status: 200,
  time: 3,
  request: {
    id: 'r1',
    name: '登录',
    method: 'GET',
    url: '{{baseUrl}}/x',
    headers: [],
    params: [],
    pathParams: [],
    bodyType: 'json',
    body: '',
    bodyForm: [],
    assertions: [],
    extracts: [],
    script: '',
    afterScript: '',
  },
  detail: { ...proxyReply, request: { url: 'http://example.test/x', method: 'GET' } },
});

/** 照着历史详情里那份草稿的样子改：URL 带上了新参数，断言 / 提取也配上了 */
const editedDraft = () => ({
  ...JSON.parse(JSON.stringify(historyEntry().request)),
  url: '{{baseUrl}}/x?a=1',
  params: [{ enabled: true, key: 'a', value: '1' }],
  assertions: [{ target: 'status', op: 'eq', expect: '200' }],
  extracts: [{ from: 'body', path: 'token', to: 'token' }],
});

beforeEach(() => {
  S.state.projects = [{ id: 'p1', name: 'P', dirs: [], requests: [], plans: [], auths: [] }];
  S.state.activeProjectId = '';
  S.state.environments = [{
    id: 'env-1',
    projectId: 'p1',
    name: '演示',
    groups: [{ id: 'g1', name: '基础配置', vars: [{ enabled: true, key: 'baseUrl', value: 'http://example.test' }] }],
    users: [],
  }];
  S.state.activeEnvId = 'env-1';
  S.state.activeUserId = '';
  S.openProject('p1');
  S.state.history = [historyEntry()];
  S.state.activeHistoryId = 'h-old';
  S.state.historySend = { entryId: '', sending: false, error: '', cancelled: false, run: null };
  sent.length = 0;
});

test('按改过的那份发出去：参数、断言、提取都以草稿为准', async () => {
  const entry = S.state.history[0];
  const draft = editedDraft();

  const ok = await S.resendHistory(entry, draft);

  assert.equal(ok, true);
  assert.equal(sent.length, 1);
  // 发出去的是改过的草稿：URL / 参数 / 断言 / 提取都以草稿为准（变量替换在后端做）
  assert.equal(sent[0].request.url, '{{baseUrl}}/x?a=1');
  assert.deepEqual(sent[0].request.params, draft.params);
  assert.deepEqual(sent[0].request.assertions, draft.assertions);
  assert.deepEqual(sent[0].request.extracts, draft.extracts);
  // 当前环境的变量表一起递过去，后端才能换掉 {{baseUrl}}
  assert.equal(sent[0].vars.baseUrl, 'http://example.test');

  // 新记录是「刚才那份草稿」，不是历史里原来的定义
  const fresh = S.state.history[0];
  assert.notEqual(fresh.id, 'h-old');
  assert.equal(fresh.request.url, '{{baseUrl}}/x?a=1');
  assert.deepEqual(fresh.request.params, draft.params);
  assert.deepEqual(fresh.request.assertions, draft.assertions);
  assert.deepEqual(fresh.request.extracts, draft.extracts);
  assert.equal(fresh.detail.status, 200);
});

test('记成新的一条并选中它，原来那条不动', async () => {
  const entry = S.state.history[0];
  const before = JSON.stringify(entry);

  await S.resendHistory(entry, editedDraft());

  assert.equal(S.state.history.length, 2);
  assert.equal(S.state.activeHistoryId, S.state.history[0].id, '右边要换成这一次的结果');
  assert.equal(JSON.stringify(entry), before, '历史是证据，不能被重发改掉');
  assert.equal(S.state.history[1], entry);
});

test('刚发完的那一次带着断言 / 提取结果，和接口页一个口径', async () => {
  await S.resendHistory(S.state.history[0], editedDraft());

  const s = S.state.historySend;
  assert.equal(s.entryId, S.state.activeHistoryId);
  assert.equal(s.sending, false);
  assert.equal(s.error, '');
  assert.equal(s.run.assertions.length, 1);
  assert.equal(s.run.assertions[0].ok, true);
  assert.equal(s.run.extracts.length, 1);
  assert.equal(s.run.extracts[0].ok, true);
  assert.equal(s.run.extracts[0].value, 't');
  // 同一份结果也跟着新记录落盘 —— 刷新后点开这条仍看得到，不用再发一次
  const fresh = S.state.history[0];
  assert.deepEqual(fresh.assertions, s.run.assertions);
  assert.deepEqual(fresh.extracts, s.run.extracts);
  // 提取结果照记，但这个环境没建账号 → 运行时数据不落盘（没有归属）
  assert.equal(S.vars.value.token, undefined);
});

test('前置脚本没过：不记历史，错误说清楚', async () => {
  const draft = { ...editedDraft(), script: "throw new Error('boom')" };
  // node 里没有 Worker，runPreScript 会以「无法创建脚本沙箱」失败 ——
  // 这条路径和真浏览器里脚本抛错是同一个出口（ok:false）
  const ok = await S.resendHistory(S.state.history[0], draft);

  assert.equal(ok, false);
  assert.equal(S.state.history.length, 1, '请求没发出去，不该多出一条空历史');
  assert.equal(S.state.historySend.sending, false);
  assert.match(S.state.historySend.error, /前置脚本执行失败/);
});
