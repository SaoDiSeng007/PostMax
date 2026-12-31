// ---------------------------------------------------------------------------
// 抓包状态与轮询（state.capture 的全部动作）
//
// 设计文档：docs/抓包功能设计.md 第十一章（11.5 状态与轮询、第七章重发、第八章保存）。
//
// 依赖方向：只 import base.js / core.js / runtime.js / captureMap.js，**不 import store.js** ——
// 避免和 store.js 形成循环引用。当前变量表（{{变量}} 用的那份）由 store.js 在模块
// 初始化时通过 setCaptureVarsProvider 注入（见 store.js 末尾）。
// 页面中心 Toast 统一走 core.js 的 showToast（全局 state.toast，App 根组件渲染）。
//
// 原始条目不落盘（后端内存），按 seq 增量轮询；保存记录在 SQLite 的 capture_records 表
// （后端 capture_store.py），按当前项目拉取摘要、选中时再拉完整记录。
// ---------------------------------------------------------------------------
import { state, uid } from './base.js';
import { clearToast, showToast } from './core.js';
import { runtime } from './runtime.js';
import { applyBackendPatch, flushSave, syncSeq, syncState } from './persist.js';
import {
  FILTERS,
  toDraft,
  draftFromRecord,
  buildReplayRequest,
  summaryFromRecord,
  requestLabel,
  toResponse,
  capturedToResponse,
  stampName,
  urlPath,
  itemKey as makeKey,
  parseKey,
} from '../captureMap.js';

/** 轮询间隔（毫秒） */
export const POLL_MS = 500;
/** 连续失败这么多次就停轮询并提示后端不可达 */
export const MAX_POLL_FAILS = 3;

const BACKEND_DOWN =
  '连不上本地后端：PostMax 可能已经关了或正在重启。重新启动 PostMax 后刷新本页，再试一次。';
const EVICTED_NOTICE = '选中的请求已被移出列表（超过 500 条上限或列表已清空）';

// ------------------------------- 模块内运行态（不进 state） -------------------------------

let varsProvider = () => ({});
let debugOpener = null;
let enterToken = 0;
let pollToken = 0;
let pollActive = false;
let pollTimer = 0;
let pollInFlight = false;
let failCount = 0;
let noticeTimer = 0;
let visibilityBound = false;

export function setCaptureVarsProvider(fn) {
  varsProvider = typeof fn === 'function' ? fn : () => ({});
}

/**
 * 「载入请求到接口调试页」要往 state.tabs 里开临时标签页，但 capture.js 不能反向
 * import store.js（会成环）。store.js 在模块初始化时把 openCaptureTab 注入过来。
 */
export function setCaptureDebugOpener(fn) {
  debugOpener = typeof fn === 'function' ? fn : null;
}

// ------------------------------- 小工具 -------------------------------

const cloneJson = (value) => JSON.parse(JSON.stringify(value));

function isAbortError(e) {
  return (
    !!e &&
    (e.name === 'AbortError' ||
      e.code === 20 ||
      (e.code === 'ABORT_ERR' || false) ||
      /aborted|abort/i.test(String(e.message || '')))
  );
}

function errorMessage(e) {
  if (!e) return '操作失败';
  return e.message || String(e);
}

function currentKey() {
  const sel = state.capture.selected;
  return sel && sel.kind && sel.id ? makeKey(sel.kind, sel.id) : '';
}

/** 当前选区 key（'raw:cap-…' / 'saved:cap-s-…'），没选中返回空串 */
export function currentCaptureKey() {
  return currentKey();
}

function notify(text, tone = 'info') {
  const cap = state.capture;
  if (!text) return;
  cap.notice = { text: String(text), tone, at: Date.now() };
  if (noticeTimer) clearTimeout(noticeTimer);
  const at = cap.notice.at;
  noticeTimer = setTimeout(() => {
    noticeTimer = 0;
    if (state.capture.notice.at === at) {
      state.capture.notice = { text: '', tone: '', at: 0 };
    }
  }, 3200);
  if (noticeTimer && typeof noticeTimer.unref === 'function') noticeTimer.unref();
}

export function clearCaptureNotice() {
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = 0;
  state.capture.notice = { text: '', tone: '', at: 0 };
}

