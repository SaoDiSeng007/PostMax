// ---------------------------------------------------------------------------
// 读取 / 同步 / 实体写回的公共部分
//
// 数据存在后端 SQLite（见 backend/repo/）。前端 state 是后端数据的本地缓存：
//   · 启动：GET /api/bootstrap 拿项目摘要 + 环境摘要 + 偏好 + 当前变更号；
//   · 打开项目：GET /api/projects/<id> + GET /api/projects/<id>/environments；
//   · 写操作：各 store 模块调 repo.* 成功后再改本地 state（见 tree/tabs/plan/…）；
//   · 环境与偏好仍由界面直接改对象（没有保存按钮），这里用防抖 watcher 把变过的
//     环境逐行 PUT、偏好 PUT /api/prefs；
//   · 多窗口：本地写成功广播 seq（不直接推进拉取游标 state.sync.seq，避免跳号漏拉）；收到广播 / 30 秒轮询发现落后就
//     拉 /api/changes 增量，按变更重拉当前项目（不动未保存的标签页草稿）。
// ---------------------------------------------------------------------------
import { nextTick, reactive, toRaw, watch } from 'vue';
import { SCHEMA_VERSION, clone, state, uid } from './base.js';
import { runtime } from './runtime.js';
import * as repo from './repo.js';
import { quietDraftEdit } from './tabState.js';
import {
  AUTO_GROUP_IDS,
  activePlanTab,
  activeProject,
  allRequests,
  dropPlanTab,
  dropTabsOf,
  ensureActiveEnvValid,
  ensureActiveUserValid,
  planDraft,
  showToast,
  unwatchDraft,
} from './core.js';

// ------------------------------- 数据补齐 -------------------------------

/**
 * 老存档 / 手改过的环境可能缺 `groups` / `users` / `vars`。
 *
 * 读盘时补齐 —— 这些字段在 envVars、变量解析、方案运行里都是直接遍历的，
 * 缺一个就会抛 TypeError，界面表现是「整个顶栏和预览都没了」。
 *
 * `user.runtime` 是用户专属运行时分区：只把**已经存在的**分区修齐，不给老用户
 * 凭空造一个（保持原样最不容易看出差别）。
 */
function normalizeEnvironments(list = state.environments) {
  (list || []).forEach((env) => {
    if (!env || typeof env !== 'object') return;
    if (!Array.isArray(env.groups)) env.groups = [];
    if (!Array.isArray(env.users)) env.users = [];
    // 升级前的环境级运行时分组（g-script / g-extract）已废弃：读盘时直接剔除
    env.groups = env.groups.filter((g) => !g || !AUTO_GROUP_IDS.has(g.id));
    const fixVars = (vars) => {
      vars.forEach((v) => {
        if (v && typeof v === 'object' && v.enabled === undefined) v.enabled = true;
      });
    };
    env.groups.forEach((group) => {
      if (group && !Array.isArray(group.vars)) group.vars = [];
      if (group) fixVars(group.vars);
    });
    env.users.forEach((user) => {
      if (!user || typeof user !== 'object') return;
      if (!Array.isArray(user.vars)) user.vars = [];
      fixVars(user.vars);
      if (user.runtime && !Array.isArray(user.runtime.groups)) user.runtime.groups = [];
      (user.runtime?.groups || []).forEach((group) => {
        if (group && !Array.isArray(group.vars)) group.vars = [];
        if (group) fixVars(group.vars);
      });
    });
  });
}

/**
 * 把老存档里的「集合」并进项目的接口树（一次性迁移）。
 *
 * 规则：第一个集合直接落到项目根上；其余每个集合整体变成一个顶层目录，
 * 名字就是它原来的集合名。导入老项目包时也会走到这里。
 */
function migrateCollections(project) {
  const collections = Array.isArray(project.collections) ? project.collections : [];
  if (!collections.length) return;

  const dirs = [];
  const requests = [];
  const nextTopSort = () =>
    dirs.reduce((max, d) => (d.parentId ? max : Math.max(max, d.sort || 0)), -1) + 1;

  collections.forEach((collection, index) => {
    const sourceDirs = collection.dirs || [];
    const sourceRequests = collection.requests || [];

    if (index === 0) {
      sourceDirs.forEach((d) => dirs.push(clone(d)));
      sourceRequests.forEach((r) => requests.push(clone(r)));
      return;
    }

    const wrapperId = 'dir-' + uid();
    const name = String(collection.name || '').trim() || `未命名目录 ${index + 1}`;
    dirs.push({ id: wrapperId, name, parentId: '', sort: nextTopSort() });
    sourceDirs.forEach((d) => {
      const copy = clone(d);
      if (!copy.parentId) copy.parentId = wrapperId;
      dirs.push(copy);
    });
    sourceRequests.forEach((r) => {
      const copy = clone(r);
      if (!copy.dirId) copy.dirId = wrapperId;
      requests.push(copy);
    });
  });

  project.dirs = dirs;
  project.requests = requests;
  delete project.collections;
}

/** 项目对象兜底：补齐数组、修坏指针（老存档 / 导入文件都走这一套） */
export function normalizeProject(project) {
  if (!project || typeof project !== 'object') return project;
  migrateCollections(project);

  if (!Array.isArray(project.dirs)) project.dirs = [];
  if (!Array.isArray(project.requests)) project.requests = [];
  if (!Array.isArray(project.plans)) project.plans = [];
  if (!Array.isArray(project.planGroups)) project.planGroups = [];
  const dirs = project.dirs;

  dirs.forEach((d, i) => {
    if (d.parentId === undefined) d.parentId = '';
    if (typeof d.sort !== 'number') d.sort = i;
  });

  const dirIds = new Set(dirs.map((d) => d.id));
  dirs.forEach((d) => {
    if (!d.parentId) return;
    if (!dirIds.has(d.parentId)) {
      d.parentId = '';
      return;
    }
    const seen = new Set([d.id]);
    let cursor = d.parentId;
    while (cursor) {
      if (seen.has(cursor)) {
        d.parentId = '';
        break;
      }
      seen.add(cursor);
      cursor = dirs.find((x) => x.id === cursor)?.parentId || '';
    }
  });

  // 公共脚本：老存档里没有这个字段，兜一个空数组；缺省按「前后置通用」处理
  if (!Array.isArray(project.publicScripts)) project.publicScripts = [];
  project.publicScripts.forEach((s) => {
    if (!s || typeof s !== 'object') return;
    if (!s.scope) s.scope = 'both';
    if (typeof s.script !== 'string') s.script = '';
    if (typeof s.name !== 'string') s.name = '未命名公共脚本';
  });
  const scriptById = new Map(project.publicScripts.map((s) => [s.id, s]));

  // 只清掉指向已删除脚本的悬空 id；草稿原样跟着请求走
  const dropDanglingRef = (r) => {
    if (!r) return;
    if (r.preScriptId && !scriptById.has(r.preScriptId)) r.preScriptId = '';
    if (r.postScriptId && !scriptById.has(r.postScriptId)) r.postScriptId = '';
  };

  project.requests.forEach((r, i) => {
    if (!r || typeof r !== 'object') return;
    if (r.dirId === undefined) r.dirId = '';
    if (r.dirId && !dirIds.has(r.dirId)) r.dirId = '';
    if (typeof r.sort !== 'number') r.sort = dirs.length + i;
    migrateCheckout(r);
    dropDanglingRef(r);
  });
  (project.plans || []).forEach((plan) => {
    if (!plan || typeof plan !== 'object') return;
    if (!Array.isArray(plan.steps)) plan.steps = [];
    if (!Array.isArray(plan.vars)) plan.vars = [];
    plan.steps.forEach((step) => {
      migrateCheckout(step && step.request);
      dropDanglingRef(step && step.request);
    });
  });
  return project;
}

