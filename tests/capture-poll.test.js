// ---------------------------------------------------------------------------
// 抓包轮询（frontend/js/store/capture.js）：进入顺序 / setTimeout 链 / 可见性 /
// 连续失败 / 开始停止 / 复用浏览器
//
// 用假 fetch + 手动定时器桩，不依赖真实后端。跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);

await import('vue');

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const settle = () => new Promise((r) => realSetTimeout(r, 0));

const docListeners = {};
globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = {
  documentElement: { dataset: {} },
  visibilityState: 'visible',
  addEventListener(type, fn) {
    (docListeners[type] = docListeners[type] || []).push(fn);
  },
  removeEventListener(type, fn) {
    docListeners[type] = (docListeners[type] || []).filter((f) => f !== fn);
  },
};

const S = await import('../frontend/js/store/capture.js');
const { state } = await import('../frontend/js/store/base.js');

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
  const out = await (typeof handler === 'function'
    ? handler({ method, url: u, body, init, query: new URL(u, 'http://x').searchParams })
    : handler);
  if (out && out.__raw) return out.__raw;
  if (out && Object.prototype.hasOwnProperty.call(out, '__status')) {
    return jsonReply(out.data, out.__status);
  }
  return jsonReply(out);
};

after(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
});

/** 手动定时器：记录每次 setTimeout(fn, ms)，可逐颗触发 / 查看是否被清掉 */
function manualTimers() {
  const timers = [];
  globalThis.setTimeout = (fn, ms) => {
    timers.push({ fn, ms, cleared: false });
    return timers.length;
  };
  globalThis.clearTimeout = (id) => {
    if (timers[id - 1]) timers[id - 1].cleared = true;
  };
  return {
    timers,
    pollTimers: () => timers.filter((t) => t.ms === S.POLL_MS),
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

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
  url: 'https://a.test/x',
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
    url: 'https://a.test/saved',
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

beforeEach(() => {
  S._resetCaptureForTests();
  calls.length = 0;
  handlers = {};
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  document.visibilityState = 'visible';
  state.activeProjectId = 'p1';
  state.settings.captureBrowserPath = '';
  S.setCaptureVarsProvider(() => ({}));
});

// ------------------------------- 进入页面 -------------------------------

test('进入抓包页：status → events 全量 → saved 顺序，running 时启动 500ms 轮询', async () => {
  const manual = manualTimers();
  try {
    on('GET', '/api/capture/status', {
      running: true, browserAlive: true, startedAt: 111, lastError: '', seq: 7, total: 1,
    });
    on('GET', '/api/capture/events', {
      seq: 7, reset: true, items: [item('cap-1')], removed: [],
      running: true, browserAlive: true, startedAt: 111, lastError: '',
    });
    on('GET', '/api/capture/saved', { records: [summary('s1')] });

    await S.captureEnter();

    assert.deepEqual(
      calls.map((c) => c.url),
      [
        '/api/capture/status?projectId=p1',
        '/api/capture/events',
        '/api/capture/saved?projectId=p1',
      ],
      '顺序固定：先状态，再全量事件，最后当前项目的保存记录'
    );
    assert.equal(state.capture.running, true);
    assert.equal(state.capture.browserAlive, true);
    assert.equal(state.capture.startedAt, 111);
    assert.equal(state.capture.seq, 7);
    assert.equal(state.capture.loaded, true);
    assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-1']);
    assert.deepEqual(state.capture.saved.map((r) => r.id), ['s1']);
    assert.equal(state.capture.savedProjectId, 'p1');
    assert.equal(S.capturePollingActive(), true);
    assert.equal(manual.pollTimers().length, 1);
    assert.equal(manual.pollTimers()[0].ms, 500);
    assert.ok(state.capture.editorHeight >= 200, '抓包页编辑区高度初始化');
  } finally {
    manual.restore();
  }
});

test('未在抓包时进入：不启动轮询', async () => {
  const manual = manualTimers();
  try {
    on('GET', '/api/capture/status', { running: false, browserAlive: true, startedAt: 0, lastError: '' });
    on('GET', '/api/capture/events', {
      seq: 3, reset: true, items: [], removed: [],
      running: false, browserAlive: true, startedAt: 0, lastError: '',
    });
    on('GET', '/api/capture/saved', { records: [] });

    await S.captureEnter();
    assert.equal(state.capture.running, false);
    assert.equal(state.capture.browserAlive, true);
    assert.equal(S.capturePollingActive(), false);
    assert.equal(manual.pollTimers().length, 0);
  } finally {
    manual.restore();
  }
});

test('增量进入（从别的页面回来）：带 sinceSeq；首次进入即使传 incremental 也全量', async () => {
  on('GET', '/api/capture/status', { running: false, browserAlive: false, startedAt: 0, lastError: '' });
  on('GET', '/api/capture/events', {
    seq: 5, reset: false, items: [item('cap-2')], removed: [],
    running: false, browserAlive: false, startedAt: 0, lastError: '',
  });
  on('GET', '/api/capture/saved', { records: [] });

  // 首次进入：incremental 被忽略，仍全量
  await S.captureEnter({ incremental: true });
  assert.equal(calls.find((c) => c.url.startsWith('/api/capture/events')).url, '/api/capture/events');
  assert.equal(state.capture.seq, 5);
  assert.equal(state.capture.loaded, true);

  calls.length = 0;
  await S.captureEnter({ incremental: true });
  assert.equal(
    calls.find((c) => c.url.startsWith('/api/capture/events')).url,
    '/api/capture/events?sinceSeq=5'
  );
});

// ------------------------------- 轮询链 -------------------------------

test('500ms setTimeout 链：没变更也按周期继续轮询', async () => {
  const manual = manualTimers();
  try {
    on('GET', '/api/capture/status', { running: true, browserAlive: true, startedAt: 1, lastError: '' });
    let eventCalls = 0;
    on('GET', '/api/capture/events', ({ url }) => {
      eventCalls += 1;
      if (!url.includes('sinceSeq')) {
        return {
          seq: 5, reset: true, items: [item('cap-1')], removed: [],
          running: true, browserAlive: true, startedAt: 1, lastError: '',
        };
      }
      return {
        seq: 5, reset: false, items: [], removed: [],
        running: true, browserAlive: true, startedAt: 1, lastError: '',
      };
    });
    on('GET', '/api/capture/saved', { records: [] });

    await S.captureEnter();
    const first = manual.pollTimers()[0];
    assert.ok(first);

    first.fn();
    await settle();

    assert.equal(eventCalls, 2);
    const pollCall = calls.filter((c) => c.url.startsWith('/api/capture/events')).pop();
    assert.equal(pollCall.url, '/api/capture/events?sinceSeq=5');
    assert.equal(manual.pollTimers().length, 2, '一次轮询完必须再挂一颗 500ms 定时器');
    assert.equal(manual.pollTimers()[1].cleared, false);

    // 再走一轮：依然续上
    manual.pollTimers()[1].fn();
    await settle();
    assert.equal(manual.pollTimers().length, 3);
  } finally {
    manual.restore();
  }
});

test('轮询增量：upsert 更新、removed 移除并清理选区 / 草稿、seq 前进', async () => {
  const manual = manualTimers();
  try {
    on('GET', '/api/capture/status', { running: true, browserAlive: true, startedAt: 1, lastError: '' });
    let round = 0;
    on('GET', '/api/capture/events', () => {
      round += 1;
      if (round === 1) {
        return {
          seq: 5, reset: true, items: [item('cap-1', { startedAt: 100 }), item('cap-2', { startedAt: 200 })],
          removed: [], running: true, browserAlive: true, startedAt: 1, lastError: '',
        };
      }
      return {
        seq: 8, reset: false,
        items: [item('cap-2', { startedAt: 200, state: 'pending', status: null }), item('cap-3', { startedAt: 300 })],
        removed: ['cap-1'],
        running: true, browserAlive: true, startedAt: 1, lastError: '',
      };
    });
    on('GET', '/api/capture/saved', { records: [] });

    await S.captureEnter();
    await S.selectCaptureItem('raw', 'cap-1');
    assert.equal(S.currentCaptureKey(), 'raw:cap-1');
    assert.ok(state.capture.drafts['raw:cap-1']);

    await S.capturePollNow();

    assert.equal(state.capture.seq, 8);
    assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-3', 'cap-2'], '新条目按时间倒序插到前面');
    assert.equal(state.capture.items.find((i) => i.id === 'cap-2').state, 'pending', '同 id 被更新');
    assert.equal(state.capture.selected.id, '', '选中的条目被移除后清空选区');
    assert.equal(state.capture.drafts['raw:cap-1'], undefined, '被移除条目的草稿一起清掉');
    assert.match(state.toast.text, /移出列表/);
  } finally {
    manual.restore();
  }
});

test('reset: true → 整体替换列表，不在列表里的草稿 / 选区清掉，removed 忽略', async () => {
  const manual = manualTimers();
  try {
    state.capture.running = true;
    state.capture.loaded = true;
    state.capture.seq = 2;
    state.capture.items = [item('cap-1'), item('cap-2')];
    state.capture.drafts = {
      'raw:cap-1': { draft: { id: 'd1' }, meta: {}, baseline: '{"id":"d1"}', savedId: '', source: 'raw' },
      'raw:cap-2': { draft: { id: 'd2' }, meta: {}, baseline: '{"id":"d2"}', savedId: '', source: 'raw' },
    };
    state.capture.selected = { kind: 'raw', id: 'cap-2' };
    on('GET', '/api/capture/events', {
      seq: 20, reset: true, items: [item('cap-1', { status: 404 })], removed: ['cap-2'],
      running: true, browserAlive: true, startedAt: 1, lastError: '',
    });

    await S.capturePollNow();

    assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-1']);
    assert.equal(state.capture.items[0].status, 404);
    assert.ok(state.capture.drafts['raw:cap-1'], '还在列表里的条目草稿保留');
    assert.equal(state.capture.drafts['raw:cap-2'], undefined, '不在新列表里的草稿清掉');
    assert.equal(state.capture.selected.id, '');
    assert.equal(state.capture.seq, 20);
  } finally {
    manual.restore();
  }
});

test('页面隐藏暂停轮询、重新可见立即拉增量；离开抓包页停轮询，回来增量续上', async () => {
  const manual = manualTimers();
  try {
    on('GET', '/api/capture/status', { running: true, browserAlive: true, startedAt: 1, lastError: '' });
    on('GET', '/api/capture/events', ({ url }) => ({
      seq: url.includes('sinceSeq') ? 6 : 5,
      reset: !url.includes('sinceSeq'),
      items: url.includes('sinceSeq') ? [item('cap-2', { startedAt: 2000 })] : [item('cap-1')],
      removed: [],
      running: true, browserAlive: true, startedAt: 1, lastError: '',
    }));
    on('GET', '/api/capture/saved', { records: [] });

    await S.captureEnter();
    assert.equal(docListeners.visibilitychange.length, 1, '进入页面时挂了 visibilitychange');
    const firstTimer = manual.pollTimers()[0];

    document.visibilityState = 'hidden';
    docListeners.visibilitychange.forEach((fn) => fn());
    assert.equal(firstTimer.cleared, true, '隐藏时清掉定时器');
    assert.equal(S.capturePollingActive(), true, '轮询只是暂停，不算停止');

    // 隐藏期间旧定时器即便触发也不应拉取
    const before = calls.length;
    firstTimer.fn();
    await settle();
    assert.equal(calls.length, before);

    document.visibilityState = 'visible';
    docListeners.visibilitychange.forEach((fn) => fn());
    await settle();
    const ev = calls.filter((c) => c.url.startsWith('/api/capture/events')).pop();
    assert.equal(ev.url, '/api/capture/events?sinceSeq=5', '恢复可见时立即拉增量');
    assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-2', 'cap-1'], '增量 upsert，未列出的旧条目保留');
    assert.equal(state.capture.seq, 6);
    assert.ok(manual.pollTimers().some((t) => !t.cleared), '恢复后重新挂上轮询定时器');

    // 离开抓包页
    const beforeLeave = manual.pollTimers().length;
    S.captureLeave();
    assert.equal(S.capturePollingActive(), false);
    const lastPoll = manual.pollTimers()[beforeLeave - 1];
    assert.equal(lastPoll.cleared, true, '离开时清掉定时器');

    calls.length = 0;
    await S.captureEnter({ incremental: true });
    const ev2 = calls.find((c) => c.url.startsWith('/api/capture/events'));
    assert.equal(ev2.url, '/api/capture/events?sinceSeq=6', '回到抓包页用已有 seq 增量续上');
  } finally {
    manual.restore();
  }
});

test('连续网络错误：停轮询并提示后端不可达，手动重试后恢复', async () => {
  const manual = manualTimers();
  try {
    state.capture.running = true;
    state.capture.loaded = true;
    state.capture.seq = 3;
    let failures = 3;
    on('GET', '/api/capture/events', () => {
      if (failures > 0) {
        failures -= 1;
        return { __status: 500, data: { error: '读取抓包事件失败：服务器错误' } };
      }
      return {
        seq: 4, reset: false, items: [item('cap-9')], removed: [],
        running: true, browserAlive: true, startedAt: 1, lastError: '',
      };
    });

    await S.capturePollNow();
    assert.equal(S.capturePollingActive(), true, '第 1 次失败仍继续重试');
    assert.equal(state.capture.pollError, '读取抓包事件失败：服务器错误');

    await S.capturePollNow();
    assert.equal(S.capturePollingActive(), true, '第 2 次失败仍继续');

    await S.capturePollNow();
    assert.equal(S.capturePollingActive(), false, '连续第 3 次失败停止轮询');
    assert.match(state.capture.pollError, /连不上本地后端/);

    // 手动重试
    S.retryCapturePoll();
    await settle();
    assert.equal(S.capturePollingActive(), true);
    assert.equal(state.capture.pollError, '');
    assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-9']);
  } finally {
    manual.restore();
  }
});

// ------------------------------- 开始 / 停止 / 复用 -------------------------------

test('开始抓包成功：带设置里的浏览器路径，拉增量后启动轮询', async () => {
  const manual = manualTimers();
  try {
    state.capture.loaded = true;
    state.capture.seq = 4;
    state.settings.captureBrowserPath = 'C:/Chrome/chrome.exe';
    on('POST', '/api/capture/start', {
      ok: true, reusedBrowser: false,
      status: { running: true, browserAlive: true, startedAt: 900, lastError: '' },
    });
    on('GET', '/api/capture/events', {
      seq: 6, reset: false, items: [item('cap-5')], removed: [],
      running: true, browserAlive: true, startedAt: 900, lastError: '',
    });

    const ok = await S.startCapture();
    assert.equal(ok, true);
    const startCall = calls.find((c) => c.url === '/api/capture/start');
    assert.deepEqual(startCall.body, { browserPath: 'C:/Chrome/chrome.exe' });
    const ev = calls.find((c) => c.url.startsWith('/api/capture/events'));
    assert.equal(ev.url, '/api/capture/events?sinceSeq=4', '开始后用当前 seq 增量拉');
    assert.equal(state.capture.running, true);
    assert.equal(state.capture.browserAlive, true);
    assert.equal(state.capture.browserStarting, false);
    assert.equal(S.capturePollingActive(), true);
    assert.equal(manual.pollTimers().length, 1);
    assert.match(state.toast.text, /抓包已开始/);
    assert.equal(state.capture.notice.text, '', '开始抓包走 Toast，不写顶部横幅');
  } finally {
    manual.restore();
  }
});

test('复用存活浏览器：不重置 seq / 不清列表，提示复用', async () => {
  const manual = manualTimers();
  try {
    state.capture.browserAlive = true;
    state.capture.running = false;
    state.capture.loaded = true;
    state.capture.seq = 9;
    state.capture.items = [item('cap-old', { startedAt: 100 })];
    on('POST', '/api/capture/start', {
      ok: true, reusedBrowser: true,
      status: { running: true, browserAlive: true, startedAt: 50, lastError: '' },
    });
    on('GET', '/api/capture/events', {
      seq: 10, reset: false, items: [item('cap-new', { startedAt: 200 })], removed: [],
      running: true, browserAlive: true, startedAt: 50, lastError: '',
    });

    const ok = await S.startCapture();
    assert.equal(ok, true);
    assert.ok(calls.some((c) => c.url === '/api/capture/events?sinceSeq=9'));
    assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-new', 'cap-old'], '旧列表保留并追加新请求');
    assert.equal(state.capture.seq, 10);
    assert.match(state.toast.text, /复用/);
  } finally {
    manual.restore();
  }
});

test('启动失败：记录错误、找不到浏览器时标记 needBrowserPath、不启动轮询', async () => {
  const manual = manualTimers();
  try {
    on('POST', '/api/capture/start', {
      __status: 400,
      data: { error: '没找到 Chrome 或 Edge，请到「设置 → 抓包」里指定浏览器路径' },
    });
    const ok = await S.startCapture();
    assert.equal(ok, false);
    assert.equal(state.capture.running, false);
    assert.equal(state.capture.browserStarting, false);
    assert.match(state.capture.lastError, /没找到 Chrome 或 Edge/);
    assert.equal(state.capture.needBrowserPath, true);
    assert.equal(S.capturePollingActive(), false);
    assert.equal(state.capture.notice.tone, 'error');
  } finally {
    manual.restore();
  }
});

test('409 已在抓包：按真实状态刷新并启动轮询，不算失败', async () => {
  const manual = manualTimers();
  try {
    state.capture.loaded = true;
    state.capture.seq = 2;
    on('POST', '/api/capture/start', { __status: 409, data: { error: '抓包已经在进行中' } });
    on('GET', '/api/capture/status', { running: true, browserAlive: true, startedAt: 77, lastError: '' });
    on('GET', '/api/capture/events', {
      seq: 3, reset: false, items: [item('cap-3')], removed: [],
      running: true, browserAlive: true, startedAt: 77, lastError: '',
    });

    const ok = await S.startCapture();
    assert.equal(ok, false);
    assert.equal(state.capture.running, true);
    assert.equal(state.capture.lastError, '');
    assert.equal(state.capture.needBrowserPath, false);
    assert.equal(S.capturePollingActive(), true);
    assert.match(state.toast.text, /已经在进行中/);
  } finally {
    manual.restore();
  }
});

test('停止抓包：保留浏览器与列表、停轮询；再次开始复用并保留列表', async () => {
  const manual = manualTimers();
  try {
    state.capture.running = true;
    state.capture.browserAlive = true;
    state.capture.loaded = true;
    state.capture.seq = 5;
    state.capture.items = [item('cap-1')];
    on('GET', '/api/capture/events', {
      seq: 5, reset: false, items: [], removed: [],
      running: true, browserAlive: true, startedAt: 1, lastError: '',
    });
    S.retryCapturePoll();
    await settle();
    assert.equal(S.capturePollingActive(), true);
    assert.ok(manual.pollTimers().length >= 1);

    on('POST', '/api/capture/stop', { ok: true, running: false, browserAlive: true });
    const stopped = await S.stopCapture();
    assert.equal(stopped, true);
    assert.equal(state.capture.running, false);
    assert.equal(state.capture.browserAlive, true, '停止不关浏览器');
    assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-1'], '列表保留');
    assert.equal(S.capturePollingActive(), false, '停止后不再轮询');
    assert.match(state.toast.text, /已停止/);

    // 再开始：复用浏览器
    on('POST', '/api/capture/start', {
      ok: true, reusedBrowser: true,
      status: { running: true, browserAlive: true, startedAt: 99, lastError: '' },
    });
    on('GET', '/api/capture/events', {
      seq: 6, reset: false, items: [item('cap-2', { startedAt: 2000 })], removed: [],
      running: true, browserAlive: true, startedAt: 99, lastError: '',
    });
    calls.length = 0;
    await S.startCapture();
    assert.ok(calls.some((c) => c.url === '/api/capture/events?sinceSeq=5'));
    assert.deepEqual(state.capture.items.map((i) => i.id), ['cap-2', 'cap-1']);
    assert.equal(S.capturePollingActive(), true);
  } finally {
    manual.restore();
  }
});
