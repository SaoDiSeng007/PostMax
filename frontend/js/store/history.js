// ---------------------------------------------------------------------------
// 历史记录与方案运行记录
//
// 两者都存在后端独立文件里：进来时按项目拉一份会话镜像（见 loadHistory）。
// ---------------------------------------------------------------------------
import { computed } from 'vue';
import { state } from './base.js';
import { activePlanTab, askConfirm, pushConsole } from './core.js';
import { migrateCheckout, reportWriteError } from './persist.js';
import { allPlanRuns, planRunFor } from './planRunner.js';

// ------------------------------- 历史 -------------------------------

/**
 * 一条历史 = 一次调用的快照，两侧都留：
 *
 *   request   原始定义（含 {{变量}}）—— 重放要用它，否则换个环境就发不出去了
 *   detail    后端回来的整份结果（实际发出的请求 + 响应）
 *   assertions / extracts  这一次断言与提取的执行结果 —— 响应区要按「当时」摆出来，
 *     不能等重发才有；请求上配了规则才算「这次跑了」，结果和规则是两回事
 *
 * 光记 method / url / status 是不够的：一个配了 header 和 body 的请求，事后回看
 * 只剩个壳，也说不清当时到底发出去了什么 —— 而那正是「历史」唯一的用处。
 */

/**
 * 响应体落盘的再截一刀。后端那份保留上限是给「当时看」的，这里是要写文件的。
 *
 * 原先 64KB 太容易把 JSON 截成半截 —— 存下来既不能格式化、也不能展开成树，
 * 点开历史只剩一坨原文（实测常见的大列表也就 255KB 上下）。放宽到 256KB：
 * 这个量级的响应能整份留下，默认的 JSON 视图才有意义；再大的仍只留开头一段。
 */
const HISTORY_BODY_LIMIT = 256 * 1024;

export const activeHistory = computed(
  () => state.history.find((h) => h.id === state.activeHistoryId) || null
);

/**
 * 一条历史里断言 / 提取的结果，给详情的响应区用。
 *
 * 新记录：发送那一刻就存下来了。老记录：后端 /api/history 已按当时留存的响应
 * 和请求规则补算好并带上 checksRebuilt 标记（见 backend/history.py with_checks），
 * 前端只负责渲染。连响应都没留下（更早的摘要记录）后端给空数组。
 *
 * @returns {{assertions: Array, extracts: Array, rebuilt: boolean}} rebuilt 表示是补算的
 */
export function historyChecks(entry) {
  if (!entry) return { assertions: [], extracts: [], rebuilt: false };
  return {
    assertions: Array.isArray(entry.assertions) ? entry.assertions : [],
    extracts: Array.isArray(entry.extracts) ? entry.extracts : [],
    rebuilt: !!entry.checksRebuilt,
  };
}

export function clipHistory(result) {
  const body = result.body || '';
  const clipped = body.length > HISTORY_BODY_LIMIT;
  if (!clipped) return result;
  // 后端截的是「太大不往下传」，这里截的是「太大不落盘」，两件事各自标记
  return { ...result, body: body.slice(0, HISTORY_BODY_LIMIT), bodyClipped: true };
}

/**
 * 点一条历史：右侧看这条记录本身。
 *
 * 以前这里顺手把对应的请求也打开了。但当前页面是历史页，右侧那条分支根本不显示
 * 编辑器 —— 点下去什么都不会发生，只有左栏高亮变了一下。历史是「发生过什么」的
 * 只读快照，跟「这个请求现在长什么样」是两回事；想再发一次，直接点详情里的「发送」。
 *
 * 列表现在只拉摘要（每条完整记录带响应体，后端最多留 256KB/条），
 * 所以点开时要去后端取那条的完整内容（loadHistoryDetail）。
 */
/** 最新一次详情查看的令牌：切到新记录（哪怕已缓存）也会作废旧的在飞请求 */
let detailLoadToken = 0;

export function openHistory(entry) {
  if (!entry) return;
  const previousId = state.activeHistoryId;
  detailLoadToken += 1;
  state.activeHistoryId = entry.id;
  // 切走就收掉上一条的重字段（包括刚发完那条），会话里最多留一份详情
  if (previousId && previousId !== entry.id) releaseDetail(previousId);
  if (entry.detail) return; // 已经有完整内容了（刚发完或已加载的那条）
  loadHistoryDetail(entry.id);
}