async function requestJson(path, options = {}) {
  const { method = 'GET', body, signal } = options;
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (signal) init.signal = signal;
  let res;
  try {
    res = await fetch(path, init);
  } catch (e) {
    if (isAbortError(e)) throw e;
    if (e instanceof TypeError) throw new Error(BACKEND_DOWN);
    throw e instanceof Error ? e : new Error(String(e));
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error((data && data.error) || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    err.code = (data && data.code) || '';
    throw err;
  }
  return data || {};
}

// ------------------------------- 状态应用 -------------------------------

function applyStatus(st) {
  if (!st || typeof st !== 'object') return;
  const cap = state.capture;
  if ('running' in st) cap.running = !!st.running;
  if ('browserAlive' in st) cap.browserAlive = !!st.browserAlive;
  if ('startedAt' in st) cap.startedAt = Number(st.startedAt) || 0;
  if ('lastError' in st) cap.lastError = String(st.lastError || '');
}

function syncSendingFlag() {
  const cap = state.capture;
  const key = currentKey();
  cap.sending = !!(key && cap.replay[key] && cap.replay[key].sending);
}

function clearSelection() {
  state.capture.selected = { kind: '', id: '' };
  syncSendingFlag();
}

function sortItems() {
  state.capture.items.sort(
    (a, b) => (Number(b && b.startedAt) || 0) - (Number(a && a.startedAt) || 0)
  );
}

function dropKey(key) {
  const cap = state.capture;
  delete cap.drafts[key];
  delete cap.respSource[key];
  delete cap.replay[key];
}

/** 一条原始条目没了：清掉它的草稿 / 重发结果；若正选中它就清空主区 */
function cleanupRawItem(id, { silent = false } = {}) {
  const cap = state.capture;
  const key = makeKey('raw', id);
  dropKey(key);
  if (cap.selected.kind === 'raw' && cap.selected.id === id) {
    clearSelection();
    if (!silent) showToast(EVICTED_NOTICE);
  }
}

function upsertItems(list) {
  const cap = state.capture;
  const map = new Map();
  (cap.items || []).forEach((it) => {
    if (it && it.id) map.set(it.id, it);
  });
  (list || []).forEach((it) => {
    if (it && it.id) map.set(it.id, it);
  });
  cap.items = Array.from(map.values());
}

/** 把 /api/capture/events（或全量）返回的增量合进本地 */
export function applyCaptureEvents(data) {
  const cap = state.capture;
  if (!data || typeof data !== 'object') return;
  const incoming = Array.isArray(data.items) ? data.items.filter((it) => it && it.id) : [];
  const removed = Array.isArray(data.removed) ? data.removed : [];

  if (data.reset) {
    const next = incoming.slice();
    const ids = new Set(next.map((it) => it.id));
    const gone = [];
    (cap.items || []).forEach((it) => {
      if (it && it.id && !ids.has(it.id)) gone.push(it.id);
    });
    cap.items = next;
    gone.forEach((id) => cleanupRawItem(id));
  } else {
    if (removed.length) {
      const gone = new Set(removed);
      cap.items = (cap.items || []).filter((it) => !it || !it.id || !gone.has(it.id));
      removed.forEach((id) => cleanupRawItem(id));
    }
    if (incoming.length) upsertItems(incoming);
  }
  sortItems();

  if (typeof data.seq === 'number') cap.seq = data.seq;
  if ('running' in data) cap.running = !!data.running;
  if ('browserAlive' in data) cap.browserAlive = !!data.browserAlive;
  if ('startedAt' in data) cap.startedAt = Number(data.startedAt) || 0;
  if ('lastError' in data) cap.lastError = String(data.lastError || '');
  syncSendingFlag();
}

function applySavedList(data, projectId) {
  const cap = state.capture;
  const records = Array.isArray(data && data.records) ? data.records.filter(Boolean) : [];
  cap.saved = records.slice();
  cap.savedProjectId = projectId || '';
  const ids = new Set(records.map((r) => r.id));
  Object.keys(cap.savedDetails).forEach((id) => {
    if (!ids.has(id)) delete cap.savedDetails[id];
  });
  // 草稿关联的保存记录若已不在列表里，清掉关联（不再显示「已保存」）
  Object.keys(cap.drafts).forEach((key) => {
    const entry = cap.drafts[key];
    if (entry && entry.savedId && !ids.has(entry.savedId)) entry.savedId = '';
  });
  if (cap.selected.kind === 'saved' && !ids.has(cap.selected.id)) {
    const goneId = cap.selected.id;
    clearSelection();
    dropKey(makeKey('saved', goneId));
  }
}

/** 保存记录（完整）写进本地：详情缓存 + 摘要列表 */
function applySavedRecord(record, { touchOrder = false } = {}) {
  const cap = state.capture;
  if (!record || !record.id) return;
  cap.savedDetails[record.id] = record;
  if (cap.savedProjectId && record.projectId && record.projectId !== cap.savedProjectId) {
    // 保存请求在路上时切走了项目：这份记录属于旧项目，不进当前列表
    return;
  }
  const summary = summaryFromRecord(record);
  const at = cap.saved.findIndex((r) => r && r.id === record.id);
  if (at >= 0) {
    cap.saved.splice(at, 1, summary);
  } else if (touchOrder) {
    cap.saved.unshift(summary);
  } else {
    cap.saved.push(summary);
  }
}

function removeSavedRecordLocal(id) {
  const cap = state.capture;
  cap.saved = cap.saved.filter((r) => !r || r.id !== id);
  delete cap.savedDetails[id];
  Object.keys(cap.drafts).forEach((key) => {
    const entry = cap.drafts[key];
    if (entry && entry.savedId === id) {
      entry.savedId = '';
      if (entry.source === 'saved-linked') entry.source = 'raw';
    }
  });
}

// ------------------------------- 轮询 -------------------------------

function clearPollTimer() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = 0;
}

function stopPolling() {
  pollActive = false;
  pollToken++;
  clearPollTimer();
}

function pageHidden() {
  return (
    typeof document !== 'undefined' &&
    document &&
    document.visibilityState === 'hidden'
  );
}

function bindVisibility() {
  if (visibilityBound) return;
  if (
    typeof document === 'undefined' ||
    !document ||
    typeof document.addEventListener !== 'function'
  ) {
    return;
  }
  document.addEventListener('visibilitychange', onVisibilityChange);
  visibilityBound = true;
}

function onVisibilityChange() {
  if (!pollActive) return;
  if (pageHidden()) {
    // 暂停 setTimeout 链；token 不变，可见时接着用
    clearPollTimer();
    return;
  }
  if (!pollTimer && !pollInFlight) {
    pollOnce(pollToken);
  }
}

function schedulePoll(delay) {
  clearPollTimer();
  if (!pollActive) return;
  const token = pollToken;
  pollTimer = setTimeout(() => {
    pollTimer = 0;
    if (!pollActive || token !== pollToken) return;
    if (pageHidden()) return; // 等 visibilitychange 恢复
    pollOnce(token);
  }, delay);
  if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref();
}

