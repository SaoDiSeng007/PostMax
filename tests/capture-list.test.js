// ---------------------------------------------------------------------------
// 抓包列表页的动作（frontend/js/store/capture.js 的 saveCaptureRow /
// unsaveCaptureRow / captureLoadToDebug）与「载入请求」开出的临时标签页
// （frontend/js/store.js 的 openCaptureTab）。
//
// 用假 fetch，不依赖真实后端。跑：npm test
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
globalThis.document = {
  documentElement: { dataset: {} },
};

const S = await import('../frontend/js/store/capture.js');
const { state } = await import('../frontend/js/store/base.js');
const T = await import('../frontend/js/store.js');

// ------------------------------- 假后端 -------------------------------

const jsonReply = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const calls = [];
let handlers = {};
const on = (method, path, handler) => {
  handlers[`${method} ${path}`] = handler;
};

globalThis.fetch = async (url, init = {}) => {
  const method = (init.method || 'GET').toUpperCase();
  const u = String(url);
  let body;
  try {
    body = init.body ? JSON.parse(init.body) : undefined;
  } catch (e) {
    body = init.body;
  }
  calls.push({ method, url: u, body, init });
  const path = u.split('?')[0];
  const handler = handlers[`${method} ${path}`] || handlers[`${method} ${u}`];
  if (!handler) return jsonReply({ error: `unhandled ${method} ${u}` }, 404);
  const out = await (typeof handler === 'function' ? handler({ method, url: u, body, init }) : handler);
  if (out && out.__raw) return out.__raw;
  if (out && Object.prototype.hasOwnProperty.call(out, '__status')) {
    return jsonReply(out.data, out.__status);
  }
  return jsonReply(out);
};

// ------------------------------- 工厂 -------------------------------

const item = (id, over = {}) => ({
  id,
  type: 'fetch',
  preflight: false,
  state: 'done',
  method: 'POST',
  url: `https://a.test/${id}?x=1`,
  host: 'a.test',
  path: `/${id}`,
  requestHeaders: [{ name: 'content-type', value: 'application/json' }],
  requestBody: { text: '{"a":1}', bytes: 7, truncated: false, binary: false, missing: false, missingReason: '' },
  status: 200,
  statusText: 'OK',
  responseHeaders: [{ name: 'content-type', value: 'text/plain' }],
  responseBody: { text: 'ok', bytes: 2, truncated: false, binary: false, missing: false, missingReason: '' },
  sizeBytes: 2,
  timeMs: 5,
  fromCache: false,
  startedAt: 1000,
  endedAt: 1005,
  error: '',
  savedId: '',
  ...over,
});

const fullRecord = (id, over = {}) => ({
  id,
  projectId: 'p1',
  sourceItemId: '',
  name: `${id} 的请求`,
  type: 'fetch',
  preflight: false,
  savedAt: 10,
  updatedAt: 10,
  request: {
    id,
    name: `${id} 的请求`,
    dirId: '',
    method: 'POST',
    url: 'https://a.test/saved?from=record',
    params: [],
    pathParams: [],
    headers: [{ enabled: true, key: 'accept', value: 'application/json' }],
    bodyType: 'text',
    body: '',
    bodyForm: [],
    assertions: [],
    extracts: [],
  },
  captured: {
    status: 200, statusText: 'OK', mimeType: 'text/plain', headers: [], body: 'ok',
    bodyBytes: 2, truncated: false, bodyMissing: false, bodyMissingReason: '',
    binary: false, sizeBytes: 2, timeMs: 5, fromCache: false,
  },
  ...over,
});

const summary = (rec) => ({
  id: rec.id,
  projectId: rec.projectId,
  sourceItemId: rec.sourceItemId,
  name: rec.name,
  type: rec.type,
  preflight: rec.preflight,
  savedAt: rec.savedAt,
  updatedAt: rec.updatedAt,
  method: rec.request?.method || 'GET',
  url: rec.request?.url || '',
  status: rec.captured?.status ?? null,
  timeMs: rec.captured?.timeMs || 0,
  sizeBytes: rec.captured?.sizeBytes || 0,
  mimeType: rec.captured?.mimeType || '',
  bodyType: 'text',
  hasCaptured: true,
  hasResponseBody: true,
  truncated: false,
});