/**
 * 按 id 取一条历史的完整内容（请求定义 + 响应体 + 断言 / 提取结果）。
 *
 * 取回来后把上一条的重字段收起来：会话里同时只留一条完整记录，
 * 翻一屏历史不会把几十兆响应体全攒在内存里。
 */
export async function loadHistoryDetail(id, previousId = '') {
  if (!id) return null;
  const projectId = state.activeProjectId;
  const token = ++detailLoadToken;
  setDetailLoading(id, true);
  try {
    const res = await fetch(`/api/history/${encodeURIComponent(id)}`);
    if (!res.ok) return null;
    const data = await res.json().catch(() => ({}));
    const entry = data.entry;
    if (!entry) return null;
    // 等待期间切了项目，或之后又查看了别的记录：迟到的旧响应直接丢弃，
    // 不混进别的项目的列表，也不在会话里多留一份 detail
    if (token !== detailLoadToken || state.activeProjectId !== projectId) return null;
    applyHistoryEntry(entry);
    if (previousId && previousId !== id) releaseDetail(previousId);
    return entry;
  } catch {
    return null;
  } finally {
    setDetailLoading(id, false);
  }
}

/** 把后端取回来的完整条目并进会话镜像 */
function applyHistoryEntry(entry) {
  const list = state.history || [];
  const index = list.findIndex((h) => h && h.id === entry.id);
  if (index >= 0) {
    list[index] = { ...list[index], ...entry };
    return;
  }
  list.unshift(entry);
  state.history = list.slice(0, 200);
}

/**
 * 把某条记录的重字段收起来（只留摘要）。
 *
 * 只收「后端 history 表里有」的条目 —— 后端给的 id 一律 h- 前缀。
 * 抓包重发之类只活在会话里的记录不能收：收了它就再也回不来了。
 */
function releaseDetail(id) {
  if (!id) return;
  const list = state.history || [];
  const index = list.findIndex((h) => h && h.id === id);
  if (index < 0) return;
  const prev = list[index];
  if (!prev || !prev.detail) return;
  if (!String(prev.id || '').startsWith('h-')) return;
  list[index] = { ...prev, detail: undefined, request: undefined };
}

/** 标记「正在取这条的完整内容」（详情区据此显示载入中） */
function setDetailLoading(id, on) {
  const list = state.history || [];
  const index = list.findIndex((h) => h && h.id === id);
  if (index < 0) return;
  if (on) list[index] = { ...list[index], detailLoading: true };
  else list[index] = { ...list[index], detailLoading: false };
}

