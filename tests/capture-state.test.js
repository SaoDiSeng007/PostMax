// ---------------------------------------------------------------------------
// 抓包状态合并（frontend/js/store/capture.js 的纯状态部分）：
// 增量 upsert / removed / reset / 选区与草稿清理 / 筛选与响应来源
// 跑：npm test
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
const { state } = await import('../frontend/js/store/base.js');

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

const draftEntry = (id, over = {}) => {
  const draft = { id: `d-${id}`, method: 'GET', url: `https://a.test/${id}` };
  return {
    draft,
    meta: {},
    baseline: JSON.stringify(draft),
    savedId: '',
    source: 'raw',
    ...over,
  };
};

beforeEach(() => {
  S._resetCaptureForTests();
  state.activeProjectId = 'p1';
});

test('增量：items 按 id upsert 并更新字段，未列出的旧条目保留，按 startedAt 倒序', () => {
  state.capture.items = [
    item('cap-1', { startedAt: 100, status: 200 }),
    item('cap-2', { startedAt: 300, status: 200 }),
  ];
  S.applyCaptureEvents({
    seq: 9,
    reset: false,
    items: [
      item('cap-2', { startedAt: 300, state: 'pending', status: null }),
      item('cap-1', { startedAt: 100, state: 'pending', status: null }),
      item('cap-3', { startedAt: 500, status: 201 }),
    ],
    removed: [],
    running: true,
    browserAlive: true,
    startedAt: 50,
    lastError: '',
  });

  assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-3', 'cap-2', 'cap-1'], '不重复，按时间倒序');
  const c1 = state.capture.items.find((i) => i.id === 'cap-1');
  assert.equal(c1.state, 'pending');
  assert.equal(c1.status, null, '同 id 整条被新对象替换');
  assert.equal(state.capture.seq, 9);
  assert.equal(state.capture.running, true);
  assert.equal(state.capture.browserAlive, true);
  assert.equal(state.capture.startedAt, 50);
  assert.equal(state.capture.lastError, '');
});

test('增量：同一批 items 内出现重复 id 只保留一条', () => {
  state.capture.items = [item('cap-1', { startedAt: 100, status: 200 })];
  S.applyCaptureEvents({
    seq: 2,
    reset: false,
    items: [
      item('cap-1', { startedAt: 100, status: 200 }),
      item('cap-1', { startedAt: 100, status: 500 }),
    ],
    removed: [],
  });
  assert.equal(state.capture.items.length, 1);
  assert.equal(state.capture.items[0].status, 500);
});

test('增量：removed 删除条目并清掉它的草稿 / 响应来源 / 重发结果；未选中的不清选区', () => {
  state.capture.items = [item('cap-1', { startedAt: 100 }), item('cap-2', { startedAt: 200 })];
  state.capture.drafts = {
    'raw:cap-1': draftEntry('cap-1'),
    'raw:cap-2': draftEntry('cap-2'),
  };
  state.capture.respSource = { 'raw:cap-1': 'replay', 'raw:cap-2': 'replay' };
  state.capture.replay = { 'raw:cap-1': { sending: false, response: { status: 200 } } };
  state.capture.selected = { kind: 'raw', id: 'cap-2' };

  S.applyCaptureEvents({ seq: 3, reset: false, items: [], removed: ['cap-1', 'not-exist'] });

  assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-2']);
  assert.equal(state.capture.drafts['raw:cap-1'], undefined);
  assert.equal(state.capture.respSource['raw:cap-1'], undefined);
  assert.equal(state.capture.replay['raw:cap-1'], undefined);
  assert.ok(state.capture.drafts['raw:cap-2'], '其它条目草稿不动');
  assert.equal(state.capture.respSource['raw:cap-2'], 'replay');
  assert.deepEqual(state.capture.selected, { kind: 'raw', id: 'cap-2' }, '选中的还在，不清空');
  assert.equal(state.capture.notice.text, '', '没有选区被清时不出提示');
});

test('增量：选中的原始条目被移除 → 清空选区并提示', () => {
  state.capture.items = [item('cap-1')];
  state.capture.drafts = { 'raw:cap-1': draftEntry('cap-1') };
  state.capture.selected = { kind: 'raw', id: 'cap-1' };

  S.applyCaptureEvents({ seq: 4, reset: false, items: [], removed: ['cap-1'] });

  assert.deepEqual(state.capture.selected, { kind: '', id: '' });
  assert.equal(state.capture.drafts['raw:cap-1'], undefined);
  assert.match(state.toast.text, /移出列表/);
});

