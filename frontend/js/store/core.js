// ---------------------------------------------------------------------------
// 共享状态核心：只依赖 base.js（state）与 vue，不 import store.js
//
// 放的是「多个子模块都要用、又只碰 state」的东西：派生选择器（当前项目 / 当前
// 方案 / 环境与账号）、页内弹层、标签页开关、控制台、保留分组常量、环境账号兜底。
// store.js 与 store/{persist,planRunner,openapiImport}.js 都从这里取，依赖方向
// 变成单向：store.js → 子模块 → core.js → base.js，不再有循环引用。
// ---------------------------------------------------------------------------
import { computed, reactive, watch } from 'vue';
import { clone, state, uid } from './base.js';

export const activeProject = computed(
  () => state.projects.find((p) => p.id === state.activeProjectId) || null
);

export const allRequests = computed(() => activeProject.value?.requests || []);

export const activeTab = computed(
  () => state.tabs.find((t) => t.id === state.activeTabId) || null
);

/**
 * 正在编辑的请求 —— 返回的是标签页里的 draft，**不是**项目里那份。
 *
 * 编辑器的所有改动都落在 draft 上，项目里的真身要等点保存才更新。
 * 没打开标签页的请求自然也是 null（未保存的新请求同样在这里，
 * 因为它还没进项目）。
 */
export const activeRequest = computed(() => activeTab.value?.draft || null);

/**
 * 给标签页挂上「草稿一改就 +1」的监听。
 *
 * 必须在 push 之后调用，拿的是响应式代理 —— 往裸对象上写没人听得见（没有 set
 * 陷阱就不会触发别人的依赖），修订号会一直停在 0。
 *
 * pick 允许先把草稿里某一块摘掉再监听：方案草稿挂着整张测试数据表，
 * 而数据走的是「改完自动落盘」那条路，不该算进脏判定，也不该在打字时被走一遍。
 */
const draftStops = new WeakMap();

export function watchDraft(tab, pick = (draft) => draft) {
  const stop = watch(
    () => pick(tab.draft),
    () => {
      tab.draftRev += 1;
    },
    { deep: true, flush: 'sync' }
  );
  draftStops.set(tab, stop);
}

/** 标签页关掉时把监听一起停掉 —— 不然它会抱着草稿不放 */
export function unwatchDraft(tab) {
  const stop = draftStops.get(tab);
  if (!stop) return;
  stop();
  draftStops.delete(tab);
}

/**
 * 当前项目自己的环境。
 *
 * 环境挂在项目下（`env.projectId`）。以前环境是全局一份，两个项目共用同一批
 * 环境和账号 —— 在 A 项目里改了 token，B 项目下次发请求就带着别人的身份出去了，
 * 而界面上完全看不出来。隔离之后切项目就是各自的一套。
 *
 * 项目外（项目列表页）没有「当前项目」，返回空数组：那里也没有任何地方读环境。
 */
export const projectEnvironments = computed(() => {
  const pid = state.activeProjectId;
  if (!pid) return [];
  return state.environments.filter((e) => e.projectId === pid);
});

export const activeEnv = computed(
  () => projectEnvironments.value.find((e) => e.id === state.activeEnvId) || null
);

/** 当前环境里选中的用户（认证信息挂在用户上）。 */
export const activeUser = computed(() => {
  const env = activeEnv.value;
  if (!env || !env.users) return null;
  return env.users.find((u) => u.id === state.activeUserId) || env.users[0] || null;
});

// ------------------------------- 页面中心 Toast -------------------------------

/** Toast 停留时长（毫秒） */
export const TOAST_MS = 1800;

let toastTimer = 0;

/**
 * 弹一条页面中心 Toast（全项目通用，只显示文字）。
 *
 * 用于「操作成功 / 状态已切换」这类一次性反馈；错误提示仍走各自页面里的
 * 错误条（需要停留更久、带重试入口）。同一时刻只显示一条，后来的覆盖前一条。
 */
export function showToast(text) {
  if (!text) return;
  state.toast = { text: String(text), at: Date.now() };
  if (toastTimer) clearTimeout(toastTimer);
  const at = state.toast.at;
  toastTimer = setTimeout(() => {
    toastTimer = 0;
    if (state.toast.at === at) {
      state.toast = { text: '', at: 0 };
    }
  }, TOAST_MS);
  if (toastTimer && typeof toastTimer.unref === 'function') toastTimer.unref();
}

