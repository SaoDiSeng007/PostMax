// ---------------------------------------------------------------------------
// 抓包保存 / 取消保存 / 还原 / 选区 / 重发（frontend/js/store/capture.js）
//
// 用假 fetch，不依赖真实后端。跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach } from 'node:test';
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
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
};

const S = await import('../frontend/js/store/capture.js');
const P = await import('../frontend/js/store/persist.js');
const { state } = await import('../frontend/js/store/base.js');
const { syncState } = P;
const { toDraft, draftFromRecord, defaultRecordName, requestLabel } = await import('../frontend/js/captureMap.js');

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
  method: 'GET',
  url: `https://a.test/${id}`,
  host: 'a.test',
  path: `/${id}`,
  requestHeaders: [],
  requestBody: null,
  status: 200,
  statusText: 'OK',
  responseHeaders: [],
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

const summary = (id, over = {}) => ({
  id,
  projectId: 'p1',
  sourceItemId: '',
  name: `${id} 的请求`,
  type: 'fetch',
  preflight: false,
  savedAt: 10,
  updatedAt: 10,
  method: 'GET',
  url: 'https://a.test/saved',
  status: 200,
  timeMs: 5,
  sizeBytes: 2,
  mimeType: 'text/plain',
  bodyType: 'text',
  hasCaptured: true,
  hasResponseBody: true,
  truncated: false,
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
    method: 'GET',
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

/** 准备一条已选中的原始条目（无保存关联） */
async function selectRaw(id = 'cap-1') {
  await S.selectCaptureItem('raw', id);
  return `raw:${id}`;
}

beforeEach(() => {
  S._resetCaptureForTests();
  calls.length = 0;
  handlers = {};
  state.activeProjectId = 'p1';
  state.history = [];
  S.setCaptureVarsProvider(() => ({}));
});

// ------------------------------- 保存 -------------------------------

test('保存原始条目：POST {projectId, sourceItemId, request}，写回关联并保持草稿内容', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1')];
  const key = await selectRaw('cap-1');
  const entry = state.capture.drafts[key];
  entry.draft.url = 'https://a.test/cap-1?edited=1';
  entry.draft.headers.push({ enabled: true, key: 'x-token', value: 'abc' });
  assert.equal(S.isCaptureDirty(key), true);

  let expectedRequest = null;
  on('POST', '/api/capture/saved', ({ body }) => {
    expectedRequest = body.request;
    return {
      __status: 201,
      data: {
        record: fullRecord('cap-s-1', { sourceItemId: 'cap-1', name: defaultRecordName(body.request), request: body.request }),
        itemSavedId: 'cap-s-1',
      },
    };
  });

  const ok = await S.saveCapture();
  assert.equal(ok, true);
  const post = calls.find((c) => c.method === 'POST');
  assert.equal(post.url, '/api/capture/saved');
  assert.equal(post.body.projectId, 'p1');
  assert.equal(post.body.sourceItemId, 'cap-1');
  assert.equal(post.body.request.url, 'https://a.test/cap-1?edited=1');
  assert.ok(post.body.request.headers.some((h) => h.key === 'x-token' && h.value === 'abc'));

  // 草稿不重置，只更新关联与基线
  const cur = state.capture.drafts[key];
  assert.equal(cur.savedId, 'cap-s-1');
  assert.equal(cur.source, 'saved-linked');
  assert.equal(cur.draft.url, 'https://a.test/cap-1?edited=1');
  assert.equal(cur.draft.headers.length, entry.draft.headers.length);
  assert.equal(S.isCaptureDirty(key), false, '保存后不再算有改动');
  assert.equal(S.captureLinkedSavedId(key), 'cap-s-1');
  assert.deepEqual(cur.meta, { ...cur.meta, dirtyAt: 0 });

  // 原始条目挂上保存标记，已保存列表多一条摘要
  assert.equal(state.capture.items[0].savedId, 'cap-s-1');
  assert.equal(state.capture.saved.length, 1);
  assert.equal(state.capture.saved[0].id, 'cap-s-1');
  assert.equal(state.capture.saved[0].sourceItemId, 'cap-1');
  assert.equal(state.capture.saved[0].method, 'GET');
  assert.equal(state.capture.saved[0].url, 'https://a.test/cap-1?edited=1');
  assert.ok(state.capture.savedDetails['cap-s-1'].request);
  assert.equal(state.toast.text, '已保存');
  assert.equal(state.capture.notice.text, '');
  assert.equal(state.capture.saving, false);
  assert.equal(expectedRequest.name, post.body.request.name);

  // 再点一次：已保存且没改动 → 不发请求
  const before = calls.length;
  assert.equal(await S.saveCapture(), false);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1, '不重复保存');
  assert.ok(calls.length >= before);
});

test('已保存记录选区保存：改过内容走 PUT，不改则不发请求', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-old' })];
  state.capture.savedDetails = {
    'cap-s-1': fullRecord('cap-s-1', { sourceItemId: 'cap-old' }),
  };

  await S.selectCaptureItem('saved', 'cap-s-1');
  const key = S.currentCaptureKey();
  assert.equal(key, 'saved:cap-s-1');
  assert.equal(S.captureLinkedSavedId(key), 'cap-s-1');
  assert.equal(S.isCaptureDirty(key), false);
  assert.equal(await S.saveCapture(), false, '没改动不发请求');
  assert.equal(calls.length, 0);

  state.capture.drafts[key].draft.url = 'https://a.test/saved?v=2';
  on('POST', '/api/capture/saved', { __status: 500, data: { error: '不应该走新建' } });
  on('PUT', '/api/capture/saved/cap-s-1', ({ body }) => ({
    record: { ...state.capture.savedDetails['cap-s-1'], request: body.request, updatedAt: 20 },
  }));
  const ok = await S.saveCapture();
  assert.equal(ok, true);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0, '不走新建');
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
  assert.equal(state.capture.saved.length, 1);
  assert.equal(state.capture.saved[0].url, 'https://a.test/saved?v=2');
});