function startPolling() {
  clearPollTimer();
  pollActive = true;
  pollToken++;
  failCount = 0;
  state.capture.pollError = '';
  schedulePoll(POLL_MS);
}

async function pollOnce(token) {
  if (pollInFlight) return;
  pollInFlight = true;
  let shouldContinue = false;
  try {
    const data = await requestJson(`/api/capture/events?sinceSeq=${state.capture.seq}`);
    if (token !== pollToken) return;
    applyCaptureEvents(data);
    state.capture.pollError = '';
    failCount = 0;
    if (!state.capture.running) {
      stopPolling();
      return;
    }
    shouldContinue = true;
  } catch (e) {
    if (token !== pollToken) return;
    failCount += 1;
    if (failCount >= MAX_POLL_FAILS) {
      state.capture.pollError = BACKEND_DOWN;
      stopPolling();
      return;
    }
    state.capture.pollError = errorMessage(e);
    shouldContinue = true;
  } finally {
    pollInFlight = false;
    if (shouldContinue && pollActive && token === pollToken) schedulePoll(POLL_MS);
  }
}

/** 立刻拉一次增量（测试、手动重试、可见性恢复用），之后照常按 500ms 继续 */
export async function capturePollNow() {
  const cap = state.capture;
  if (!cap.running) {
    stopPolling();
    return;
  }
  bindVisibility();
  if (!pollActive) startPolling();
  if (pollInFlight) return;
  clearPollTimer();
  await pollOnce(pollToken);
}

/** 后端不可达导致轮询停掉之后，手动重试 */
export function retryCapturePoll() {
  const cap = state.capture;
  cap.pollError = '';
  failCount = 0;
  if (!cap.running) return;
  bindVisibility();
  startPolling();
  if (!pollInFlight) {
    clearPollTimer();
    pollOnce(pollToken);
  }
}

/** 轮询是否在跑（测试用） */
export function capturePollingActive() {
  return pollActive;
}

// ------------------------------- 进入 / 离开抓包页 -------------------------------

function ensureEditorHeight() {
  const cap = state.capture;
  if (cap.editorHeight > 0) return;
  const h =
    typeof window !== 'undefined' && window && Number(window.innerHeight)
      ? Number(window.innerHeight)
      : 900;
  cap.editorHeight = Math.max(200, Math.min(h * 0.64, h - 334));
}

function statusQuery() {
  const pid = state.activeProjectId || '';
  return pid ? `?projectId=${encodeURIComponent(pid)}` : '';
}

/**
 * 进入抓包页：status → events（全量或增量）→ saved；running 时启动 500ms 轮询。
 * @param {{incremental?: boolean}} [options] incremental=true 时用已有 seq 增量拉取
 */
export async function captureEnter(options = {}) {
  const cap = state.capture;
  const token = ++enterToken;
  stopPolling();
  ensureEditorHeight();
  bindVisibility();
  cap.pollError = '';
  failCount = 0;

  // 1) 状态
  try {
    const st = await requestJson(`/api/capture/status${statusQuery()}`);
    if (token !== enterToken) return false;
    applyStatus(st);
  } catch (e) {
    if (token !== enterToken) return false;
    cap.pollError = errorMessage(e);
  }

  // 2) 事件（首次进入 / 刷新后全量；从别的页面回来用增量，不丢）
  const useSince = options.incremental && cap.loaded && cap.seq > 0;
  try {
    const qs = useSince ? `?sinceSeq=${cap.seq}` : '';
    const data = await requestJson(`/api/capture/events${qs}`);
    if (token !== enterToken) return false;
    applyCaptureEvents(data);
    cap.loaded = true;
    cap.pollError = '';
  } catch (e) {
    if (token !== enterToken) return false;
    cap.pollError = errorMessage(e);
  }

  // 3) 当前项目的保存记录
  const projectId = state.activeProjectId || '';
  if (projectId) {
    try {
      const data = await requestJson(`/api/capture/saved?projectId=${encodeURIComponent(projectId)}`);
      if (token !== enterToken) return false;
      applySavedList(data, projectId);
    } catch (e) {
      if (token !== enterToken) return false;
      if (!cap.pollError) cap.pollError = errorMessage(e);
    }
  } else if (cap.savedProjectId) {
    applySavedList({ records: [] }, '');
  }

  // 4) 进行中才轮询（停止但浏览器还开着时不轮询：这段时间不会新增请求）
  if (state.capture.running && token === enterToken) {
    startPolling();
  }
  return true;
}

/** 离开抓包页：停轮询（后端继续抓；回来再 captureEnter({ incremental: true }) 增量续上） */
export function captureLeave() {
  enterToken++;
  stopPolling();
  pollInFlight = false;
  state.capture.pollError = '';
}

