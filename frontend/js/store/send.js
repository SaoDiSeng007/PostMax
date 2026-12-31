// ---------------------------------------------------------------------------
// 发请求：发送流水线、单独运行脚本、编辑页再发一次
//
// 整条流水线（前置脚本 → 转发 → 断言 → 提取 → 后置脚本）在后端执行，
// 这里只负责调用 /api/execute、把结果摆进 state 与历史。
// ---------------------------------------------------------------------------
import { requestInfo } from '../api.js';
import { requestVarNames } from '../planSteps.js';
import { buildVarCatalog, VAR_STATUS, varEntryOf } from '../varCatalog.js';
import { isBuiltinVar } from '../varsuggest.js';
import { clone, state, uid } from './base.js';
import { activeRequest, activeTab, clearConsole, consoleLog, pushConsole } from './core.js';
import { vars } from './env.js';
import { clipHistory, pickRun } from './history.js';
import { applyBackendPatch, flushSave, saveState, syncSeq, syncState } from './persist.js';
import { projectVarDecls, publicScripts, scriptOf } from './publicScript.js';
import { runtime } from './runtime.js';
import { saveTabNow } from './tabs.js';
import { tabIsDirty } from './tabState.js';

// ------------------------------- 发请求 -------------------------------

/**
 * 正在飞的那一次发送。点「停止」就是把它叫停。
 *
 * 为什么要有：方案运行本来就收 signal（「停止」在用），单个请求却没接上 ——
 * 打到一个连不上的地址只能干等超时，界面上那颗按钮还一直是灰的。
 *
 * 注意只能叫停**等待**：请求可能已经发给上游了，这里只是不再等它回来
 * （前端一断开，这次响应就丢掉了）。
 */
/** 叫停正在发送的那一次。没在发就什么都不做 */
export function stopSend() {
  runtime.sendAbort?.abort();
}

/**
 * 叫停历史详情里正在发的那一次。
 *
 * 和 stopSend 分开：两边各有一只中止器，在历史页点「停止」不该顺手把接口页
 * 那个在飞的请求也断掉。
 */
export function stopHistorySend() {
  runtime.historyAbort?.abort();
}

/**
 * 一次发送失败时给用户的那句话。
 *
 * 请求没成功 / 没回来时，后置脚本根本不会执行。只报接口错误的话，写了 env.set
 * 的人看到「环境里没有」会以为脚本坏了 —— 其实那段代码一次都没跑。
 *
 * @param {Object} request 发的是哪份请求
 * @param {Error} e
 * @param {boolean} canRunScript 界面上有没有可以单独跑脚本的「运行」按钮
 *   （历史详情里没有：那段脚本只跟着「发送」跑）
 */
export function sendErrorText(request, e, canRunScript = true) {
  const message = e?.message || String(e);
  if (!request.afterScript && !request.postScriptId) return message;
  return (
    message +
    '（请求没成功，后置脚本没有执行' +
    (canRunScript ? '；可在「后置脚本」里点「运行」单独验证' : '') +
    '）'
  );
}

/**
 * 发送前的缺口盘点：前置脚本跑完、变量表已经落定，这时还缺的就是这次真缺的。
 *
 * 编辑器顶上的告示是「编辑时」的判断（本请求前置会写就先不拦）；
 * 这里是「发送时」的判断 —— 前置能写的都写完了，再缺就没有机会了。
 * 两边口径差这一步是关键：编辑时说「会写入」、发送时说「还是没值」，
 * 两条信息才对得上 —— 只留编辑时那条，用户会以为发送时也替他跑了。
 *
 * 变量名按 enabledOnly 收（真正会发出去的那些行），内置变量不算缺口，
 * 测试数据列（编辑时本来就没值）也不算。每条带上目录里的人话（产出者 /
 * 为什么来不及 / 去哪儿配），响应区照单列出。
 *
 * vars / decls 可注入：测试不想先造一套 store 状态。
 *
 * @param {Object} request
 * @param {{vars?:Object, decls?:Array}} [scope]
 * @returns {Array<{name:string, status:string, desc:string}>}
 */