test('保存修改（已关联）：PUT 更新记录，列表原位替换不新增，基线更新', async () => {
  state.capture.savedProjectId = 'p1';
  const record = fullRecord('cap-s-1', { sourceItemId: 'cap-1' });
  state.capture.saved = [summary('cap-s-1'), summary('cap-s-2', { updatedAt: 5 })];
  state.capture.savedDetails = { 'cap-s-1': record };
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];

  const key = await selectRaw('cap-1');
  assert.equal(state.capture.drafts[key].source, 'saved-linked');
  assert.equal(state.capture.drafts[key].draft.url, record.request.url, '按保存记录载入草稿');

  state.capture.drafts[key].draft.method = 'POST';
  state.capture.drafts[key].draft.body = '{"a":1}';
  assert.equal(S.isCaptureDirty(key), true);

  on('PUT', '/api/capture/saved/cap-s-1', ({ body }) => ({
    record: {
      ...record,
      request: body.request,
      updatedAt: 30,
    },
  }));

  const ok = await S.saveCapture();
  assert.equal(ok, true);
  const put = calls.find((c) => c.method === 'PUT');
  assert.equal(put.url, '/api/capture/saved/cap-s-1');
  assert.equal(put.body.projectId, 'p1');
  assert.equal(put.body.request.method, 'POST');
  assert.equal(put.body.request.body, '{"a":1}');

  assert.deepEqual(state.capture.saved.map((r) => r.id), ['cap-s-1', 'cap-s-2'], '原位替换，不新增、不挪位');
  assert.equal(state.capture.saved[0].method, 'POST');
  assert.equal(state.capture.saved[0].updatedAt, 30);
  assert.equal(state.capture.savedDetails['cap-s-1'].request.body, '{"a":1}');
  assert.equal(S.isCaptureDirty(key), false);
  assert.equal(state.capture.drafts[key].savedId, 'cap-s-1');
  assert.equal(state.capture.items[0].savedId, 'cap-s-1');
  assert.equal(state.toast.text, '已保存');
});

test('幂等响应（200 已存在）：列表不出现重复条目，仍然挂上关联', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-1' })];
  state.capture.items = [item('cap-1')];
  const key = await selectRaw('cap-1');
  state.capture.drafts[key].draft.url = 'https://a.test/cap-1?dup=1';

  on('POST', '/api/capture/saved', ({ body }) => ({
    __status: 200,
    data: {
      record: fullRecord('cap-s-1', { sourceItemId: 'cap-1', request: body.request }),
      itemSavedId: 'cap-s-1',
    },
  }));

  const ok = await S.saveCapture();
  assert.equal(ok, true);
  assert.deepEqual(state.capture.saved.map((r) => r.id), ['cap-s-1'], '不重复插入');
  assert.equal(state.capture.saved[0].url, 'https://a.test/cap-1?dup=1');
  assert.equal(state.capture.drafts[key].savedId, 'cap-s-1');
  assert.equal(S.isCaptureDirty(key), false);
  assert.equal(state.toast.text, '已保存');
});

test('上限 409（saved-limit）：保留草稿与编辑，提示后端文案，可再次保存', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1')];
  const key = await selectRaw('cap-1');
  state.capture.drafts[key].draft.url = 'https://a.test/cap-1?n=101';
  const beforeSaved = state.capture.saved.length;

  on('POST', '/api/capture/saved', {
    __status: 409,
    data: { error: '当前项目最多保存 100 条抓包记录，请先删除一些再保存', code: 'saved-limit' },
  });

  const ok = await S.saveCapture();
  assert.equal(ok, false);
  assert.equal(state.capture.notice.tone, 'error');
  assert.match(state.capture.notice.text, /最多保存 100 条/);
  assert.equal(state.capture.saved.length, beforeSaved);
  assert.equal(state.capture.drafts[key].savedId, '', '没保存成功不挂关联');
  assert.equal(state.capture.drafts[key].draft.url, 'https://a.test/cap-1?n=101', '编辑保留');
  assert.equal(state.capture.items[0].savedId, '');
  assert.equal(state.capture.saving, false, '失败后解除保存中');
  assert.equal(S.isCaptureDirty(key), true);

  // 删掉一些后重试成功
  on('POST', '/api/capture/saved', ({ body }) => ({
    __status: 201,
    data: { record: fullRecord('cap-s-9', { sourceItemId: 'cap-1', request: body.request }), itemSavedId: 'cap-s-9' },
  }));
  assert.equal(await S.saveCapture(), true);
  assert.equal(state.capture.drafts[key].savedId, 'cap-s-9');
});

test('保存并发双击只发一次请求，第二次直接返回 false', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1')];
  const key = await selectRaw('cap-1');
  state.capture.drafts[key].draft.url = 'https://a.test/cap-1?double=1';

  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let posts = 0;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === '/api/capture/saved' && (init.method || 'GET').toUpperCase() === 'POST') {
      posts += 1;
      const body = JSON.parse(init.body);
      await gate;
      return jsonReply(
        { record: fullRecord('cap-s-1', { sourceItemId: 'cap-1', request: body.request }), itemSavedId: 'cap-s-1' },
        201
      );
    }
    return baseFetch(url, init);
  };
  try {
    const p1 = S.saveCapture();
    const p2 = S.saveCapture();
    assert.equal(await p2, false, '第二次点击被 saving 挡住');
    assert.equal(posts, 1);
    release();
    assert.equal(await p1, true);
    assert.equal(posts, 1);
    assert.equal(state.capture.saved.length, 1);
  } finally {
    globalThis.fetch = baseFetch;
  }
});