export function clearToast() {
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = 0;
  state.toast = { text: '', at: 0 };
}

// ------------------------------- 页内确认弹层 -------------------------------

/**
 * 统一装配弹层内容。
 *
 * 每个字段都给默认值：state.confirm 是整体替换的，少写一个字段就会变成
 * undefined 传到组件里，那些 v-if 判断跟着一起失效。
 */
export function setConfirm(patch) {
  state.confirm = {
    open: true, title: '', message: '', confirmText: '确认删除',
    thirdText: '', hideCancel: false, alertOnly: false, withInput: false,
    inputPlaceholder: '', inputValue: '',
    withSelect: false, selectOptions: [], selectValue: '',
    action: null, thirdAction: null,
    ...patch,
  };
}

export function askConfirm(title, message, action, confirmText = '确认删除') {
  setConfirm({ title, message, action, confirmText });
}

export function askAlert(title, message) {
  setConfirm({ title, message, confirmText: '知道了', alertOnly: true });
}

/**
 * 让用户先输入一个名字，确定后再执行 action(name)。
 *
 * 确认按钮默认写「创建」—— 这是这个弹层最常见的用途（新建项目 / 目录 / 方案…）。
 * 而在**已有的东西**上编辑（改名、复制一份）按钮统一写「保存」：那不是在创建新的
 * 什么，就是把手填的这个名字存下来，写「创建」会让人以为又要点出一份。
 */
export function askInput(
  title, message, placeholder, defaultValue, action, confirmText = '创建'
) {
  setConfirm({
    title, message, action, confirmText, withInput: true,
    inputPlaceholder: placeholder, inputValue: defaultValue || '',
  });
}

export function closeConfirm() {
  state.confirm = { ...state.confirm, open: false, action: null, thirdAction: null };
}

export function confirmYes(value) {
  const { action, withInput, withSelect } = state.confirm;
  closeConfirm();
  // 输入框和下拉选择都把「选了什么」交给 action；别的弹层不需要参数
  if (typeof action === 'function') return action(withInput || withSelect ? value : undefined);
}

/** 第三个按钮（只在「有未保存的改动」那类弹层里出现）。 */
export function confirmThird() {
  const { thirdAction } = state.confirm;
  closeConfirm();
  if (typeof thirdAction === 'function') return thirdAction();
}

// ------------------------------- 标签页 -------------------------------

/** 在项目里找出这个请求和它的下标（项目只有一份请求数组了，不用再翻）。 */
export function locate(requestId) {
  const requests = allRequests.value;
  const index = requests.findIndex((r) => r.id === requestId);
  if (index < 0) return null;
  return { index, request: requests[index] };
}

/** 离开当前标签页之前，把响应这几样快照下来 —— 它们不持久化，跟着标签页走。 */
function captureActive() {
  const tab = activeTab.value;
  if (!tab) return;
  tab.response = state.response;
  tab.error = state.error;
  tab.assertionResults = state.assertionResults;
  tab.extractResults = state.extractResults;
  tab.scriptWrites = state.scriptWrites;
  tab.scriptWriteStatus = state.scriptWriteStatus;
  tab.scriptWriteAt = state.scriptWriteAt;
  tab.scriptRun = state.scriptRun;
}

export function restoreActive(tab) {
  state.response = tab ? tab.response : null;
  state.error = tab ? tab.error : '';
  state.assertionResults = tab ? tab.assertionResults : [];
  state.extractResults = tab ? tab.extractResults || [] : [];
  state.scriptWrites = tab ? tab.scriptWrites || [] : [];
  state.scriptWriteStatus = (tab && tab.scriptWriteStatus) || null;
  state.scriptWriteAt = tab ? tab.scriptWriteAt || 0 : 0;
  state.scriptRun = tab ? tab.scriptRun : null;
}

export function activateTab(id) {
  if (state.activeTabId === id) return;
  captureActive();
  state.activeTabId = id;
  const tab = activeTab.value;
  state.activeRequestId = tab ? tab.requestId : '';
  restoreActive(tab);
}

