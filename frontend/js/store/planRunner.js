// ---------------------------------------------------------------------------
// 方案运行引擎
//
// 从 store.js 拆出来：执行引擎（runPlan）、暂停 / 停止、运行结果的派生状态
// 与落盘精简都在这儿。和 store 是循环引用 —— 引擎要改 store 的状态，
// store 又要把入口 re-export 给界面。ESM 的活绑定撑得住：依赖只在函数
// 调用时才解引用，模块装载顺序无所谓。
// ---------------------------------------------------------------------------
import { computed } from 'vue';
import { finalUrl, requestInfo, send } from '../api.js';
import { runPostScript, runPreScript } from '../script.js';
import { formatValue, runAssertions, runExtracts } from '../assert.js';
import { rerunTargets, runSchedule, stepVerdict } from '../planSteps.js';
import { isBuiltinVar } from '../varsuggest.js';
import { runtime } from './runtime.js';
import {
  RETRY_GAP_MS,
  activePlanTab,
  askConfirm,
  attachScriptRun,
  clearConsole,
  ensureActiveUserValid,
  planConcurrency,
  planDataRows,
  planDataScope,
  planDraft,
  planInterval,
  planRetry,
  planTimeoutMs,
  planVarMap,
  plans,
  projectEnvironments,
  scriptOf,
  state,
  stepSourceMissing,
  vars,
} from '../store.js';

/** 每个方案留多少次运行。再多也没人往回翻，而它是整份落盘的 */
const MAX_PLAN_RUNS = 10;

/** 落盘时留给每一步的字段。没列在这儿的一律丢掉 */
const STEP_KEEP = [
  'stepId', 'no', 'name', 'method', 'url', 'usedVars',
  'status', 'httpStatus', 'time', 'attempts',
  'assertions', 'extracted', 'error',
  // 这一步的前置脚本改过哪些变量。续跑时被跳过的步骤要靠它把变量还给后面的步骤，
  // 所以刷新之后再点「继续」也得有 —— 见 runOneRow 里捡变量那一段
  'scriptVars',
];

/**
 * 运行结果落盘前的精简。
 *
 * 只留「回看一次运行真正要看的东西」：哪一行挂了、HTTP 多少、耗时多久、
 * 断言过了几条、提取到了什么。这些加起来才几十 KB，随手存。
 *
 * 响应体当然不能存（200 个几百 KB 就能把 data.json 撑到几十兆），这版**连
 * response 整个都不留了** —— 光剥 body 的话，剩下的 headers 里躺着后端补的
 * 那一串（User-Agent / Accept / Accept-Encoding / Content-Length…），
 * 每步四五百字节，一千步就是半兆。而这份快照是**每次改动整份 PUT 回去**的，
 * 跑一次等于往上传几百遍。
 *
 * 例外：**没成功的步骤留一份请求**，因为「复制成 curl」要靠它复现。失败的往往
 * 只是少数几步，加起来可以忽略；要是连失败的都多到撑不住，那本来也该去看报告
 * 而不是接着跑。
 *
 * 代价说清楚：刷新之后再打开这个方案，结论都在，响应体和一个「一切正常」的
 * 步骤的 curl 没了。会话内另存一份完整的（state.planRunCache），切标签页回来
 * 照样能点开看。
 */
function slimStep(step) {
  const slim = {};
  STEP_KEEP.forEach((key) => {
    if (step[key] !== undefined) slim[key] = step[key];
  });
  // 只为「复现」留请求。成功的步骤也留着的话，代价就是上面说的那半兆
  if (step.status !== 'ok' && step.response?.request) {
    slim.response = { request: step.response.request };
  }
  return slim;
}

/** 开头 / 收尾那两段也要跟着精简，它们和一行长得一样（status + steps） */
function slimOnce(part) {
  return part ? { status: part.status, steps: (part.steps || []).map(slimStep) } : undefined;
}

function slimRun(run) {
  return {
    ...run,
    setup: slimOnce(run.setup),
    teardown: slimOnce(run.teardown),
    // 整轮跑一遍的那些：和一行一样精简，但要留着（报告里单占一段）
    shared: (run.shared || []).map((s) => (s ? slimStep(s) : s)),
    rows: (run.rows || []).map((row) => ({
      ...row,
      steps: (row.steps || []).map(slimStep),
    })),
  };
}

/**
 * 某个方案「现在该显示的那份结果」。
 *
 * 会话里跑过的那份优先（只有它带响应体，点开能看），其次是落盘里最新的一次。
 * 正在跑的那一轮也在 planRunCache 里（runPlan 一开始就写进去了），所以
 * 切走再切回来，看到的是**那个方案自己**的实时进度，而不是别人的。
 */
export function planRunFor(planId) {
  if (!planId) return null;
  return state.planRunCache[planId] || state.planRuns[planId]?.[0] || null;
}

/**
 * 当前打开的这个方案是不是正在跑。
 *
 * 报告页的「停止」按钮、运行按钮的禁用态都看它 —— 看的是**这个方案**，
 * 不是「有没有东西在跑」。另一个方案在后台跑，不该让这个方案显示成运行中。
 */
export const activePlanRunning = computed(() => {
  const planId = activePlanTab.value?.planId;
  return !!planId && state.planRunning && state.planRunningId === planId;
});

/**
 * 运行页要显示的那份结果：当前打开方案的那一份（会话里跑过的优先，见 planRunFor）。
 *
 * 和报告页读的是同一个来源 —— 两处数字必须一样，不然「运行页说 12 通过、
 * 报告页说 11」这种对不上会让人不信任何一个。
 */
export const activePlanRun = computed(() => planRunFor(activePlanTab.value?.planId));

/** 翻开运行页：一开跑自动打开，方案工具栏那颗按钮也用它 */
export function openPlanRunPage() {
  if (!activePlanTab.value) return;
  state.planRunPage = true;
}

/** 关掉运行页，回到方案编辑页 —— 运行照旧，不打断 */
export function closePlanRunPage() {
  state.planRunPage = false;
}

/**
 * 这个方案能看的全部运行，新的在前。
 *
 * 会话里刚跑的那份排最前（只有它带响应体，点开能看）；它和落盘里最新一次
 * 往往是同一次（跑完就存过），按开始时间去重。
 */
export const planRunHistory = computed(() => {
  const planId = activePlanTab.value?.planId;
  if (!planId) return [];
  const cached = state.planRunCache[planId];
  const saved = state.planRuns[planId] || [];
  return cached ? [cached, ...saved.filter((r) => r.at !== cached.at)] : saved;
});