/**
 * 老数据迁移：检出式的那个版本把库里内容直接抄进了 request.script / afterScript，
 * 自定义脚本被顶掉。现在自定义字段只放本接口自己写的，公共脚本的副本按 id
 * 收进 scriptDrafts。
 */
export function migrateCheckout(r) {
  if (!r) return;
  [
    ['preScriptId', 'script'],
    ['postScriptId', 'afterScript'],
  ].forEach(([idKey, bodyKey]) => {
    const id = r[idKey];
    if (!id) return;
    if (r.scriptDrafts && typeof r.scriptDrafts[id] === 'string') return;
    if (!r.scriptDrafts || typeof r.scriptDrafts !== 'object') r.scriptDrafts = {};
    r.scriptDrafts[id] = String(r[bodyKey] || '');
    r[bodyKey] = '';
  });
}

// ------------------------------- 同步状态 -------------------------------

/**
 * 同步状态，用来在界面上提示「已保存 / 保存中 / 连不上后端」。
 * 字段名沿用旧版，SyncBadge / SyncAlert / planRunner 仍读它们。
 */
export const syncState = reactive({
  ready: false,
  saving: false,
  /** 有改动还在防抖等待或写回途中（环境 / 偏好这类自动保存） */
  pending: false,
  error: '',
  savedAt: 0,
  /** 已知的后端全局变更号（本地写成功时可能领先于增量拉取游标 state.sync.seq） */
  revision: 0,
  keyRevisions: {},
  mtime: '',
  /** 写操作撞了 409：等用户处理（顶部横幅） */
  conflict: false,
  /** 'request' | 'plan' | 'env' | 'project' ... */
  conflictReason: '',
  conflictKeys: [],
  /** 别的窗口 / 外部写过了，本页还没跟上（有未保存草稿时只标不载） */
  stale: false,
  remoteRevision: 0,
  readOnly: false,
  newerVersion: 0,
});

// ------------------------------- 内部状态 -------------------------------

/** 已经拉过整包的项目 id */
const loadedProjects = new Set();
/** 已经加载了完整环境对象（含 groups/users）的环境 id；摘要不算 */
const fullEnvIds = new Set();
/** env id → 上次与后端对齐时的内容快照（不含 rev） */
const savedEnvJson = new Map();
let savedPrefsJson = '';
const dirtyEnvIds = new Set();
let prefsDirty = false;

let saveTimer = 0;
let savingPromise = null;
/** 正在把后端数据装进内存：watcher 此时看到的改动不算用户编辑 */
let applying = 0;
/** 基准代次：异步同步回来时如果中途重载过，这次结论作废 */
let metaEpoch = 0;
const dataSyncTimers = new Map(); // planId -> timer id：每个方案独立防抖，切换标签页互不清 timer
let lastWatchedDataDraft = null; // 区分「切标签页换了 draft 引用」与「在当前标签页里改了测试数据」
let syncing = false;

const CHANNEL_NAME = 'postmax-state';
const META_POLL_MS = 30000;
let channel = null;
let metaPoll = 0;
let lastMetaAt = 0;

function envSnapshot(env) {
  const raw = toRaw(env) || {};
  const rest = {};
  Object.keys(raw).forEach((key) => {
    if (key === 'rev') return;
    rest[key] = raw[key];
  });
  return JSON.stringify(rest);
}

function prefsSnapshot() {
  return JSON.stringify({
    activeEnvId: state.activeEnvId || '',
    activeUserId: state.activeUserId || '',
    settings: state.settings || {},
  });
}

function prefsPayload() {
  return {
    activeEnvId: state.activeEnvId || '',
    activeUserId: state.activeUserId || '',
    settings: clone(state.settings || {}),
  };
}

// ------------------------------- 写错误处理 -------------------------------

/**
 * 实体写失败时的统一收尾：409 亮冲突横幅，其它错误记到 syncState.error 并 toast。
 * 本地状态此时还没改，界面保持原样。
 */
export function reportWriteError(e, fallback = '保存失败') {
  const msg = (e && e.message) || String(e);
  if (e && e.conflict) {
    syncState.conflict = true;
    syncState.conflictReason = e.entity || 'entity';
    syncState.conflictKeys = e.entity ? [e.entity] : [];
    syncState.error = '';
    showToast('这份数据在别处被改过，请先处理顶部提示');
    return;
  }
  syncState.error = msg;
  showToast(`${fallback}：${msg}`);
}

/**
 * 本窗口写入产生的变更 seq 集合：增量拉到时跳过这些「回声」的重拉副作用，
 * 但拉取游标照常跨过它们（不跳过别人的变更，也不被自己的写入触发重拉）。
 */
const ownSeqs = new Set();
const ownSeqQueue = [];
const OWN_SEQ_KEEP = 2000;

function rememberOwnSeq(n) {
  if (!Number.isFinite(n) || n <= 0 || ownSeqs.has(n)) return;
  ownSeqs.add(n);
  ownSeqQueue.push(n);
  while (ownSeqQueue.length > OWN_SEQ_KEEP) ownSeqs.delete(ownSeqQueue.shift());
}

/**
 * 本地写成功：推进已知版本号并广播给其它窗口，但**不推进本窗口的增量拉取游标 state.sync.seq**。
 *
 * 原先把写响应的 seq（比如 11）直接写进游标，会把别的窗口夹在这次写入之前的 6~10 一起跳过，
 * 增量拉取从此永远漏掉那几条远端修改。游标只能由 applyChanges 消费完批次后推进，
 * 或由全量基线快照（applyBootstrap）重建。
 */
let pullTimer = 0;

/**
 * 本地写成功后顺手排一次增量拉取（短防抖）：
 * 别的窗口夹在我们这次写入前后的远端变更可以立刻拉回来，不用干等 30s 轮询。
 * 游标仍只由 applyChanges 消费完批次后推进。
 */
function schedulePull() {
  if (!syncState.ready || syncState.readOnly || pullTimer) return;
  pullTimer = setTimeout(() => {
    pullTimer = 0;
    applyChanges();
  }, 60);
  if (pullTimer && typeof pullTimer.unref === 'function') pullTimer.unref();
}