/** 一个空白请求。字段顺序固定 —— 脏值比较是整个对象转字符串，顺序得稳。 */
export function blankRequest(dirId = '') {
  return {
    id: 'req-' + uid(),
    name: '新建请求',
    method: 'GET',
    /** 挂在哪个目录下（空串 = 根，也就是「未分组」那一栏）。同级次序由 sort 决定 */
    dirId: dirId || '',
    // 默认不带结尾斜杠：粘贴具体路径时基本都是 / 开头的，
    // 这里留斜杠就会拼成 {{baseUrl}}//users 这种
    url: '{{baseUrl}}',
    params: [],
    /**
     * URL 里的 {路径参数} 填什么。行是 { key, value }，key 跟着 URL 走 ——
     * 界面上那几行是从 URL 扫出来的，不是让用户手加的，所以这里可能比 URL 里
     * 现有的多（改错了 URL 再改回去，填过的值还在）。多出来的不影响发送。
     */
    pathParams: [],
    // 不预置 Content-Type：发送时会按 body 格式自动补一个。
    // 固定写死反而会在切成 XML / 表单之后对不上
    headers: [],
    /**
     * 前置 / 后置各自引用项目里哪一份「公共脚本」（空串 = 不引用，只写自己的）。
     *
     * 脚本体放在项目的 publicScripts 里，请求这边记 id + 一份本地草稿
     * （见下面的 scriptDrafts）：检出后改的是草稿，点保存才写回库、同步所有引用。
     */
    preScriptId: '',
    postScriptId: '',
    /**
     * 检出公共脚本时的本地副本，按公共脚本 id 存：{ [psId]: 脚本内容 }。
     *
     * 和自定义的 script / afterScript **分开放**，就是为了谁也别覆盖谁：
     * 右栏切到公共脚本时编辑的是这里，切回「自定义」时本接口原来写的还在。
     * 执行时取哪一份由 scriptOf 决定。
     */
    scriptDrafts: {},
    body: '',
    bodyType: 'json',
    bodyForm: [],
    script: '',
    /** 后置脚本：响应回来之后跑，多一个 response 形参（见 script.js） */
    afterScript: '',
    assertions: [],
    extracts: [],
  };
}

export function pushTab(request, isNew, chooseDir = false) {
  const draft = clone(request);
  const tab = {
    id: 'tab-' + uid(),
    requestId: draft.id,
    isNew,
    /**
     * 保存时要先问「存到哪个目录」。
     *
     * 只有凭空新建的（标签条那颗 ＋ 新建的请求）才是 true —— 它还没定落点。
     * 从某个目录的 ＋ 建的，落点就是那个目录，不用再问。
     */
    chooseDir: !!chooseDir && isNew,
    draft,
    baseline: clone(draft),
    /** 打开草稿时的行版本：保存乐观锁只认它，不用已被同步刷新的 project.requests[i].rev */
    baseRev: typeof request.rev === 'number' ? request.rev : undefined,
    /** 草稿变过几次 / 已存到哪一版。脏判定只看这两个整数，见 tabIsDirty */
    draftRev: 0,
    savedRev: 0,
    response: null, error: '', assertionResults: [], extractResults: [], scriptWrites: [], scriptWriteStatus: null, scriptWriteAt: 0, scriptRun: null,
  };
  state.tabs.push(tab);
  // 必须在 push 之后挂：要拿到数组里的响应式代理，往裸对象上写没人听得见
  watchDraft(state.tabs[state.tabs.length - 1]);
  activateTab(tab.id);
  return tab;
}

/** 打开一个已存在的请求。已经开着就切过去，不重复开。 */
export function openRequest(requestId) {
  const opened = state.tabs.find((t) => t.requestId === requestId);
  if (opened) {
    activateTab(opened.id);
    return;
  }
  const found = locate(requestId);
  if (!found) return;
  pushTab(found.request, false);
}

/** 丢掉某个标签页，不弹提示。请求 / 目录 / 项目被删时走这条路。 */
export function dropTab(id) {
  const index = state.tabs.findIndex((t) => t.id === id);
  if (index < 0) return;

  const wasActive = state.activeTabId === id;
  unwatchDraft(state.tabs[index]);
  state.tabs.splice(index, 1);
  if (!wasActive) return;

  // 优先接右边那个（和浏览器一致），没有就退左边
  const next = state.tabs[index] || state.tabs[index - 1] || null;
  state.activeTabId = next ? next.id : '';
  state.activeRequestId = next ? next.requestId : '';
  restoreActive(next);
}

/** 把这些请求的标签页全收掉。 */
/** 关掉挂着的请求标签页（按 requestId），用于删请求 / 导入覆盖后的收尾 */
export function dropTabsOf(requestIds) {
  const doomed = state.tabs.filter((t) => requestIds.includes(t.requestId)).map((t) => t.id);
  doomed.forEach(dropTab);
}