/**
 * 这次会话跑出来的那份结果（正在跑的那一轮也算）。
 *
 * 和 planRunHistory 的分工：那份是「能翻到的全部」，含落盘的历史；
 * 这份只认**本次会话**跑出来的，给步骤行上那句「0/9 通过」用。
 *
 * 刷新页面等于开始新的操作：上一轮的失败数不该还挂在各个接口上。
 * 想看之前几次，去报告页的「历次运行」翻 —— 存档还在，只是不再冒充当前状态。
 */
export const sessionPlanRun = computed(() => {
  const planId = activePlanTab.value?.planId;
  if (!planId) return null;
  // 正在跑的这一轮也在里面 —— runPlan 一开始就把结果对象写进了 planRunCache，
  // 所以步骤行上看到的一直是实时的那份
  return state.planRunCache[planId] || null;
});

/** 报告页现在看的是历次里的第几次。对不上（-1）就按最新一次算 */
export const planRunIndex = computed(() => {
  const at = state.planRun?.at;
  const index = planRunHistory.value.findIndex((r) => r.at === at);
  return index < 0 ? 0 : index;
});

/**
 * 所有方案的历次运行，按时间倒序 —— 历史页「自动化运行」那一栏。
 *
 * 和接口请求历史**分开两栏**，不混一张表：一边是「我手动调了一次接口」，一边是
 * 「方案自动跑了一整批」。跑一次方案发几十上百个请求，混在一起的话手调那几条
 * 立刻被淹 —— 回头想找自己试过的那次都翻不到。
 */
export const allPlanRuns = computed(() => {
  const names = new Map((plans.value || []).map((p) => [p.id, p.name]));
  const out = [];
  Object.entries(state.planRuns || {}).forEach(([planId, list]) => {
    // 方案已经删了就不列：历史里点进去也没东西可看
    if (!names.has(planId)) return;
    (list || []).forEach((r) => {
      if (!r?.at) return;
      out.push({ key: `${planId}@${r.at}`, planId, planName: names.get(planId), at: r.at, run: r });
    });
  });
  out.sort((a, b) => b.at - a.at);
  return out;
});

/**
 * 历史页选中的那次运行 —— 右侧把它整份报告摊开。
 *
 * 和接口历史一个路数：**左列表 + 右侧看内容，不切页面**。点一下就跳到自动化页
 * 的话，想再看旁边那条得先摸回历史页，左边那棵树也被换掉了 —— 看一条记录而已，
 * 不该把人从当前上下文里搬走。
 *
 * 会话里跑过的那份带响应体（报告里点得开响应），优先用它；落盘那份只有摘要。
 */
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

/** 点一条运行记录：右侧看那一次的报告，左栏高亮跟着走 */
export function openHistoryRun(planId, at) {
  state.activeHistoryRunPlanId = planId;
  state.activeHistoryRunAt = at;
}

/** 切历史页的两栏。各自选中什么都不动 —— 切回来还是那一条 */
export function setHistoryTab(tab) {
  state.historyTab = tab === 'run' ? 'run' : 'req';
}

/**
 * 切到历次运行里的某一次 —— 比如「上一轮还全过，这一轮挂了 3 条」，
 * 把两次都摊开看。
 *
 * 正在跑的时候不给切：那一份还在被 runPlan 往上写，切走了屏幕上就是个不再
 * 更新的旧结果，比不切更让人糊涂。
 */
export function showPlanRun(index) {
  // 只有「这个方案自己在跑」时才不给切；别的方案在后台跑，不挡着翻这份历史
  if (activePlanRunning.value) return;
  state.planRun = planRunHistory.value[index] || state.planRun;
}

/**
 * 睡一会儿。可以传 signal —— 被叫停时立刻醒，而不是非睡满不可。
 *
 * 「发起间隔」是个能填到几十秒的输入框：点「停止」之后还要等它睡完才真的停下，
 * 界面看着就像没反应。
 */
const sleep = (ms, signal) => {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = 0;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    timer = setTimeout(done, ms);
    if (signal?.aborted) done();
    else signal?.addEventListener('abort', done, { once: true });
  });
};

/**
 * 叫停时抛的哨兵错误。
 *
 * 用它把「我们自己喊停的」和「真的失败了」分开 —— 两者都走 catch，但报告里
 * 一行「失败」、一行「已停止」是两回事，混在一起会让人以为接口挂了。
 */
const abortError = () => {
  const e = new Error('已叫停');
  e.name = 'AbortError';
  return e;
};
const isAbort = (e) => !!(e && e.name === 'AbortError');

/**
 * 记下「叫停的这一刻还有几行正在飞」。
 *
 * 那些行不会被掐断，会照常跑完。于是报告里就成了「失败 1 · 通过 3」——
 * 看着像没停住，其实是那 3 行已经发出去了，等它们回来才不会缺数据。
 * 把数字记下来，报告里才能把这件事说明白。
 *
 * 只在第一次叫停时记：并发时多个 worker 会各自走到这里，记最后一次会把
 * 已经跑完的那些也算进去。
 */
function markInFlight(run) {
  if (!run || run.inFlightWhenHalted !== undefined) return;
  const n = run.rows.filter((r) => r.status === 'running').length;
  if (n) run.inFlightWhenHalted = n;
}

/**
 * 点「停止」。
 *
 * 正在跑：断掉在途的请求，不再往下走。
 * 已经中断（失败停下）：就是把这次运行就此了结，状态标成已停止。
 */
/**
 * 暂停 / 恢复的那道闸门。
 *
 * 引擎里几个「要往下发请求了」的点都 await 它：暂停时它是个还没兑现的 promise，
 * 于是所有 worker 就地停住 —— 在途的请求照常回来、该记的结果照常记，只是不再
 * 往下发。恢复时把它兑现，大家从原地接着跑。
 *
 * 为什么不是「循环 sleep 着看标记」：那样暂停期间每秒都醒一次，纯空转；这里是真的
 * 停住，恢复的延迟只有一次 microtask。
 */
function pauseGate() {
  if (!runtime.planPaused) return Promise.resolve();
  if (!runtime.pauseGate) {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    runtime.pauseGate = { promise, resolve };
  }
  return runtime.pauseGate.promise;
}

/** 暂停这一轮：不打断在途请求，跑完手上那一步就停在那儿 */
export function pausePlan() {
  if (!state.planRunning || runtime.planPaused) return;
  runtime.planPaused = true;
  state.planPaused = true;
}

/** 接着跑 */
export function resumePlan() {
  runtime.planPaused = false;
  state.planPaused = false;
  const gate = runtime.pauseGate;
  runtime.pauseGate = null;
  gate?.resolve();
}