beforeEach(() => {
  S._resetCaptureForTests();
  calls.length = 0;
  handlers = {};
  state.activeProjectId = 'p1';
  state.tabs = [];
  state.activeTabId = '';
  state.activeRequestId = '';
  state.nav = 'capture';
  state.sending = false;
  state.response = null;
  state.error = '';
  T.closeConfirm();
});

after(() => {
  S.setCaptureDebugOpener(null);
});

// ------------------------------- 保存（列表行） -------------------------------

test('saveCaptureRow：空名按保存时刻命名（YYYY-MM-DD HH:mm:ss），并写回关联', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1')];
  let savedBody = null;
  on('POST', '/api/capture/saved', ({ body }) => {
    savedBody = body;
    const rec = fullRecord('cap-s-1', {
      sourceItemId: 'cap-1',
      name: body.name,
      request: { ...body.request, id: 'cap-s-1', name: body.name },
    });
    return { __status: 201, data: { record: rec, itemSavedId: 'cap-s-1' } };
  });

  const ok = await S.saveCaptureRow('raw', 'cap-1', '');
  assert.equal(ok, true);
  assert.match(savedBody.name, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(savedBody.request.name, savedBody.name, '草稿名跟着命名走');
  assert.equal(savedBody.request.url, 'https://a.test/cap-1?x=1');
  assert.equal(state.capture.items[0].savedId, 'cap-s-1');
  assert.equal(state.capture.saved.length, 1);
  assert.equal(state.capture.saved[0].name, savedBody.name);
  assert.equal(state.capture.saving, false);
  assert.equal(state.toast.text, '已保存', '保存成功用居中 Toast，只报「已保存」');
  assert.equal(state.capture.notice.text, '', '不再把保存提示塞进顶部横幅');
});

test('saveCaptureRow：自定义名去首尾空白，超长截到 120 字', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1'), item('cap-2')];
  on('POST', '/api/capture/saved', ({ body }) => ({
    __status: 201,
    data: {
      record: fullRecord('cap-s-' + body.sourceItemId, {
        sourceItemId: body.sourceItemId,
        name: body.name,
        request: { ...body.request, name: body.name },
      }),
      itemSavedId: 'cap-s-' + body.sourceItemId,
    },
  }));

  assert.equal(await S.saveCaptureRow('raw', 'cap-1', '  登录接口  '), true);
  assert.equal(calls[0].body.name, '登录接口');

  calls.length = 0;
  assert.equal(await S.saveCaptureRow('raw', 'cap-2', 'x'.repeat(200)), true);
  assert.equal(calls[0].body.name.length, 120);
});

test('saveCaptureRow：已关联保存的条目直接返回 false（不重复保存）', async () => {
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];
  state.capture.saved = [summary(fullRecord('cap-s-1'))];
  assert.equal(await S.saveCaptureRow('raw', 'cap-1', '再来一次'), false);
  assert.equal(calls.length, 0);
});

test('saveCaptureRow：kind=saved 等价于取消保存', async () => {
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];
  state.capture.saved = [summary(fullRecord('cap-s-1'))];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1') };
  on('DELETE', '/api/capture/saved/cap-s-1', () => ({ ok: true }));

  assert.equal(await S.saveCaptureRow('saved', 'cap-s-1', ''), true);
  assert.equal(calls[0].method, 'DELETE');
  assert.equal(state.capture.items[0].savedId, '');
  assert.equal(state.capture.saved.length, 0);
  assert.equal(state.toast.text, '已取消保存', '取消保存用居中 Toast');
  assert.equal(state.capture.notice.text, '', '不再把取消保存提示塞进顶部横幅');
});

