// ---------------------------------------------------------------------------
// 方案运行 —— 后端任务客户端
//
// 调度（并发 / 间隔 / 重试 / 暂停 / 停止 / 只重跑失败的）全在后端
// （backend/engine/plan_runner.py + backend/jobs.py）。这里只负责：
//   · 启动任务（先 flushSave 把方案存盘，后端从 data.json 读权威数据）
//   · 轮询 GET /api/plan-runs/{jobId}?sinceSeq=N，把新快照放进 state.planRun
//   · 把新出现的脚本日志推进控制台
//   · 暂停 / 恢复 / 停止 / 只重跑失败的 各打一个接口
//   · 历次运行列表从 GET /api/plan-runs 取，页面刷新后靠 /active 接上
// ---------------------------------------------------------------------------
import { computed } from 'vue';
import { runtime } from './runtime.js';
import { clone, state, uid } from './base.js';
import { flushSave, reportWriteError, syncSeq, syncState } from './persist.js';
import * as repo from './repo.js';
import {
  activePlanTab,
  askAlert,
  askConfirm,
  clearConsole,
  planDraft,
  planRunFor,
  plans,
  pushConsole,
  stepSourceMissing,
} from './core.js';

// planRunFor 的实现搬到了 core.js（dropPlanTab 也要用），这里保持原来的导出位置
export { planRunFor };

/** 一轮超过这么多请求时后端回 409 too-many-requests，确认后 force 重发 */
export const BIG_RUN_ROWS = 1000;

const POLL_MS = 350;

/** planId -> jobId：正在跑的那个任务（页面刷新后从 /active 接上） */
const runningJobs = new Map();

/** jobId -> 已推过控制台的日志条数：键 `${stepKey}|${phase}` -> count */
const logged = new Map();

/** 当前轮询句柄（按 jobId） */
const pollers = new Map();