test('保存后草稿不被重置：保存完继续编辑仍是同一份草稿，可再次保存修改', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1')];
  const key = await selectRaw('cap-1');
  state.capture.drafts[key].draft.url = 'https://a.test/cap-1?a=1';

  on('POST', '/api/capture/saved', ({ body }) => ({
    __status: 201,
    data: { record: fullRecord('cap-s-1', { sourceItemId: 'cap-1', request: body.request }), itemSavedId: 'cap-s-1' },
  }));
  on('PUT', '/api/capture/saved/cap-s-1', ({ body }) => ({
    record: { ...state.capture.savedDetails['cap-s-1'], request: body.request },
  }));

  await S.saveCapture();
  const before = JSON.stringify(state.capture.drafts[key].draft);

  state.capture.drafts[key].draft.headers.push({ enabled: true, key: 'x-a', value: '1' });
  assert.equal(S.isCaptureDirty(key), true);

  const ok = await S.saveCapture();
  assert.equal(ok, true);
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
  assert.equal(state.capture.drafts[key].draft.headers.some((h) => h.key === 'x-a'), true);
  assert.notEqual(JSON.stringify(state.capture.drafts[key].draft), before);
  assert.equal(S.isCaptureDirty(key), false);
});

// ------------------------------- 取消保存 -------------------------------

test('取消保存（原始条目）：DELETE，保留当前草稿编辑，按钮退回未保存状态', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-1' })];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1', { sourceItemId: 'cap-1' }) };
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];

  const key = await selectRaw('cap-1');
  state.capture.drafts[key].draft.url = 'https://a.test/cap-1?local=1';

  on('DELETE', '/api/capture/saved/cap-s-1', { ok: true });

  const ok = await S.cancelCaptureSave();
  assert.equal(ok, true);
  const del = calls.find((c) => c.method === 'DELETE');
  assert.equal(del.url, '/api/capture/saved/cap-s-1?projectId=p1');

  assert.deepEqual(state.capture.saved, []);
  assert.deepEqual(state.capture.savedDetails, {});
  assert.equal(state.capture.items[0].savedId, '');
  const cur = state.capture.drafts[key];
  assert.ok(cur, '草稿保留');
  assert.equal(cur.savedId, '');
  assert.equal(cur.source, 'raw');
  assert.equal(cur.draft.url, 'https://a.test/cap-1?local=1', '当前编辑内容保留');
  assert.deepEqual(state.capture.selected, { kind: 'raw', id: 'cap-1' }, '选区保留（回到原始条目）');
  assert.equal(S.captureLinkedSavedId(key), '');
  assert.equal(state.toast.text, '已取消保存', '取消保存用居中 Toast');
  assert.equal(state.capture.notice.text, '', '不再把取消保存提示塞进顶部横幅');
});

test('取消保存（已保存选区）：列表里那行消失、主区清空、草稿丢弃', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1')];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1') };
  state.capture.items = [];
  await S.selectCaptureItem('saved', 'cap-s-1');
  const key = S.currentCaptureKey();
  assert.equal(key, 'saved:cap-s-1');

  on('DELETE', '/api/capture/saved/cap-s-1', { ok: true });
  const ok = await S.cancelCaptureSave();
  assert.equal(ok, true);
  assert.deepEqual(state.capture.saved, []);
  assert.deepEqual(state.capture.selected, { kind: '', id: '' });
  assert.equal(state.capture.drafts[key], undefined);
  assert.equal(state.toast.text, '已取消保存', '取消保存用居中 Toast');
  assert.equal(state.capture.notice.text, '', '不再把取消保存提示塞进顶部横幅');
});

test('取消保存失败：提示后端错误，关联与列表不变', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-1' })];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1', { sourceItemId: 'cap-1' }) };
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];
  const key = await selectRaw('cap-1');

  on('DELETE', '/api/capture/saved/cap-s-1', { __status: 404, data: { error: '保存记录不存在' } });
  const ok = await S.cancelCaptureSave();
  assert.equal(ok, false);
  assert.match(state.capture.notice.text, /保存记录不存在/);
  assert.equal(state.capture.notice.tone, 'error');
  assert.equal(state.capture.saved.length, 1);
  assert.equal(state.capture.drafts[key].savedId, 'cap-s-1');
  assert.equal(state.capture.items[0].savedId, 'cap-s-1');
  assert.equal(state.capture.saving, false);
});

test('未关联保存的原始条目：取消保存不发请求返回 false', async () => {
  state.capture.items = [item('cap-1')];
  await selectRaw('cap-1');
  assert.equal(await S.cancelCaptureSave(), false);
  assert.equal(calls.length, 0);
});

// ------------------------------- 清空 -------------------------------