test('saveCaptureRow：条目不在列表里 / 后端报错 → false 并提示错误', async () => {
  assert.equal(await S.saveCaptureRow('raw', 'missing', ''), false);
  assert.match(state.capture.notice.text, /已经不在列表/);

  state.capture.items = [item('cap-1')];
  on('POST', '/api/capture/saved', () => ({ __status: 500, data: { error: '保存失败' } }));
  assert.equal(await S.saveCaptureRow('raw', 'cap-1', ''), false);
  assert.equal(state.capture.items[0].savedId, '');
  assert.equal(state.capture.saving, false);
  assert.equal(state.capture.notice.tone, 'error');
});

// ------------------------------- 取消保存（列表行） -------------------------------

test('unsaveCaptureRow：DELETE 后清掉原始条目标记与保存记录 / 详情', async () => {
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' }), item('cap-2')];
  state.capture.saved = [summary(fullRecord('cap-s-1'))];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1') };
  on('DELETE', '/api/capture/saved/cap-s-1', () => ({ ok: true }));

  assert.equal(await S.unsaveCaptureRow('cap-s-1'), true);
  assert.equal(calls[0].url, '/api/capture/saved/cap-s-1?projectId=p1');
  assert.equal(state.capture.items[0].savedId, '');
  assert.equal(state.capture.items[1].savedId, '');
  assert.equal(state.capture.saved.length, 0);
  assert.equal(state.capture.savedDetails['cap-s-1'], undefined);
  assert.equal(state.toast.text, '已取消保存', '取消保存用居中 Toast');
  assert.equal(state.capture.notice.text, '', '不再把取消保存提示塞进顶部横幅');
  assert.equal(state.capture.saving, false);
});

test('unsaveCaptureRow：后端失败 → 保留关联并提示错误', async () => {
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];
  state.capture.saved = [summary(fullRecord('cap-s-1'))];
  on('DELETE', '/api/capture/saved/cap-s-1', () => ({ __status: 500, data: { error: '删不掉' } }));

  assert.equal(await S.unsaveCaptureRow('cap-s-1'), false);
  assert.equal(state.capture.items[0].savedId, 'cap-s-1');
  assert.equal(state.capture.saved.length, 1);
  assert.equal(state.capture.notice.tone, 'error');
});

// ------------------------------- 载入请求（抓包 → 调试） -------------------------------

test('captureLoadToDebug（原始条目）：草稿来自抓包内容，带原始响应，标题按方法路径', async () => {
  state.capture.items = [item('cap-1')];
  const opened = [];
  S.setCaptureDebugOpener((payload) => opened.push(payload));

  assert.equal(await S.captureLoadToDebug('raw', 'cap-1'), true);
  assert.equal(opened.length, 1);
  const p = opened[0];
  assert.equal(p.key, 'raw:cap-1');
  assert.equal(p.kind, 'raw');
  assert.equal(p.id, 'cap-1');
  assert.equal(p.draft.method, 'POST');
  assert.equal(p.draft.url, 'https://a.test/cap-1?x=1');
  assert.equal(p.draft.name, '抓包 · /cap-1');
  assert.equal(p.captured.status, 200);
  assert.equal(p.captured.body, 'ok');
  assert.equal(p.captured._capture, true);

  // 载荷是一份拷贝：后面再改抓包条目不影响已开出的标签页
  state.capture.items[0].url = 'https://changed.test/';
  assert.equal(p.draft.url, 'https://a.test/cap-1?x=1');
});

test('captureLoadToDebug（等待中的条目）：没有原始响应也照样能载入', async () => {
  state.capture.items = [item('cap-1', { state: 'pending', status: null, statusText: '', responseBody: null })];
  const opened = [];
  S.setCaptureDebugOpener((payload) => opened.push(payload));

  assert.equal(await S.captureLoadToDebug('raw', 'cap-1'), true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].captured, null);
  assert.equal(opened[0].draft.name, '抓包 · /cap-1');
});