export function stopPlan() {
  // 暂停中叫停：先把闸门放开 —— 否则 worker 还等在 pauseGate 上，永远走不到
  // 下面那些 planStop 检查点，这一轮就成了「停也停不掉、恢复也没恢复」
  if (runtime.planPaused) resumePlan();
  runtime.planStop = true;
  /*
   * 要停的是**正在跑的那一份**，不是 state.planRun。
   *
   * 报告页显示的是当前打开方案的结果，用户完全可以一边跑着 A、一边翻 B 的报告；
   * 按 state.planRun 去标记的话，改的是 B 那份记录，A 那边则完全没停下来。
   */
  const live = state.planRunningId ? state.planRunCache[state.planRunningId] : null;
  if (!live) return;
  if (state.planRunning) {
    markInFlight(live);
    // 真的把在途请求断掉。不这么做的话，一个卡在 30 秒超时上的请求会让
    // 「停止」看着像没生效 —— 界面不动，人也只能干等
    runtime.planAbort?.abort();
  } else {
    live.status = 'stopped';
  }
}

/**
 * 报告里给一行数据起个名：取前两列，**连列名一起写**。
 *
 * 只给值是不行的 —— `1 / 1` 这种谁也认不出来：是编号？行号？还是两个数字？
 * 写成 `userId=1 · postId=1`，一眼就知道说的是哪一行、哪两个字段。
 */
function rowLabel(row, columns) {
  if (!row) return '默认数据';
  const parts = columns
    .slice(0, 2)
    .map((name, i) => {
      const value = row[i] ?? '';
      return value === '' ? '' : `${name}=${value}`;
    })
    .filter(Boolean);
  return parts.length ? parts.join(' · ') : '空行';
}

/**
 * 一轮超过这么多数据行，就先问一句再跑。
 *
 * 不是硬上限（拦着不让跑），只是个刹车：一轮 = 行数 × 行内步骤数 个请求，
 * 全在浏览器里发，而且整份结果要留在内存里给报告点开看。
 */
export const BIG_RUN_ROWS = 1000;

/**
 * 跑方案。
 *
 * 执行就一句话：**按步骤推进** —— 一个步骤把它该跑的每一遍跑完，才轮到下一个步骤。
 * 每个步骤跑几遍由它用到的变量决定（见下面的 scopes）。
 *
 * 数据为什么是方案级而不是步骤级：步骤间传参得先能成立。要是每步各跑各的行数，
 * 「第二步用第一步提取的 token」在行数对不上时就说不清了。
 *
 * 失败（请求报错 / 断言不过）原地重试；重试也没成，记一条失败继续往下 —— 测试要的
 * 是一轮下来看见**所有**问题，而不是撞见第一个错就停。想一错就停，方案设置里有。
 *
 * @param {boolean} force true 表示跳过「请求数很多」的确认（用户已经点过一次了）
 * @param {Map<string,'target'|'dep'>|null} only 「只重跑失败的」要跑的格子
 *   （key 是 `行下标:步骤下标`，整轮一遍的步骤行下标记 -1）。null = 完整跑一轮。
 */