export function unresolvedBeforeSend(request, scope = {}) {
  const catalog = buildVarCatalog({
    vars: scope.vars ?? vars.value,
    decls: (scope.decls ?? projectVarDecls.value).map((d) =>
      // 项目级扫描不带 own（那是编辑器草稿才有的视角）。发送时要分清「谁写的」：
      // 本请求自己的提取 / 后置在这次响应之后才跑，报「来不及」；
      // 报成「别的脚本还没运行」会让人以为先去跑点别的就能救回来
      d.ref && d.ref === request.id ? { ...d, own: true } : d
    ),
  });
  const out = [];
  const seen = new Set();
  requestVarNames(request, { enabledOnly: true, publicScripts: scope.publicScripts ?? publicScripts.value }).forEach((name) => {
    if (seen.has(name)) return;
    seen.add(name);
    if (isBuiltinVar(name)) return;
    const entry = varEntryOf(catalog, name);
    // 有值 / 测试数据列（编辑时本来就没值）都不算这次的缺口
    if (entry.status === VAR_STATUS.READY || entry.status === VAR_STATUS.PLACEHOLDER) return;
    // missing 的目录条目没有产出者可说，补一句去哪儿配
    out.push({
      name,
      status: entry.status,
      desc: entry.desc || '当前环境和账号里都没有这个名字',
    });
  });
  return out;
}

/**
 * 一次「发送」的完整流水线：前置脚本 → 请求 → 断言 → 提取 → 后置脚本。
 *
 * 接口页的「发送」和历史记录里的「再发一次」走的都是这一条路 —— 断言怎么判、
 * 提取往哪写、脚本什么时候跑，两边只能有一套口径，各写一遍迟早跑偏。
 *
 * 这里只管算：不碰 state.response 这些界面状态，整包返回，由调用方决定摆到哪儿。
 *
 * @param {Object} request 按哪一份请求发（调用方保证是独立副本）
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal] 叫停这次等待
 * @param {Function} [options.onStep] 中途状态：'pre' 前置脚本跑完（含写入）/
 *   'response' 响应到了 / 'checks' 断言和提取算完了 / 'post' 后置脚本跑完了。
 *   界面要靠它尽早有东西看；不传就只拿最后那份。
 * @returns {Promise<{response: Object|null, assertions: Array, extracts: Array,
 *   writes: Array, pre: Object|null, post: Object|null, error: string,
 *   unresolved: Array}>}
 */
/** 这次失败是不是「我们自己点停止」造成的（AbortController.abort / fetch 被中断） */
const isAbort = (e) =>
  !!e && (e.name === 'AbortError' || e.code === 20 || /aborted|abort/i.test(String(e.message || '')));

export { isAbort };