test('captureLoadToDebug（已保存记录）：本地无详情时拉详情，草稿用记录里的请求，标题用记录名', async () => {
  const rec = fullRecord('cap-s-1', { name: '下单接口' });
  on('GET', '/api/capture/saved/cap-s-1', () => ({ record: rec }));
  const opened = [];
  S.setCaptureDebugOpener((payload) => opened.push(payload));

  assert.equal(await S.captureLoadToDebug('saved', 'cap-s-1'), true);
  assert.equal(calls[0].url, '/api/capture/saved/cap-s-1?projectId=p1');
  const p = opened[0];
  assert.equal(p.key, 'saved:cap-s-1');
  assert.equal(p.draft.method, 'POST');
  assert.equal(p.draft.url, 'https://a.test/saved?from=record');
  assert.equal(p.draft.name, '下单接口');
  assert.equal(p.captured.status, 200);
  assert.equal(p.captured.body, 'ok');
});

test('captureLoadToDebug：记录不存在 / 没有打开器 → false 并提示', async () => {
  on('GET', '/api/capture/saved/gone', () => ({ __status: 404, data: { error: 'not found' } }));
  assert.equal(await S.captureLoadToDebug('saved', 'gone'), false);
  assert.match(state.capture.notice.text, /保存记录不存在/);

  state.capture.items = [item('cap-1')];
  S.setCaptureDebugOpener(null);
  assert.equal(await S.captureLoadToDebug('raw', 'cap-1'), false);
  assert.match(state.capture.notice.text, /无法打开接口调试页/);
});

// ------------------------------- 临时标签页（store.js） -------------------------------

test('openCaptureTab：切到接口页并开一个临时标签页，不写接口目录', () => {
  state.projects = [{ id: 'p1', name: '项目', dirs: [], requests: [], plans: [], planGroups: [] }];
  state.nav = 'capture';
  const draft = { id: 'capdraft-cap-1', name: '抓包 · /cap-1', method: 'POST', url: 'https://a.test/cap-1', headers: [], params: [], pathParams: [] };
  const captured = { status: 200, body: 'ok' };
  const tab = T.openCaptureTab({ key: 'raw:cap-1', kind: 'raw', id: 'cap-1', draft, captured });

  assert.equal(state.nav, 'api');
  assert.equal(state.tabs.length, 1);
  assert.equal(tab.id, 'cap:raw:cap-1');
  assert.equal(state.activeTabId, 'cap:raw:cap-1');
  assert.equal(tab.requestId, '');
  assert.equal(tab.isNew, false);
  assert.equal(tab.fromCapture, true);
  assert.equal(tab.capture.source, 'captured');
  assert.equal(tab.capture.sent, false);
  assert.equal(tab.capture.captured.status, 200);
  assert.equal(tab.draft.name, '抓包 · /cap-1');
  assert.equal(state.projects[0].requests.length, 0, '不写入接口目录');
  assert.equal(T.tabCanSave(tab), false, '抓包临时标签页不提供保存到接口');
});

test('openCaptureTab：同一抓包条目再载入只切过去，保留已改的草稿', () => {
  const draft = { id: 'capdraft-cap-1', name: '抓包 · /cap-1', method: 'GET', url: 'https://a.test/cap-1' };
  const tab = T.openCaptureTab({ key: 'raw:cap-1', kind: 'raw', id: 'cap-1', draft, captured: null });
  assert.equal(tab.capture.source, 'sent', '没有原始响应时响应区看重发结果');

  tab.draft.url = 'https://a.test/cap-1?edited=1';
  const again = T.openCaptureTab({ key: 'raw:cap-1', kind: 'raw', id: 'cap-1', draft, captured: null });
  assert.equal(again.id, 'cap:raw:cap-1');
  assert.equal(again, T.activeTab.value);
  assert.equal(state.tabs.length, 1);
  assert.equal(again.draft.url, 'https://a.test/cap-1?edited=1');
  assert.equal(again.capture.captured, null);
});