/** 切换项目：已保存列表按新项目重拉；旧项目的已保存选区 / 草稿清掉，原始条目保留 */
export async function captureProjectChanged() {
  const cap = state.capture;
  // 记住哪些原始条目草稿是按旧项目的保存记录载入的（下面拉新列表后关联会失效）
  const linkedRawKeys = Object.keys(cap.drafts).filter((key) => {
    const parts = parseKey(key);
    const entry = cap.drafts[key];
    return parts.kind === 'raw' && entry && entry.savedId;
  });
  cap.saved = [];
  cap.savedDetails = {};
  cap.savedProjectId = '';
  Object.keys(cap.drafts).forEach((key) => {
    if (parseKey(key).kind === 'saved') dropKey(key);
  });
  if (cap.selected.kind === 'saved') clearSelection();
  const projectId = state.activeProjectId || '';
  if (projectId) {
    try {
      const data = await requestJson(`/api/capture/saved?projectId=${encodeURIComponent(projectId)}`);
      applySavedList(data, projectId);
    } catch (e) {
      notify(errorMessage(e), 'error');
    }
  }
  // 原本按旧项目保存记录载入的原始条目草稿：关联已失效，改回抓包原始内容
  linkedRawKeys.forEach((key) => {
    const entry = cap.drafts[key];
    if (!entry) return;
    const linked = isValidLink(entry.savedId || '');
    if (linked) {
      entry.source = 'saved-linked';
      return;
    }
    const parts = parseKey(key);
    const item = cap.items.find((it) => it && it.id === parts.id);
    if (!item) return;
    const { draft, meta } = toDraft(item);
    cap.drafts[key] = { draft, meta, baseline: JSON.stringify(draft), savedId: '', source: 'raw' };
  });
}

/** 删除项目时调用（前端本地状态；后端记录由 store.js 发 DELETE 清理） */
export function handleCaptureProjectRemoved(projectId) {
  const cap = state.capture;
  if (!projectId) return;
  const wasCurrent = cap.savedProjectId === projectId;
  if (wasCurrent) {
    cap.saved = [];
    cap.savedDetails = {};
    cap.savedProjectId = '';
    Object.keys(cap.drafts).forEach((key) => {
      if (parseKey(key).kind === 'saved') {
        dropKey(key);
        return;
      }
      const entry = cap.drafts[key];
      if (entry && entry.savedId) {
        entry.savedId = '';
        if (entry.source === 'saved-linked') entry.source = 'raw';
      }
    });
    if (cap.selected.kind === 'saved') clearSelection();
    cap.items.forEach((it) => {
      if (it && it.savedId) it.savedId = '';
    });
  }
  if (state.activeProjectId === projectId) {
    // 项目本身被删：选区一起清空
    if (cap.selected.kind === 'raw') clearSelection();
  }
}

// ------------------------------- 抓包控制 -------------------------------

export async function startCapture() {
  const cap = state.capture;
  if (cap.browserStarting || cap.running) return false;
  cap.browserStarting = true;
  cap.lastError = '';
  cap.needBrowserPath = false;
  try {
    const data = await requestJson('/api/capture/start', {
      method: 'POST',
      body: { browserPath: String((state.settings && state.settings.captureBrowserPath) || '') },
    });
    applyStatus(data.status || {});
    cap.running = true;
    cap.lastError = '';
    cap.needBrowserPath = false;
    // 拉一次增量（复用存活浏览器时不重置 seq / 不清列表）
    try {
      const qs = cap.loaded && cap.seq > 0 ? `?sinceSeq=${cap.seq}` : '';
      const ev = await requestJson(`/api/capture/events${qs}`);
      applyCaptureEvents({ ...ev, running: true });
    } catch (e) {
      // 这一次拉取失败不要紧，轮询马上会补
    }
    bindVisibility();
    startPolling();
    showToast(data.reusedBrowser ? '已开始抓包（复用已打开的抓包浏览器）' : '抓包已开始');
    return true;
  } catch (e) {
    if (e.status === 409) {
      // 已在抓包（例如另一个页面点的）：按真实状态刷新，不当作失败
      try {
        const st = await requestJson(`/api/capture/status${statusQuery()}`);
        applyStatus(st);
        cap.lastError = '';
        cap.needBrowserPath = false;
        bindVisibility();
        if (state.capture.running) {
          const qs = cap.loaded && cap.seq > 0 ? `?sinceSeq=${cap.seq}` : '';
          try {
            const ev = await requestJson(`/api/capture/events${qs}`);
            applyCaptureEvents({ ...ev, running: true });
          } catch (_) {
            // 轮询会补
          }
          startPolling();
        }
      } catch (_) {
        // 状态也拿不到：保留错误文案
        cap.lastError = errorMessage(e);
      }
      showToast('抓包已经在进行中');
      return false;
    }
    const msg = errorMessage(e);
    cap.lastError = msg;
    cap.needBrowserPath = /没找到 Chrome 或 Edge|找不到浏览器/.test(msg);
    notify(msg, 'error');
    return false;
  } finally {
    cap.browserStarting = false;
  }
}

export async function stopCapture() {
  const cap = state.capture;
  try {
    const data = await requestJson('/api/capture/stop', { method: 'POST' });
    cap.running = false;
    if ('browserAlive' in data) cap.browserAlive = !!data.browserAlive;
    stopPolling();
    showToast('抓包已停止');
    return true;
  } catch (e) {
    notify(errorMessage(e), 'error');
    return false;
  }
}

export async function clearCapture() {
  const cap = state.capture;
  try {
    await requestJson('/api/capture/clear', { method: 'POST' });
    cap.items = [];
    Object.keys(cap.drafts).forEach((key) => {
      if (parseKey(key).kind === 'raw') dropKey(key);
    });
    if (cap.selected.kind === 'raw') clearSelection();
    cap.seq = Number(cap.seq) + 1;
    showToast(`已清空抓包列表（已保存的 ${cap.saved.length} 条不受影响）`);
    return true;
  } catch (e) {
    notify(errorMessage(e), 'error');
    return false;
  }
}