export async function sendThrough(
  request,
  {
    signal, onStep, projectId: optPid, envId: optEnvId, userId: optUserId,
    settings: optSettings, onConsole, vars: optVars,
  } = {}
) {
  const step = onStep || (() => {});
  // 自定义 console 输出收集（自动化步骤调试用它把日志挂到该步骤上，不混进全局控制台）
  const emitConsole = typeof onConsole === 'function' ? onConsole : pushConsole;
  // 锁定发起那一刻的项目 / 环境 / 账号：发送途中用户切换选中项也不改这次写回落点
  const projectId = optPid !== undefined ? optPid : state.activeProjectId || '';
  const envId = optEnvId !== undefined ? optEnvId : state.activeEnvId || '';
  const userId = optUserId !== undefined ? optUserId : state.activeUserId || '';
  const varsTable = optVars || vars.value;
  const source = request.name || '未命名请求';
  const out = {
    response: null,
    assertions: [],
    extracts: [],
    writes: [],
    pre: null,
    post: null,
    error: '',
    /** 后端变量写回落库结果 { applied, persisted, message } */
    writeStatus: null,
    /** 发送前仍没有值的变量（缺口盘点，见 unresolvedBeforeSend） */
    unresolved: [],
    /** 后端写入历史后的条目 id（有项目时才有） */
    historyId: '',
    /** 后端落库后的权威历史条目（前端不再自己编时间戳 / projectId） */
    historyEntry: null,
    /** 后端写入历史时记下的变更序号，用来认领自己的回声、广播给其它窗口 */
    historySeq: 0,
  };

  // 脚本解析、前置 / 转发 / 断言 / 提取 / 后置、变量写回全在后端：
  // 公共脚本草稿 → 公共脚本库 → 自定义由后端 script_source.script_of 统一解析，
  // 写回按归属规则直接落库，返回 writes 与 statePatch。
  let data = {};
  try {
    // 发送前先把防抖队列里的环境 / 偏好改动落库：脚本基于的环境与库里的 rev 一致，
    // 后续变量写回 patch 与自动保存也不会互相顶掉
    if (syncState.ready) {
      const okSave = await flushSave();
      if (!okSave) {
        throw new Error(
          syncState.conflict
            ? '环境变量或偏好存在保存冲突，请先处理冲突后再发送'
            : syncState.error || '环境变量尚未保存成功，请先处理后再发送'
        );
      }
    }
    const res = await fetch('/api/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request,
        publicScripts: publicScripts.value,
        vars: varsTable,
        settings: optSettings || state.settings,
        envId,
        userId,
        meta: {
          projectId,
          requestId: request.id || '',
          name: request.name || '',
          requestSnapshot: clone(request),
        },
      }),
      signal,
    });
    data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  } catch (e) {
    // 取消（AbortError）原样抛给调用方；其它错误也抛，由调用方决定怎么提示
    if (isAbort(e)) throw e;
    // fetch 自己抛 TypeError 只有一个意思：根本没连上本地后端（HTTP 层的错在
    // 上面已经包成带 data.error 的 Error 了）。最常见的是「重新打包 / 重启之后，
    // 浏览器里那个页面还开着」—— 原文 Failed to fetch 摆到界面上没人看得懂，
    // 换成人话，直接告诉他该干什么
    if (e instanceof TypeError) {
      throw new Error('连不上本地后端：PostMax 可能已经关了或正在重启。重新启动 PostMax 后刷新本页，再点发送。');
    }
    throw e instanceof Error ? e : new Error(String(e));
  }
  out.historyId = data.historyId || '';
  out.historyEntry = data.historyEntry || null;
  out.historySeq = data.historySeq || 0;
  out.writeStatus = data.writeStatus || null;
  // 后端已把变量写回落库：把新 environments / 选中项和版本基线同步回本地，
  // 不这样做下一次自动保存会拿旧基线撞 409
  applyBackendPatch(data.statePatch, projectId);
  const landed = Array.isArray(data.writes) ? data.writes : [];
  const preWrites = landed.filter((w) => w && w.stage === 'pre');

  // 1) 前置脚本结果（写入已由后端落库，这里只播日志和落点）
  if (data.pre) {
    out.pre = data.pre;
    emitConsole(source, 'pre', data.pre);
  }
  out.writes = preWrites;
  // 缺口盘点在发送那一刻由后端算好（前置写入已合进变量表），紧凑原样带过来
  out.unresolved = Array.isArray(data.unresolved) ? data.unresolved : [];
  step('pre', out);

  if (data.phase === 'pre' && !data.ok) {
    out.error = data.error || '前置脚本执行失败';
    return out;
  }

  // 2) 请求没回来（连不上 / 超时 / 被取消）：不记历史，由调用方按发送失败处理
  if (!data.response) {
    throw new Error(data.error || '请求没有拿到响应');
  }
  out.response = data.response;
  step('response', out);

  // 3) 断言 + 4) 提取结果（后端已算好并已按规则写回变量）
  out.assertions = data.assertions || [];
  out.extracts = data.extracts || [];
  step('checks', out);

  // 5) 后置脚本结果
  if (data.post) {
    out.post = data.post;
    emitConsole(source, 'post', data.post);
    step('post', out);
  }
  // 提取也算真实写入（后端 /data 与提取同样落库）：零写入提示要排除已成功提取写入的情况
  out.writes = landed.filter(
    (w) => w && (w.stage === 'pre' || w.stage === 'post' || w.stage === 'extract')
  );
  if (!data.ok) out.error = data.error || '执行失败';

  return out;
}