test('增量：选中的是已保存记录时，移除同 id 的原始条目不清空选区', () => {
  state.capture.items = [item('cap-1')];
  state.capture.drafts = { 'saved:cap-s-1': draftEntry('s1', { savedId: 'cap-s-1', source: 'saved' }) };
  state.capture.selected = { kind: 'saved', id: 'cap-s-1' };

  S.applyCaptureEvents({ seq: 5, reset: false, items: [], removed: ['cap-1'] });

  assert.deepEqual(state.capture.selected, { kind: 'saved', id: 'cap-s-1' });
  assert.ok(state.capture.drafts['saved:cap-s-1']);
  assert.equal(state.capture.notice.text, '');
});

test('增量：removed / items 不是数组时当空处理，条目不受影响', () => {
  state.capture.items = [item('cap-1')];
  S.applyCaptureEvents({ seq: 6, reset: false, items: null, removed: 'cap-1' });
  assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-1']);
  assert.equal(state.capture.seq, 6);
});

test('reset: true → 整体替换列表，忽略 removed，不在新列表里的草稿 / 选区清掉', () => {
  state.capture.items = [item('cap-1'), item('cap-2')];
  state.capture.drafts = {
    'raw:cap-1': draftEntry('cap-1'),
    'raw:cap-2': draftEntry('cap-2'),
  };
  state.capture.respSource = { 'raw:cap-1': 'replay', 'raw:cap-2': 'captured' };
  state.capture.replay = { 'raw:cap-1': { sending: false, response: null } };
  state.capture.selected = { kind: 'raw', id: 'cap-1' };

  S.applyCaptureEvents({
    seq: 12,
    reset: true,
    items: [item('cap-2', { status: 404 }), item('cap-3', { startedAt: 2000 })],
    removed: ['cap-2'],
    running: true,
    browserAlive: true,
    startedAt: 1,
    lastError: 'x',
  });

  assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-3', 'cap-2'], 'removed 被忽略，按返回列表为准');
  assert.equal(state.capture.items[1].status, 404, '列表条目内容被新数据替换');
  assert.equal(state.capture.drafts['raw:cap-1'], undefined, '不在新列表的草稿清掉');
  assert.equal(state.capture.respSource['raw:cap-1'], undefined);
  assert.equal(state.capture.replay['raw:cap-1'], undefined);
  assert.deepEqual(state.capture.selected, { kind: '', id: '' });
  assert.match(state.toast.text, /移出列表/);
  assert.equal(state.capture.seq, 12);
  assert.equal(state.capture.lastError, 'x');
});

test('reset: true 时旧条目仍在新列表里：草稿保留，不清选区、不提示', () => {
  state.capture.items = [item('cap-1', { startedAt: 100 })];
  state.capture.drafts = { 'raw:cap-1': draftEntry('cap-1', { savedId: '', source: 'raw' }) };
  state.capture.selected = { kind: 'raw', id: 'cap-1' };

  S.applyCaptureEvents({
    seq: 13,
    reset: true,
    items: [item('cap-1', { startedAt: 100, status: 204 })],
    removed: [],
  });

  assert.ok(state.capture.drafts['raw:cap-1'], '草稿保留');
  assert.equal(state.capture.drafts['raw:cap-1'].draft.id, 'd-cap-1', '保留的是用户编辑过的草稿');
  assert.deepEqual(state.capture.selected, { kind: 'raw', id: 'cap-1' });
  assert.equal(state.capture.notice.text, '');
  assert.equal(state.capture.items[0].status, 204, '列表内容仍被替换');
});

test('事件里缺 running / browserAlive 等字段时保留本地值；data 非法时什么都不改', () => {
  state.capture.running = true;
  state.capture.browserAlive = true;
  state.capture.startedAt = 77;
  state.capture.lastError = 'old';
  state.capture.seq = 5;
  state.capture.items = [item('cap-1')];

  S.applyCaptureEvents({ seq: 6, reset: false, items: [], removed: [] });
  assert.equal(state.capture.running, true);
  assert.equal(state.capture.browserAlive, true);
  assert.equal(state.capture.startedAt, 77);
  assert.equal(state.capture.lastError, 'old');
  assert.equal(state.capture.seq, 6);

  S.applyCaptureEvents(null);
  S.applyCaptureEvents('oops');
  assert.equal(state.capture.seq, 6);
  assert.equal(state.capture.items.length, 1);
});