export function syncSeq(seq) {
  const n = Number(seq);
  if (Number.isFinite(n) && n > 0) {
    rememberOwnSeq(n);
    if (n > syncState.revision) syncState.revision = n;
    syncState.savedAt = Date.now();
    announce(n);
    schedulePull();
  }
}

/** 局部拉取 / 执行补丁返回了更新：只记已知版本号，不动增量拉取游标 */
function noteKnownSeq(seq) {
  const n = Number(seq);
  if (Number.isFinite(n) && n > 0 && n > syncState.revision) syncState.revision = n;
}

function announce(seq) {
  if (!channel) return;
  try {
    channel.postMessage({ type: 'changed', seq });
  } catch {
    // 窗口正在关 / 浏览器不让发：不影响这次写入
  }
}

// ------------------------------- 读取 -------------------------------

function applyPrefs(prefs) {
  if (!prefs || typeof prefs !== 'object') return;
  if (typeof prefs.activeEnvId === 'string') state.activeEnvId = prefs.activeEnvId;
  if (typeof prefs.activeUserId === 'string') state.activeUserId = prefs.activeUserId;
  if (prefs.settings && typeof prefs.settings === 'object') {
    state.settings = { ...state.settings, ...prefs.settings };
  }
}

/** 启动摘要装进 state：项目是摘要（空数组），环境也是摘要，进项目再拉整包 */
function applyBootstrap(boot) {
  applying += 1;
  clearTimeout(saveTimer);
  saveTimer = 0;
  clearPlanDataQueues();

  const incoming = (boot.projects || []).map((p) => ({
    ...p,
    dirs: [],
    requests: [],
    planGroups: [],
    plans: [],
    publicScripts: [],
  }));
  state.projects = incoming;
  loadedProjects.clear();

  state.environments = (boot.environments || []).map((e) => ({
    ...e,
    groups: [],
    users: [],
  }));
  fullEnvIds.clear();
  savedEnvJson.clear();
  dirtyEnvIds.clear();
  prefsDirty = false;
  lastWatchedDataDraft = null;

  applyPrefs(boot);
  savedPrefsJson = prefsSnapshot();
  // 全量基线快照（loadState / reloadFromDisk）：游标直接建立在快照 seq 上
  const baseSeq = Number(boot.seq) || 0;
  state.sync.seq = baseSeq;
  if (baseSeq > syncState.revision) syncState.revision = baseSeq;
  ownSeqs.clear();
  ownSeqQueue.length = 0;
  state.version = SCHEMA_VERSION;
  syncState.pending = false;

  nextTick(() => {
    applying -= 1;
  });
}

/**
 * 启动时读后端摘要（项目列表 + 环境摘要 + 偏好 + 变更号）。
 *
 * 如果之前已经指定了 activeProjectId（刷新后恢复 / 测试预置），顺手把该项目整包拉下来。
 */
export async function loadState() {
  try {
    const boot = await repo.bootstrap();
    syncState.ready = true;
    syncState.pending = false;
    applyBootstrap(boot);
    const pid = state.activeProjectId;
    if (pid && state.projects.some((p) => p.id === pid)) {
      await loadProjectData(pid);
    }
    syncState.error = '';
  } catch (e) {
    syncState.ready = false;
    syncState.error = (e && e.message) || String(e);
  }
}

/**
 * 拉一个项目的整包（接口树 / 方案 / 脚本）并替换本地缓存里的那一项。
 * 不换 project 对象引用（原地 assign），别处拿着的引用不悬空。
 */
export async function loadProjectData(pid) {
  if (!pid) return null;
  try {
    const data = await repo.getProject(pid);
    const project = normalizeProject(data.project);
    project.counts = {
      dirs: project.dirs.length,
      requests: project.requests.length,
      plans: project.plans.length,
    };
    applying += 1;
    const target = state.projects.find((p) => p.id === pid);
    if (target) {
      Object.keys(target).forEach((key) => {
        if (!(key in project)) delete target[key];
      });
      Object.assign(target, project);
    } else {
      state.projects.push(project);
    }
    loadedProjects.add(pid);
    noteKnownSeq(data.seq);
    nextTick(() => {
      applying -= 1;
    });
    await loadProjectEnvs(pid);
    ensureActiveEnvValid();
    ensureActiveUserValid();
    return target || project;
  } catch (e) {
    if (e && e.status === 404) {
      state.projects = state.projects.filter((p) => p.id !== pid);
      loadedProjects.delete(pid);
      if (state.activeProjectId === pid) {
        state.activeProjectId = '';
        state.view = 'projects';
        resetProjectTabs();
      }
      showToast('项目不存在，可能已被删除');
    } else {
      syncState.error = (e && e.message) || String(e);
      showToast(`读取项目失败：${syncState.error}`);
    }
    return null;
  }
}

/** 重新拉当前项目整包（结构变动 / 导入 / 同步后刷新用） */
export async function reloadProject(pid = state.activeProjectId) {
  return loadProjectData(pid);
}

/** 拉一个项目的完整环境对象（含分组 / 账号 / 运行时分区） */
export async function loadProjectEnvs(pid) {
  if (!pid) return [];
  try {
    const data = await repo.listEnvironments(pid);
    const list = Array.isArray(data.environments) ? data.environments : [];
    applying += 1;
    let stillDirty = false;
    const old = state.environments.filter((e) => e.projectId === pid);
    const oldById = new Map(old.map((e) => [e.id, e]));
    const fresh = list.map((raw) => {
      const serverEnv = { ...raw };
      normalizeEnvironments([serverEnv]);
      fullEnvIds.add(serverEnv.id);
      const local = oldById.get(serverEnv.id);
      if (local && dirtyEnvIds.has(local.id)) {
        // 本地有尚未落盘的修改（防抖窗口内或上次保存失败）：绝不能拿服务端旧快照直接覆盖。
        // 以「上次已保存快照」为基线做三方合并：收下服务端新改动（含 rev），同时保住本地编辑。
        let base = null;
        try {
          const snap = savedEnvJson.get(local.id);
          base = snap ? JSON.parse(snap) : null;
        } catch {
          base = null;
        }
        const merged = threeWayMerge(base, clone(toRaw(local)), serverEnv);
        merged.rev = serverEnv.rev;
        normalizeEnvironments([merged]);
        savedEnvJson.set(serverEnv.id, envSnapshot(serverEnv));
        if (envSnapshot(merged) !== savedEnvJson.get(serverEnv.id)) {
          dirtyEnvIds.add(serverEnv.id);
          stillDirty = true;
        } else {
          dirtyEnvIds.delete(serverEnv.id);
        }
        return merged;
      }
      savedEnvJson.set(serverEnv.id, envSnapshot(serverEnv));
      dirtyEnvIds.delete(serverEnv.id);
      return serverEnv;
    });
    old.forEach((e) => {
      if (!fresh.some((f) => f.id === e.id)) {
        fullEnvIds.delete(e.id);
        savedEnvJson.delete(e.id);
        dirtyEnvIds.delete(e.id);
      }
    });
    state.environments = [
      ...state.environments.filter((e) => e.projectId !== pid),
      ...fresh,
    ];
    nextTick(() => {
      applying -= 1;
      if (stillDirty) scheduleEntitySave();
    });
    ensureActiveEnvValid();
    ensureActiveUserValid();
    return fresh;
  } catch (e) {
    syncState.error = (e && e.message) || String(e);
    return [];
  }
}