export function clearHistory() {
  if (!state.history.length) return;
  askConfirm('清空历史', `确定清空全部 ${state.history.length} 条历史记录吗？`, async () => {
    const projectId = state.activeProjectId;
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    try {
      const res = await fetch(`/api/history${qs}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      // 等响应期间切了项目就不要清别人项目的会话镜像
      if (state.activeProjectId !== projectId) return;
      state.history = [];
      state.activeHistoryId = '';
    } catch (e) {
      reportWriteError(e, '清空历史失败');
    }
  }, '确定');
}

/**
 * 从后端拉当前项目的接口历史（独立文件 data/history.json）到会话镜像。
 * 切项目 / 启动 / 导入后调用；后端没连上时保留现有列表。
 *
 * 只拉**摘要**（方法 / 地址 / 状态 / 耗时 / 名字）：完整的一条带着响应体，
 * 后端每条最多留 256KB，200 条就是几十兆 —— 列表页一个字节都用不上。
 * 点开哪条，再按 id 取那条的完整内容（见 loadHistoryDetail）。
 */
export async function loadHistory(projectId = state.activeProjectId) {
  if (!projectId) {
    state.history = [];
    state.activeHistoryId = '';
    return;
  }
  try {
    const res = await fetch(`/api/history?summary=1&projectId=${encodeURIComponent(projectId)}`);
    if (!res.ok) return;
    const data = await res.json();
    const entries = Array.isArray(data.entries) ? data.entries : [];
    entries.forEach((entry) => {
      if (entry) migrateCheckout(entry.request);
    });
    // 请求回来时可能已经切走了项目：这份结果作废
    if (state.activeProjectId !== projectId) return;
    // 拉取期间本地新追加的（刚发的请求）以 id 为界保留，别被这份快照盖掉
    const fetchedIds = new Set(entries.map((e) => e && e.id));
    // 摘要刷新不抹掉本地已有的详情：刚发完那条的响应体不能因为一次列表刷新就没了
    const prevById = new Map();
    (state.history || []).forEach((h) => {
      if (h && h.id) prevById.set(h.id, h);
    });
    const merged = entries.map((entry) => {
      const prev = prevById.get(entry && entry.id);
      if (!prev) return entry;
      // 以旧条目打底再盖新摘要：摘要接口不返回 assertions / extracts / checksRebuilt，
      // 只挑 detail/request 保留会把这三项抹掉，之后 openHistory 见 detail 还在又不会补拉
      return {
        ...prev,
        ...entry,
        detail: prev.detail ?? entry.detail,
        request: prev.request ?? entry.request,
      };
    });
    const keep = (state.history || []).filter(
      (h) => h && h.projectId === projectId && !fetchedIds.has(h.id)
    );
    state.history = [...keep, ...merged].sort(
      (a, b) => (Number(b?.at) || 0) - (Number(a?.at) || 0)
    );
    if (state.activeHistoryId && !state.history.some((h) => h && h.id === state.activeHistoryId)) {
      state.activeHistoryId = '';
    }
  } catch {
    // 后端没连上：保留现有列表，顶栏已有提示
  }
}

/**
 * 清空「自动化运行」的历史。
 *
 * 只清运行记录，不动方案本身 —— 和清空接口历史一个道理：删的是「发生过什么」，
 * 不是产生这份记录的东西。会话里那份带响应体的缓存也一起清：留着的话报告页
 * 还翻得到刚删掉的那几次，「清空了怎么还在」比不清更让人糊涂。
 *
 * **正在跑的那一份除外**：引擎还在往它上面写，删了这一轮就没地方落结果了。
 */
export function clearPlanRunHistory() {
  const total = allPlanRuns.value.length;
  if (!total) return;
  askConfirm('清空运行历史', `确定清空全部 ${total} 条运行记录吗？`, async () => {
    const projectId = state.activeProjectId;
    // keepActive=1：正在跑的那一轮不中断，它跑完还会把自己的记录写回来
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}&keepActive=1` : '?keepActive=1';
    try {
      const res = await fetch(`/api/plan-runs${qs}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (state.activeProjectId !== projectId) return;
      state.planRuns = {};

      const running = state.planRunning ? state.planRunningId : '';
      Object.keys(state.planRunCache).forEach((planId) => {
        if (planId !== running) delete state.planRunCache[planId];
      });

      state.activeHistoryRunPlanId = '';
      state.activeHistoryRunAt = 0;
      // 报告页摊开的那份可能刚被清掉：收回「这个方案现在该显示的那一份」
      state.planRun = planRunFor(running || activePlanTab.value?.planId);
    } catch (e) {
      reportWriteError(e, '清空运行历史失败');
    }
  }, '确定');
}

/**
 * 前置脚本报错里最常见的一条：想拿响应。
 *
 * 前置阶段确实没有 response（还没发出去），但浏览器原样抛出来的是一句
 * 「Cannot read properties of undefined (reading 'json')」—— 看着像工具坏了，
 * 实际上只是写错了位置。把「该去哪儿写」直接补在错误后面。
 */
function preErrorHint(message) {
  const text = String(message || '');
  // 沙箱自己已经说清楚了（见 backend/engine/sandbox.js 的 pm.response getter），别重复
  if (text.includes('前置脚本拿不到响应')) return text;
  if (/response/i.test(text)) {
    return text + '（前置脚本拿不到响应；要用响应里的值得写到「后置脚本」）';
  }
  return text;
}

/** 脚本执行结果里要落进结果对象/界面那几项 */
export const pickRun = (run) => ({
  ok: run.ok,
  error: run.error,
  logs: run.logs,
  droppedLogs: run.droppedLogs,
  changes: run.changes,
  removals: run.removals,
});

/**
 * 方案运行里：把一次脚本执行挂到某一步上（报告里就地看），
 * 同时进会话控制台（汇总看）。`entry.scripts` 不在 STEP_KEEP 里 —— 不落盘。
 */
export function attachScriptRun(entry, phase, run, planLabel) {
  if (!entry.scripts) entry.scripts = { pre: null, post: null };
  entry.scripts[phase] = pickRun(run);
  pushConsole(`${planLabel} · 第${entry.no}步`, phase, run);
}