test('saveCaptureTab：先问目录，选完写进接口目录并转成普通标签页', async () => {
  on('POST', '/api/projects/p1/requests', ({ body }) => ({
    __status: 201,
    data: { request: { ...body.request, id: body.request.id, rev: 1 }, seq: 1 },
  }));
  state.projects = [
    {
      id: 'p1',
      name: '项目',
      dirs: [{ id: 'd1', name: '用户', parentId: '', sort: 0 }],
      requests: [],
      plans: [],
      planGroups: [],
    },
  ];
  state.nav = 'capture';
  const draft = { id: 'capdraft-cap-1', name: '抓包 · /cap-1', method: 'POST', url: 'https://a.test/cap-1', headers: [], params: [], pathParams: [], dirId: '' };
  const tab = T.openCaptureTab({ key: 'raw:cap-1', kind: 'raw', id: 'cap-1', draft, captured: { status: 200, body: 'ok' } });
  const oldId = tab.id;

  await T.saveCaptureTab(tab.id);
  assert.equal(state.confirm.open, true);
  assert.equal(state.confirm.title, '保存到哪个目录');
  assert.equal(state.confirm.withSelect, true);
  assert.deepEqual(state.confirm.selectOptions.map((o) => o.value), ['', 'd1']);
  assert.equal(state.projects[0].requests.length, 0, '还没选目录，不落库');

  await T.confirmYes('d1');

  const p = state.projects[0];
  assert.equal(p.requests.length, 1);
  const saved = p.requests[0];
  assert.match(saved.id, /^req-/);
  assert.equal(saved.name, '抓包 · /cap-1');
  assert.equal(saved.dirId, 'd1');
  assert.equal(saved.sort, 0);
  assert.equal(saved.method, 'POST');
  assert.equal(saved.url, 'https://a.test/cap-1');
  assert.ok(
    T.interfaceTree.value.rows.some((r) => r.kind === 'req' && r.id === saved.id && r.parentId === 'd1'),
    '请求出现在所选目录下'
  );

  assert.equal(tab.fromCapture, false, '转成普通标签页');
  assert.equal(tab.requestId, saved.id);
  assert.equal(tab.isNew, false);
  assert.equal(tab.chooseDir, false);
  assert.notEqual(tab.id, oldId, '换掉临时 id');
  assert.equal(state.activeTabId, tab.id);
  assert.equal(state.activeRequestId, saved.id);
  assert.equal(T.tabCanSave(tab), false, '刚存完没有未保存改动');
  assert.equal(tab.capture.captured.status, 200, '抓包原始响应仍可查看');

  // 之后按普通请求保存：改一次直接更新原请求，不新增、不再问目录
  on('PUT', `/api/requests/${saved.id}`, ({ body }) => ({
    request: { ...body.request, id: saved.id, rev: 2 },
    seq: 2,
  }));
  T.activeTab.value.draft.url = 'https://a.test/cap-1?retry=1';
  assert.equal(T.tabCanSave(tab), true);
  await T.saveTab(tab.id);
  assert.equal(state.confirm.open, false, '已经是普通请求，不再问目录');
  assert.equal(p.requests.length, 1);
  assert.equal(p.requests[0].url, 'https://a.test/cap-1?retry=1');

  // 再载入同一条抓包：开新的临时标签页，不再切到已转正的这一个
  const fresh = T.openCaptureTab({ key: 'raw:cap-1', kind: 'raw', id: 'cap-1', draft, captured: null });
  assert.notEqual(fresh, tab);
  assert.equal(fresh.fromCapture, true);
  assert.equal(state.tabs.length, 2);
});