function resetProjectTabs() {
  state.tabs.forEach(unwatchDraft);
  state.tabs = [];
  state.activeTabId = '';
  state.activeRequestId = '';
  state.planTabs.forEach(unwatchDraft);
  state.planTabs = [];
  state.activePlanTabId = '';
  state.activeStepId = '';
  state.stepView = 'steps';
  state.planRun = null;
  state.planRunCache = {};
}

// ------------------------------- 环境 / 偏好的防抖写回 -------------------------------

export function markPrefsDirty() {
  if (applying) return;
  if (!syncState.ready || syncState.readOnly) return;
  prefsDirty = true;
  scheduleEntitySave();
}

/** 新建环境落库成功后登记进自动保存集合与已保存基线（环境页没有保存按钮） */
export function trackLocalEnv(env) {
  if (!env || !env.id) return;
  fullEnvIds.add(env.id);
  savedEnvJson.set(env.id, envSnapshot(env));
  dirtyEnvIds.delete(env.id);
}

function scheduleEntitySave() {
  // 已有冲突横幅时不再定时重发，避免 409 死循环刷 toast；由用户处理冲突或手动重试
  if (!syncState.ready || syncState.readOnly || syncState.conflict) return;
  syncState.pending = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = 0;
    flushEntities();
  }, 300);
  if (saveTimer && typeof saveTimer.unref === 'function') saveTimer.unref();
}

async function flushEntities() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (!syncState.ready || syncState.readOnly) {
    syncState.pending = false;
    return;
  }
  if (savingPromise) {
    await savingPromise;
    if (!dirtyEnvIds.size && !prefsDirty) {
      syncState.pending = false;
      return;
    }
  }

  const envIds = [...dirtyEnvIds].filter(
    (id) => fullEnvIds.has(id) && state.environments.some((e) => e.id === id)
  );
  dirtyEnvIds.clear();
  const prefs = prefsDirty;
  prefsDirty = false;
  if (!envIds.length && !prefs) {
    syncState.pending = false;
    return;
  }

  syncState.saving = true;
  savingPromise = (async () => {
    let envSaveHadError = false;
    try {
      let hadError = false;
      for (const id of envIds) {
        const env = state.environments.find((e) => e.id === id);
        if (!env || !fullEnvIds.has(id)) continue;
        if (envSnapshot(env) === savedEnvJson.get(id)) continue;
        // 锁定发出去的快照：响应回来后只推进 rev 和已保存基线，绝不把在飞期间的新输入盖回去
        const sentPayload = clone(toRaw(env));
        const sentSnapshot = envSnapshot(sentPayload);
        try {
          const res = await repo.saveEnvironment(id, sentPayload, env.rev);
          const fresh = res.environment || res.env;
          savedEnvJson.set(id, sentSnapshot);
          applying += 1;
          if (fresh && typeof fresh.rev === 'number') env.rev = fresh.rev;
          nextTick(() => {
            applying -= 1;
          });
          // 若等待期间用户又改过，显式重新标脏（不依赖 watcher 与 nextTick 的先后）
          if (envSnapshot(env) !== sentSnapshot) dirtyEnvIds.add(id);
          syncSeq(res.seq);
        } catch (e) {
          hadError = true;
          dirtyEnvIds.add(id);
          reportWriteError(e, '保存环境失败');
        }
      }
      if (prefs) {
        const snapshot = prefsSnapshot();
        if (snapshot !== savedPrefsJson) {
          try {
            const res = await repo.savePrefs(prefsPayload());
            savedPrefsJson = snapshot;
            syncSeq(res.seq);
          } catch (e) {
            hadError = true;
            prefsDirty = true;
            reportWriteError(e, '保存偏好失败');
          }
        }
      }
      envSaveHadError = hadError;
    } finally {
      syncState.saving = false;
      // runtime.saving 也是 checkRemote 判断「落盘是否在途」的依据：只在在途时非空，
      // 跑完必须清回 null，否则存过一次环境/偏好就会永远挡住自动增量同步。
      if (runtime.saving === savingPromise) runtime.saving = null;
      savingPromise = null;
      syncState.savedAt = Date.now();
      // 失败或处于冲突时不自动 300ms 重试（避免死循环）；保留 dirty / pending 供手动重试或下次编辑触发
      if (!envSaveHadError && !syncState.conflict && (dirtyEnvIds.size || prefsDirty)) {
        if (!saveTimer) scheduleEntitySave();
      } else {
        syncState.pending = dirtyEnvIds.size > 0 || prefsDirty;
      }
    }
  })();
  runtime.saving = savingPromise;
  await savingPromise;
}

/**
 * 立刻把挂起的自动保存写掉（环境 / 偏好）。写不了的三种状态返回 false。
 * @returns {Promise<boolean>}
 */
export async function flushSave() {
  if (!syncState.ready) return false;
  if (syncState.readOnly || syncState.conflict) return false;
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (dirtyEnvIds.size || prefsDirty || syncState.pending) {
    await flushEntities();
  }
  if (runtime.saving) await runtime.saving;
  // 先让 Vue 把还没派发的 data watcher 跑完（编辑后立刻 flushSave 时 watcher 还在微任务队列里），
  // watcher 会立刻把快照放进按方案独立的 pending 队列，随后只排空脏队列、不做无条件盲写。
  await nextTick();
  // 测试数据自动保存也一并排空/重试，避免刚改完测试数据 250ms 内点运行用了库里的旧数据
  const dataOk = await flushPlanDataSaves();
  const envsOk = !(dirtyEnvIds.size || prefsDirty || syncState.pending);
  if (dataOk && envsOk) {
    // 本轮重试已全部落盘成功：清掉上次瞬时失败留下的陈旧 error，
    // 否则 sendThrough / 方案运行会因为 !syncState.error 长期为 false 而一直被拦截。
    if (syncState.error && !syncState.conflict) syncState.error = '';
    return true;
  }
  return false;
}

/** 兼容旧调用：等同于 flushSave */
export const saveState = flushSave;

// ------------------------------- 后端业务写回的补丁 -------------------------------

/**
 * 应用后端业务写入返回的补丁（变量写回等）。
 * patch: { environments?, activeEnvId?, activeUserId?, seq? }
 */