export async function closeCaptureBrowser() {
  const cap = state.capture;
  try {
    const data = await requestJson('/api/capture/browser/close', { method: 'POST' });
    cap.running = false;
    cap.browserAlive = 'browserAlive' in data ? !!data.browserAlive : false;
    stopPolling();
    showToast('已关闭抓包浏览器');
    return true;
  } catch (e) {
    notify(errorMessage(e), 'error');
    return false;
  }
}

// ------------------------------- 保存记录列表 / 详情 -------------------------------

export async function refreshSaved() {
  const cap = state.capture;
  const projectId = state.activeProjectId || '';
  if (!projectId) {
    applySavedList({ records: [] }, '');
    return true;
  }
  try {
    const data = await requestJson(`/api/capture/saved?projectId=${encodeURIComponent(projectId)}`);
    applySavedList(data, projectId);
    return true;
  } catch (e) {
    notify(errorMessage(e), 'error');
    return false;
  }
}

export async function loadSavedDetail(id, options = {}) {
  const cap = state.capture;
  if (!id) return null;
  if (cap.savedDetails[id]) return cap.savedDetails[id];
  cap.loadingSaved = true;
  try {
    const pid = state.activeProjectId || '';
    const qs = pid ? `?projectId=${encodeURIComponent(pid)}` : '';
    const data = await requestJson(`/api/capture/saved/${encodeURIComponent(id)}${qs}`);
    const record = data && data.record ? data.record : null;
    if (record) cap.savedDetails[id] = record;
    return record;
  } catch (e) {
    if (!options.silent) notify(errorMessage(e), 'error');
    return null;
  } finally {
    cap.loadingSaved = false;
  }
}

// ------------------------------- 选区 / 草稿 -------------------------------

export function setCaptureFilter(filter) {
  if (FILTERS.includes(filter)) state.capture.filter = filter;
}

export function setCaptureKeyword(keyword) {
  state.capture.keyword = String(keyword ?? '');
}

function savedSummaryOf(id) {
  const cap = state.capture;
  return cap.saved.find((r) => r && r.id === id) || null;
}

function isValidLink(savedId) {
  const cap = state.capture;
  if (!savedId) return '';
  const summary = savedSummaryOf(savedId);
  if (!summary) return '';
  if (summary.projectId && state.activeProjectId && summary.projectId !== state.activeProjectId) return '';
  return savedId;
}

/** 选中一条原始条目或保存记录，并准备好它的草稿（已存在则保留本地编辑） */
export async function selectCaptureItem(kind, id) {
  const cap = state.capture;
  if (!kind || !id) {
    clearSelection();
    return false;
  }
  if (kind === 'saved') {
    cap.selected = { kind, id };
    syncSendingFlag();
    const record = await loadSavedDetail(id);
    if (!record) {
      if (cap.selected.kind === kind && cap.selected.id === id) clearSelection();
      return false;
    }
    const key = makeKey('saved', id);
    if (!cap.drafts[key]) {
      const { draft, meta } = draftFromRecord(record);
      cap.drafts[key] = {
        draft,
        meta,
        baseline: JSON.stringify(draft),
        savedId: record.id,
        source: 'saved',
      };
    }
    if (!cap.respSource[key]) cap.respSource[key] = 'captured';
    return true;
  }

  // 原始条目
  const item = cap.items.find((it) => it && it.id === id);
  if (!item) {
    clearSelection();
    return false;
  }
  cap.selected = { kind, id };
  syncSendingFlag();
  const key = makeKey('raw', id);
  if (!cap.drafts[key]) {
    const linkedId = isValidLink(item.savedId);
    let entry = null;
    if (linkedId) {
      const record = await loadSavedDetail(linkedId, { silent: true });
      if (record) {
        const { draft, meta } = draftFromRecord(record);
        entry = {
          draft,
          meta,
          baseline: JSON.stringify(draft),
          savedId: record.id,
          source: 'saved-linked',
        };
      }
    }
    if (!entry) {
      const { draft, meta } = toDraft(item);
      entry = {
        draft,
        meta,
        baseline: JSON.stringify(draft),
        savedId: '',
        source: 'raw',
      };
    }
    if (!cap.drafts[key]) cap.drafts[key] = entry;
  } else {
    // 草稿还在：同步关联的保存记录（别处删了记录 / 另一条路存过）
    const entry = cap.drafts[key];
    const linked = isValidLink(item.savedId) || isValidLink(entry.savedId);
    if (linked) entry.savedId = linked;
    else if (entry.savedId && !isValidLink(entry.savedId)) entry.savedId = '';
  }
  if (!cap.respSource[key]) cap.respSource[key] = 'captured';
  return true;
}

/** 草稿是否有未保存的修改（与基线快照比） */
export function isCaptureDirty(key) {
  const entry = key ? state.capture.drafts[key] : null;
  if (!entry) return false;
  return JSON.stringify(entry.draft) !== entry.baseline;
}

/** 草稿当前关联的保存记录 id（无关联 / 记录不在当前项目列表时返回空串） */
export function captureLinkedSavedId(key) {
  const entry = key ? state.capture.drafts[key] : null;
  if (!entry) return '';
  return isValidLink(entry.savedId || '');
}