/** 当前项目的方案列表。老存档里没有 plans 字段，兜一下。 */
export const plans = computed(() => activeProject.value?.plans || []);

export const activePlanTab = computed(
  () => state.planTabs.find((t) => t.id === state.activePlanTabId) || null
);

/** 正在编辑的那份方案。左栏和右侧操作的都是它，点保存才写回 plans。 */
export const planDraft = computed(() => activePlanTab.value?.draft || null);

/** 某个方案「现在该显示的那份结果」：会话里那份带响应体的优先，其次落盘最新一次 */
export function planRunFor(planId) {
  if (!planId) return null;
  return state.planRunCache[planId] || state.planRuns[planId]?.[0] || null;
}

/**
 * 找一步的源头请求。
 *
 * 先按 id 认（sourceId，或步骤里那份请求自己带的 id）；认不出 —— 接口被
 * OpenAPI 重新导入覆盖过、请求 id 全换了 —— 再按「名字 + 方法」认：
 * 同名同方法且只有一个，就认它是源头。认不出唯一一个才算真的没了。
 */
export function findStepSource(step) {
  if (!step) return null;
  const reqs = allRequests.value;
  const direct =
    reqs.find((r) => r.id === step.sourceId) || reqs.find((r) => r.id === step.request?.id);
  if (direct) return direct;

  const name = step.request?.name;
  const method = step.request?.method;
  if (!name) return null;
  const hits = reqs.filter((r) => r.name === name && r.method === method);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * 这一步相对项目里的请求改过没有。
 * 不加额外标志：两边一比就知道，把改动改回原样标记会自己消失。
 */
export function stepChanged(step) {
  const source = findStepSource(step);
  if (!source) return false;
  // id 不算改动：接口被导入覆盖后 id 会换，内容没变就不该标「改过」
  const strip = (r) => {
    const { id, ...rest } = r || {};
    return rest;
  };
  return JSON.stringify(strip(step.request)) !== JSON.stringify(strip(source));
}

/** 源头请求被删了 —— 同步不回来，只能删掉这一步。 */
export function stepSourceMissing(step) {
  // 手动写入的步骤没有源头（sourceId 为空），不算「没了」
  if (!step?.sourceId) return false;
  return !findStepSource(step);
}

/** 收掉一个方案标签页，不问。删除方案 / 换项目走这条路。 */
/** 读档时要把指向已删方案的标签页收掉，persist 也用它 */
export function dropPlanTab(id) {
  const index = state.planTabs.findIndex((t) => t.id === id);
  if (index < 0) return;

  const wasActive = state.activePlanTabId === id;
  unwatchDraft(state.planTabs[index]);
  state.planTabs.splice(index, 1);
  if (!wasActive) return;

  // 优先接右边那个，和请求标签页一致
  const next = state.planTabs[index] || state.planTabs[index - 1] || null;
  state.activePlanTabId = next ? next.id : '';
  state.activeStepId = next?.draft.steps?.[0]?.id || '';
  // 接过来的那个方案也有自己的运行结果，别当成「没跑过」
  state.planRun = planRunFor(next?.planId);
}

/**
 * 让「当前环境 / 账号」不悬空。
 *
 * 环境页在 activeEnvId 找不到时会回退显示第一个环境，而 store 的 activeEnv
 * **不回退** —— 两边不一致就会出现「页面上看着是环境 A，点新建用户却毫无反应」。
 * 这里只在选中项失效时兜一次底。
 */
export function ensureActiveEnvValid() {
  // 项目外不动：activeEnvId 是用户上次在同一项目里选的，别因为站在项目列表页
  // 就把它清掉。进项目时 openProject 会再兜一次底。
  if (!state.activeProjectId) return;

  const list = projectEnvironments.value;
  if (list.some((e) => e.id === state.activeEnvId)) return;
  const first = list[0];
  state.activeEnvId = first?.id || '';
  state.activeUserId = first?.users?.[0]?.id || '';
}

/**
 * 让「当前账号」也别悬空 —— 而且必须是**当前环境里的**账号。
 *
 * activeUser 这个 computed 在找不到 id 时会回落到环境里第一个用户，所以界面
 * 看上去一直正常；但 state.activeUserId 里留着的可能是另一个环境的 id（读盘、
 * 导入、老存档、方案运行临时切账号都可能留下）。读取端按回落后的用户取数据，
 * 任何按 state.activeUserId 记账的地方却算到别人头上 —— 这就是「串号」。
 * 这里把两者对齐，顺手把悬空的 id 修成真实生效的那个。
 *
 * 方案运行引擎收尾时也用它（跑完把临时切的账号对齐回来）。
 */
export function ensureActiveUserValid() {
  const env = activeEnv.value;
  // 项目外 / 还没有环境：别动，进了项目 openProject 会再兜一次底
  if (!env) return;
  const users = env.users || [];
  if (state.activeUserId && users.some((u) => u.id === state.activeUserId)) return;
  state.activeUserId = activeUser.value?.id || '';
}

/**
 * 保留分组：**谁写的变量就落在谁那一组**。
 *
 * 脚本 env.set() 写的 → 「脚本变量」；声明式「提取变量」拿到的 → 「提取的变量」。
 * 分两家是因为名字要对得上事实：提取出来的 token 从来没经过任何脚本，混在
 * 「脚本写入的变量」里，用户会以为自己的脚本在乱写（真有人这么报过）。
 *
 * 导入时那套「按分组名还原 id」（RESERVED_ENV_GROUP_IDS）由这张表派生，
 * 以后加保留分组只改这一处。
 */
export const RESERVED_GROUPS = {
  script: { id: 'g-script', name: '脚本变量' },
  extract: { id: 'g-extract', name: '提取的变量' },
};

/** 两个自动分组的 id。用户级运行时分区里用这套 id 区分脚本 / 提取 */
export const AUTO_GROUP_IDS = new Set(Object.values(RESERVED_GROUPS).map((g) => g.id));

/** 自动分组的「名字 → id」，导入时用来识别老文档里那两个废弃分组 */
export const RESERVED_GROUP_NAME_TO_ID = Object.fromEntries(
  Object.values(RESERVED_GROUPS).map((g) => [g.name, g.id])
);

/**
 * 取某个保留分组，没有就建。
 *
 * 参数是一组分组数组而不是环境：环境级和用户专属分区用的是同一套结构，
 * 写入时按归属选一层传进来就行。
 *
 * 新建的放在末尾：读端是「后覆盖前」，刚写进去的这份得是生效的那份。
 */
export function reservedGroup(groups, { id, name }) {
  let group = groups.find((g) => g.id === id);
  if (!group) {
    group = { id, name, vars: [] };
    groups.push(group);
  }
  if (!Array.isArray(group.vars)) group.vars = [];
  return group;
}

// ------------------------------- 控制台 -------------------------------
//
// 脚本里 console.* 的输出**只在这里**——它不是请求日志（那是「历史记录」那一栏的活），
// 收的就是「脚本想说的话」。会话级、不落盘：运行记录是精简摘要，日志可能很长，
// 而且脚本产物本来就是跑完即弃的东西。

/** 上限：再多也不是给人看的了，超了丢最旧并累计 dropped */
const CONSOLE_LIMIT = 1000;

/**
 * reveal 是「单独点『运行』跑脚本、这次有 console 输出」的自增信号。
 * 响应区拿它决定要不要自动切到控制台页签。只增不减：clearConsole 不能把它清零，
 * 否则每次发请求清空日志都会被当成一次新信号，把用户正在看的 Body 抢走。
 */
export const consoleLog = reactive({ entries: [], dropped: 0, reveal: 0 });

let consoleSeq = 0;

/**
 * 收一次脚本执行的日志。
 *
 * @param {string} source 出处说明（请求名 / 方案·第几步）
 * @param {'pre'|'post'} phase 哪一段脚本
 * @param {Object} run script.js 的返回值
 */
export function pushConsole(source, phase, run) {
  const at = Date.now();
  (run.logs || []).forEach((entry) => {
    consoleLog.entries.push({
      id: ++consoleSeq,
      at,
      source,
      phase,
      level: entry.level || 'log',
      args: entry.args || [],
    });
  });
  if (run.droppedLogs) consoleLog.dropped += run.droppedLogs;

  const overflow = consoleLog.entries.length - CONSOLE_LIMIT;
  if (overflow > 0) {
    consoleLog.entries.splice(0, overflow);
    consoleLog.dropped += overflow;
  }
}

export function clearConsole() {
  consoleLog.entries = [];
  consoleLog.dropped = 0;
  // reveal 故意不动：它是单调计数，不是「当前有多少条日志」
}