/**
 * 把执行接口写回变量后的补丁应用到本地环境。
 * projectId 必须是发起这次执行时的项目 id（后端 patch.projectId 或调用方传入），
 * 绝不能用当前激活项目代替 —— 否则在飞期间切项目会把新项目的整组环境删掉。
 */
const _sameJson = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const _isPlainObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * 环境脏数据三方合并：base = 上次已保存基线，local = 本地未保存编辑，server = 后端刚写回变量的环境。
 * - 本地没改的字段 → 用 server 的（包含后端刚写入的变量）；
 * - server 没改的字段 → 保留 local 的本地编辑；
 * - 双方都改的数组（groups/users/vars/runtime.groups）按 id 或 key 逐项合并。
 * 绝不能只抬 rev 丢写回，也不能拿 server 整份覆盖掉本地未保存的修改。
 */
function threeWayMerge(base, local, server) {
  if (_sameJson(local, base)) return clone(server);
  if (_sameJson(server, base)) return clone(local);
  if (Array.isArray(local) && Array.isArray(server)) {
    const keyOf = (item, idx) => {
      if (item && typeof item === 'object') {
        if (item.id != null) return `id:${item.id}`;
        if (item.key != null) return `key:${item.key}`;
      }
      return `i:${idx}`;
    };
    const baseMap = new Map((Array.isArray(base) ? base : []).map((v, i) => [keyOf(v, i), v]));
    const localMap = new Map(local.map((v, i) => [keyOf(v, i), v]));
    const serverMap = new Map(server.map((v, i) => [keyOf(v, i), v]));
    const order = [];
    local.forEach((v, i) => {
      const k = keyOf(v, i);
      if (!order.includes(k)) order.push(k);
    });
    server.forEach((v, i) => {
      const k = keyOf(v, i);
      if (!order.includes(k)) order.push(k);
    });
    const out = [];
    for (const k of order) {
      const inL = localMap.has(k);
      const inS = serverMap.has(k);
      const inB = baseMap.has(k);
      const bVal = baseMap.get(k);
      if (inL && inS) {
        out.push(threeWayMerge(bVal, localMap.get(k), serverMap.get(k)));
      } else if (inL && !inS) {
        // 服务端没有了：若本地相对 base 也没改过，尊重服务端删除；本地改过才保留本地版本
        if (!inB || !_sameJson(localMap.get(k), bVal)) out.push(clone(localMap.get(k)));
      } else if (!inL && inS) {
        // 本地没有了：若服务端相对 base 也没改过，尊重本地删除（不复活）；服务端改过才保留服务端版本
        if (!inB || !_sameJson(serverMap.get(k), bVal)) out.push(clone(serverMap.get(k)));
      }
    }
    return out;
  }
  if (_isPlainObj(local) && _isPlainObj(server)) {
    const baseObj = _isPlainObj(base) ? base : {};
    const out = {};
    for (const k of new Set([...Object.keys(local), ...Object.keys(server)])) {
      const lv = local[k];
      const sv = server[k];
      if (_sameJson(lv, baseObj[k])) {
        if (sv !== undefined) out[k] = clone(sv);
      } else if (_sameJson(sv, baseObj[k])) {
        if (lv !== undefined) out[k] = clone(lv);
      } else if (lv === undefined) {
        // 本地删掉了某字段且 server 也改过它：以本地删除意图为准（随后续 flush 落库）
      } else {
        out[k] = threeWayMerge(baseObj[k], lv, sv);
      }
    }
    return out;
  }
  return clone(local);
}

export function applyBackendPatch(patch, projectId) {
  if (!patch || typeof patch !== 'object') return;
  const pid = patch.projectId || projectId || state.activeProjectId || '';
  let stillDirty = false;
  applying += 1;
  if (Array.isArray(patch.environments) && pid) {
    const freshIds = new Set(patch.environments.map((raw) => raw && raw.id));
    const fresh = [];
    patch.environments.forEach((raw) => {
      if (!raw || !raw.id) return;
      const env = { ...raw, projectId: raw.projectId || pid };
      normalizeEnvironments([env]);
      const local = state.environments.find((e) => e.id === env.id);
      // 本地还有没自动保存完的环境修改时做三方合并：保住本地编辑，同时收下后端写回的变量与新 rev
      if (local && dirtyEnvIds.has(local.id)) {
        let base = null;
        try {
          const snap = savedEnvJson.get(local.id);
          base = snap ? JSON.parse(snap) : null;
        } catch {
          base = null;
        }
        const merged = threeWayMerge(base, clone(toRaw(local)), env);
        merged.rev = env.rev;
        fullEnvIds.add(env.id);
        savedEnvJson.set(env.id, envSnapshot(env));
        normalizeEnvironments([merged]);
        if (envSnapshot(merged) !== savedEnvJson.get(env.id)) {
          dirtyEnvIds.add(env.id);
          stillDirty = true;
        } else {
          dirtyEnvIds.delete(env.id);
        }
        fresh.push(merged);
        return;
      }
      fullEnvIds.add(env.id);
      savedEnvJson.set(env.id, envSnapshot(env));
      dirtyEnvIds.delete(env.id);
      fresh.push(env);
    });
    state.environments.forEach((e) => {
      if (e.projectId === pid && !freshIds.has(e.id)) {
        fullEnvIds.delete(e.id);
        savedEnvJson.delete(e.id);
        dirtyEnvIds.delete(e.id);
      }
    });
    state.environments = [
      ...state.environments.filter((e) => e.projectId !== pid),
      ...fresh,
    ];
  }
  // 变量写回不改全局选中环境 / 账号：activeEnvId / activeUserId 由用户在界面上的选择决定，
  // 选中项的保存只走 markPrefsDirty → /api/prefs，这里不动 state.activeEnvId / savedPrefsJson。
  if (typeof patch.settings === 'object' && patch.settings) {
    state.settings = { ...state.settings, ...patch.settings };
  }
  // 后端写回可能带来新账号或替换 users 列表：当前选中账号若已不存在，趁 applying 保护内校准，
  // 避免悬空 activeUserId 随后被 prefs watcher 当成用户选择写回
  if (Array.isArray(patch.environments)) ensureActiveUserValid();
  const seq = typeof patch.seq === 'number' ? patch.seq : patch.revision;
  if (typeof seq === 'number') {
    rememberOwnSeq(seq);
    noteKnownSeq(seq);
    syncState.savedAt = Date.now();
  }
  nextTick(() => {
    applying -= 1;
    if (stillDirty) scheduleEntitySave();
  });
}

// ------------------------------- 冲突 / 重载 -------------------------------

/**
 * 批量落库（导入 / 合并导入）之后，把后端返回的环境接回本地：对齐 rev 与快照，
 * 免得 watcher 把「刚导进去的内容」当成用户新改的又 PUT 一遍。
 */