test('清空抓包列表：只清原始条目与它的草稿 / 选区，已保存记录与草稿不动', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' }), item('cap-2')];
  state.capture.saved = [summary('cap-s-1'), summary('cap-s-2')];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1') };
  state.capture.drafts = {
    'raw:cap-1': { draft: { id: 'd1' }, meta: {}, baseline: '{}', savedId: 'cap-s-1', source: 'saved-linked' },
    'raw:cap-2': { draft: { id: 'd2' }, meta: {}, baseline: '{}', savedId: '', source: 'raw' },
    'saved:cap-s-1': { draft: { id: 'd3' }, meta: {}, baseline: '{}', savedId: 'cap-s-1', source: 'saved' },
  };
  state.capture.respSource = { 'raw:cap-1': 'replay', 'saved:cap-s-1': 'captured' };
  state.capture.replay = { 'raw:cap-1': { sending: false, response: null } };
  state.capture.selected = { kind: 'raw', id: 'cap-1' };
  state.capture.seq = 41;

  on('POST', '/api/capture/clear', { ok: true });

  const ok = await S.clearCapture();
  assert.equal(ok, true);
  assert.equal(calls[0].url, '/api/capture/clear');
  assert.deepEqual(state.capture.items, []);
  assert.deepEqual(Object.keys(state.capture.drafts), ['saved:cap-s-1'], '已保存草稿保留');
  assert.deepEqual(state.capture.respSource, { 'saved:cap-s-1': 'captured' });
  assert.deepEqual(state.capture.replay, {});
  assert.deepEqual(state.capture.selected, { kind: '', id: '' });
  assert.deepEqual(state.capture.saved.map((r) => r.id), ['cap-s-1', 'cap-s-2']);
  assert.ok(state.capture.savedDetails['cap-s-1']);
  assert.equal(state.capture.seq, 42, 'seq 前进，下一次轮询不会把旧条目的移出记录混进来');
  assert.match(state.toast.text, /已清空抓包列表（已保存的 2 条不受影响）/);
  assert.equal(state.capture.notice.text, '', '清空成功走 Toast，不写顶部横幅');
});

test('清空时选中的是已保存记录：选区与草稿保留', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1')];
  state.capture.saved = [summary('cap-s-1')];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1') };
  state.capture.selected = { kind: 'saved', id: 'cap-s-1' };
  state.capture.drafts = {
    'saved:cap-s-1': { draft: { id: 'd3' }, meta: {}, baseline: '{}', savedId: 'cap-s-1', source: 'saved' },
  };
  on('POST', '/api/capture/clear', { ok: true });

  assert.equal(await S.clearCapture(), true);
  assert.deepEqual(state.capture.selected, { kind: 'saved', id: 'cap-s-1' });
  assert.ok(state.capture.drafts['saved:cap-s-1']);
  assert.deepEqual(state.capture.items, []);
});

test('清空失败：提示错误，列表不变', async () => {
  state.capture.items = [item('cap-1')];
  on('POST', '/api/capture/clear', { __status: 500, data: { error: '清空失败：内部错误' } });
  assert.equal(await S.clearCapture(), false);
  assert.equal(state.capture.items.length, 1);
  assert.match(state.capture.notice.text, /清空失败/);
  assert.equal(state.capture.notice.tone, 'error');
});

// ------------------------------- 选区 / 草稿 -------------------------------

test('选中原始条目：未关联保存时按抓包内容建草稿（source=raw），响应来源默认 captured', async () => {
  state.capture.items = [item('cap-1', { savedId: '' })];
  const ok = await S.selectCaptureItem('raw', 'cap-1');
  assert.equal(ok, true);
  const key = 'raw:cap-1';
  assert.equal(S.currentCaptureKey(), key);
  const entry = state.capture.drafts[key];
  assert.equal(entry.source, 'raw');
  assert.equal(entry.savedId, '');
  assert.deepEqual(entry.draft, toDraft(state.capture.items[0]).draft);
  assert.equal(S.isCaptureDirty(key), false);
  assert.equal(state.capture.respSource[key], 'captured');
  assert.equal(S.captureRespSourceOf(key), 'captured');
  assert.equal(S.captureLinkedSavedId(key), '');
});

test('选中原始条目：savedId 指向当前项目的保存记录 → 按记录载入草稿（source=saved-linked）', async () => {
  state.capture.savedProjectId = 'p1';
  const record = fullRecord('cap-s-1', { sourceItemId: 'cap-1' });
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-1' })];
  state.capture.savedDetails = { 'cap-s-1': record };
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];

  await S.selectCaptureItem('raw', 'cap-1');
  const entry = state.capture.drafts['raw:cap-1'];
  assert.equal(entry.source, 'saved-linked');
  assert.equal(entry.savedId, 'cap-s-1');
  assert.deepEqual(entry.draft, draftFromRecord(record).draft);
  assert.equal(entry.draft.url, 'https://a.test/saved?from=record');
  assert.equal(S.captureLinkedSavedId('raw:cap-1'), 'cap-s-1');
  assert.equal(S.isCaptureDirty('raw:cap-1'), false);
});

test('选中原始条目：savedId 指向的保存记录不在当前项目列表 → 当作未保存处理', async () => {
  state.capture.savedProjectId = 'p2';
  state.capture.saved = [summary('cap-s-other', { projectId: 'p2' })];
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];

  await S.selectCaptureItem('raw', 'cap-1');
  const entry = state.capture.drafts['raw:cap-1'];
  assert.equal(entry.source, 'raw');
  assert.equal(entry.savedId, '');
  assert.equal(S.captureLinkedSavedId('raw:cap-1'), '');
});

test('切换选区保留各自草稿编辑；再次点回原条目不清空编辑', async () => {
  state.capture.items = [item('cap-1', { startedAt: 100 }), item('cap-2', { startedAt: 200 })];
  await S.selectCaptureItem('raw', 'cap-1');
  state.capture.drafts['raw:cap-1'].draft.url = 'https://a.test/edited-1';

  await S.selectCaptureItem('raw', 'cap-2');
  state.capture.drafts['raw:cap-2'].draft.url = 'https://a.test/edited-2';

  await S.selectCaptureItem('raw', 'cap-1');
  assert.equal(state.capture.drafts['raw:cap-1'].draft.url, 'https://a.test/edited-1');
  assert.equal(state.capture.drafts['raw:cap-2'].draft.url, 'https://a.test/edited-2');
  assert.equal(S.isCaptureDirty('raw:cap-1'), true);
});