test('运行中状态可被事件切到 running: false（浏览器被用户关掉）', () => {
  state.capture.running = true;
  state.capture.browserAlive = true;
  S.applyCaptureEvents({
    seq: 7,
    reset: false,
    items: [],
    removed: [],
    running: false,
    browserAlive: false,
    lastError: '抓包浏览器已关闭',
  });
  assert.equal(state.capture.running, false);
  assert.equal(state.capture.browserAlive, false);
  assert.equal(state.capture.lastError, '抓包浏览器已关闭');
});

test('多个原始条目草稿：只清被移除条目的草稿 / respSource / replay', () => {
  state.capture.items = [item('cap-1', { startedAt: 100 }), item('cap-2', { startedAt: 200 })];
  state.capture.drafts = {
    'raw:cap-1': draftEntry('cap-1'),
    'raw:cap-2': draftEntry('cap-2'),
    'saved:cap-s-9': draftEntry('s9', { savedId: 'cap-s-9', source: 'saved' }),
  };
  S.applyCaptureEvents({ seq: 8, reset: false, items: [], removed: ['cap-1', 'cap-2'] });
  assert.deepEqual(Object.keys(state.capture.drafts), ['saved:cap-s-9'], '已保存草稿不受原始条目移除影响');
});

test('筛选与搜索：只接受合法筛选值，keyword 一律转字符串', () => {
  S.setCaptureFilter('saved');
  assert.equal(state.capture.filter, 'saved');
  S.setCaptureFilter('bogus');
  assert.equal(state.capture.filter, 'saved', '非法值忽略');
  S.setCaptureFilter('fetchxhr');
  assert.equal(state.capture.filter, 'fetchxhr');
  S.setCaptureFilter('all');
  assert.equal(state.capture.filter, 'all');

  S.setCaptureKeyword('登录');
  assert.equal(state.capture.keyword, '登录');
  S.setCaptureKeyword(null);
  assert.equal(state.capture.keyword, '');
  S.setCaptureKeyword(123);
  assert.equal(state.capture.keyword, '123');
});

test('响应来源：默认抓包原始响应，可切到重发响应，非法值忽略；无选区时设置无效', () => {
  assert.equal(S.captureRespSourceOf('raw:cap-1'), 'captured');
  assert.equal(S.captureRespSourceOf(''), 'captured');

  state.capture.selected = { kind: 'raw', id: 'cap-1' };
  S.setCaptureRespSource('replay');
  assert.equal(state.capture.respSource['raw:cap-1'], 'replay');
  assert.equal(S.captureRespSourceOf('raw:cap-1'), 'replay');
  S.setCaptureRespSource('bogus');
  assert.equal(S.captureRespSourceOf('raw:cap-1'), 'replay');
  S.setCaptureRespSource('captured');
  assert.equal(S.captureRespSourceOf('raw:cap-1'), 'captured');

  state.capture.selected = { kind: '', id: '' };
  S.setCaptureRespSource('replay');
  assert.deepEqual(state.capture.respSource, { 'raw:cap-1': 'captured' });
});

test('选区工具：currentCaptureKey 跟随 selected；未选中返回空串', () => {
  assert.equal(S.currentCaptureKey(), '');
  state.capture.selected = { kind: 'saved', id: 'cap-s-1' };
  assert.equal(S.currentCaptureKey(), 'saved:cap-s-1');
  state.capture.selected = { kind: 'raw', id: 'cap-7' };
  assert.equal(S.currentCaptureKey(), 'raw:cap-7');
});

test('提示：clearCaptureNotice 立刻清空', () => {
  state.capture.notice = { text: 'hello', tone: 'info', at: 1 };
  S.clearCaptureNotice();
  assert.deepEqual(state.capture.notice, { text: '', tone: '', at: 0 });
});

test('未选中时（无草稿）保存 / 取消 / 还原 / 重发都直接返回 false，不发请求', async () => {
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched += 1;
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  assert.equal(await S.saveCapture(), false);
  assert.equal(await S.cancelCaptureSave(), false);
  assert.equal(await S.restoreCaptureDraft(), false);
  assert.equal(await S.replayCapture(), false);
  assert.equal(fetched, 0);
});