test('saveCaptureTab：取消目录选择 → 不落库，仍是临时标签页', () => {
  state.projects = [
    { id: 'p1', name: '项目', dirs: [], requests: [], plans: [], planGroups: [] },
  ];
  state.nav = 'capture';
  const draft = { id: 'capdraft-cap-1', name: '抓包 · /cap-1', method: 'GET', url: 'https://a.test/cap-1' };
  const tab = T.openCaptureTab({ key: 'raw:cap-1', kind: 'raw', id: 'cap-1', draft, captured: null });
  const oldId = tab.id;

  T.saveCaptureTab(tab.id);
  T.closeConfirm();

  assert.equal(state.projects[0].requests.length, 0, '没落库');
  assert.equal(tab.fromCapture, true, '还是临时标签页');
  assert.equal(tab.id, oldId);
  assert.equal(tab.requestId, '');
  assert.equal(state.tabs.length, 1);
});

test('saveTab：抓包临时标签页走「保存到接口目录」，Ctrl+S 也弹目录选择', async () => {
  on('POST', '/api/projects/p1/requests', ({ body }) => ({
    __status: 201,
    data: { request: { ...body.request, id: body.request.id, rev: 1 }, seq: 1 },
  }));
  state.projects = [
    { id: 'p1', name: '项目', dirs: [], requests: [], plans: [], planGroups: [] },
  ];
  const draft = { id: 'capdraft-cap-1', name: '抓包 · /cap-1', method: 'GET', url: 'https://a.test/cap-1' };
  const tab = T.openCaptureTab({ key: 'raw:cap-1', kind: 'raw', id: 'cap-1', draft, captured: null });

  await T.saveTab(tab.id);
  assert.equal(state.confirm.open, true);
  assert.equal(state.confirm.title, '保存到哪个目录');

  await T.confirmYes('');
  assert.equal(state.projects[0].requests.length, 1);
  assert.equal(state.projects[0].requests[0].dirId, '');
  assert.equal(tab.fromCapture, false);
});

test('关闭抓包临时标签页：有改动也不弹确认，直接丢弃', () => {
  const draft = { id: 'capdraft-cap-1', name: '抓包 · /cap-1', method: 'GET', url: 'https://a.test/cap-1' };
  const tab = T.openCaptureTab({ key: 'raw:cap-1', kind: 'raw', id: 'cap-1', draft, captured: { status: 200 } });
  tab.draft.url = 'https://a.test/edited';
  T.closeTab(tab.id);

  assert.equal(state.confirm.open, false, '不该弹保存确认');
  assert.equal(state.tabs.length, 0);
  assert.equal(state.activeTabId, '');
});

test('发送抓包临时标签页：草稿不写回项目，响应来源切到「重发结果」', async () => {
  const proxied = {
    status: 201,
    statusText: 'Created',
    headers: [],
    body: '{"ok":true}',
    time: 7,
    size: 11,
    request: { url: 'https://a.test/cap-1', method: 'POST' },
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ method: (init?.method || 'GET').toUpperCase(), url: String(url), body: init?.body });
    if (String(url).includes('/api/execute')) {
      const body = JSON.parse((init || {}).body || '{}');
      return jsonReply({
        ok: true, error: '', phase: '', pre: null, post: null,
        response: { ...proxied, request: { url: body.request?.url || proxied.request.url, method: body.request?.method || proxied.request.method } },
        assertions: [], extracts: [], historyId: 'h-1',
      });
    }
    return jsonReply({ revision: 1, entries: [] });
  };

  S.setCaptureDebugOpener((payload) => T.openCaptureTab(payload));
  state.capture.items = [item('cap-1')];
  assert.equal(await S.captureLoadToDebug('raw', 'cap-1'), true);
  const tab = T.activeTab.value;
  assert.ok(tab && tab.fromCapture);
  assert.equal(tab.capture.source, 'captured');

  tab.draft.url = 'https://a.test/cap-1?retry=1';
  state.nav = 'api';
  state.view = 'workspace';
  state.sending = false;
  await T.sendRequest();

  assert.equal(tab.capture.source, 'sent');
  assert.equal(tab.capture.sent, true);
  assert.equal(state.response.status, 201);
  assert.equal(
    calls.some((c) => c.url.includes('/api/state')),
    false,
    '不把抓包临时请求写回接口目录（不发保存请求）'
  );
});