/**
 * 不发送请求，单独执行一次脚本。
 *
 * 起因是一句质问：「我先写入，没有点击发送，为什么还是没有」——因为脚本从来只在
 * 发送时才跑，光把 env.set 写在编辑框里，不会有人执行它。可「这段脚本到底写不
 * 写得进去」恰恰是本工具最容易出错、也最需要自己验证的一环：不能要求用户先有一个
 * 能通的接口，才能确认自己写的 env.set 对不对。
 *
 * 这里只做三件事：在同一个沙箱里执行、把改动落到当前环境、立刻存盘。
 * 不发请求、不记历史、不动断言和提取 —— 那些都属于「发送」。
 *
 * @param {'pre'|'post'} phase 跑前置还是后置
 * @returns {Promise<Object|null>} 这一次的执行结果（含落点），没跑成返回 null
 */
export async function runActiveScript(phase = 'pre') {
  const request = activeRequest.value;
  const tab = activeTab.value;
  if (!request || state.sending || state.scriptRunning) return null;

  const isPost = phase === 'post';
  // 按「真正会跑的」那段来：引用了公共脚本时，公共那段排在前面
  const code = scriptOf(request, isPost ? 'post' : 'pre');
  const at = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const base =
    state.scriptRun && state.scriptRun.requestId === request.id
      ? state.scriptRun
      : { requestId: request.id, pre: null, post: null };

  if (!String(code || '').trim()) {
    state.scriptRun = {
      ...base,
      at,
      [phase]: {
        ok: false,
        empty: true,
        manual: true,
        error: '这段脚本是空的：先写代码，再点「运行」',
        logs: [],
        droppedLogs: 0,
        changes: {},
        removals: [],
      },
    };
    return null;
  }

  // 和发送时一样：按「现在这样」跑，就按现在这样存 —— 否则刷新一下脚本没了，
  // 变量倒是还在，看起来更像「写进去了但代码不见了」
  let draftDirty = false;
  if (tab && !tab.isNew && tabIsDirty(tab)) {
    const ok = await saveTabNow(tab.id);
    if (!ok && syncState.conflict) return null;
    draftDirty = true;
  }

  /*
   * 后置脚本要 response。手上没有响应时给一份空响应而不是直接拦下：
   * 纯计算的脚本（拼签名、写常量）照样能验证；取响应字段的会拿到 null，
   * 界面上同时写明「这次没有真实响应」，不会把它当成接口真的返回了空。
   */
  const noResponse = isPost && !state.response;
  const stub = { status: 0, statusText: '', time: 0, size: 0, headers: [], body: '' };

  const projectId = state.activeProjectId || '';
  const envId = state.activeEnvId || '';
  const userId = state.activeUserId || '';
  state.scriptRunning = true;
  try {
    if (syncState.ready) await flushSave();
    const info = requestInfo(request, vars.value);
    // 脚本由后端按同一套公共脚本规则解析并执行，变量写回也由后端直接落库
    // （返回 writes + statePatch），前端只负责展示落点和同步本地状态。
    let run;
    let landedWrites = [];
    let writeStatus = null;
    try {
      const res = await fetch('/api/script/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phase: isPost ? 'post' : 'pre',
          requestSource: request,
          publicScripts: publicScripts.value,
          vars: vars.value,
          request: info,
          response: isPost ? state.response || stub : null,
          projectId,
          envId,
          userId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      applyBackendPatch(data.statePatch, projectId);
      landedWrites = Array.isArray(data.writes) ? data.writes : [];
      writeStatus = data.writeStatus || null;
      run = {
        ok: !!data.ok,
        error: data.error || '',
        logs: data.logs || [],
        droppedLogs: data.droppedLogs || 0,
        changes: data.changes || {},
        removals: data.removals || [],
      };
    } catch (e) {
      run = {
        ok: false,
        error: `脚本执行失败：${(e && e.message) || String(e)}`,
        logs: [],
        droppedLogs: 0,
        changes: {},
        removals: [],
      };
    }

    const writes = landedWrites;
    state.scriptWrites = writes;
    state.scriptWriteAt = Date.now();
    pushConsole(request.name || '未命名请求', phase, run);
    // 单独跑脚本有输出，就通知响应区把「控制台」页签打开 —— 以前结果里只留一句
    // 「见响应区的控制台」，还得自己去找那颗页签。发送流程不清这个信号：点「发送」
    // 默认看的仍然是 Body（前置/后置脚本的日志留在控制台里，想看自己点进去）。
    if ((run.logs || []).length) consoleLog.reveal += 1;

    const entry = {
      ...pickRun(run),
      manual: true,
      empty: false,
      noResponse,
      at,
      writes,
      writeMessage: (writeStatus && writeStatus.message) || '',
      saved: false,
      saving: true,
    };
    state.scriptRun = { ...base, requestId: request.id, at, [phase]: entry };

    // 变量是否落库直接看后端返回的 writeStatus.persisted（不再拿 savedAt 前后比较来猜）；
    // 草稿落盘只负责脚本文本本身。
    if (draftDirty) {
      await Promise.resolve();
      await saveState();
    }
    const varsSaved = writeStatus
      ? !!writeStatus.persisted
      : !syncState.error && !syncState.readOnly && !syncState.conflict;
    const saved =
      varsSaved && !syncState.error && !syncState.conflict && (!draftDirty || !syncState.error);

    // 重新赋一次，而不是改 entry.saved：entry 是原始对象，改它不会触发视图更新
    state.scriptRun = {
      ...state.scriptRun,
      [phase]: { ...entry, saving: false, saved },
    };
    return { ...entry, saving: false, saved };
  } finally {
    state.scriptRunning = false;
  }
}

/**
 * 把后端已落库的历史挂到本地镜像最前：
 * - 优先用后端返回的完整入库条目 historyEntry（id / at / projectId 都是库里的真值）；
 * - 老响应只有 historyId 时用发起时锁定的上下文兜底（仍不编随机 id）；
 * - 后端没写历史（既无 historyEntry 也无 historyId）时不伪造本地历史。
 */
function pushServerHistory(out, fallback) {
  const fromServer = out.historyEntry && typeof out.historyEntry === 'object' ? out.historyEntry : null;
  if (!fromServer && !out.historyId) return '';
  const base = fromServer
    ? { ...fromServer, detail: clipHistory(fromServer.detail) }
    : { ...fallback, id: out.historyId };
  const id = base.id || 'h-' + uid();
  const entry = { ...base, id };
  if (!Array.isArray(state.history)) state.history = [];
  state.history = state.history.filter((h) => !h || h.id !== id);
  state.history.unshift(entry);
  state.history = state.history.slice(0, 200);
  return id;
}

export async function sendRequest() {
  // 快照发起时的请求、标签页、项目与变量上下文：飞行途中切标签 / 切项目不影响本次归属
  const liveRequest = activeRequest.value;
  if (!liveRequest || state.sending || state.view !== 'workspace' || state.nav !== 'api') return;
  const request = clone(liveRequest);
  const tab = activeTab.value;
  const tabId = tab ? tab.id : state.activeTabId || '';
  const projectId = state.activeProjectId || '';
  const envId = state.activeEnvId || '';
  const userId = state.activeUserId || '';

  const originTab = () => (tabId ? state.tabs.find((t) => t.id === tabId) : null) || tab;
  const onOriginTab = () =>
    (!tabId || state.activeTabId === tabId) && (!projectId || state.activeProjectId === projectId);
  const applyToOrigin = (patch) => {
    const t = originTab();
    if (t) {
      const tabPatch = { ...patch };
      delete tabPatch.unresolvedAtSend;
      Object.assign(t, tabPatch);
    }
    if (onOriginTab()) Object.assign(state, patch);
  };

  /*
   * 发送前先把草稿写回项目（新请求例外：还没定落到哪个目录，保存要先问一句）。
   */
  if (tab && !tab.isNew && !tab.fromCapture && tabIsDirty(tab)) {
    // 草稿因冲突或接口错误没存上就中止发送，避免发出与磁盘不一致的配置
    const ok = await saveTabNow(tab.id);
    if (!ok && syncState.conflict) return;
  }
  if (syncState.ready && !(await flushSave())) {
    applyToOrigin({
      error: syncState.conflict
        ? '环境变量或偏好存在保存冲突，请先处理冲突后再发送'
        : syncState.error || '环境变量尚未保存成功，请先处理后再发送',
    });
    return;
  }
  // 抓包载入的临时标签页：发送后响应区切到「重发结果」
  if (tab && tab.capture) {
    tab.capture.source = 'sent';
    tab.capture.sent = true;
  }

  state.sending = true;
  applyToOrigin({
    error: '',
    response: null,
    assertionResults: [],
    extractResults: [],
    scriptWrites: [],
    scriptWriteStatus: null,
    scriptWriteAt: Date.now(),
    unresolvedAtSend: [],
  });
  if (onOriginTab()) state.cancelled = false;
  // 控制台只反映这一次：发之前先清掉上一批的输出，免得新旧混在一起分不清
  clearConsole();
  runtime.sendAbort = new AbortController();

  try {
    const out = await sendThrough(request, {
      signal: runtime.sendAbort.signal,
      projectId,
      envId,
      userId,
      // 中间状态写回发起标签页自己的快照；只有仍停留在发起标签页/项目时才同步全局
      onStep: (name, r) => {
        const prevRun = (originTab() && originTab().scriptRun) || { requestId: request.id, at: Date.now(), pre: null, post: null };
        if (name === 'pre') {
          applyToOrigin({
            scriptRun: { requestId: request.id, at: prevRun.at || Date.now(), pre: r.pre, post: null },
            scriptWrites: r.writes,
            scriptWriteStatus: r.writeStatus,
            unresolvedAtSend: r.unresolved,
          });
        } else if (name === 'response') {
          applyToOrigin({ response: r.response });
        } else if (name === 'checks') {
          applyToOrigin({ assertionResults: r.assertions, extractResults: r.extracts });
        } else if (name === 'post') {
          applyToOrigin({
            scriptRun: { ...prevRun, post: r.post },
            scriptWrites: r.writes,
            scriptWriteStatus: r.writeStatus,
          });
        }
      },
    });

    applyToOrigin({
      error: out.error,
      scriptWrites: out.writes,
      scriptWriteStatus: out.writeStatus,
    });
    // 前置脚本失败 / 请求没回来：没有结果可记，历史里不该多出一条空壳
    if (!out.response) return;

    // 历史只以后端落库条目为准（historyEntry / historyId），不在前端编时间戳或乱挂项目
    pushServerHistory(out, {
      at: Date.now(),
      projectId,
      requestId: request.id,
      name: request.name,
      method: out.response.request.method,
      url: out.response.request.url,
      status: out.response.status,
      time: out.response.time,
      request: clone(request),
      detail: clipHistory(out.response),
      assertions: out.assertions,
      extracts: out.extracts,
    });
    // 历史也进变更流（别的窗口要跟着刷新）：把序号报给同步层，
    // 它据此认出「这一条是我自己写的」，只推游标、不重拉历史
    if (out.historySeq) syncSeq(out.historySeq);
  } catch (e) {
    // 自己叫停的别说成「失败」—— 那是我们发的信号，不是接口挂了
    if (isAbort(e)) {
      if (onOriginTab()) state.cancelled = true;
    } else {
      applyToOrigin({ error: sendErrorText(request, e) });
    }
  } finally {
    runtime.sendAbort = null;
    state.sending = false;
  }
}

/**
 * 一次发送里脚本说了什么。
 *
 * 历史详情要按「这一次」摊开：会话级的 consoleLog 混着别的请求的输出，
 * 直接拿过来分不清哪条是哪次跑的，而历史回答的恰恰是「这一条记录跑了什么」。
 *
 * @param {string} source 出处（请求名）
 * @param {Object|null} pre pickRun 过的前置结果
 * @param {Object|null} post pickRun 过的后置结果
 */
function collectConsole(source, pre, post) {
  const at = Date.now();
  const entries = [];
  const add = (run, phase) => {
    ((run && run.logs) || []).forEach((log, i) => {
      entries.push({
        id: `hc-${at}-${phase}-${i}`,
        at,
        source: source || '未命名请求',
        phase,
        level: log.level || 'log',
        args: log.args || [],
      });
    });
  };
  add(pre, 'pre');
  add(post, 'post');
  return {
    console: entries,
    consoleDropped: ((pre && pre.droppedLogs) || 0) + ((post && post.droppedLogs) || 0),
  };
}

/**
 * 历史记录里「按这份请求再发一次」。
 *
 * 请求来自历史详情里那份**只读快照**（已克隆，页面上改不到它）。发送走和接口页
 * 同一条流水线（见 sendThrough），成功后记成**一条新的历史记录**并选中它：
 * 原来那条是「当时发生过什么」的证据，不能被这次的结果覆盖掉。
 *
 * 变量按当前环境解析，和接口页发送一致 —— 回看的是一条旧记录，但「现在发出去」
 * 用的只能是现在的环境。
 *
 * @param {Object} entry 从哪条记录发出去的（只用来标状态、兜底摘要字段）
 * @param {Object} draft 这一次真正要发的请求（历史详情里那份快照的副本）
 * @returns {Promise<boolean>} 有没有拿到响应
 */
export async function resendHistory(entry, draft) {
  if (!entry || !draft || state.historySend.sending) return false;

  // 发送期间用户还可能接着改编辑框 / 切项目：先拍一份快照并锁定发起项目与环境
  const request = clone(draft);
  const projectId = state.activeProjectId || '';
  const envId = state.activeEnvId || '';
  const userId = state.activeUserId || '';

  state.historySend = { entryId: entry.id, sending: true, error: '', cancelled: false, run: null };
  runtime.historyAbort = new AbortController();

  try {
    const out = await sendThrough(request, {
      signal: runtime.historyAbort.signal,
      projectId,
      envId,
      userId,
    });

    // 前置脚本失败：请求压根没发出去，别记一条什么都没有的历史
    if (!out.response) {
      state.historySend = {
        ...state.historySend,
        sending: false,
        error: out.error || '这次没有拿到响应',
      };
      return false;
    }

    const id = pushServerHistory(out, {
      at: Date.now(),
      projectId,
      requestId: request.id || entry.requestId || '',
      name: request.name || entry.name,
      method: out.response.request.method,
      url: out.response.request.url,
      status: out.response.status,
      time: out.response.time,
      request: clone(request),
      detail: clipHistory(out.response),
      assertions: out.assertions,
      extracts: out.extracts,
    });
    // 和接口页发送一样认领自己的历史变更号并广播给其它窗口（见 sendRequest）
    if (out.historySeq) syncSeq(out.historySeq);

    // 换成刚记下的这条：右边摊开的响应、左边高亮的那一行，都是这一次的结果。
    // 会话里那份 run 还带着脚本日志和写入落点（它们不入历史）；断言 / 提取
    // 已经随这条记录落盘，刷新后照样能看到「几条过、几条没取到」
    if (id) state.activeHistoryId = id;
    state.historySend = {
      entryId: id || entry.id,
      sending: false,
      error: out.error,
      cancelled: false,
      run: {
        assertions: out.assertions,
        extracts: out.extracts,
        writes: out.writes,
        writeStatus: out.writeStatus,
        unresolved: out.unresolved,
        pre: out.pre,
        post: out.post,
        // 脚本日志只收**这一次**的：把整个会话的控制台摊到历史页上，
        // 会混进别的请求的输出，看不出这一条记录到底跑了什么
        ...collectConsole(request.name || entry.name, out.pre, out.post),
      },
    };
    return true;
  } catch (e) {
    state.historySend = isAbort(e)
      ? { ...state.historySend, sending: false, cancelled: true, error: '' }
      : // 历史详情里没有「运行」这颗按钮，别把用户指到一个不存在的地方
        { ...state.historySend, sending: false, error: sendErrorText(request, e, false) };
    return false;
  } finally {
    runtime.historyAbort = null;
  }
}

