// ---------------------------------------------------------------------------
// 发送前把草稿写回项目
//
// 编辑器改的是标签页里的 draft，项目里那份要等点「保存」才更新 —— 而发送用的是
// draft。所以「发出去的是新的、存下来的是旧的」：配好提取 / 脚本发一次，变量确实
// 进了环境，但草稿不持久化，刷新一下配置就没了，再发就变成什么都没提取。
//
// 这里钉住：发送时脏的草稿必须先落回项目，干净的不能白写一遍。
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
const { createFakeApi } = await import('./helpers/fake-api.js');

const api = createFakeApi();

/** 后端 /api/proxy 的返回形状（见 api.js 末尾） */
const proxyReply = {
  status: 200,
  statusText: 'OK',
  headers: [],
  body: '{"token":"t"}',
  time: 3,
  size: 13,
  request: { url: 'http://example.test/x', method: 'GET' },
};

const realFetch = globalThis.fetch;
const calls = [];

globalThis.fetch = async (url, init) => {
  calls.push(String(url));
  if (String(url).includes('/api/execute')) {
    const body = JSON.parse((init || {}).body || '{}');
    return new Response(JSON.stringify({
      ok: true,
      error: '',
      phase: '',
      pre: null,
      post: null,
      response: { ...proxyReply, request: { url: body.request?.url || proxyReply.request.url, method: body.request?.method || proxyReply.request.method } },
      assertions: [],
      extracts: [],
      historyId: 'h-1',
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return api.fetch(url, init);
};

after(() => {
  globalThis.fetch = realFetch;
});

const request = () => ({
  id: 'r1',
  name: '登录',
  method: 'get',
  url: 'http://example.test/x',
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
  dirId: '',
  sort: 1,
});

beforeEach(async () => {
  api.reset();
  S.state.projects = [{ id: 'p1', name: 'P', dirs: [], requests: [request()], plans: [], auths: [] }];
  S.state.activeProjectId = '';
  S.state.tabs = [];
  S.state.activeTabId = '';
  S.state.activeRequestId = '';
  S.state.environments = [{ id: 'env-1', name: '演示', groups: [], users: [] }];
  S.state.activeEnvId = 'env-1';
  S.state.activeUserId = '';
  api.seedFromState(S.state);
  await S.openProject('p1');
  S.openRequest('r1');
  calls.length = 0;
});

test('改了提取没点保存，发送时会写回项目', async () => {
  const tab = S.state.tabs[0];
  tab.draft.extracts = [{ from: 'body', path: 'token', to: 'token' }];

  await S.sendRequest();

  assert.equal(S.state.projects[0].requests[0].extracts.length, 1);
  assert.equal(S.state.projects[0].requests[0].extracts[0].to, 'token');
  assert.equal(S.state.tabs[0].baseline.extracts.length, 1, '基准也要跟着走，否则一直显示未保存');
});

test('脚本同理：发送后请求里留着这段脚本', async () => {
  S.state.tabs[0].draft.script = "env.set('sig', '1')";

  await S.sendRequest();

  assert.equal(S.state.projects[0].requests[0].script, "env.set('sig', '1')");
});

test('草稿本来就干净：不重复写（保存按钮那边不会冒出多余动作）', async () => {
  const before = S.state.projects[0].requests[0];
  await S.sendRequest();
  assert.equal(S.state.projects[0].requests[0], before, '对象都不该被换掉');
  assert.equal(calls.filter((u) => u.includes('/api/execute')).length, 1);
});