/** 还原：重置当前草稿（不改后端条目 / 保存记录） */
export async function restoreCaptureDraft() {
  const cap = state.capture;
  const key = currentKey();
  const sel = cap.selected;
  if (!key || !sel.kind) return false;

  if (sel.kind === 'raw') {
    const item = cap.items.find((it) => it && it.id === sel.id);
    if (!item) return false;
    const entry = cap.drafts[key];
    const linkedId = isValidLink((entry && entry.savedId) || item.savedId);
    const { draft, meta } = toDraft(item);
    let baseline = JSON.stringify(draft);
    if (linkedId) {
      let record = cap.savedDetails[linkedId];
      if (!record) record = await loadSavedDetail(linkedId, { silent: true });
      if (record) baseline = JSON.stringify(draftFromRecord(record).draft);
    }
    cap.drafts[key] = {
      draft,
      meta,
      baseline,
      savedId: linkedId,
      source: linkedId ? 'saved-linked' : 'raw',
    };
    if (!cap.respSource[key]) cap.respSource[key] = 'captured';
    return true;
  }

  // 已保存记录：原始条目还在内存 → 还原成抓包原始内容；否则还原成记录里保存的请求
  const record = cap.savedDetails[sel.id] || (await loadSavedDetail(sel.id, { silent: true }));
  if (!record) return false;
  const savedDraft = draftFromRecord(record).draft;
  const baseline = JSON.stringify(savedDraft);
  const raw = record.sourceItemId
    ? cap.items.find((it) => it && it.id === record.sourceItemId)
    : null;
  if (raw) {
    const { draft, meta } = toDraft(raw);
    cap.drafts[key] = { draft, meta, baseline, savedId: record.id, source: 'raw' };
  } else {
    const { draft, meta } = draftFromRecord(record);
    cap.drafts[key] = { draft, meta, baseline, savedId: record.id, source: 'saved' };
  }
  if (!cap.respSource[key]) cap.respSource[key] = 'captured';
  return true;
}

// ------------------------------- 保存 / 保存修改 / 取消保存 -------------------------------

export async function saveCapture() {
  const cap = state.capture;
  const key = currentKey();
  const entry = key ? cap.drafts[key] : null;
  if (!key || !entry || cap.saving) return false;
  const sel = cap.selected;
  const item = sel.kind === 'raw' ? cap.items.find((it) => it && it.id === sel.id) : null;
  const projectId = state.activeProjectId || '';
  const linkedId = captureLinkedSavedId(key);
  const dirty = isCaptureDirty(key);

  // 已保存且没有改动：按钮显示「已保存 ✓」，没有可保存的内容
  if (linkedId && !dirty) return false;

  cap.saving = true;
  try {
    const request = cloneJson(entry.draft);
    if (linkedId) {
      const data = await requestJson(`/api/capture/saved/${encodeURIComponent(linkedId)}`, {
        method: 'PUT',
        body: { projectId, request },
      });
      const record = data.record;
      applySavedRecord(record, { touchOrder: false });
      const cur = cap.drafts[key];
      if (cur) {
        cur.savedId = record.id;
        cur.baseline = JSON.stringify(cur.draft);
      }
      if (item) item.savedId = record.id;
      showToast('已保存');
      return true;
    }

    const sourceItemId = item
      ? item.id
      : (cap.savedDetails[sel.id] && cap.savedDetails[sel.id].sourceItemId) || '';
    const data = await requestJson('/api/capture/saved', {
      method: 'POST',
      body: { projectId, sourceItemId, request },
    });
    const record = data.record;
    const itemSavedId = data.itemSavedId || record.id;
    applySavedRecord(record, { touchOrder: true });
    const cur = cap.drafts[key];
    if (cur) {
      cur.savedId = record.id;
      cur.baseline = JSON.stringify(cur.draft);
      cur.source = sel.kind === 'raw' ? 'saved-linked' : cur.source;
      cur.meta = { ...(cur.meta || {}), dirtyAt: 0 };
    }
    if (item) item.savedId = itemSavedId;
    if (record.sourceItemId) {
      const raw = cap.items.find((it) => it && it.id === record.sourceItemId);
      if (raw) raw.savedId = itemSavedId;
    }
    showToast('已保存');
    return true;
  } catch (e) {
    notify(errorMessage(e), 'error');
    return false;
  } finally {
    cap.saving = false;
  }
}

export async function cancelCaptureSave() {
  const cap = state.capture;
  const key = currentKey();
  const entry = key ? cap.drafts[key] : null;
  if (!key || !entry || cap.saving) return false;
  const sel = cap.selected;
  let savedId = entry.savedId || '';
  if (!savedId && sel.kind === 'saved') savedId = sel.id;
  if (!savedId) return false;

  const projectId = state.activeProjectId || '';
  cap.saving = true;
  try {
    await requestJson(
      `/api/capture/saved/${encodeURIComponent(savedId)}?projectId=${encodeURIComponent(projectId)}`,
      { method: 'DELETE' }
    );
    removeSavedRecordLocal(savedId);
    cap.items.forEach((it) => {
      if (it && it.savedId === savedId) it.savedId = '';
    });
    if (sel.kind === 'saved') {
      // 「已保存」筛选里取消：这一行就没了，清空主区
      clearSelection();
      dropKey(key);
    } else {
      // 原始条目：保留当前草稿与编辑，按钮变回「保存」
      const cur = cap.drafts[key];
      if (cur) {
        cur.savedId = '';
        cur.source = 'raw';
      }
    }
    showToast('已取消保存');
    return true;
  } catch (e) {
    notify(errorMessage(e), 'error');
    return false;
  } finally {
    cap.saving = false;
  }
}

// ------------------------------- 抓包列表：保存 / 取消保存 / 载入调试 -------------------------------

/** 抓到的请求的短路径（标题用：去 scheme / host / query） */
function pathOfUrl(url) {
  const path = urlPath(url);
  return String(path || '/').split('?')[0] || '/';
}