test('选中已保存记录：本地无详情时拉 GET /api/capture/saved/<id>，草稿来自 record.request', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1')];
  const record = fullRecord('cap-s-1', { name: '登录接口' });
  on('GET', '/api/capture/saved/cap-s-1', { record });

  const ok = await S.selectCaptureItem('saved', 'cap-s-1');
  assert.equal(ok, true);
  const get = calls.find((c) => c.method === 'GET');
  assert.equal(get.url, '/api/capture/saved/cap-s-1?projectId=p1');
  assert.equal(state.capture.savedDetails['cap-s-1'].name, '登录接口');
  const entry = state.capture.drafts['saved:cap-s-1'];
  assert.equal(entry.source, 'saved');
  assert.equal(entry.savedId, 'cap-s-1');
  assert.deepEqual(entry.draft, draftFromRecord(record).draft);
  assert.equal(S.captureLinkedSavedId('saved:cap-s-1'), 'cap-s-1');
  assert.equal(state.capture.respSource['saved:cap-s-1'], 'captured');
  assert.equal(S.isCaptureDirty('saved:cap-s-1'), false);

  // 再次选中用缓存，不再请求
  const count = calls.length;
  await S.selectCaptureItem('saved', 'cap-s-1');
  assert.equal(calls.length, count, '详情已缓存，不重复拉');
});

test('选中已保存记录：详情拉不到 → 提示错误并清空选区', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1')];
  on('GET', '/api/capture/saved/cap-s-1', { __status: 404, data: { error: '保存记录不存在' } });
  const ok = await S.selectCaptureItem('saved', 'cap-s-1');
  assert.equal(ok, false);
  assert.deepEqual(state.capture.selected, { kind: '', id: '' });
  assert.equal(state.capture.drafts['saved:cap-s-1'], undefined);
  assert.match(state.capture.notice.text, /保存记录不存在/);
});

test('选中不存在的原始条目 / 空参数：清空选区返回 false', async () => {
  state.capture.items = [item('cap-1')];
  state.capture.selected = { kind: 'raw', id: 'cap-1' };
  assert.equal(await S.selectCaptureItem('raw', 'nope'), false);
  assert.deepEqual(state.capture.selected, { kind: '', id: '' });
  state.capture.selected = { kind: 'raw', id: 'cap-1' };
  assert.equal(await S.selectCaptureItem('', ''), false);
  assert.deepEqual(state.capture.selected, { kind: '', id: '' });
});

// ------------------------------- 还原 -------------------------------

test('还原（原始条目未关联）：重置为抓包原始内容，清掉本地编辑', async () => {
  state.capture.items = [item('cap-1')];
  const key = await selectRaw('cap-1');
  const original = JSON.stringify(state.capture.drafts[key].draft);
  state.capture.drafts[key].draft.url = 'https://a.test/edited';
  state.capture.drafts[key].draft.headers.push({ enabled: true, key: 'x', value: 'y' });
  assert.equal(S.isCaptureDirty(key), true);

  const ok = await S.restoreCaptureDraft();
  assert.equal(ok, true);
  assert.equal(JSON.stringify(state.capture.drafts[key].draft), original);
  assert.equal(S.isCaptureDirty(key), false);
  assert.equal(state.capture.drafts[key].source, 'raw');
  assert.equal(state.capture.drafts[key].savedId, '');
});

test('还原（原始条目已关联保存）：草稿回到抓包原始内容，基线仍是保存记录', async () => {
  state.capture.savedProjectId = 'p1';
  const record = fullRecord('cap-s-1', { sourceItemId: 'cap-1' });
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-1' })];
  state.capture.savedDetails = { 'cap-s-1': record };
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];

  const key = await selectRaw('cap-1');
  state.capture.drafts[key].draft.url = 'https://a.test/edited';
  assert.equal(await S.restoreCaptureDraft(), true);

  const cur = state.capture.drafts[key];
  assert.deepEqual(cur.draft, toDraft(state.capture.items[0]).draft, '回到抓包原始内容');
  assert.equal(cur.savedId, 'cap-s-1', '保存关联还在');
  assert.equal(cur.source, 'saved-linked');
  assert.equal(cur.baseline, JSON.stringify(draftFromRecord(record).draft));
  assert.equal(S.isCaptureDirty(key), true, '抓包内容与已保存请求不同 → 视为有改动可保存修改');
  assert.equal(state.capture.saved.length, 1, '还原不会删保存记录');
});

test('还原（已保存选区，原始条目还在内存）：重置为抓包原始内容，不改保存记录', async () => {
  state.capture.savedProjectId = 'p1';
  const record = fullRecord('cap-s-1', { sourceItemId: 'cap-1' });
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-1' })];
  state.capture.savedDetails = { 'cap-s-1': record };
  state.capture.items = [item('cap-1')];

  await S.selectCaptureItem('saved', 'cap-s-1');
  const key = 'saved:cap-s-1';
  state.capture.drafts[key].draft.url = 'https://a.test/edited';

  assert.equal(await S.restoreCaptureDraft(), true);
  const cur = state.capture.drafts[key];
  assert.deepEqual(cur.draft, toDraft(state.capture.items[0]).draft);
  assert.equal(cur.source, 'raw');
  assert.equal(cur.savedId, 'cap-s-1');
  assert.equal(cur.baseline, JSON.stringify(draftFromRecord(record).draft));
  assert.equal(state.capture.savedDetails['cap-s-1'].request.url, 'https://a.test/saved?from=record', '保存记录不变');
});