export function acceptServerEnvs(list) {
  if (!Array.isArray(list) || !list.length) return;
  applying += 1;
  list.forEach((fresh) => {
    const local = state.environments.find((e) => e.id === fresh.id);
    if (!local) return;
    if (typeof fresh.rev === 'number') local.rev = fresh.rev;
    if (fullEnvIds.has(local.id)) {
      savedEnvJson.set(local.id, envSnapshot(local));
      dirtyEnvIds.delete(local.id);
    }
  });
  nextTick(() => {
    applying -= 1;
  });
}

/**
 * 冲突处理之一：**用本窗口的数据覆盖**。
 * 实体级冲突下，做法是重新取后端最新 rev 后再把本地环境 / 偏好写回去。
 */
export async function resolveConflictKeepMine() {
  syncState.conflict = false;
  syncState.conflictReason = '';
  syncState.conflictKeys = [];
  const pid = state.activeProjectId;
  if (pid) {
    try {
      const data = await repo.listEnvironments(pid);
      applying += 1;
      (data.environments || []).forEach((fresh) => {
        const local = state.environments.find((e) => e.id === fresh.id);
        if (local) local.rev = fresh.rev;
      });
      nextTick(() => {
        applying -= 1;
      });
      state.environments.forEach((env) => {
        if (env.projectId === pid && fullEnvIds.has(env.id) && envSnapshot(env) !== savedEnvJson.get(env.id)) {
          dirtyEnvIds.add(env.id);
        }
      });
    } catch {
      // 取不到最新 rev 就按原样试一次
    }
  }
  await flushEntities();
  if (syncState.error) {
    syncState.conflict = true;
    return;
  }
  syncState.stale = false;
  syncState.remoteRevision = 0;
}

/**
 * 冲突处理之二：丢掉本窗口未落盘的自动保存改动，重新从后端读一遍。
 * 已打开的标签页草稿保留（只收掉源已不在的标签页）。
 */
export async function reloadFromDisk() {
  try {
    const boot = await repo.bootstrap();
    const pid = state.activeProjectId;
    applyBootstrap(boot);
    syncState.pending = false;
    if (pid && state.projects.some((p) => p.id === pid)) {
      await loadProjectData(pid);
    } else if (pid) {
      state.activeProjectId = '';
      state.view = 'projects';
      resetProjectTabs();
    }
    const alive = new Set(allRequests.value.map((r) => r.id));
    dropTabsOf(state.tabs.filter((t) => !alive.has(t.requestId)).map((t) => t.requestId));
    const planIds = new Set((activeProject.value?.plans || []).map((p) => p.id));
    state.planTabs.filter((t) => t.planId && !planIds.has(t.planId)).forEach((t) => dropPlanTab(t.id));

    // 存活标签页的草稿与乐观锁基准也必须换成刚读到的后端版本：
    // 否则 draft / baseRev 还是冲突前的旧值，再点保存只会再撞一次 409，陷入死循环。
    // （弹窗文案已明确告知「载入后未保存改动会被丢弃」，与这里的行为一致。）
    const project = activeProject.value;
    applying += 1;
    state.tabs.forEach((tab) => {
      if (!tab.requestId || tab.isNew || tab.fromCapture) return;
      const fresh = (project?.requests || []).find((r) => r.id === tab.requestId);
      if (!fresh) return;
      tab.draft = clone(fresh);
      tab.baseline = clone(fresh);
      tab.baseRev = typeof fresh.rev === 'number' ? fresh.rev : undefined;
      tab.savedRev = tab.draftRev;
    });
    state.planTabs.forEach((tab) => {
      const fresh = (project?.plans || []).find((p) => p.id === tab.planId);
      if (!fresh) return;
      tab.draft = clone(fresh);
      tab.baseline = clone(fresh);
      tab.planRev = typeof fresh.rev === 'number' ? fresh.rev : undefined;
      tab.savedRev = tab.draftRev;
    });
    nextTick(() => {
      lastWatchedDataDraft = planDraft.value;
      applying -= 1;
    });

    syncState.conflict = false;
    syncState.conflictReason = '';
    syncState.conflictKeys = [];
    syncState.stale = false;
    syncState.remoteRevision = 0;
    syncState.error = '';
    syncState.savedAt = Date.now();
    metaEpoch += 1;
  } catch (e) {
    syncState.error = (e && e.message) || String(e);
  }
}

// ------------------------------- 测试数据自动保存 -------------------------------

// 按方案串行合并落盘测试数据：同一时间每个方案最多只有一笔 /data 请求在飞，
// 防止慢的旧请求后于新请求提交而把新数据覆盖掉（后端 save_plan_data 不 bump rev，纯后写覆盖）。
const planDataSyncStates = new Map(); // planId -> { busy, pending, promise }

function clearPlanDataQueues() {
  for (const timer of dataSyncTimers.values()) clearTimeout(timer);
  dataSyncTimers.clear();
  planDataSyncStates.clear();
}

function hasUnsentLocalPlanData(planId) {
  const st = planDataSyncStates.get(planId);
  return !!(st && (st.pending || st.busy));
}

function enqueuePlanDataSync(draft, plan) {
  if (!plan || !draft) return null;
  const planId = plan.id;
  let st = planDataSyncStates.get(planId);
  if (!st) {
    st = { busy: false, pending: null, promise: null };
    planDataSyncStates.set(planId, st);
  }
  // 整份 data 覆盖语义：后到的最新快照天然包含前面批次的改动
  st.pending = { data: clone(draft.data), dataLimit: draft.dataLimit };
  return st;
}

function runPlanDataSync(planId, st) {
  if (st.busy) return st.promise;
  st.busy = true;
  st.promise = (async () => {
    try {
      while (st.pending) {
        const batch = st.pending;
        st.pending = null;
        try {
          const res = await repo.savePlanData(planId, batch.data, batch.dataLimit);
          const live = (activeProject.value?.plans || []).find((p) => p.id === planId);
          if (live) {
            // live.data 只对齐“真正已落盘的那批数据”，不把尚未发送的输入伪装成已保存
            if (JSON.stringify(live.data) !== JSON.stringify(batch.data)) live.data = clone(batch.data);
            if (live.dataLimit !== batch.dataLimit) live.dataLimit = batch.dataLimit;
            if (typeof res.rev === 'number') live.rev = res.rev;
          }
          const tab = state.planTabs.find((t) => t.planId === planId);
          if (tab && typeof res.rev === 'number') tab.planRev = res.rev;
          syncSeq(res.seq);
        } catch (e) {
          // 失败时保留待发送批次（若已有更新批次则更新批次本身更全），不立即死循环重试：
          // 等用户下次编辑或 flushSave() 时再重试
          if (!st.pending) st.pending = batch;
          reportWriteError(e, '保存测试数据失败');
          break;
        }
      }
    } finally {
      st.busy = false;
      st.promise = null;
    }
  })();
  return st.promise;
}