/** 抓包条目的原始响应（等待中 / 失败 / 无快照返回 null） */
function capturedResponseOf(kind, id) {
  const cap = state.capture;
  if (kind === 'raw') {
    const item = cap.items.find((it) => it && it.id === id);
    if (!item) return null;
    if (item.state === 'pending' && (item.status === null || item.status === undefined)) return null;
    if (item.status === null || item.status === undefined) return null;
    return toResponse(item);
  }
  if (kind === 'saved') {
    const record = cap.savedDetails[id] || null;
    const captured = record && record.captured;
    if (!captured || typeof captured !== 'object') return null;
    if (captured.status === null || captured.status === undefined) return null;
    return capturedToResponse(captured);
  }
  return null;
}

/**
 * 保存一条抓到的请求到「已保存」：名称留空时按保存时刻命名（YYYY-MM-DD HH:mm:ss）。
 * kind='saved' 时等价于取消保存（列表行上的星标 / 已保存按钮）。不写接口目录。
 */
export async function saveCaptureRow(kind, id, name) {
  const cap = state.capture;
  if (!kind || !id || cap.saving) return false;
  if (kind === 'saved') return unsaveCaptureRow(id);
  if (kind !== 'raw') return false;
  const item = cap.items.find((it) => it && it.id === id);
  if (!item) {
    notify('这条请求已经不在列表里了', 'error');
    return false;
  }
  if (item.savedId && isValidLink(item.savedId)) return false;
  const typed = String(name ?? '').trim();
  const finalName = (typed || stampName()).slice(0, 120);
  const { draft } = toDraft(item);
  draft.name = finalName;
  const projectId = state.activeProjectId || '';
  cap.saving = true;
  try {
    const data = await requestJson('/api/capture/saved', {
      method: 'POST',
      body: { projectId, sourceItemId: item.id, name: finalName, request: cloneJson(draft) },
    });
    const record = data && data.record;
    if (!record || !record.id) throw new Error('后端没有返回保存记录');
    const itemSavedId = data.itemSavedId || record.id;
    applySavedRecord(record, { touchOrder: true });
    const raw = cap.items.find((it) => it && it.id === item.id);
    if (raw) raw.savedId = itemSavedId;
    if (record.sourceItemId) {
      const src = cap.items.find((it) => it && it.id === record.sourceItemId);
      if (src) src.savedId = itemSavedId;
    }
    showToast('已保存');
    return true;
  } catch (e) {
    notify(errorMessage(e), 'error');
    return false;
  } finally {
    cap.saving = false;
  }
}

/** 取消保存：删掉已保存记录，原始条目与保存的记录列表上的标记一起清掉 */
export async function unsaveCaptureRow(savedId) {
  const cap = state.capture;
  if (!savedId || cap.saving) return false;
  const projectId = state.activeProjectId || '';
  cap.saving = true;
  try {
    await requestJson(
      `/api/capture/saved/${encodeURIComponent(savedId)}?projectId=${encodeURIComponent(projectId)}`,
      { method: 'DELETE' }
    );
    removeSavedRecordLocal(savedId);
    cap.items.forEach((it) => {
      if (it && it.savedId === savedId) it.savedId = '';
    });
    showToast('已取消保存');
    return true;
  } catch (e) {
    notify(errorMessage(e), 'error');
    return false;
  } finally {
    cap.saving = false;
  }
}

/**
 * 载入请求：把抓到的请求作为临时标签页开到接口调试页（不写入接口目录）。
 * 草稿按抓包原始内容（raw）或保存的请求（saved）填好；响应区先摆抓包时的原始响应。
 */
export async function captureLoadToDebug(kind, id) {
  const cap = state.capture;
  if (!kind || !id) return false;
  let draft = null;
  let captured = null;
  let title = '';
  if (kind === 'raw') {
    const item = cap.items.find((it) => it && it.id === id);
    if (!item) {
      notify('这条请求已经不在列表里了', 'error');
      return false;
    }
    draft = toDraft(item).draft;
    captured = capturedResponseOf('raw', id);
    title = '抓包 · ' + pathOfUrl(draft.url);
  } else if (kind === 'saved') {
    const record = cap.savedDetails[id] || (await loadSavedDetail(id, { silent: true }));
    if (!record) {
      notify('保存记录不存在，可能已被删除', 'error');
      return false;
    }
    draft = draftFromRecord(record).draft;
    draft.id = 'capdraft-' + String(record.id || '');
    captured = capturedResponseOf('saved', id);
    title = record.name || '抓包 · ' + pathOfUrl(draft.url);
  } else {
    return false;
  }
  draft.name = title;
  if (typeof debugOpener !== 'function') {
    notify('当前无法打开接口调试页', 'error');
    return false;
  }
  debugOpener({
    key: makeKey(kind, id),
    kind,
    id,
    draft: cloneJson(draft),
    captured: captured ? cloneJson(captured) : null,
  });
  return true;
}

// ------------------------------- 重发 -------------------------------

function displayNameOf(kind, id, entry) {
  const cap = state.capture;
  if (kind === 'saved') {
    const rec = cap.savedDetails[id] || savedSummaryOf(id);
    if (rec && rec.name) return rec.name;
    return requestLabel(entry ? entry.draft : {});
  }
  const item = cap.items.find((it) => it && it.id === id);
  if (item && item.savedId) {
    const rec = cap.savedDetails[item.savedId] || savedSummaryOf(item.savedId);
    if (rec && rec.name) return rec.name;
  }
  return requestLabel(entry ? entry.draft : {});
}