test('还原（已保存选区，原始条目已不在内存）：重置为上次保存的请求', async () => {
  state.capture.savedProjectId = 'p1';
  const record = fullRecord('cap-s-1', { sourceItemId: 'cap-gone' });
  state.capture.saved = [summary('cap-s-1')];
  state.capture.savedDetails = { 'cap-s-1': record };
  state.capture.items = [];

  await S.selectCaptureItem('saved', 'cap-s-1');
  const key = 'saved:cap-s-1';
  state.capture.drafts[key].draft.url = 'https://a.test/edited';

  assert.equal(await S.restoreCaptureDraft(), true);
  const cur = state.capture.drafts[key];
  assert.deepEqual(cur.draft, draftFromRecord(record).draft);
  assert.equal(cur.source, 'saved');
  assert.equal(cur.savedId, 'cap-s-1');
  assert.equal(S.isCaptureDirty(key), false);
});

// ------------------------------- 重发 -------------------------------

const jsonItem = (id, over = {}) =>
  item(id, {
    method: 'POST',
    url: `https://a.test/login?x=1`,
    host: 'a.test',
    path: '/login',
    requestHeaders: [
      { key: 'host', value: 'a.test' },
      { key: 'accept', value: 'application/json' },
      { key: 'content-type', value: 'application/json' },
      { key: 'sec-fetch-mode', value: 'cors' },
      { key: 'x-trace', value: 't-1' },
    ],
    requestBody: { text: '{"user":"a"}', bytes: 12, truncated: false, binary: false, missing: false, missingReason: '' },
    ...over,
  });

const executeResponse = {
  status: 200,
  statusText: 'OK',
  headers: [{ key: 'content-type', value: 'application/json' }],
  body: '{"ok":true}',
  size: 11,
  time: 12,
  truncated: false,
  fromCache: false,
  bodyMissing: false,
  bodyMissingReason: '',
  request: { method: 'POST', url: 'https://a.test/login?x=1', headers: [], body: '{"user":"a"}' },
};

test('重发：POST /api/execute，过滤自动头、清空脚本断言，记录响应与历史', async () => {
  state.capture.items = [jsonItem('cap-1')];
  S.setCaptureVarsProvider(() => ({ token: 't-1' }));
  const key = await selectRaw('cap-1');

  on('POST', '/api/execute', {
    response: executeResponse,
    historyId: 'h-100',
    assertions: [],
    extracts: [],
  });

  const ok = await S.replayCapture();
  assert.equal(ok, true);
  const call = calls.find((c) => c.url === '/api/execute');
  assert.ok(call, '走了 /api/execute');
  const body = call.body;
  assert.equal(body.request.method, 'POST');
  assert.equal(body.request.url, 'https://a.test/login?x=1');
  assert.equal(body.request.body, '{"user":"a"}');
  const headerKeys = body.request.headers.map((h) => h.key);
  assert.deepEqual(headerKeys, ['accept', 'content-type', 'x-trace'], 'host / sec-* / content-length 等自动头不进重发');
  assert.ok(body.request.headers.every((h) => h.enabled !== false));
  assert.equal(body.request.script, '');
  assert.equal(body.request.afterScript, '');
  assert.deepEqual(body.request.assertions, []);
  assert.deepEqual(body.request.extracts, []);
  assert.deepEqual(body.request.pathParams, []);
  assert.ok(!('scripts' in body), '抓包请求不带脚本字段，由后端按请求内容解析');
  assert.equal(body.vars.token, 't-1');
  assert.deepEqual(body.settings, JSON.parse(JSON.stringify(state.settings)));
  assert.equal(body.meta.projectId, 'p1');
  assert.equal(body.meta.requestId, 'cap-1');
  assert.equal(body.meta.name, requestLabel(state.capture.drafts[key].draft));
  assert.deepEqual(body.meta.requestSnapshot, body.request, '快照是清理后的请求');

  const replay = state.capture.replay[key];
  assert.equal(replay.sending, false);
  assert.equal(replay.stopped, false);
  assert.equal(replay.error, '');
  assert.deepEqual(replay.response, executeResponse);
  assert.equal(state.capture.respSource[key], 'replay', '发完自动切到重发响应');
  assert.equal(state.capture.sending, false);
  assert.ok(replay.at > 0);
  assert.equal(state.capture.drafts[key].draft.url, 'https://a.test/login?x=1', '草稿不被重发改动');

  // 历史镜像
  assert.equal(state.history.length, 1);
  const h = state.history[0];
  assert.equal(h.id, 'h-100');
  assert.equal(h.projectId, 'p1');
  assert.equal(h.requestId, 'cap-1');
  assert.equal(h.method, 'POST');
  assert.equal(h.url, 'https://a.test/login?x=1');
  assert.equal(h.status, 200);
  assert.equal(h.time, 12);
  assert.deepEqual(h.detail, executeResponse);
  assert.deepEqual(h.request, body.request, '历史里存清理后的请求，不含自动头');
});

test('重发（已保存记录选区）：requestId 用保存记录 id，name 用记录名', async () => {
  state.capture.savedProjectId = 'p1';
  const record = fullRecord('cap-s-1', { name: '登录接口' });
  state.capture.saved = [summary('cap-s-1', { name: '登录接口' })];
  state.capture.savedDetails = { 'cap-s-1': record };
  await S.selectCaptureItem('saved', 'cap-s-1');

  on('POST', '/api/execute', { response: executeResponse, historyId: 'h-101' });
  assert.equal(await S.replayCapture(), true);
  const body = calls.find((c) => c.url === '/api/execute').body;
  assert.equal(body.meta.requestId, 'cap-s-1');
  assert.equal(body.meta.name, '登录接口');
  assert.equal(body.request.url, 'https://a.test/saved?from=record');
});