function jobErrorMessage(data, fallback) {
  return (data && data.error) || fallback || '操作失败';
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

export const activePlanRunning = computed(() => {
  const planId = activePlanTab.value?.planId;
  return !!planId && state.planRunning && state.planRunningId === planId;
});

export const activePlanRun = computed(() => planRunFor(activePlanTab.value?.planId));

export function openPlanRunPage() {
  if (!activePlanTab.value) return;
  state.planRunPage = true;
}

export function closePlanRunPage() {
  state.planRunPage = false;
}

export const planRunHistory = computed(() => {
  const planId = activePlanTab.value?.planId;
  if (!planId) return [];
  const cached = state.planRunCache[planId];
  const saved = state.planRuns[planId] || [];
  return cached ? [cached, ...saved.filter((r) => r.at !== cached.at)] : saved;
});

export const sessionPlanRun = computed(() => {
  const planId = activePlanTab.value?.planId;
  if (!planId) return null;
  return state.planRunCache[planId] || null;
});

export const planRunIndex = computed(() => {
  const at = state.planRun?.at;
  const index = planRunHistory.value.findIndex((r) => r.at === at);
  return index < 0 ? 0 : index;
});

export const allPlanRuns = computed(() => {
  const names = new Map((plans.value || []).map((p) => [p.id, p.name]));
  const out = [];
  Object.entries(state.planRuns || {}).forEach(([planId, list]) => {
    if (!names.has(planId)) return;
    (list || []).forEach((r) => {
      if (!r?.at) return;
      out.push({ key: `${planId}@${r.at}`, planId, planName: names.get(planId), at: r.at, run: r });
    });
  });
  out.sort((a, b) => b.at - a.at);
  return out;
});

export const historyRun = computed(() => {
  const planId = state.activeHistoryRunPlanId;
  const at = state.activeHistoryRunAt;
  if (!planId || !at) return null;
  const list = state.planRuns[planId] || [];
  if (!list.some((r) => r.at === at)) return null;
  const live = state.planRunCache[planId];
  const run = live && live.at === at ? live : list.find((r) => r.at === at);
  const plan = plans.value.find((p) => p.id === planId);
  return { run, planId, planName: plan?.name || '（方案已删除）' };
});

export function openHistoryRun(planId, at) {
  state.activeHistoryRunPlanId = planId;
  state.activeHistoryRunAt = at;
}

export function setHistoryTab(tab) {
  state.historyTab = tab === 'run' ? 'run' : 'req';
}

export function showPlanRun(index) {
  if (activePlanRunning.value) return;
  state.planRun = planRunHistory.value[index] || state.planRun;
}

// ------------------------------- 列表 / 接续 -------------------------------

/** 从后端刷新当前项目的方案运行记录（落盘的） */
export async function refreshPlanRuns(projectId = state.activeProjectId) {
  if (!projectId) {
    state.planRuns = {};
    return;
  }
  try {
    const res = await fetch(`/api/plan-runs?projectId=${encodeURIComponent(projectId)}`);
    if (!res.ok) return;
    const data = await readJson(res);
    // 等响应期间用户已切到别的项目：这份运行记录不能盖到当前项目的会话镜像上
    if (state.activeProjectId !== projectId) return;
    state.planRuns = data.runs && typeof data.runs === 'object' ? data.runs : {};
    // 列表里出现了刚跑完的某次：会话缓存那份如果更完整（带响应体）就别动它
    Object.entries(state.planRuns).forEach(([planId, list]) => {
      const live = state.planRunCache[planId];
      const first = list?.[0];
      if (first && live && live.at === first.at && live.finishedAt) return;
    });
  } catch {
    // 后端没连上：保留旧缓存，顶栏已有提示
  }
}

function setRunning(planId, jobId) {
  if (jobId) runningJobs.set(planId, jobId);
  else runningJobs.delete(planId);
  state.planRunning = !!jobId;
  state.planRunningId = jobId ? planId : '';
  if (!jobId) state.planPaused = false;
}

/** 把任务快照挂成「当前这次运行」 */
function applyRun(planId, run, paused = false) {
  if (!run) return;
  state.planRun = run;
  state.planRunCache[planId] = run;
  if (typeof paused === 'boolean') state.planPaused = paused;
}

/** 把这次运行里新出现的脚本日志推进控制台（轮询多次只推一次） */
function pushNewLogs(run) {
  const planLabel = run.planName || '未命名方案';
  const pushEntry = (entry, stepKey) => {
    if (!entry || !entry.scripts) return;
    const no = entry.no;
    ['pre', 'post'].forEach((phase) => {
      const rec = entry.scripts[phase];
      if (!rec || !Array.isArray(rec.logs) || !rec.logs.length) return;
      const key = `${stepKey}|${phase}`;
      const seen = logged.get(run.jobId)?.get(key) || 0;
      if (rec.logs.length <= seen) return;
      if (!logged.has(run.jobId)) logged.set(run.jobId, new Map());
      logged.get(run.jobId).set(key, rec.logs.length);
      pushConsole(`${planLabel} · 第${no}步`, phase, { ...rec, logs: rec.logs.slice(seen) });
    });
  };
  (run.rows || []).forEach((row, r) => {
    (row?.steps || []).forEach((entry, s) => {
      if (entry) pushEntry(entry, `${r}:${s}`);
    });
  });
  (run.shared || []).forEach((entry, s) => {
    if (entry) pushEntry(entry, `-1:${s}`);
  });
}

function stopPolling(jobId) {
  const timer = pollers.get(jobId);
  if (timer) clearTimeout(timer);
  pollers.delete(jobId);
}

/** 拉一次带响应体的完整结果（任务结束 / 刷新后接上已结束任务时用） */
async function fetchFull(jobId) {
  try {
    const res = await fetch(
      `/api/plan-runs/${encodeURIComponent(jobId)}?include=responses`
    );
    if (!res.ok) return;
    const data = await readJson(res);
    if (data.run) return data.run;
  } catch {
    // 忽略：列表还有精简版可看
  }
  return null;
}

function pollOnce(planId, jobId, seq) {
  if (pollers.get(jobId) === 'stopped') return;
  const tick = async () => {
    let data = null;
    try {
      const res = await fetch(
        `/api/plan-runs/${encodeURIComponent(jobId)}?sinceSeq=${encodeURIComponent(seq)}`
      );
      if (res.status === 404) {
        stopPolling(jobId);
        if (runningJobs.get(planId) === jobId) setRunning(planId, '');
        return;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      data = await readJson(res);
    } catch {
      // 网络抖动：下一轮再问
      schedule();
      return;
    }
    if (data.unchanged) {
      if (typeof data.paused === 'boolean') state.planPaused = data.paused;
      schedule();
      return;
    }
    seq = data.seq;
    const run = data.run;
    applyRun(planId, run, !!data.paused);
    pushNewLogs(run);
    if (run.status !== 'running') {
      stopPolling(jobId);
      if (runningJobs.get(planId) === jobId) setRunning(planId, '');
      logged.delete(jobId);
      // 顺带把带响应体的完整结果拿回来（会话里还能点开看）
      const full = await fetchFull(jobId);
      if (full) {
        state.planRunCache[planId] = full;
        if (state.planRun?.jobId === jobId) state.planRun = full;
      }
      refreshPlanRuns();
      return;
    }
    schedule();
  };
  const schedule = () => {
    if (pollers.get(jobId) === 'stopped') return;
    pollers.set(jobId, setTimeout(tick, POLL_MS));
  };
  schedule();
}

/**
 * 接上一个任务：设「运行中」并开始轮询。
 * @param {Object} payload 接口返回（含 run / seq / paused）
 */
function attach(planId, jobId, payload, { openPage = true, polling = true } = {}) {
  const run = payload?.run;
  if (!run) return;
  let seq = typeof payload.seq === 'number' ? payload.seq : 0;
  setRunning(planId, jobId);
  applyRun(planId, run, !!payload.paused);
  state.planRunPage = openPage ? true : state.planRunPage;
  if (!polling) return;
  if (run.status === 'running') {
    // 同一任务的旧轮询先停掉，避免两路同时写
    stopPolling(jobId);
    pollers.set(jobId, true);
    pollOnce(planId, jobId, seq);
  } else {
    setRunning(planId, '');
    if (!logged.has(jobId)) logged.set(jobId, new Map());
    pushNewLogs(run);
  }
}

/**
 * 页面加载 / 切换方案 / 刷新后：问后端这个方案有没有活跃任务，有就接上。
 * 已结束但结果还在后端内存里的，也把带响应体的那份取回来。
 */
export async function syncActivePlanRun(planId = activePlanTab.value?.planId) {
  const projectId = state.activeProjectId;
  if (!projectId || !planId) return;
  try {
    const res = await fetch(
      `/api/plan-runs/active?projectId=${encodeURIComponent(projectId)}&planId=${encodeURIComponent(planId)}`
    );
    if (!res.ok) return;
    const data = await readJson(res);
    const job = data.job;
    if (!job || !job.run) return;
    if (job.status === 'running') {
      if (runningJobs.get(planId) === job.jobId) return; // 已经在轮询了
      attach(planId, job.jobId, job, { openPage: false, polling: true });
      return;
    }
    // 已结束、但后端内存里还有完整结果：取一次带响应体的
    const full = await fetchFull(job.jobId);
    const run = full || job.run;
    if (!run) return;
    state.planRunCache[planId] = run;
    if (activePlanTab.value?.planId === planId) state.planRun = run;
  } catch {
    // 后端没起来：忽略
  }
}

// ------------------------------- 启动 / 控制 -------------------------------

/** 运行前把方案草稿存到后端（后端跑的是库里的权威数据） */
async function saveActivePlanBeforeRun() {
  const tab = activePlanTab.value;
  if (!tab) return true;
  if (tab.draftRev === tab.savedRev) return true;
  const project = state.projects.find((p) => p.id === state.activeProjectId);
  const list = project?.plans || [];
  const index = list.findIndex((p) => p.id === tab.planId);
  const baseRev = typeof tab.planRev === 'number'
    ? tab.planRev
    : (index >= 0 ? list[index].rev : undefined);
  const sent = clone(tab.draft);
  const sentDraftRev = tab.draftRev;
  try {
    const res = await repo.savePlan(tab.planId, sent, baseRev);
    const saved = res.plan || sent;
    if (index >= 0) list[index] = saved;
    else list.push(saved);
    if (saved && typeof saved.rev === 'number') tab.planRev = saved.rev;
    tab.baseline = sent;
    tab.savedRev = sentDraftRev;
    syncSeq(res.seq);
    return true;
  } catch (e) {
    reportWriteError(e, '保存方案失败');
    return false;
  }
}

/** 运行前：方案草稿先存库，再把挂起的环境 / 偏好自动保存写掉 */
async function flushBeforeRun() {
  if (!(await saveActivePlanBeforeRun())) {
    if (syncState.conflict) {
      askAlert('方案还没存到磁盘', '当前数据有冲突（另一个窗口也改过），先处理顶部那条提示再运行。');
    } else {
      askAlert('方案保存失败', syncState.error || '保存失败');
    }
    return false;
  }
  const started = await flushSave();
  if (runtime.saving) await runtime.saving;
  if (syncState.conflict) {
    askAlert('方案还没存到磁盘', '当前数据有冲突（另一个窗口也改过），先处理顶部那条提示再运行。');
    return false;
  }
  if (!started && !syncState.ready) {
    askAlert('连不上后端', '读不到存档，先确认 PostMax 后端在运行。');
    return false;
  }
  if (syncState.error) {
    askAlert('方案保存失败', syncState.error);
    return false;
  }
  return true;
}

async function startRun(force, mode, rerunOf) {
  const draft = planDraft.value;
  if (!draft || state.planRunning) return;
  const usable = (draft.steps || []).filter((s) => s.enabled && !stepSourceMissing(s));
  if (!usable.length) return;

  if (!(await flushBeforeRun())) return;

  clearConsole();

  let res = null;
  let data = {};
  try {
    res = await fetch('/api/plan-runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: state.activeProjectId,
        planId: draft.id,
        mode,
        rerunOf: rerunOf || '',
        envId: state.planEnvOverride || draft.envId || '',
        userId: state.planUserOverride || draft.userId || '',
        force: force === true,
      }),
    });
    data = await readJson(res);
  } catch (e) {
    askAlert('启动运行失败', (e && e.message) || String(e));
    return;
  }

  if (res.status === 409 && data.code === 'too-many-requests') {
    askConfirm(
      '这一轮要发很多请求',
      `一共约 ${data.totalCalls} 个请求：${data.stepCount} 个步骤，其中 ${data.eachCount} 个按 ${data.dataRows} 行重复（各步骤的循环次数已计入）。\n` +
        '先用测试数据页上的「运行前 N 行」试几行，通常更稳妥。',
      () => startRun(true, mode, rerunOf),
      '仍要全部运行'
    );
    return;
  }
  if (res.status === 409 && data.code === 'already-running' && data.jobId) {
    await syncActivePlanRun(draft.id);
    return;
  }
  if (!res.ok) {
    askAlert('启动运行失败', jobErrorMessage(data, `HTTP ${res.status}`));
    return;
  }

  const run = data.run;
  if (!run?.jobId) return;
  attach(draft.id, run.jobId, data, { openPage: true, polling: true });
}