/** 重发成功后把这一次记进当前会话的历史镜像（后端已落盘，这里只补内存列表） */
function recordReplayHistory(prepared, data, name, requestId, projectId = '') {
  if (!data || !data.response) return;
  if (data.historyEntry && typeof data.historyEntry === 'object') {
    if (!Array.isArray(state.history)) state.history = [];
    const entry = { ...data.historyEntry };
    state.history = state.history.filter((h) => !h || h.id !== entry.id);
    state.history.unshift(entry);
    state.history = state.history.slice(0, 200);
    return;
  }
  if (!data.historyId) return; // 后端没落历史就不在本地伪造
  const info = data.response.request && typeof data.response.request === 'object' ? data.response.request : {};
  const entry = {
    id: data.historyId,
    at: Date.now(),
    projectId: projectId || state.activeProjectId || '',
    requestId: requestId || '',
    name: name || prepared.name || '',
    method: info.method || prepared.method || '',
    url: info.url || prepared.url || '',
    status: data.response.status,
    time: data.response.time,
    request: cloneJson(prepared),
    detail: data.response,
    assertions: Array.isArray(data.assertions) ? data.assertions : [],
    extracts: Array.isArray(data.extracts) ? data.extracts : [],
  };
  if (!Array.isArray(state.history)) state.history = [];
  state.history.unshift(entry);
  if (state.history.length > 200) state.history = state.history.slice(0, 200);
}

export async function replayCapture() {
  const cap = state.capture;
  const key = currentKey();
  const entry = key ? cap.drafts[key] : null;
  if (!key || !entry) return false;
  if (cap.replay[key] && cap.replay[key].sending) return false;

  const sel = cap.selected;
  const prepared = buildReplayRequest(entry.draft, entry.meta);
  const displayName = displayNameOf(sel.kind, sel.id, entry);
  const requestId =
    sel.kind === 'saved' ? sel.id : captureLinkedSavedId(key) || sel.id || prepared.id;

  cap.replay[key] = { sending: true, response: null, error: '', stopped: false, at: Date.now() };
  cap.respSource[key] = 'replay';
  cap.sending = true;
  runtime.captureAbort = new AbortController();
  const signal = runtime.captureAbort.signal;
  const projectId = state.activeProjectId || '';
  const envId = state.activeEnvId || '';
  const userId = state.activeUserId || '';
  try {
    if (syncState.ready && !(await flushSave())) {
      throw new Error(
        syncState.conflict
          ? '环境变量或偏好存在保存冲突，请先处理冲突后再重发'
          : syncState.error || '环境变量尚未保存成功，请先处理后再重发'
      );
    }
    const data = await requestJson('/api/execute', {
      method: 'POST',
      body: {
        request: prepared,
        vars: varsProvider() || {},
        settings: state.settings,
        envId,
        userId,
        meta: {
          projectId,
          requestId: requestId || '',
          name: displayName,
          requestSnapshot: cloneJson(prepared),
        },
      },
      signal,
    });
    if (!data.response) throw new Error(data.error || '请求没有拿到响应');
    applyBackendPatch(data.statePatch, projectId);
    cap.replay[key] = {
      sending: false,
      response: data.response,
      error: data.error || '',
      stopped: false,
      at: Date.now(),
    };
    recordReplayHistory(prepared, data, displayName, requestId, projectId);
    // 抓包重发同样会写一条历史：认领自己的变更号并广播给其它窗口，避免回声重拉
    if (data.historySeq) syncSeq(data.historySeq);
    return true;
  } catch (e) {
    if (isAbortError(e)) {
      cap.replay[key] = { sending: false, response: null, error: '', stopped: true, at: Date.now() };
      return false;
    }
    cap.replay[key] = {
      sending: false,
      response: null,
      error: errorMessage(e),
      stopped: false,
      at: Date.now(),
    };
    return false;
  } finally {
    if (runtime.captureAbort && runtime.captureAbort.signal === signal) {
      runtime.captureAbort = null;
    }
    const cur = cap.replay[key];
    if (cur && cur.sending) cap.replay[key] = { ...cur, sending: false };
    syncSendingFlag();
  }
}

export function stopCaptureReplay() {
  if (runtime.captureAbort) runtime.captureAbort.abort();
}

export function setCaptureRespSource(source) {
  const key = currentKey();
  if (!key) return;
  if (source !== 'captured' && source !== 'replay') return;
  state.capture.respSource[key] = source;
}

export function captureRespSourceOf(key) {
  const value = key ? state.capture.respSource[key] : '';
  return value === 'replay' ? 'replay' : 'captured';
}

// ------------------------------- 测试辅助 -------------------------------

/** 清掉模块内定时器 / 标记（node 测试每个文件都会重新 import，这里给同文件多用例复位） */
export function _resetCaptureForTests() {
  enterToken++;
  stopPolling();
  pollInFlight = false;
  failCount = 0;
  clearPollTimer();
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = 0;
  clearToast();
  if (visibilityBound && typeof document !== 'undefined' && document && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', onVisibilityChange);
  }
  visibilityBound = false;
  runtime.captureAbort = null;
  const base = state.capture;
  Object.assign(base, {
    running: false,
    browserAlive: false,
    browserStarting: false,
    startedAt: 0,
    seq: 0,
    lastError: '',
    needBrowserPath: false,
    items: [],
    saved: [],
    savedDetails: {},
    savedProjectId: '',
    filter: 'all',
    keyword: '',
    selected: { kind: '', id: '' },
    drafts: {},
    respSource: {},
    replay: {},
    sending: false,
    saving: false,
    loadingSaved: false,
    editorHeight: 0,
    pollError: '',
    loaded: false,
    notice: { text: '', tone: '', at: 0 },
  });
}