test('重发：认领后端返回的 historySeq，本窗口拉增量不把这条历史当远端回声重拉', async () => {
  state.capture.items = [jsonItem('cap-1')];
  await selectRaw('cap-1');
  on('POST', '/api/execute', {
    response: executeResponse,
    historyId: 'h-201',
    historySeq: 7001,
    assertions: [],
    extracts: [],
    historyEntry: {
      id: 'h-201', projectId: 'p1', at: 1700000000000, url: 'https://a.test/login?x=1',
      method: 'POST', status: 200, request: {}, detail: executeResponse,
      assertions: [], extracts: [],
    },
  });

  const prevFetch = globalThis.fetch;
  const prevSync = { ...state.sync };
  const wasReady = syncState.ready;
  let summaryFetches = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('/api/changes')) {
      return jsonReply({
        changes: [{ seq: 7001, entity: 'history', entityId: 'h-201', projectId: 'p1', op: 'upsert' }],
        latestSeq: 7001,
        hasMore: false,
      });
    }
    if (u.startsWith('/api/history?')) {
      summaryFetches += 1;
      return jsonReply({ entries: [] });
    }
    return prevFetch(url, init);
  };
  try {
    // 发送阶段不跑自动保存防抖，随后把同步层置 ready 检验增量拉取
    syncState.ready = false;
    assert.equal(await S.replayCapture(), true);
    assert.equal(state.history[0]?.id, 'h-201');

    state.sync = { ...(state.sync || {}), seq: 7000 };
    syncState.ready = true;
    syncState.stale = false;
    await P.pullChanges();
    await new Promise((r) => setTimeout(r, 80)); // 连 60ms 防抖拉取也一起等过去
    assert.equal(summaryFetches, 0, '抓包重发自己的 historySeq 已认领，不该重拉历史列表');
    assert.equal(state.sync.seq, 7001, '游标正常跨过自己这条变更');
  } finally {
    globalThis.fetch = prevFetch;
    state.sync = prevSync;
    syncState.ready = wasReady;
  }
});

test('重发失败（HTTP 错误）：记录错误文案，不写历史，响应区仍切到重发', async () => {
  state.capture.items = [jsonItem('cap-1')];
  const key = await selectRaw('cap-1');
  on('POST', '/api/execute', { __status: 502, data: { error: '无法连接目标主机：getaddrinfo ENOTFOUND' } });

  const ok = await S.replayCapture();
  assert.equal(ok, false);
  const replay = state.capture.replay[key];
  assert.equal(replay.sending, false);
  assert.equal(replay.response, null);
  assert.equal(replay.stopped, false);
  assert.match(replay.error, /ENOTFOUND/);
  assert.equal(state.capture.respSource[key], 'replay');
  assert.equal(state.capture.sending, false);
  assert.equal(state.history.length, 0);
  assert.equal(state.capture.saved.length, 0, '重发不产生保存记录');
});

test('重发中：sending 标志为 true，再次点发送被挡住不重复请求', async () => {
  state.capture.items = [jsonItem('cap-1')];
  const key = await selectRaw('cap-1');

  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  let executes = 0;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === '/api/execute') {
      executes += 1;
      await gate;
      return jsonReply({ response: executeResponse, historyId: 'h-1' });
    }
    return baseFetch(url, init);
  };
  try {
    const p1 = S.replayCapture();
    assert.equal(state.capture.replay[key].sending, true);
    assert.equal(state.capture.sending, true);
    assert.equal(await S.replayCapture(), false, '发送中再点不重复发');
    assert.equal(executes, 1);
    release();
    assert.equal(await p1, true);
    assert.equal(state.capture.sending, false);
    assert.equal(state.capture.replay[key].sending, false);
  } finally {
    globalThis.fetch = baseFetch;
  }
});

test('停止重发：abort 后 replay.stopped=true，没有错误文案，不写历史', async () => {
  state.capture.items = [jsonItem('cap-1')];
  const key = await selectRaw('cap-1');

  const baseFetch = globalThis.fetch;
  let seenSignal = null;
  globalThis.fetch = (url, init = {}) => {
    if (String(url) === '/api/execute') {
      seenSignal = init.signal;
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('The operation was aborted.');
          e.name = 'AbortError';
          reject(e);
        });
      });
    }
    return baseFetch(url, init);
  };
  try {
    const p = S.replayCapture();
    assert.ok(seenSignal, '传了 AbortSignal');
    assert.equal(state.capture.replay[key].sending, true);
    S.stopCaptureReplay();
    assert.equal(await p, false);
    const replay = state.capture.replay[key];
    assert.equal(replay.sending, false);
    assert.equal(replay.stopped, true);
    assert.equal(replay.response, null);
    assert.equal(replay.error, '');
    assert.equal(state.capture.sending, false);
    assert.equal(state.history.length, 0);
    assert.equal(state.capture.notice.text, '', '用户主动停止不弹错误');
  } finally {
    globalThis.fetch = baseFetch;
  }
});

test('重发失败（后端不可达）：replay.error 给出连不上后端的提示', async () => {
  state.capture.items = [jsonItem('cap-1')];
  const key = await selectRaw('cap-1');
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === '/api/execute') throw new TypeError('Failed to fetch');
    return baseFetch(url, init);
  };
  try {
    assert.equal(await S.replayCapture(), false);
    assert.match(state.capture.replay[key].error, /连不上本地后端/);
  } finally {
    globalThis.fetch = baseFetch;
  }
});

// ------------------------------- 切项目 / 删项目 -------------------------------