function schedulePlanDataSync(draft, plan) {
  // 排程时立刻入队：即便 250ms 内切到别的方案/项目，这份快照也已经进队列，不会丢
  const st = enqueuePlanDataSync(draft, plan);
  if (!st) return;
  const oldTimer = dataSyncTimers.get(plan.id);
  if (oldTimer) clearTimeout(oldTimer);
  const timer = setTimeout(() => {
    dataSyncTimers.delete(plan.id);
    runPlanDataSync(plan.id, st);
  }, 250);
  dataSyncTimers.set(plan.id, timer);
  if (timer && typeof timer.unref === 'function') timer.unref();
}

async function flushPlanDataSaves() {
  // 只排空已排队的脏批次（不做无条件整表盲写，避免拿本地旧表覆盖远端刚写的测试数据）。
  // 排空范围覆盖所有项目：切换项目前改的测试数据也不能留在队列里烂掉。
  for (const timer of dataSyncTimers.values()) clearTimeout(timer);
  dataSyncTimers.clear();
  for (const [planId, st] of planDataSyncStates.entries()) {
    if (!st.busy && st.pending) runPlanDataSync(planId, st);
  }
  // 在飞的批次内部 while 循环会继续消费运行途中追加的 pending；
  // 这里只等这一轮 promise 完成一次，失败的批次留在 st.pending 里等下次 flushSave 重试，
  // 不在同一次 flushSave 里立刻重试失败请求。
  const running = [...planDataSyncStates.values()]
    .map((st) => st.promise)
    .filter(Boolean);
  if (running.length) await Promise.all(running);
  for (const st of planDataSyncStates.values()) {
    if (st.pending || st.busy) return false;
  }
  return true;
}

async function applyRemotePlanDataChanges(planIds, projectId) {
  for (const planId of planIds) {
    try {
      // 本地这 250ms 防抖窗口内或队列里还有没发出去的测试数据编辑：以本地为准，别拿远端旧表盖回去
      if (hasUnsentLocalPlanData(planId)) continue;
      const res = await repo.getPlan(planId);
      const remotePlan = res && res.plan;
      if (!remotePlan) continue;
      if (hasUnsentLocalPlanData(planId)) continue;
      const project = state.projects.find((p) => p.id === projectId);
      const live = project && (project.plans || []).find((p) => p.id === planId);
      if (live) {
        live.data = clone(remotePlan.data);
        live.dataLimit = remotePlan.dataLimit;
      }
      const tab = state.planTabs.find((t) => t.planId === planId);
      // data / dataLimit 本来就不计入 draftRev 脏标记：即使方案正文（如名称、步骤）有未保存草稿，
      // 也只局部更新测试数据字段，正文草稿原样保留、脏标记不变。
      if (tab && tab.draft) {
        applying += 1;
        quietDraftEdit(tab, (draft) => {
          draft.data = clone(remotePlan.data);
          draft.dataLimit = remotePlan.dataLimit;
        });
        if (tab.baseline) {
          tab.baseline.data = clone(remotePlan.data);
          tab.baseline.dataLimit = remotePlan.dataLimit;
        }
        nextTick(() => {
          applying -= 1;
        });
      }
      if (tab && typeof remotePlan.rev === 'number') tab.planRev = remotePlan.rev;
    } catch {
      // 方案可能刚被删除或网络抖动：交给下一轮同步处理，不影响其它变更
    }
  }
}

// ------------------------------- 增量同步（多窗口） -------------------------------

/** 拉摘要但不重置已加载项目的正文 */
async function refreshBootstrapSoft() {
  const boot = await repo.bootstrap();
  applying += 1;
  const byId = new Map((boot.projects || []).map((p) => [p.id, p]));
  const next = [];
  (boot.projects || []).forEach((summary) => {
    const existing = state.projects.find((p) => p.id === summary.id);
    if (existing && loadedProjects.has(summary.id)) {
      // 已加载整包：只更新摘要字段，正文由 loadProjectData 决定
      existing.name = summary.name;
      existing.description = summary.description;
      existing.rev = summary.rev;
      existing.sort = summary.sort;
      if (summary.counts) existing.counts = summary.counts;
      next.push(existing);
    } else {
      next.push({
        ...summary,
        dirs: [],
        requests: [],
        planGroups: [],
        plans: [],
        publicScripts: [],
      });
    }
  });
  // 被删掉的项目：清掉它的环境与加载标记
  state.projects.forEach((p) => {
    if (!byId.has(p.id)) {
      loadedProjects.delete(p.id);
      state.environments = state.environments.filter((e) => e.projectId !== p.id);
    }
  });
  state.projects = next;
  noteKnownSeq(boot.seq);
  nextTick(() => {
    applying -= 1;
  });
  return boot;
}

