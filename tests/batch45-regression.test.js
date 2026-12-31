// 批次 4/5 关键修复前端回归：applyBackendPatch 不改选中环境且三方合并保住后端写回、
// 公共脚本无草稿时步骤判定读库本体、切 tab 后发送结果写回发起标签页。
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);
const { nextTick } = await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = { documentElement: { dataset: {} } };

const S = await import('../frontend/js/store.js');
const { applyBackendPatch, trackLocalEnv, startPersistence, syncState } = await import('../frontend/js/store/persist.js');
const { scriptTextOf, usesData, stepProduces, runSchedule } = await import('../frontend/js/planSteps.js');
const { createFakeApi } = await import('./helpers/fake-api.js');

const jsonReply = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

const api = createFakeApi();
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => api.fetch(url, init);
after(() => {
  globalThis.fetch = realFetch;
});

const makeReq = (id) => ({
  id, name: `接口${id}`, method: 'GET', url: 'http://example.test/' + id,
  headers: [], params: [], pathParams: [], bodyType: 'none', body: '', bodyForm: [],
  assertions: [], extracts: [], script: '', afterScript: '', scriptDrafts: {}, dirId: '', sort: 0,
});

test('applyBackendPatch 不改 activeEnvId/activeUserId，脏环境合并保住本地编辑与后端写回', async () => {
  syncState.ready = false;
  const env1 = {
    id: 'env-1', projectId: 'p1', name: 'E1', rev: 1,
    groups: [{ id: 'g1', name: '基础', vars: [{ enabled: true, key: 'baseUrl', value: 'http://old' }] }],
    users: [],
  };
  const env2 = { id: 'env-2', projectId: 'p1', name: 'E2', rev: 1, groups: [], users: [] };
  S.state.environments = [env1, env2];
  S.state.activeEnvId = 'env-2';
  S.state.activeUserId = '';
  trackLocalEnv(S.state.environments[0]);
  startPersistence();

  // 本地改了一个变量但还没保存（syncState.ready=false 不会起防抖定时器）
  S.state.environments[0].groups[0].vars[0].value = 'http://local-edit';
  await nextTick();

  // 后端脚本写回产生了一个新的运行时变量和 rev=2，同时带了旧的 baseUrl
  const serverEnv = JSON.parse(JSON.stringify(env1));
  serverEnv.rev = 2;
  serverEnv.users = [{
    id: 'u1', name: '账号1', auth: [], runtime: { groups: [{ id: 'rg1', name: '脚本变量', vars: [{ enabled: true, key: 'token', value: 'tk-9' }] }] },
  }];

  applyBackendPatch({ projectId: 'p1', environments: [serverEnv] }, 'p1');

  assert.equal(S.state.activeEnvId, 'env-2', '后端写回不能篡改用户当前选中的环境');
  assert.equal(S.state.environments.find((e) => e.id === 'env-1').groups[0].vars[0].value, 'http://local-edit');
  const merged = S.state.environments.find((e) => e.id === 'env-1');
  assert.equal(merged.rev, 2, 'rev 对齐到后端新版本');
  const u1 = merged.users.find((u) => u.id === 'u1');
  assert.ok(u1, '后端写回的用户运行时变量组已合入');
  const flat = JSON.stringify(u1.runtime.groups);
  assert.ok(flat.includes('tk-9'), '后端写入的 token 值在合并结果里');
});

test('公共脚本无草稿时 scriptTextOf / usesData / stepProduces / runSchedule 用库本体', () => {
  const libScript = "env.set('libOut', 1); const u = '{{dataCol}}';";
  const publicScripts = [{ id: 'ps-lib', script: libScript }];
  const request = { id: 'r-lib', preScriptId: 'ps-lib', script: 'env.set("wrong", 1)' };
  const step = { id: 's1', request };

  assert.equal(scriptTextOf(request, 'pre', publicScripts), libScript);
  assert.ok(usesData(step, ['dataCol'], publicScripts));
  assert.ok(!usesData(step, ['dataCol']), '不传库本体时不把自定义脚本里也没有的变量算出来');
  assert.ok(stepProduces(step, publicScripts).has('libOut'));
  assert.deepEqual(runSchedule([step], ['dataCol'], 'step', publicScripts), { shared: [], perRow: [0] });
  assert.deepEqual(runSchedule([step], ['dataCol'], 'step'), { shared: [0], perRow: [] });
});

test('sendRequest 飞行途中切到别的标签页：结果写回发起标签页，不盖当前标签页', async () => {
  S.state.projects = [{ id: 'p1', name: 'P', dirs: [], requests: [makeReq('r1'), makeReq('r2')], plans: [], auths: [], publicScripts: [] }];
  S.state.activeProjectId = '';
  S.state.tabs = [];
  S.state.activeTabId = '';
  S.state.activeRequestId = '';
  S.state.environments = [];
  S.state.activeEnvId = '';
  S.state.activeUserId = '';
  syncState.ready = false;
  api.seedFromState(S.state);
  await S.openProject('p1');
  S.openRequest('r1');
  S.openRequest('r2');
  const tab1 = S.state.tabs.find((t) => t.draft.id === 'r1');
  const tab2 = S.state.tabs.find((t) => t.draft.id === 'r2');
  assert.ok(tab1 && tab2);
  S.state.activeTabId = tab1.id;

  let releaseFetch;
  const gate = new Promise((resolve) => { releaseFetch = resolve; });
  let fetchStarted = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/api/execute')) {
      fetchStarted = true;
      await gate;
      return jsonReply({
        ok: true, error: '', phase: '', pre: null, post: null,
        response: { status: 200, statusText: 'OK', headers: [], body: '{"from":"tab1"}', time: 5, size: 16, request: { url: 'http://example.test/r1', method: 'GET' } },
        assertions: [], extracts: [], unresolved: [], historyId: 'h-origin',
      });
    }
    return api.fetch(url, init);
  };
  try {
    const pending = S.sendRequest();
    for (let i = 0; i < 20 && !fetchStarted; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(fetchStarted, '请求已发出');

    // 请求还在飞，用户切到 tab2，并已在 tab2 看到别的结果
    S.state.activeTabId = tab2.id;
    S.state.response = { status: 418, body: 'tab2-local' };
    releaseFetch();
    await pending;

    assert.equal(tab1.response && tab1.response.status, 200, '发起标签页自己的 response 拿到结果');
    assert.equal(S.state.response.status, 418, '当前停留的 tab2 全局响应区不被旧发送覆盖');
  } finally {
    globalThis.fetch = (url, init) => api.fetch(url, init);
    S.state.sending = false;
  }
});