test('切项目：保存列表重拉，旧项目已保存选区与草稿清掉，原始条目保留', async () => {
  state.capture.savedProjectId = 'p1';
  const oldRecord = fullRecord('cap-s-1', { sourceItemId: 'cap-1' });
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-1' })];
  state.capture.savedDetails = { 'cap-s-1': oldRecord };
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];
  state.capture.drafts = {
    'saved:cap-s-1': { draft: draftFromRecord(oldRecord).draft, meta: {}, baseline: '{}', savedId: 'cap-s-1', source: 'saved' },
    'raw:cap-1': { draft: draftFromRecord(oldRecord).draft, meta: {}, baseline: '{}', savedId: 'cap-s-1', source: 'saved-linked' },
  };
  state.capture.respSource = { 'saved:cap-s-1': 'replay', 'raw:cap-1': 'replay' };
  state.capture.selected = { kind: 'saved', id: 'cap-s-1' };

  state.activeProjectId = 'p2';
  on('GET', '/api/capture/saved', { records: [summary('cap-s-9', { projectId: 'p2', name: '新项目的记录' })] });

  await S.captureProjectChanged();

  assert.equal(calls[0].url, '/api/capture/saved?projectId=p2');
  assert.equal(state.capture.savedProjectId, 'p2');
  assert.deepEqual(state.capture.saved.map((r) => r.id), ['cap-s-9']);
  assert.deepEqual(state.capture.savedDetails, {}, '旧项目详情缓存清掉');
  assert.equal(state.capture.drafts['saved:cap-s-1'], undefined, '已保存草稿清掉');
  assert.equal(state.capture.respSource['saved:cap-s-1'], undefined);
  assert.deepEqual(state.capture.selected, { kind: '', id: '' }, '已保存选区清空');

  // 原始条目还在，但原来按旧项目保存记录载入的草稿退回抓包原始内容
  assert.equal(state.capture.items.length, 1);
  const raw = state.capture.drafts['raw:cap-1'];
  assert.ok(raw, '原始条目草稿还在');
  assert.equal(raw.source, 'raw');
  assert.equal(raw.savedId, '');
  assert.deepEqual(raw.draft, toDraft(state.capture.items[0]).draft, '退回抓包原始内容');
  assert.equal(S.isCaptureDirty('raw:cap-1'), false);
});

test('切项目：未关联保存的原始条目草稿保留本地编辑', async () => {
  state.capture.savedProjectId = 'p1';
  state.capture.items = [item('cap-1')];
  await selectRaw('cap-1');
  state.capture.drafts['raw:cap-1'].draft.url = 'https://a.test/my-edit';

  state.activeProjectId = 'p2';
  on('GET', '/api/capture/saved', { records: [] });
  await S.captureProjectChanged();

  assert.equal(state.capture.drafts['raw:cap-1'].draft.url, 'https://a.test/my-edit');
  assert.equal(state.capture.drafts['raw:cap-1'].source, 'raw');
  assert.equal(state.capture.items.length, 1);
});

test('切项目：新项目里恰好有同 id 保存记录时保留关联并从记录载入', async () => {
  state.capture.savedProjectId = 'p1';
  const rec = fullRecord('cap-s-1', { projectId: 'p1', sourceItemId: 'cap-1' });
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];
  state.capture.drafts = {
    'raw:cap-1': { draft: draftFromRecord(rec).draft, meta: {}, baseline: JSON.stringify(draftFromRecord(rec).draft), savedId: 'cap-s-1', source: 'saved-linked' },
  };
  state.activeProjectId = 'p2';
  // 后端按项目隔离，记录 projectId 改成 p2 模拟「两个项目里恰好同 id」的情况
  on('GET', '/api/capture/saved', { records: [summary('cap-s-1', { projectId: 'p2' })] });
  await S.captureProjectChanged();

  const raw = state.capture.drafts['raw:cap-1'];
  assert.equal(raw.savedId, 'cap-s-1');
  assert.equal(raw.source, 'saved-linked');
  assert.deepEqual(raw.draft, draftFromRecord(rec).draft);
});

test('删除当前项目：本地保存列表、详情、已保存草稿与原始条目保存标记一起清掉，选区清空', () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1', { sourceItemId: 'cap-1' })];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1', { sourceItemId: 'cap-1' }) };
  state.capture.items = [item('cap-1', { savedId: 'cap-s-1' })];
  state.capture.drafts = {
    'raw:cap-1': { draft: { id: 'd1' }, meta: {}, baseline: '{}', savedId: 'cap-s-1', source: 'saved-linked' },
    'saved:cap-s-1': { draft: { id: 'd2' }, meta: {}, baseline: '{}', savedId: 'cap-s-1', source: 'saved' },
  };
  state.capture.selected = { kind: 'raw', id: 'cap-1' };

  S.handleCaptureProjectRemoved('p1');

  assert.deepEqual(state.capture.saved, []);
  assert.deepEqual(state.capture.savedDetails, {});
  assert.equal(state.capture.savedProjectId, '');
  assert.equal(state.capture.drafts['saved:cap-s-1'], undefined);
  assert.equal(state.capture.items[0].savedId, '');
  const raw = state.capture.drafts['raw:cap-1'];
  assert.equal(raw.savedId, '', '草稿保存关联一起清掉');
  assert.equal(raw.source, 'raw');
  assert.deepEqual(state.capture.selected, { kind: '', id: '' }, '当前项目的原始选区清空');
});

test('删除别的项目：当前抓包状态不受影响', () => {
  state.capture.savedProjectId = 'p1';
  state.capture.saved = [summary('cap-s-1')];
  state.capture.savedDetails = { 'cap-s-1': fullRecord('cap-s-1') };
  state.capture.selected = { kind: 'saved', id: 'cap-s-1' };
  S.handleCaptureProjectRemoved('p2');
  assert.equal(state.capture.saved.length, 1);
  assert.ok(state.capture.savedDetails['cap-s-1']);
  assert.deepEqual(state.capture.selected, { kind: 'saved', id: 'cap-s-1' });
});
