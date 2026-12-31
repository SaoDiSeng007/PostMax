// ---------------------------------------------------------------------------
// 自动化步骤的单接口调试：按页面当前配置发送当前这一步的请求
//
// 只做「调试 / 验证」：发的就是当前方案草稿里该步骤的 request 副本（含页面上
// 刚改的 URL / 参数 / 请求头 / 请求体 / 断言 / 提取），结果只挂回该步骤，
// 不跳转、不写历史、不把提取 / 脚本写入落进环境变量（方案运行的变量本来就
// 只在那一轮内部传递，见 RequestEditor 的提取说明）。
// ---------------------------------------------------------------------------
import { clone, state } from './base.js';
import { activePlanTab, planDraft } from './core.js';
import { resolvePlanEnvUser, varsOf } from './env.js';
import { planTimeoutMs, planVarMap } from './plan.js';
import { isAbort, sendErrorText, sendThrough } from './send.js';

/** 还没发过 / 正在收尾时的只读占位，模板读它不会踩空 */
export const EMPTY_STEP_DEBUG = Object.freeze({
  planId: '',
  stepId: '',
  name: '',
  sending: false,
  response: null,
  error: '',
  cancelled: false,
  assertions: [],
  extracts: [],
  consoleEntries: [],
  consoleDropped: 0,
  at: 0,
  finishedAt: 0,
});

const aborts = new Map();

export const stepDebugKey = (planId, stepId) => `${planId}:${stepId}`;

/** 某一步的调试状态；没发过返回只读占位（模板里仍能拿到空数组 / null） */
export function planStepDebugOf(planId, stepId) {
  return state.planStepDebug[stepDebugKey(planId, stepId)] || EMPTY_STEP_DEBUG;
}

/**
 * 当前页面编辑步骤时用的变量表：方案实际环境 + 账号 + 方案自己的变量 + 测试数据列名。
 *
 * 与 AutomationWorkspace 里编辑器高亮 / 变量告示用的是同一套解析（planEnvOverride /
 * plan.envId 等），所以页面显示「有值」的变量发送时也一定带着走。
 */
export function stepDebugVars(plan) {
  const { env, user } = resolvePlanEnvUser(plan);
  const out = { ...varsOf(env, user?.id || ''), ...planVarMap(plan) };
  ((plan?.data?.columns) || []).forEach((col) => {
    if (!(col in out)) out[col] = '';
  });
  return out;
}

/**
 * 发送当前步骤的请求（按页面当前配置）。
 *
 * @param {string} stepId
 * @returns {Promise<boolean>} 有没有拿到响应（前置失败 / 连不上返回 false，原因写进调试状态）
 */
export async function sendPlanStep(stepId) {
  const tab = activePlanTab.value;
  const draft = planDraft.value;
  if (!tab || !draft || !stepId) return false;
  const step = (draft.steps || []).find((s) => s?.id === stepId);
  if (!step || !step.request) return false;

  const planId = draft.id;
  const key = stepDebugKey(planId, stepId);
  if (state.planStepDebug[key]?.sending) return false;

  // 拍下这一刻页面上的配置：发送途中继续改编辑框不影响这次请求与结果归属
  const request = clone(step.request);
  const varsTable = stepDebugVars(draft);
  const settings = { ...(state.settings || {}) };
  const planTimeout = planTimeoutMs(draft);
  if (planTimeout) settings.timeout = planTimeout;

  const startedAt = Date.now();
  state.planStepDebug[key] = {
    planId,
    stepId,
    name: request.name || '',
    sending: true,
    response: null,
    error: '',
    cancelled: false,
    assertions: [],
    extracts: [],
    consoleEntries: [],
    consoleDropped: 0,
    at: startedAt,
    finishedAt: 0,
  };

  const ac = new AbortController();
  aborts.set(key, ac);

  /** 只改这一次发送对应的那份状态（换了步骤 / 被新一次发送顶掉就不动） */
  const patch = (fn) => {
    const entry = state.planStepDebug[key];
    if (!entry || entry.at !== startedAt) return;
    fn(entry);
  };

  let logSeq = 0;
  const onConsole = (_source, phase, run) => {
    const list = [];
    ((run && run.logs) || []).forEach((log) => {
      list.push({
        id: `sd-${startedAt}-${phase}-${++logSeq}`,
        at: Date.now(),
        source: request.name || '未命名请求',
        phase,
        level: log.level || 'log',
        args: log.args || [],
      });
    });
    patch((entry) => {
      if (phase === 'pre') {
        entry.consoleEntries = list;
        entry.consoleDropped = (run && run.droppedLogs) || 0;
      } else {
        entry.consoleEntries = [...(entry.consoleEntries || []), ...list];
        entry.consoleDropped = (entry.consoleDropped || 0) + ((run && run.droppedLogs) || 0);
      }
    });
  };

  try {
    const out = await sendThrough(request, {
      signal: ac.signal,
      // 不关联项目：/api/execute 因此不写历史、不把脚本 / 提取变量写回环境
      projectId: '',
      envId: '',
      userId: '',
      vars: varsTable,
      settings,
      onConsole,
      onStep: (name, r) => {
        if (name === 'response') {
          patch((entry) => { entry.response = r.response; });
        } else if (name === 'checks') {
          patch((entry) => {
            entry.assertions = r.assertions || [];
            entry.extracts = r.extracts || [];
          });
        }
      },
    });
    patch((entry) => {
      entry.response = out.response || null;
      entry.assertions = out.assertions || [];
      entry.extracts = out.extracts || [];
      entry.error = out.error || '';
      entry.cancelled = false;
      entry.sending = false;
      entry.finishedAt = Date.now();
    });
    return !!out.response;
  } catch (e) {
    const aborted = isAbort(e);
    patch((entry) => {
      entry.sending = false;
      entry.finishedAt = Date.now();
      if (aborted) {
        entry.cancelled = true;
        entry.error = '';
      } else {
        entry.error = sendErrorText(request, e, false);
      }
    });
    return false;
  } finally {
    if (aborts.get(key) === ac) aborts.delete(key);
  }
}

/** 停止某一步正在等待的那一次发送（只中止等待，不算失败） */
export function stopPlanStep(stepId, planId = activePlanTab.value?.planId || '') {
  if (!stepId) return;
  const key = stepDebugKey(planId, stepId);
  const ac = aborts.get(key);
  if (ac) ac.abort();
}