async function applyChanges() {
  if (!syncState.ready || syncState.readOnly || syncing) return;
  syncing = true;
  const epoch = metaEpoch;
  try {
    let touched = false;
    for (let round = 0; round < 20; round += 1) {
      if (epoch !== metaEpoch) return;
      const since = state.sync.seq;
      const data = await repo.listChanges(since, '', 500);
      if (epoch !== metaEpoch) return;
      const changes = Array.isArray(data.changes) ? data.changes : [];
      const latest = Number(data.latestSeq) || since;
      if (!changes.length) {
        // 区间内已无未读变更行：游标推进到已确认的 latest（不越过后续并发新写入）
        if (latest > state.sync.seq) state.sync.seq = latest;
        break;
      }
      // 拆出非本窗口产生的变更：自己的回声只推游标、不触发重拉（避免刷掉在改的环境/误亮过期）
      const remoteChanges = [];
      changes.forEach((c) => {
        const cseq = Number(c.seq) || 0;
        if (ownSeqs.has(cseq)) ownSeqs.delete(cseq);
        else remoteChanges.push(c);
      });
      const pid = state.activeProjectId;
      let needBootstrap = false;
      let needPrefs = false;
      let needProject = false;
      let needEnvs = false;
      let needHistory = false;
      let needRuns = false;
      let activeDeleted = false;
      const planDataIds = new Set();
      remoteChanges.forEach((c) => {
        const cid = c.entityId || '';
        if (c.entity === 'project' && c.op === 'delete') {
          needBootstrap = true;
          if (cid === pid) activeDeleted = true;
        } else if (c.entity === 'project') {
          needBootstrap = true;
          if (cid === pid || c.projectId === pid) needProject = true;
        } else if (c.entity === 'prefs') {
          needPrefs = true;
        } else if (pid && c.projectId === pid) {
          if (c.entity === 'env') needEnvs = true;
          else if (c.entity === 'plan_data') {
            // 仅测试数据变化：只拉该方案的 data/dataLimit，不整包重拉、更不碰环境与本地正文编辑
            if (cid) planDataIds.add(cid);
          } else if (c.entity === 'history') {
            // 历史变了：只重拉历史列表，不整包重拉项目
            needHistory = true;
          } else if (c.entity === 'plan_run') {
            // 运行记录变了：只重拉运行列表
            needRuns = true;
          } else needProject = true;
        }
      });

      // 变更表裁过旧行（见 backend/repo/common.py 的 CHANGES_KEEP）：
      // 中间那几段没读到，光靠增量补不回来 —— 整包重拉一次
      const firstSeq = Number(changes[0]?.seq) || 0;
      if (since > 0 && firstSeq > since + 1) {
        needBootstrap = true;
        needProject = true;
      }

      if (activeDeleted) {
        state.activeProjectId = '';
        state.view = 'projects';
        resetProjectTabs();
        state.environments = state.environments.filter((e) => e.projectId !== pid);
        showToast('当前项目已被删除');
      }
      if (needBootstrap) await refreshBootstrapSoft();
      if (needPrefs && !prefsDirty && !syncState.pending) {
        try {
          const prefs = await repo.getPrefs();
          applying += 1;
          applyPrefs(prefs);
          savedPrefsJson = prefsSnapshot();
          nextTick(() => {
            applying -= 1;
          });
        } catch {
          // 拿不到就等下一轮
        }
      }
      if (epoch !== metaEpoch) return;
      const nowPid = state.activeProjectId;
      if (nowPid && state.projects.some((p) => p.id === nowPid)) {
        if (needProject) {
          await loadProjectData(nowPid);
        } else if (needEnvs) {
          await loadProjectEnvs(nowPid);
        }
        if (planDataIds.size) {
          await applyRemotePlanDataChanges([...planDataIds], nowPid);
        }
      }
      if (epoch !== metaEpoch) return;
      // 历史 / 运行记录变了：只重拉这两张列表（动态 import 避开与它们的循环依赖）
      if (needHistory) {
        const { loadHistory } = await import('./history.js');
        await loadHistory(pid);
      }
      if (needRuns) {
        const { refreshPlanRuns } = await import('./planRunner.js');
        await refreshPlanRuns(pid);
      }
      // 游标只推进到「本批最后一条已拉取并处理的变更」，分页没拉完也不跳号、不直接跳到 latestSeq
      const batchEnd = Number(changes[changes.length - 1].seq) || since;
      if (batchEnd > state.sync.seq) state.sync.seq = batchEnd;
      if (batchEnd > syncState.revision) syncState.revision = batchEnd;
      // history / plan_run / plan_data 已在上面单独拉取或局部合并好，不会再盖本地草稿；
      // 不该因为「别的窗口发了一条请求 / 自己跑完一轮方案」就把本页标成「磁盘已更新」，
      // 诱导用户去点「载入磁盘上的」放弃未保存的修改
      if (remoteChanges.some((c) => c.entity !== 'history' && c.entity !== 'plan_run' && c.entity !== 'plan_data')) {
        touched = true;
      }
      if (!data.hasMore) break;
    }
    if (epoch !== metaEpoch) return;
    if (touched) {
      const dirty =
        state.tabs.some((t) => t.draftRev !== t.savedRev) ||
        state.planTabs.some((t) => t.draftRev !== t.savedRev);
      if (dirty) {
        syncState.stale = true;
        syncState.remoteRevision = state.sync.seq;
      } else {
        syncState.stale = false;
        syncState.remoteRevision = 0;
      }
      syncState.savedAt = Date.now();
    }
  } catch {
    // 后端没起来：顶栏徽标已在说「连不上」，这里不重复提示
  } finally {
    syncing = false;
  }
}

async function checkRemote() {
  if (!syncState.ready || syncState.readOnly) return;
  if (syncState.saving || runtime.saving) return;
  const now = Date.now();
  if (now - lastMetaAt < 3000) return;
  lastMetaAt = now;
  const epoch = metaEpoch;
  try {
    const res = await fetch('/api/state/meta', { cache: 'no-store' });
    if (!res.ok) return;
    const meta = await res.json();
    if (epoch !== metaEpoch) return;
    if (syncState.saving) return;
    if (typeof meta.revision === 'number' && meta.revision > state.sync.seq) {
      await applyChanges();
    } else if (
      typeof meta.revision === 'number' &&
      meta.revision >= 0 &&
      meta.revision < state.sync.seq &&
      !syncState.saving &&
      !runtime.saving
    ) {
      // 远端版本号倒退（运行中外部换库 / 恢复了旧备份库）：变更流对不上，直接软刷项目摘要与当前项目
      state.sync.seq = meta.revision;
      if (syncState.revision > meta.revision) syncState.revision = meta.revision;
      await refreshBootstrapSoft();
      if (state.activeProjectId && state.projects.some((p) => p.id === state.activeProjectId)) {
        await loadProjectData(state.activeProjectId);
      }
    }
  } catch {
    // 后端没起来：忽略
  }
}

// ------------------------------- watcher 注册 -------------------------------

/**
 * 注册自动保存用的 watcher 与多窗口同步通道。由 store 在模块末尾调用一次。
 */
export function startPersistence() {
  // 环境对象被界面直接改（环境页没有保存按钮）：深监听，把变过的环境记脏
  watch(
    () => state.environments,
    () => {
      if (applying) return;
      let changed = false;
      (state.environments || []).forEach((env) => {
        if (!env || !fullEnvIds.has(env.id)) return;
        if (envSnapshot(env) !== savedEnvJson.get(env.id)) {
          dirtyEnvIds.add(env.id);
          changed = true;
        }
      });
      if (changed) scheduleEntitySave();
    },
    { deep: true }
  );

  // 偏好（选中的环境 / 账号 / 全局设置）
  watch(
    () => [state.activeEnvId, state.activeUserId, state.settings],
    () => {
      if (applying) return;
      if (!syncState.ready || syncState.readOnly) return;
      if (prefsSnapshot() === savedPrefsJson) return;
      prefsDirty = true;
      scheduleEntitySave();
    },
    { deep: true }
  );

  // 测试数据一改就落盘（250ms 防抖），不算「未保存的改动」
  watch(
    () => [planDraft.value?.data, planDraft.value?.dataLimit],
    () => {
      const draft = planDraft.value;
      if (draft !== lastWatchedDataDraft) {
        // 切换标签页 / 初次打开：draft 引用变了，不是用户改了测试数据，不排程自动保存
        lastWatchedDataDraft = draft;
        return;
      }
      if (applying) return;
      const tab = activePlanTab.value;
      const plan = (activeProject.value?.plans || []).find((p) => p.id === tab?.planId);
      if (!draft || !tab || !plan) return;
      schedulePlanDataSync(draft, plan);
    },
    { deep: true }
  );

  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return;
  }

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = (event) => {
        const msg = event.data;
        if (!msg || msg.type !== 'changed') return;
        if (!(msg.seq > state.sync.seq)) return;
        applyChanges();
      };
    }
  } catch {
    // 老浏览器 / 被策略挡掉：还有下面那圈轮询
  }

  if (metaPoll) return;
  metaPoll = setInterval(checkRemote, META_POLL_MS);
  window.addEventListener('focus', checkRemote);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkRemote();
  });
}

/** 供测试 / 手动刷新用：把 state.sync.seq 之后的后端变更应用过来 */
export async function pullChanges() {
  await applyChanges();
}