export async function runPlan(force = false, only = null) {
  const draft = planDraft.value;
  if (!draft || state.planRunning) return;

  /** 控制台里区分「哪一轮、哪个方案的日志」用 */
  const planLabel = draft.name || '未命名方案';

  /** 能跑的步骤：勾上了，而且来源请求还在 */
  const usable = (list) => (list || []).filter((s) => s.enabled && !stepSourceMissing(s));
  const allSteps = usable(draft.steps);
  if (!allSteps.length) return;

  // 和单次发送一个规矩：这一轮跑起来，控制台里就只留这一轮（前几步的日志仍在报告里）
  clearConsole();

  const columns = draft.data?.columns || [];

  // 只跑前 N 行（调试用）在 planDataRows 里算，这里拿到的是最终要跑的那些
  const picked = planDataRows(draft);
  /*
   * 没有测试数据（或「运行前 N 行」取不到行）时退化成「一行空数据」——
   * 按行跑的那些步骤也就各跑一遍，不会因为没数据而空转。
   */
  const dataRows = picked.length ? picked : [null];

  /*
   * 每个步骤跑几遍。判定在 planSteps 里（纯函数、有单测）—— 顺着变量来源往前追，
   * 所以「下单」用了「取用户」提取的 id 也算逐行；追不出来的由步骤 scope 手动覆盖。
   *
   * 数据行作用范围只改嵌套顺序：'step'（默认）沿用判定；'round' 下自动判成 once 的
   * 步骤也跟着每轮跑，只有手动标 once 的才整轮一次（见 runSchedule）。
   */
  const dataScope = planDataScope(draft);
  const schedule = runSchedule(allSteps, columns, dataScope);
  const eachCount = schedule.perRow.length;
  /** 这一轮要发多少个请求：「每行一遍」的按行数算，「整轮一遍」的只算一发 */
  const totalCalls = eachCount * dataRows.length + schedule.shared.length;

  /*
   * 请求数特别多时先问一句。分母按真实请求数算，不是「步骤数 × 行数」——
   * 登录这类整轮一遍的步骤被算成 N 遍的话，这个数会虚高，白白吓人一跳。
   */
  if (!force && totalCalls > BIG_RUN_ROWS) {
    askConfirm(
      '这一轮要发很多请求',
      `一共约 ${totalCalls} 个请求：${allSteps.length} 个步骤，其中 ${eachCount} 个按 ${dataRows.length} 行重复。\n` +
        '先用测试数据页上的「运行前 N 行」试几行，通常更稳妥。',
      () => runPlan(true, only),
      '仍要全部运行'
    );
    return;
  }

  /*
   * 每一轮都是**全新的一份结果**，不接着上一轮 —— 变量是这一轮现攒的，上一轮的
   * 一个值都不许进来参与判定（见下面 rowLocals 那段）。
   * 「只重跑失败的」也是新的一轮，只是跑的格子少、结果单存一条。
   */
  state.planRun = {
    at: Date.now(), finishedAt: 0, status: 'running', rows: [], dataScope,
  };
  const run = state.planRun;
  if (only) {
    const kinds = [...only.values()];
    // 报告头部要能说清「这次是重跑：3 个本体 + 2 个陪跑」
    run.only = {
      targets: kinds.filter((k) => k === 'target').length,
      deps: kinds.filter((k) => k === 'dep').length,
    };
  }
  /*
   * 一开跑就把它挂到「这个方案的结果」上。
   *
   * 报告页显示的永远是**当前打开方案**的那份，一开跑就写进去，跑到一半切走再
   * 切回来才看得到实时进度；留到最后才写的话，中途切走就是一片空白。
   */
  state.planRunCache[draft.id] = run;

  /*
   * 这一次总共要发多少个请求 —— 运行页那个百分比环靠它。
   *
   * 不能拿「跑完的步骤数 ÷ 跑完的步骤数」算：没轮到的数据行 steps 还是空的，
   * 比出来永远是 100%。所以在开跑前把预期总数钉在 run 上。落盘时会被精简掉
   * （slimRun 不留它），报告页那边本来也不需要。
   *
   * 「只重跑失败的」那一轮的分母是**挑中的格子数**，不是整套的总数 —— 拿
   * 40 个格子的分母去报只跑 6 格的这一轮，进度环会一直停在 15%。
   */
  run.totals = { rows: dataRows.length, steps: only ? only.size : totalCalls };

  /*
   * 先把每一行的位置占好，状态 pending。
   *
   * 两个理由：并发时完成顺序是乱的，结果得回填到行号对应的格子里（steps 按下标放）；
   * 而几十行也要跑一会儿，得先让人看见总共多少行、还剩多少 —— 否则报告是一格一格
   * 自己长出来的，看不出进度。
   */
  dataRows.forEach((row, r) => {
    if (!run.rows[r]) {
      run.rows[r] = { no: r + 1, label: rowLabel(row, columns), status: 'pending', steps: [] };
    }
  });

  // 跑的时候用方案指定的环境和账号，跑完恢复原样。
  //
  // **只读不写。** 方案能从选中的环境里取值，但一个字节都不会写回去。要自己的
  // 东西就放它自己的变量表（draft.vars），那份是隔离的。
  const envBackup = state.activeEnvId;
  const userBackup = state.activeUserId;
  // 运行设置里临时选的环境 / 账号优先；没选过就用方案自己的默认
  const runEnvId = state.planEnvOverride || draft.envId;
  const runUserId = state.planUserOverride || draft.userId;
  // 只认本项目的环境：环境按项目隔离了，方案里记的 id 可能是别的项目的
  // （复制 / 导入过来的老方案），照着用会把别人的 token 带出去
  const runEnv = projectEnvironments.value.find((e) => e.id === runEnvId);
  /** 这次运行**实际**把账号切成了谁；收尾时靠它判断「用户有没有中途改过选择」 */
  let runUserApplied = null;
  if (runEnv) {
    state.activeEnvId = runEnv.id;
    // 方案里记的 userId 可能是另一个环境的账号（复制 / 导入过来的老方案）。
    // 原来那个 `!runEnv || ...` 的宽松条件在「环境没找到」时照样把 id 塞进来，
    // 于是这次运行产生的变量会挂到一个不属于当前环境的人头上。现在只认本环境
    // 的账号，认不出来就落到本环境第一个 —— 绝不跨环境复用。
    const users = runEnv.users || [];
    runUserApplied = users.some((u) => u.id === runUserId) ? runUserId : users[0]?.id || '';
    state.activeUserId = runUserApplied;
  }

  /** 方案自己的变量。整个运行期间不变，算一次就够 */
  const planVars = planVarMap(draft);

  /**
   * 这次运行用的环境 / 账号变量：**开跑时取一份快照**。
   *
   * 不能每步现读 `vars.value` —— 跑一轮可能几分钟，中途在顶栏换了环境，现读的话
   * 后面几步会拿**新环境**的变量去发请求。同一轮里前半段一个环境、后半段另一个，
   * 报告根本没法看。运行设置里的环境就是「这次跑用哪个」，落地在开跑那一刻。
   */
  const runEnvVars = { ...vars.value };

  /**
   * 每一行自己的变量表（脚本写的、提取到的都落这儿，**不回写环境**）。
   *
   * 行与行之间互不串：第 2 行提取的 token 不会盖掉第 1 行的。所以要按行下标提前
   * 开好，跨步骤累积（第 1 步在第 2 行提取的东西，第 2 步的第 2 行要用）。
   */
  const rowLocals = dataRows.map(() => ({}));

  /**
   * 「整轮只跑一遍」的步骤共用的变量表。
   *
   * 它们不属于任何数据行，但彼此之间照样要能传值：登录提取的 token，后面的探活、
   * 收尾步骤都得用。所以单独开一份，不掺进 rowLocals。
   */
  const sharedLocals = {};

  /**
   * 被脚本 `env.unset` 删掉的名字，按行 / 整轮各记一份。
   *
   * 变量表是**从下往上盖**出来的（环境 → 方案 → 本行产出 → 数据列），所以光把
   * 本层的键删掉没有用：环境里同名的那份会立刻盖回来，`env.unset('token')` 看着
   * 就像没生效。删过的名字单独存一份，合成之后统一抹掉，不管它来自哪一层。
   */
  const rowRemoved = dataRows.map(() => new Set());
  const sharedRemoved = new Set();

  /** 合成一份变量表：按层盖好之后，把删过的名字抹掉 */
  const mergeVars = (removed, ...layers) => {
    const out = Object.assign({}, ...layers);
    removed.forEach((key) => delete out[key]);
    return out;
  };

  // 整轮一遍的步骤结果不占数据行的格子，按下标单独放（见下面的 runStep）
  run.shared = run.shared || [];

  /**
   * 这一步用到的变量里，哪些现在取不到值 —— 取不到就不发请求。
   *
   * 内置变量（`{{$timestamp}}` 这类）必须放行：它们不来自变量表，是发送那一刻
   * 由 interpolate 现算的（见 api.js 的 resolveVar）。在这儿把它们当成「缺」，
   * 后果是整步被标成「未执行」、一个字节都不发 —— 而界面上明明能插这些变量。
   */
  const missingVars = (request, vars) =>
    requestVarNames(request).filter((name) => {
      if (isBuiltinVar(name)) return false;
      const v = vars[name];
      return v === undefined || v === null || String(v) === '';
    });

  /*
   * 这里原来有一段「续跑时把已成功步骤产出的变量捡回来」，现在不需要了。
   *
   * 「只重跑失败的」会把**整条依赖链**一起挑出来重跑（见 planSteps.rerunTargets），
   * 上游是新跑的，变量自然是新的。捡旧值反而更糟：dep 步骤拿着上一轮的数据照样
   * 能过，报告一片绿 —— 那一轮其实什么都没验证。
   */



  // 运行设置（并发 / 间隔 / 重试 / 超时 / 失败策略）就是方案自己的字段，见 setPlanRunOptions
  const concurrency = Math.min(planConcurrency(draft), dataRows.length);
  const intervalMs = planInterval(draft);
  const stopOnError = draft.onError !== 'continue';
  const retryTimes = planRetry(draft);

  /*
   * 这次运行用的请求设置。
   *
   * 方案自己的超时优先：某个方案整体就是慢（比如要跑批处理接口），但它不该逼着
   * 人去动全局那 30 秒 —— 那会顺带改掉接口页手工发的每一个请求。
   */
  const planTimeout = planTimeoutMs(draft);
  const runSettings = planTimeout ? { ...state.settings, timeout: planTimeout } : state.settings;

  runtime.planStop = false;
  runtime.planAbort = new AbortController();
  // 上一轮要是停在暂停上被关掉，标记得清掉，否则新一轮一开跑就卡在闸门上
  runtime.planPaused = false;
  runtime.pauseGate = null;
  state.planPaused = false;
  state.planRunning = true;
  // 记下跑的是谁：别的方案不该显示成「运行中」，见 activePlanRunning
  state.planRunningId = draft.id;
  /*
   * 一开跑就翻开运行页。
   *
   * 一轮可能几分钟，界面上只留一颗「停止」按钮的话，人既看不出跑到哪儿了，
   * 也够不着别的（比如先暂停下来改个数据）。关掉它只是回到方案编辑页，
   * 运行照旧 —— 想再看点工具栏那颗「运行中…」就回来了。
   */
  state.planRunPage = true;

  let hitFailure = false;
  /** 失败后不再发新的，但**已经在飞的等它们回来** —— 不然报告会缺数据 */
  let stopIssuing = false;

  /**
   * 发一步的请求，没成功就重发。
   *
   * 不按原因分类：连不上、超时、状态码不是成功、断言没过 —— 只要这一步没成
   * 就重发，重试次数用完为止。真去分「哪种值得重试」，漏掉的那种就是要重试的。
   *
   * `attempt.count` 记的是总共发了几次（含第一次）。报告里靠它区分
   * 「一次就过」和「重试两次才过」—— 后者才是接口不稳的信号。
   *
   * @param {{count:number}} attempt 出参，调用方自己持有，成功失败都能读到
   * @returns {Promise<{result:Object, assertions:Array}>}
   */
  const sendStep = async (request, varsNow, attempt) => {
    attempt.count = 0;
    for (;;) {
      // 都喊停了就别再发了
      if (runtime.planStop) throw abortError();
      // 暂停时连重试也一起停住 —— 否则一个正在退避重试的步骤会绕开闸门接着发
      await pauseGate();
      if (runtime.planStop) throw abortError();

      attempt.count += 1;
      let result;
      // 一次快照喂给两处：请求头里的 {{变量}} 和 URL / body 必须替换自同一份，
      // 否则中间被别的步骤改了变量，头和体就会对不上
      const snapshot = varsNow();
      try {
        result = await send(request, snapshot, runSettings, runtime.planAbort.signal);
      } catch (e) {
        // 被叫停立刻抛出去，不重试；重试次数用完了也抛
        if (isAbort(e) || attempt.count > retryTimes) throw e;
        await sleep(RETRY_GAP_MS);
        continue;
      }

      const assertions = runAssertions(request.assertions, result);
      const failed = result.status >= 400 || assertions.some((a) => !a.ok);
      if (!failed || attempt.count > retryTimes) return { result, assertions };

      await sleep(RETRY_GAP_MS, runtime.planAbort?.signal);
    }
  };

  /**
   * 跑一串步骤（**一次**）：全局步骤那一段、某一行的步骤，走的都是它。
   *
   * 抽出来是为了让「整轮跑一次」和「每个数据行跑一遍」共用同一套
   * 发请求 → 断言 → 提取，而不是再写两遍。两者只差三件事：变量从哪来、
   * 产出的变量写进哪个表、跑几次 —— 那些都由调用方通过 varsNow / sink 决定。
   *
   * @param {Array} list 要跑的步骤
   * @param {Function} varsNow 取当前变量表
   * @param {Object} sink 脚本 / 提取产出的变量写进这儿
   * @param {Array} entries 结果往这儿推
   * @param {number} noOffset 步骤编号从几开始（续跑时接上）
   * @param {Set} [removed] 被脚本 `env.unset` 删掉的名字，记在这儿（见 mergeVars）
   * @returns {Promise<'ok'|'failed'|'missing'|'stopped'>}
   */
  const runOnce = async (list, varsNow, sink, entries, noOffset = 0, at = -1, removed = null) => {
    /** 前面有没有跑过步骤 —— 第一步之前不用等间隔 */
    let ranBefore = false;
    /**
     * 行内某步失败、但「继续跑完」时，不立刻跳出整行，记下来最后整行标 failed。
     * 否则第一步挂了、同行后面八步全不发，和「继续跑完」的语义对不上。
     */
    let anyFailed = false;

    for (let s = 0; s < list.length; s++) {
      if (runtime.planStop) return 'stopped';
      /*
       * 暂停就停在这一步**之前**：恢复后从这里接着跑，已经跑过的那几步不会重跑。
       * 放在这里而不是「发送前」—— 变量表、步骤记录都在这一步里现算，停在循环顶
       * 最省事，也不会留下一条「跑了一半」的记录。
       */
      await pauseGate();
      if (runtime.planStop) return 'stopped';

      // 「发起间隔」：等**上一步拿到结果**（响应或超时）之后再等这么久，才发
      // 下一步。不是从上次「发起」算起 —— 有些步骤的入参就是上一步的返回值，
      // 必须等它回来。带上 signal：等待期间点「停止」要能立刻醒
      if (ranBefore && intervalMs) await sleep(intervalMs, runtime.planAbort?.signal);
      ranBefore = true;

      const step = list[s];
      const request = step.request;

      const fresh = {
        stepId: step.id,
        no: noOffset + s + 1,
        name: request.name,
        method: request.method,
        url: finalUrl(request, varsNow()),
        usedVars: requestVarNames(request),
        status: 'running',
        httpStatus: 0,
        time: 0,
        assertions: [],
        extracted: [],
        error: '',
        response: null,
        /** 这一步总共发了几次（含第一次）。1 = 没重试 */
        attempts: 0,
      };
      /*
       * 结果放哪儿：给了 at 就按下标放（步骤优先时每个步骤各有固定位置，重跑也
       * 覆盖同一个格子），否则追到末尾。
       */
      if (at >= 0) entries[at] = fresh;
      else entries.push(fresh);

      /*
       * 之后所有状态改动都走**数组里那一份**（响应式代理），不走手上这个原始对象。
       *
       * 直接改原始对象 Vue 是看不见的：界面上的运行页 / 报告页只在「又有新记录写进
       * 数组」时才重算，于是**最后一步**的状态会永远停在「进行中」—— 它之后没有新的
       * 数组写入来触发重算了（实测：整轮一遍的收尾步骤就这么卡住过）。
       */
      const entry = at >= 0 ? entries[at] : entries[entries.length - 1];

      // 放在 try 外面：成功也要读它，失败读到的次数更有意义
      const attempt = { count: 0 };

      try {
        /*
         * 公共脚本那一段排在前面，本步骤自己的前置脚本接在后面（见 scriptOf）。
         * 是引用，所以改了库里那一份，跑方案时下一次就生效 —— 和接口页一致。
         */
        const preCode = scriptOf(request, 'pre');
        if (preCode) {
          const scriptRun = await runPreScript(preCode, varsNow(), {
            request: requestInfo(request, varsNow()),
          });
          // 只落本轮。脚本改的变量要是写进环境，就成了「跑一次测试顺手改了配置」
          Object.entries(scriptRun.changes).forEach(([key, value]) => {
            sink[key] = value;
            // 之前删过、这一步又写回来了：把它从「已删名单」里放出来
            if (removed) removed.delete(key);
          });
          scriptRun.removals.forEach((key) => {
            delete sink[key];
            // 只删本层不够：环境 / 方案变量里同名的那份会盖回来，所以单独记一笔
            if (removed) removed.add(key);
          });
          /*
           * 记在本步上。
           *
           * 续跑时被跳过的成功步骤不会重跑，但它们改过的变量得还给后面的步骤 ——
           * 不记的话，「第一步脚本算个签名、第二步用它」这种链条一续跑就断，
           * 后一步会把 {{签名}} 原样发出去。
           */
          entry.scriptVars = { changes: scriptRun.changes, removals: scriptRun.removals };
          // 脚本日志留在本步（报告里就地看），同时进会话控制台（汇总看）。
          // 不进 STEP_KEEP，所以不会落盘撑大存档
          attachScriptRun(entry, 'pre', scriptRun, planLabel);
          if (!scriptRun.ok) {
            entry.status = 'failed';
            entry.error = '前置脚本执行失败：' + scriptRun.error;
            if (stopOnError) return 'failed';
            anyFailed = true;
            continue;
          }
        }

        // 发之前再看一眼有没有被叫停：这一步的请求压根没发出去，条目已经建了，
        // 得自己收拾干净 —— 留成 'running' 的话，报告里会永远显示「跑着呢」，
        // 看着像卡住了
        if (runtime.planStop) {
          entry.status = 'stopped';
          return 'stopped';
        }

        /*
         * 用到的变量一个都没取到值 —— 不发。
         *
         * 发出去就是把 {{token}} 原样送到服务端，换回一个 401 或者一份脏数据；
         * 报告里还会多出几条「失败」，把真正的根因（上一步没成）埋掉。
         * 所以标成「未执行」——它压根没跑，跟失败是两回事。
         *
         * 放在脚本之后：脚本自己也能产出变量（env.set 算签名之类），先让它跑完。
         */
        const missing = missingVars(request, varsNow());
        if (missing.length) {
          entry.status = 'missing';
          entry.error = `缺 ${missing.join('、')}`;
          /*
           * 「停下」策略对这一步同样算数。
           *
           * 它和其他几种「这步没成」是同一件事，只有这一条以前漏了判断 ——
           * 结果就变成：断言不过能停下来，缺变量反而一路跑到底。
           */
          if (stopOnError) return 'missing';
          anyFailed = true;
          continue;
        }

        const { result, assertions } = await sendStep(request, varsNow, attempt);
        entry.attempts = attempt.count;
        entry.httpStatus = result.status;
        entry.time = result.time;
        entry.url = result.request.url;
        entry.response = result;

        entry.assertions = assertions;
        entry.extracted = runExtracts(request.extracts, result).map((item) => {
          const value = item.ok ? formatValue(item.value) : '';
          // 同上：只写本轮，跑完就没了。报告里会逐条列出来，不用靠环境留痕
          if (item.ok) sink[item.key] = value;
          // from / reason 一起留着：报告里要说清楚「从哪儿取的」「为什么没取到」
          return {
            key: item.key,
            path: item.path,
            from: item.from,
            value,
            ok: item.ok,
            reason: item.reason,
          };
        });

        /*
         * 后置脚本：响应到手、断言和提取都做完之后跑。
         *
         * 它读得到完整响应（response.status / headers / body / json），写出来的变量
         * 和前置一样只落本轮 —— 报「算不出来的派生值」交给它，比如从数组里按条件
         * 挑一项、对提取出来的值做变换、多字段联动的判断。
         *
         * 脚本失败 = 这一步失败（请求已经发了，结果照留），和前置脚本一个口径。
         */
        const afterCode = scriptOf(request, 'post');
        if (afterCode) {
          const afterRun = await runPostScript(afterCode, varsNow(), result, {
            request: requestInfo(request, varsNow()),
          });
          Object.entries(afterRun.changes).forEach(([key, value]) => {
            sink[key] = value;
            if (removed) removed.delete(key);
          });
          afterRun.removals.forEach((key) => {
            delete sink[key];
            if (removed) removed.add(key);
          });
          entry.scriptVars = {
            changes: { ...(entry.scriptVars?.changes || {}), ...afterRun.changes },
            removals: [...new Set([...(entry.scriptVars?.removals || []), ...afterRun.removals])],
          };
          attachScriptRun(entry, 'post', afterRun, planLabel);

          if (!afterRun.ok) {
            entry.status = 'failed';
            entry.error = '后置脚本执行失败：' + afterRun.error;
            if (stopOnError) return 'failed';
            anyFailed = true;
            continue;
          }
        }

        /*
         * 通过与否：HTTP ≥ 400 或断言没过，两条都算失败。
         *
         * 判据在 planSteps.stepVerdict 里（纯函数、有单测）—— 这里曾经只查断言，
         * 于是「返回 500 但没配断言」的步骤会被标成通过，而重试逻辑明明知道它挂了。
         */
        const verdict = stepVerdict(result, entry.assertions);
        if (!verdict.ok) {
          entry.status = 'failed';
          entry.error = verdict.error;
          if (stopOnError) return 'failed';
          anyFailed = true;
          continue;
        }
        entry.status = 'ok';
      } catch (e) {
        entry.attempts = attempt.count;

        // 被叫停不是失败：标成「已停止」，这一轮照样能点开看跑到哪一步了
        if (isAbort(e)) {
          entry.status = 'stopped';
          return 'stopped';
        }

        entry.status = 'failed';
        entry.error = e?.message || String(e);
        if (stopOnError) return 'failed';
        anyFailed = true;
        continue;
      }
    }

    return anyFailed ? 'failed' : 'ok';
  };

  /** 第 r 条数据行的列值（{列名: 值}）。列值整轮不变，现取即可 */
  const rowVarsOf = (r) => {
    const row = dataRows[r];
    if (!row) return {};
    return Object.fromEntries(columns.map((col, i) => [col, row[i] ?? '']));
  };

  /**
   * 跑**一个步骤在一条数据行上**：发请求 → 断言 → 提取。
   *
   * 这是执行的最小单元。整轮就是「对每一个步骤，把它在所有数据行上跑一遍」——
   * 外层步骤、内层数据行，一步一步推进（见下面的执行循环）。
   *
   * 变量优先级（越靠后越具体）：
   *   环境 / 账号  <  方案自己的变量  <  整轮步骤产出的  <  本行脚本 / 提取产出的
   *   <  这条数据行的列值
   *
   * 「整轮步骤产出的」必须在这一层：登录（整轮跑一遍）提取的 token，后面每个
   * 数据行都要带上 —— 漏掉它，所有按行跑的步骤全部「缺 token」，一个请求都发
   * 不出去，而登录明明是成功的。
   *
   * @returns {Promise<'ok'|'failed'|'stopped'>} 这一步在这一行上的结果
   */
  const runOneStep = async (step, s, r, rowVars) => {
    const runRow = run.rows[r];
    const local = rowLocals[r];
    const removed = rowRemoved[r];
    const varsNow = () =>
      mergeVars(removed, runEnvVars, planVars, sharedLocals, local, rowVars);

    runRow.status = 'running';
    // noOffset 与落点都用 s：结果按下标放进这一行的 steps，报告里步骤顺序就和界面上一致
    await runOnce([step], varsNow, local, runRow.steps, s, s, removed);
    // 这一轮是「只重跑失败的」的话，标明这格是本体还是陪跑 —— 报告里要分开列
    const marked = runRow.steps[s];
    if (marked && only) marked.rerun = only.get(`${r}:${s}`) || '';

    /*
     * 这一行现在的状态。
     *
     * 按「已记录的步骤」现算：有失败就是失败；全跑完且全成功才算过；否则还在跑
     * （步骤优先时，第 1 步跑完了、第 2 步还没轮到，这一行就该是「跑到一半」）。
     */
    // eachCount 是本模式下每行应跑的步骤数：step = 判成 each 的，round = 除手动 once 外的全部
    const recs = (runRow.steps || []).filter(Boolean);
    if (recs.some((x) => x.status === 'failed')) runRow.status = 'failed';
    else if (recs.some((x) => x.status === 'missing')) runRow.status = 'missing';
    else if (recs.some((x) => x.status === 'stopped')) runRow.status = 'stopped';
    else if (recs.length === eachCount && recs.every((x) => x.status === 'ok')) runRow.status = 'ok';
    else runRow.status = 'running';

    return runRow.steps[s]?.status || 'stopped';
  };

  /**
   * 跑一个**整轮步骤**：只发一次，结果记在 run.shared 的对应下标上，不占数据行格子。
   *
   * 两种作用范围都会用它 —— step 模式是自动判成 once 的；round 模式是手动标 once 的
   * 前置步骤。抽出来是为了让两种模式共用同一段发请求 / 记失败的逻辑。
   */
  const runSharedStep = async (s) => {
    // 「只重跑失败的」没挑中这一步就跳过（整轮一遍的记在 -1 上，和执行时一致）
    if (only && !only.has(`-1:${s}`)) return;
    const varsNow = () => mergeVars(sharedRemoved, runEnvVars, planVars, sharedLocals);
    const outcome = await runOnce([allSteps[s]], varsNow, sharedLocals, run.shared, s, s, sharedRemoved);
    const rec = run.shared[s];
    if (rec && only) rec.rerun = only.get(`-1:${s}`) || '';
    if (outcome === 'failed') {
      hitFailure = true;
      if (stopOnError) stopIssuing = true;
    }
    if (outcome === 'missing' && stopOnError) stopIssuing = true;
  };

  /**
   * 跑**一个步骤**：把它在所有数据行上跑一遍。
   *
   * 这是执行的中间一层 —— 外层是步骤（一步一步来，这一步跑完才轮到下一步），
   * 内层才是数据行。「并发数」作用在数据行之间；设成 1 就是一条接一条。
   *
   * 续跑时跳过「这一步在这一行已经成功过」的那些，只补没成的。
   */
  const runStep = async (s) => {
    if (schedule.shared.includes(s)) {
      await runSharedStep(s);
      return;
    }
    const step = allSteps[s];

    const todo = [];
    for (let r = 0; r < dataRows.length; r++) {
      // 「只重跑失败的」：这一轮只跑挑中的格子，其余整轮不碰
      if (only && !only.has(`${r}:${s}`)) continue;
      todo.push(r);
    }
    if (!todo.length) return;

    let next = 0;
    const worker = async () => {
      for (;;) {
        if (stopIssuing || runtime.planStop) return;
        // 并列跑的几个 worker 都停在这儿；恢复时一起醒，接着抢数据行
        await pauseGate();
        if (stopIssuing || runtime.planStop) return;
        const i = next++;
        if (i >= todo.length) return;

        const r = todo[i];
        const outcome = await runOneStep(step, s, r, rowVarsOf(r));
        if (outcome === 'failed') {
          hitFailure = true;
          if (stopOnError) {
            stopIssuing = true;
            // 别的 worker 手里还有跑了一半的行，等它们回来，也把这笔账记下来
            markInFlight(run);
            return;
          }
        }
        // 缺变量在「停下」策略下同样停发 —— 但它不是失败，整轮不因此标红
        if (outcome === 'missing' && stopOnError) {
          stopIssuing = true;
          markInFlight(run);
          return;
        }
        if (outcome === 'stopped') return;

        // 「发起间隔」：同一批里上一条拿到结果（或超时）之后再等这么久
        if (intervalMs) await sleep(intervalMs, runtime.planAbort?.signal);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  };

  /**
   * round 模式：外层数据行（轮），内层步骤。
   *
   * 一轮里所有步骤严格按列表顺序串行 —— 后一步能拿到前一步在这一行提取的值。
   * 「并发数」作用在轮与轮之间：设成 1 就是一轮接一轮，大于 1 则几轮同时在跑
   * （各轮的行号、变量表都是分开的，互不串）。
   */
  const runRounds = async () => {
    let next = 0;
    const worker = async () => {
      for (;;) {
        if (stopIssuing || runtime.planStop) return;
        await pauseGate();
        if (stopIssuing || runtime.planStop) return;
        const r = next++;
        if (r >= dataRows.length) return;
        // 「只重跑失败的」：这一轮没挑中任何格子就不开这一轮
        if (only && !schedule.perRow.some((s) => only.has(`${r}:${s}`))) return;

        let ranBefore = false;
        for (const s of schedule.perRow) {
          if (stopIssuing || runtime.planStop) return;
          if (only && !only.has(`${r}:${s}`)) continue;
          await pauseGate();
          if (stopIssuing || runtime.planStop) return;
          // 发起间隔：等上一步拿到结果再等，第一步不等
          if (ranBefore && intervalMs) await sleep(intervalMs, runtime.planAbort?.signal);
          ranBefore = true;

          const outcome = await runOneStep(allSteps[s], s, r, rowVarsOf(r));
          if (outcome === 'failed') {
            hitFailure = true;
            if (stopOnError) {
              stopIssuing = true;
              markInFlight(run);
              return;
            }
          }
          if (outcome === 'missing' && stopOnError) {
            stopIssuing = true;
            markInFlight(run);
            return;
          }
          if (outcome === 'stopped') return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, dataRows.length) }, worker));
  };

  try {
    if (dataScope === 'round') {
      /*
       * 整轮一次的步骤先跑完：每轮都要用它的产出（比如登录的 token），
       * 不能等跑到某一轮再取。step 模式不在这里跑 —— 它由 runStep 在原位置跑。
       */
      for (const s of schedule.shared) {
        if (runtime.planStop || stopIssuing) break;
        await pauseGate();
        if (runtime.planStop) break;
        await runSharedStep(s);
      }
      await runRounds();
    } else {
      /*
       * 一步一步推进：这一步在所有数据行上跑完，才轮到下一步。
       *
       * 后面那步因此能看见前面那步对**全部数据**做过什么（批处理里最要紧的一条），
       * 同一个接口的请求也是连着的 —— 而不是三个接口按数据行交替着来回横跳。
       */
      for (let s = 0; s < allSteps.length; s++) {
        if (runtime.planStop || stopIssuing) break;
        await pauseGate();
        if (runtime.planStop) break;
        await runStep(s);
      }
    }

    run.finishedAt = Date.now();
    if (runtime.planStop) run.status = 'stopped';
    else if (hitFailure) run.status = 'failed';
    else run.status = 'done';
  } catch (e) {
    /*
     * 意料之外的异常（引擎自己出的问题，不是接口挂了）。
     *
     * 不接住的话，状态会永远停在「running」、行全挂着「未执行」—— 界面上看着
     * 还在跑，其实早就断了，而且没有任何地方说明发生了什么。上一轮那个
     * `eff is not defined` 就是这么表现的。
     */
    run.engineError = e?.message || String(e);
  } finally {
    // 状态在这兜底：正常跑完的那条路已经算好了，走到这儿还是 running 就说明是异常中断
    run.finishedAt = run.finishedAt || Date.now();
    if (run.status === 'running' || !run.status) run.status = 'failed';

    // 留两份：会话里那份带响应体（还能点开看，见开头的 planRunCache），
    // 落盘那份只留摘要。落盘的是「最近几次」的数组，新的在前 —— 续跑会更新同一次
    // （at 不变），所以先按 at 去掉旧的再插到最前面，免得同一份结果出现两遍。
    // 放在 finally 里：中途出异常时，跑到哪儿了也得留住。
    // 但方案已经不在了（项目/方案被删）就别写 —— 否则又留一条孤儿记录
    const planStillExists = state.projects.some((p) =>
      (p.plans || []).some((pl) => pl.id === draft.id)
    );
    if (planStillExists) {
      const previous = (state.planRuns[draft.id] || []).filter((r) => r.at !== run.at);
      state.planRuns[draft.id] = [slimRun(run), ...previous].slice(0, MAX_PLAN_RUNS);
    }

    state.planRunning = false;
    state.planRunningId = '';
    runtime.planAbort = null;
    // 暂停标记跟着这一轮一起收掉：留着的话下一轮一开跑就卡在闸门上
    runtime.planPaused = false;
    runtime.pauseGate = null;
    state.planPaused = false;
    /*
     * 环境 / 账号：只有「用户中途没动过」才恢复。
     *
     * 跑一轮可能几分钟，中途在顶栏换了环境，跑完再盖回原样等于把用户的选择
     * 悄悄丢掉 —— 而恢复本来只是为了不让这次运行的临时选择留在界面上。
     */
    if (!runEnvId || state.activeEnvId === runEnvId) state.activeEnvId = envBackup;
    // 比较的是「这次真正切成的那个账号」而不是方案里写的 id：方案记了个别的
    // 环境的账号时，我们用本环境第一个兜底，写死的 runUserId 就永远比不上，
    // 用户原本选中的第二个账号会被悄悄丢掉
    if (!runUserId || state.activeUserId === runUserApplied) state.activeUserId = userBackup;
    // 运行期间临时切过账号，恢复后 activeUserId 有可能属于另一个环境（或已删掉）。
    // 对齐一次，别让下一轮「用户自己的数据」挂错人
    ensureActiveUserValid();
  }
}

/** 这一轮重跑会挑中哪些格子（不给界面渲染用，只算大小）。没得挑就返回 null */
function rerunPlanSize(run) {
  const draft = planDraft.value;
  if (!draft || !run || state.planRunning) return null;
  const allSteps = (draft.steps || []).filter((s) => s.enabled && !stepSourceMissing(s));
  if (!allSteps.length) return null;

  const only = rerunTargets(run, allSteps, draft.data?.columns || [], planDataScope(draft));
  if (!only.size) return null;
  const kinds = [...only.values()];
  return {
    targets: kinds.filter((k) => k === 'target').length,
    deps: kinds.filter((k) => k === 'dep').length,
  };
}

/**
 * 只重跑失败的。
 *
 * 为什么不整套重跑：跑 200 行挂 3 行时，整套重来要几分钟，其中 197 行上一轮已经
 * 过了；更麻烦的是很多接口「建过就不能再建」，重复跑还会自己跟自己打架。
 *
 * 单跑那几个失败格子也不行 —— 它们要用的变量是上一轮现攒的，跑完就清了，直接跑
 * 只会得到一片「缺 token」。所以连依赖链一起挑出来，按方案里的原顺序重跑一遍。
 */
export function rerunFailedPlan() {
  const draft = planDraft.value;
  const run = state.planRun;
  if (!draft || !run || state.planRunning) return;

  const allSteps = (draft.steps || []).filter((s) => s.enabled && !stepSourceMissing(s));
  if (!allSteps.length) return;

  const only = rerunTargets(run, allSteps, draft.data?.columns || [], planDataScope(draft));
  if (!only.size) return;

  // 上一轮的结果留在历次运行里，这一轮是一条新记录（run.only 标明重跑的规模）
  runPlan(false, only);
}