/**
 * 跑方案（完整跑一轮）。
 * @param {boolean} [force] 跳过「请求数很多」的确认（用户已经点过一次了）
 */
export async function runPlan(force = false) {
  return startRun(force === true, 'full', '');
}

/** 只重跑失败的：当前这次运行的 jobId 当 rerunOf，后端算出目标与依赖链 */
export async function rerunFailedPlan() {
  const draft = planDraft.value;
  if (!draft || state.planRunning) return;
  const run = state.planRun;
  const jobId = run?.jobId;
  if (!jobId) {
    askAlert('不能只重跑失败的', '这次运行缺少任务标识（可能是较早版本的记录）。请先完整跑一轮，之后再重跑失败项。');
    return;
  }
  return startRun(false, 'rerun-failed', jobId);
}

async function postControl(path, fallback) {
  const planId = state.planRunningId || activePlanTab.value?.planId;
  const jobId = runningJobs.get(planId) || state.planRunCache[planId]?.jobId || state.planRun?.jobId;
  if (!jobId) return false;
  try {
    const res = await fetch(`/api/plan-runs/${encodeURIComponent(jobId)}/${path}`, {
      method: 'POST',
    });
    if (!res.ok) {
      const data = await readJson(res);
      if (res.status !== 404) askAlert('操作失败', jobErrorMessage(data, `HTTP ${res.status}`));
      return false;
    }
    return true;
  } catch (e) {
    askAlert('操作失败', (e && e.message) || String(e));
    return false;
  }
}

export function pausePlan() {
  if (!state.planRunning || state.planPaused) return;
  state.planPaused = true;
  postControl('pause');
}

export function resumePlan() {
  if (!state.planPaused) return;
  state.planPaused = false;
  postControl('resume');
}

export function stopPlan() {
  if (state.planPaused) state.planPaused = false;
  postControl('cancel');
}
