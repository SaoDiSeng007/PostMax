// ---------------------------------------------------------------------------
// 项目包的落库：导出拼包、导入成新项目、导入并入当前项目
//
// 以前这些都在 store.js 里（1341~1580 行那一段），问题不在长，在于**只有一个
// 落点**：`importProjectFile(file)` 结尾无条件 `state.projects.push()`，于是
// 「导入到当前项目」这件事在类型上就不存在。搬到这儿之后，两种落点是一对平级的
// 函数，入口只负责选一个调用。
//
// 和 store.js 是**单向**依赖（它 import 这里，这里不 import 它）：
// 状态从 base.js 拿，兜底 / 迁移从 persist.js 拿。两个模块都在本文件之前装载完毕，
// 所以这里可以放心地在函数体里读 state。
// ---------------------------------------------------------------------------
import { clone, state, uid } from './base.js';
import { acceptServerEnvs, migrateCheckout, normalizeProject, reportWriteError, syncSeq, trackLocalEnv } from './persist.js';
import { PROJECT_FILE_KIND, PROJECT_FILE_VERSION } from '../projectFile.js';
import { applyPlanEnvRefs, bundleEnvironments, mergeBundleEnvironments } from './envTransfer.js';
import * as repo from './repo.js';

/** 最多带多少条历史记录（state.history 本身也是 200 条封顶） */
const HISTORY_LIMIT = 200;

/**
 * 每个方案最多留几次运行记录。
 *
 * 和 backend/plan_runs.py 的 MAX_PLAN_RUNS 是同一个数（跨端一致性由
 * tests/test_contract_constants.py 钉住）。不 import 别的模块：
 * planRunner 会反向 import store.js，多一条环没必要（这里只是个数，不是逻辑）。
 */
const PLAN_RUNS_KEEP = 10;

/** 计数袋子：新增 / 更新各算多少，给摘要用 */
const bag = () => ({ added: 0, updated: 0 });
const any = (b) => b.added + b.updated;

// ------------------------------- 导出：拼包 -------------------------------

/**
 * 拼一份项目包（不下载，返回对象）。
 *
 * 导出物必须是**自包含**的：换台机器、清一次站点数据，靠这一个文件就该把这个项目
 * 完整还原回来。所以除了项目本体，还要带环境（含账号变量）、历次运行、历史。
 *
 * @param {string} projectId
 * @param {{planRuns?:Object, history?:Array}} [extras] 后端取到的运行记录 / 历史；
 *   不传就用会话镜像（state.planRuns / state.history）
 */
export function buildProjectBundle(projectId, extras = {}) {
  // extras 可显式传入完整 project / environments（导出非激活项目时绕过会话摘要缓存）
  const project = extras.project || state.projects.find((p) => p.id === projectId);
  if (!project) return null;

  const envs = Array.isArray(extras.environments)
    ? extras.environments
    : (state.environments || []).filter((e) => e && e.projectId === projectId);
  const envById = new Map(envs.map((e) => [e.id, e]));

  // 项目本体深拷一份再改：别在真要落盘的那份数据上动手脚
  const projectCopy = clone(project);
  projectCopy.plans = (projectCopy.plans || []).map((plan) => {
    const env = envById.get(plan.envId) || null;
    const user = env ? (env.users || []).find((u) => u.id === plan.userId) : null;
    const copy = { ...plan, envName: env ? env.name : '', userName: user ? user.name : '' };
    delete copy.envId;
    delete copy.userId;
    return copy;
  });

  const runsSource = extras.planRuns || state.planRuns || {};
  const planRuns = {};
  (project.plans || []).forEach((plan) => {
    if (runsSource[plan.id]) planRuns[plan.id] = clone(runsSource[plan.id]);
  });

  const activeEnv = envById.get(state.activeEnvId) || null;
  const activeUser = activeEnv
    ? (activeEnv.users || []).find((u) => u.id === state.activeUserId) || null
    : null;
  const historySource = extras.history || state.history || [];
  const history = historySource
    .filter((h) => h && h.projectId === project.id)
    .slice(0, HISTORY_LIMIT)
    .map(clone);

  return {
    kind: PROJECT_FILE_KIND,
    version: PROJECT_FILE_VERSION,
    exportedAt: new Date().toISOString(),
    /**
     * 导出摘要。停在「不写版本号」那会儿的教训：文件里没有版本，导入侧就不知道
     * 该按哪一套规矩读它，也没有任何东西能提醒用户"这份文件是哪一年的"。
     * formatVersion 与顶层 version 同源，留着是为了让 meta 自己被单独摘出来看时
     * 也说得清楚。
     */
    meta: {
      formatVersion: PROJECT_FILE_VERSION,
      counts: {
        dirs: (project.dirs || []).length,
        requests: (project.requests || []).length,
        plans: (project.plans || []).length,
        environments: envs.length,
        history: history.length,
      },
    },
    project: projectCopy,
    environments: bundleEnvironments(envs),
    activeEnvName: activeEnv ? activeEnv.name : '',
    activeUserName: activeUser ? activeUser.name : '',
    planRuns,
    history,
  };
}

// ------------------------------- 公用：id 换新 -------------------------------

/**
 * 深拷一个项目，并把里面**会互相引用的 id 全部换新**，引用关系跟着重指。
 *
 * 请求 id 要换：方案步骤的 `sourceId`（以及步骤里那份请求副本的 id）指着它；
 * 方案 id 要换：历次运行记在 `state.planRuns[方案 id]` 上；
 * 目录 / 方案目录 id 要换：请求的 `dirId`、子目录的 `parentId`、方案的 `groupId` 指着它。
 *
 * 映射一律用 Map：以前 `requestIdMap` 是普通对象，外面按下标取过一次、
 * 里面按 Map 取过一次，两边对不上，踩了一个晚上的坑。
 *
 * @returns {{project:Object, planIdMap:Map, requestIdMap:Map}}
 */
export function cloneProjectWithNewIds(source) {
  const dirIdMap = new Map();
  const requestIdMap = new Map();
  const planGroupIdMap = new Map();

  const oldDirs = source.dirs || [];
  const dirs = oldDirs.map((dir) => {
    const id = 'dir-' + uid();
    dirIdMap.set(dir.id, id);
    return { ...clone(dir), id };
  });
  // 父级等映射建好再指，免得依赖遍历顺序
  dirs.forEach((dir, i) => {
    const oldParent = oldDirs[i].parentId || '';
    dir.parentId = oldParent && dirIdMap.has(oldParent) ? dirIdMap.get(oldParent) : '';
  });

  // 公共脚本同样要换 id：请求的两个引用字段指着库里的条目，两份项目共用 id 会互相串
  const scriptIdMap = new Map();
  const publicScripts = (source.publicScripts || []).map((item) => {
    const id = 'ps-' + uid();
    scriptIdMap.set(item.id, id);
    return { ...clone(item), id };
  });
  /** 引用跟着换；悬空引用（那份脚本被删过）清掉，别把别人家的 id 带进新项目 */
  const remapScriptRefs = (r) => {
    if (!r) return;
    ['preScriptId', 'postScriptId'].forEach((key) => {
      r[key] = r[key] && scriptIdMap.has(r[key]) ? scriptIdMap.get(r[key]) : '';
    });
  };

  const requests = (source.requests || []).map((request) => {
    const copy = clone(request);
    copy.id = 'req-' + uid();
    requestIdMap.set(request.id, copy.id);
    copy.dirId = request.dirId && dirIdMap.has(request.dirId) ? dirIdMap.get(request.dirId) : '';
    remapScriptRefs(copy);
    return copy;
  });

  const planGroups = (source.planGroups || []).map((group) => {
    const id = 'pg-' + uid();
    planGroupIdMap.set(group.id, id);
    return { ...clone(group), id };
  });

  /** 步骤里那份请求副本：id / dirId / 公共脚本引用跟着换，否则「同步源头」会认到原来那一份 */
  const remapStepRequest = (request) => {
    if (!request || typeof request !== 'object') return request;
    const copy = clone(request);
    if (copy.id && requestIdMap.has(copy.id)) copy.id = requestIdMap.get(copy.id);
    copy.dirId = copy.dirId && dirIdMap.has(copy.dirId) ? dirIdMap.get(copy.dirId) : '';
    remapScriptRefs(copy);
    return copy;
  };

  const planIdMap = new Map();
  const plans = (source.plans || []).map((plan) => {
    const copy = clone(plan);
    copy.id = 'plan-' + uid();
    planIdMap.set(plan.id, copy.id);
    copy.groupId =
      plan.groupId && planGroupIdMap.has(plan.groupId) ? planGroupIdMap.get(plan.groupId) : '';
    copy.steps = (copy.steps || []).map((step) => ({
      ...step,
      id: 'step-' + uid(),
      sourceId: step.sourceId && requestIdMap.has(step.sourceId) ? requestIdMap.get(step.sourceId) : '',
      request: remapStepRequest(step.request),
    }));
    return copy;
  });

  return {
    project: { ...clone(source), id: 'prj-' + uid(), dirs, requests, plans, planGroups, publicScripts },
    planIdMap,
    requestIdMap,
  };
}

/** 重名就加序号 —— 导入是「只新增」，不覆盖任何现有项目 */
function uniqueProjectName(base) {
  const taken = new Set(state.projects.map((p) => p.name));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base} (${n})`)) n += 1;
  return `${base} (${n})`;
}

// ------------------------------- 落库：历史与运行记录 -------------------------------
//
// 历史与方案运行记录随项目树 / 环境一起放进同一个 import / content 请求，由后端
// 在单个事务里写入（要么全进、要么整体回滚），并按内容幂等去重（同一项目、同一
// 时刻、同一请求与 URL 不重复插行），不再分开发三个请求拼装结果。

/** 历史里的请求是快照：只把 requestId 指到新项目里对应的那份；不带旧 id，由后端生成并做内容幂等 */
function mapHistory(list, projectId, requestIdMap) {
  return (Array.isArray(list) ? list : [])
    .filter((h) => h && typeof h === 'object')
    .slice(0, HISTORY_LIMIT)
    .map((h) => {
      const copy = clone(h);
      delete copy.id;
      copy.projectId = projectId;
      if (copy.requestId && requestIdMap.has(copy.requestId)) {
        copy.requestId = requestIdMap.get(copy.requestId);
      }
      if (copy.request && copy.request.id && requestIdMap.get(copy.request.id)) {
        copy.request.id = requestIdMap.get(copy.request.id);
      }
      migrateCheckout(copy.request);
      return copy;
    });
}

/**
 * 历次运行记录：按方案的新 id 挂回去（jobId 也换新，避免和本机任务表撞上）。
 * 同一个包导两遍不翻倍：按跑的时刻（at）去重。
 *
 * @returns {Object} { newPlanId: [runs] } 已换好 id / projectId 的记录
 */
function mapPlanRuns(planRuns, planIdMap, projectId) {
  const out = {};
  Object.entries(planRuns || {}).forEach(([oldId, runs]) => {
    const newId = planIdMap.get(oldId);
    if (!newId || !Array.isArray(runs) || !runs.length) return;
    out[newId] = runs
      .filter((r) => r && typeof r === 'object')
      .map((r) => {
        const copy = clone(r);
        copy.planId = newId;
        copy.projectId = projectId;
        copy.jobId = 'run-import-' + uid();
        return copy;
      });
  });
  return out;
}

/** 把换好 id 的运行记录追加进会话镜像（已有同 at 的不再加） */
function mergePlanRunsIntoState(mapped) {
  Object.entries(mapped).forEach(([planId, runs]) => {
    const prev = Array.isArray(state.planRuns[planId]) ? state.planRuns[planId] : [];
    const seen = new Set(prev.map((r) => r && r.at).filter(Boolean));
    const fresh = runs.filter((r) => !r.at || !seen.has(r.at));
    if (!fresh.length) return;
    state.planRuns[planId] = [...fresh, ...prev].slice(0, PLAN_RUNS_KEEP);
  });
}

/** 从后端原子导入响应里取实际新增的历史条数（测试 mock 未带 imported 时退回提交条数） */
function historyAddedOf(res, fallbackCount) {
  const n = Number(res && res.imported && res.imported.historyAdded);
  return Number.isFinite(n) ? n : fallbackCount;
}

// ------------------------------- 落库路径 A：新建项目 -------------------------------

/**
 * 导入成一个**新项目**（项目列表页那个入口）。
 *
 * 只新增、不覆盖：覆盖现有项目没法撤销，而这个入口多半就是用来「换台机器接着干」
 * 的 —— 宁可多出一个带后缀的项目，也不要把手头那份悄悄换掉。
 *
 * 环境全部落到新项目下（新项目本来没有环境，等同于全新建），方案的环境引用
 * 按名字对回新 id。**不切换当前项目**：用户是在列表页导的，导完留在列表页，
 * 想进哪个项目由他自己点。
 */
export async function importAsNewProject(payload) {
  const raw = clone(payload.project);
  // 老格式先并成接口树，再换 id（换 id 那套只认 dirs / requests）
  normalizeProject(raw);

  const { project, planIdMap, requestIdMap } = cloneProjectWithNewIds(raw);
  project.name = uniqueProjectName(String(raw.name).trim());

  // 环境先算在本地数组里（id 要先定好，方案才能按名字回指），再随项目一起落库
  const envTarget = [];
  const envs = mergeBundleEnvironments({
    list: payload.environments,
    projectId: project.id,
    target: envTarget,
  });
  const unresolved = applyPlanEnvRefs(project.plans, envs.envByName);

  // 项目 + 树 + 环境 + 历史 + 运行记录全部放进同一个请求，后端一个事务提交；失败本地什么都不动
  const mappedRuns = mapPlanRuns(payload.planRuns, planIdMap, project.id);
  const historyRows = mapHistory(payload.history, project.id, requestIdMap);
  let res;
  try {
    res = await repo.importProject({
      project: clone(project),
      environments: clone(envTarget),
      history: historyRows,
      planRuns: mappedRuns,
    });
  } catch (e) {
    reportWriteError(e, '导入项目失败');
    throw e;
  }
  const saved = normalizeProject(res.project);
  state.projects.push(saved);
  (res.environments || []).forEach((env) => {
    if (!state.environments.some((e) => e.id === env.id)) state.environments.push(env);
  });
  syncSeq(res.seq);

  // 新项目不是当前项目：运行记录 / 历史只落后端，不碰当前会话镜像；条数按后端实际写入计
  const historyCount = historyAddedOf(res, historyRows.length);

  return {
    mode: 'new',
    projectId: saved.id,
    projectName: saved.name,
    dirs: { added: (saved.dirs || []).length, updated: 0 },
    requests: { added: (saved.requests || []).length, updated: 0 },
    plans: { added: (saved.plans || []).length, updated: 0 },
    planGroups: { added: (saved.planGroups || []).length, updated: 0 },
    scripts: { added: (saved.publicScripts || []).length, updated: 0 },
    envs: { added: envs.created, updated: envs.updated },
    history: historyCount,
    unresolvedPlans: unresolved,
    /** 本次导入覆盖到的请求（新建项目时没有"覆盖"，留空给统一的标签页刷新逻辑） */
    touchedRequestIds: [],
    warnings: [...(payload.warnings || []), ...envs.warnings, ...((res && res.warnings) || [])],
  };
}

// ------------------------------- 落库路径 B：并入当前项目 -------------------------------

/**
 * 把包**并入当前项目**（工作区里那个入口）。
 *
 * 原则：导出是什么样，导入就该是什么样；而合并只增不删。
 *
 * 匹配键（命中就复用 id、更新内容；未命中就新建；**永不删除**）：
 *   目录     名字 + 父目录
 *   请求     名字 + 方法 + 所在目录
 *   方案     名字
 *   方案目录 名字
 *   公共脚本 名字 + 适用位置（脚本库是共享引用，重名副本只会让人更困惑）
 *   环境     名字（账号再按名字往上对）
 *
 * 为什么非要按名字匹配、而不是"全新建一遍"：方案步骤靠 `sourceId` 记源头，
 * 请求 id 一换，引用它的步骤就全变成「源头没了」。所以同一个包导多少遍，
 * 树都不该越堆越深，也不该多出一串重复项。
 */
export async function importIntoProject(payload, projectId) {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return null;

  // 落库前先留本地快照：下面几步都是直接改内存，后端失败时必须完整回滚
  const projectBackup = clone(project);
  const envBackup = clone(state.environments.filter((e) => e && e.projectId === projectId));
  const prevActiveEnvId = state.activeEnvId;
  const prevActiveUserId = state.activeUserId;

  const raw = clone(payload.project);
  normalizeProject(raw);
  ['dirs', 'requests', 'plans', 'planGroups', 'publicScripts'].forEach((key) => {
    if (!Array.isArray(project[key])) project[key] = [];
  });

  const summary = {
    mode: 'merge',
    projectId,
    projectName: project.name,
    dirs: bag(),
    requests: bag(),
    plans: bag(),
    planGroups: bag(),
    scripts: bag(),
    envs: bag(),
    history: 0,
    unresolvedPlans: 0,
    touchedRequestIds: [],
    warnings: [...(payload.warnings || [])],
  };

  // ---- 1. 公共脚本：先把 id 映射建好，请求才有得可指 ----
  const scriptIdMap = new Map();
  const scriptSnap = project.publicScripts.slice();
  const usedScriptIds = new Set();
  (raw.publicScripts || []).forEach((item) => {
    if (!item) return;
    const name = String(item.name || '').trim() || '未命名公共脚本';
    const scope = item.scope || 'both';
    const hit = scriptSnap.find(
      (x) => !usedScriptIds.has(x.id) && x.name === name && (x.scope || 'both') === scope
    );
    if (hit) {
      usedScriptIds.add(hit.id);
      hit.script = String(item.script || '');
      scriptIdMap.set(item.id, hit.id);
      summary.scripts.updated += 1;
      return;
    }
    const id = 'ps-' + uid();
    project.publicScripts.push({
      ...clone(item),
      id,
      name,
      scope,
      script: String(item.script || ''),
    });
    scriptIdMap.set(item.id, id);
    summary.scripts.added += 1;
  });

  const remapScriptRefs = (r) => {
    if (!r) return;
    r.preScriptId = r.preScriptId && scriptIdMap.has(r.preScriptId) ? scriptIdMap.get(r.preScriptId) : '';
    r.postScriptId = r.postScriptId && scriptIdMap.has(r.postScriptId) ? scriptIdMap.get(r.postScriptId) : '';
  };

  // ---- 2. 目录：父级先落 ----
  const dirIdMap = new Map();
  const dirSnap = project.dirs.slice();
  const usedDirIds = new Set();
  const incomingDirs = raw.dirs || [];
  const dirById = new Map(incomingDirs.map((d) => [d.id, d]));
  const depthCache = new Map();
  const depthOf = (d) => {
    if (depthCache.has(d.id)) return depthCache.get(d.id);
    depthCache.set(d.id, 0); // 防御位：normalizeProject 已断环，这里兜住万一
    const depth = d.parentId && dirById.has(d.parentId) ? depthOf(dirById.get(d.parentId)) + 1 : 0;
    depthCache.set(d.id, depth);
    return depth;
  };
  incomingDirs
    .slice()
    .sort((a, b) => depthOf(a) - depthOf(b))
    .forEach((d) => {
      const name = String(d.name || '').trim() || '未命名目录';
      const parentFinal = d.parentId && dirIdMap.has(d.parentId) ? dirIdMap.get(d.parentId) : '';
      const hit = dirSnap.find(
        (x) => !usedDirIds.has(x.id) && (x.parentId || '') === parentFinal && x.name === name
      );
      if (hit) {
        usedDirIds.add(hit.id);
        if (typeof d.sort === 'number') hit.sort = d.sort;
        dirIdMap.set(d.id, hit.id);
        summary.dirs.updated += 1;
        return;
      }
      const id = 'dir-' + uid();
      // 顶层目录排在既有顶层之后；子目录用包里带的次序即可
      const sort = typeof d.sort === 'number' ? d.sort : parentFinal ? 0 : project.dirs.length;
      project.dirs.push({ id, name, parentId: parentFinal, sort });
      dirIdMap.set(d.id, id);
      summary.dirs.added += 1;
    });

  // ---- 3. 请求 ----
  const requestIdMap = new Map();
  const reqSnap = project.requests.slice();
  const usedReqIds = new Set();
  const touchedReqIds = [];
  (raw.requests || []).forEach((r, i) => {
    if (!r) return;
    const dirId = r.dirId && dirIdMap.has(r.dirId) ? dirIdMap.get(r.dirId) : '';
    const row = clone(r);
    row.dirId = dirId;
    // 包里带着同级次序就用它，别按下标重排 —— 目录与请求共用一套 sort
    row.sort = typeof r.sort === 'number' ? r.sort : i;
    remapScriptRefs(row);

    const hit = reqSnap.find(
      (x) =>
        !usedReqIds.has(x.id) &&
        x.name === r.name &&
        x.method === r.method &&
        (x.dirId || '') === dirId
    );
    if (hit) {
      usedReqIds.add(hit.id);
      const { id: _old, rev: _incomingRev, ...rest } = row;
      Object.assign(hit, rest); // 原地更新：别处拿的都是同一个对象；rev 保留本地行版本供乐观锁校验
      requestIdMap.set(r.id, hit.id);
      touchedReqIds.push(hit.id);
      summary.requests.updated += 1;
      return;
    }
    row.id = 'req-' + uid();
    project.requests.push(row);
    requestIdMap.set(r.id, row.id);
    summary.requests.added += 1;
  });

  // ---- 4. 方案目录 ----
  const planGroupIdMap = new Map();
  const planGroupSnap = project.planGroups.slice();
  const usedPlanGroupIds = new Set();
  (raw.planGroups || []).forEach((g) => {
    if (!g) return;
    const name = String(g.name || '').trim() || '未命名目录';
    const hit = planGroupSnap.find((x) => !usedPlanGroupIds.has(x.id) && x.name === name);
    if (hit) {
      usedPlanGroupIds.add(hit.id);
      planGroupIdMap.set(g.id, hit.id);
      summary.planGroups.updated += 1;
      return;
    }
    const id = 'pg-' + uid();
    project.planGroups.push({ ...clone(g), id, name });
    planGroupIdMap.set(g.id, id);
    summary.planGroups.added += 1;
  });

  // ---- 5. 环境：方案要按名字找它，所以得排在方案前面 ----
  const envs = mergeBundleEnvironments({
    list: payload.environments,
    projectId,
    target: state.environments,
  });
  summary.envs.added = envs.created;
  summary.envs.updated = envs.updated;
  summary.warnings.push(...envs.warnings);

  // ---- 6. 方案 ----
  const planSnap = project.plans.slice();
  const usedPlanIds = new Set();
  const planIdMap = new Map();
  const touchedPlans = [];
  (raw.plans || []).forEach((pl) => {
    if (!pl) return;
    const name = String(pl.name || '').trim() || '未命名方案';
    const steps = (pl.steps || []).map((step) => {
      const copy = { ...clone(step), id: 'step-' + uid() };
      copy.sourceId = step.sourceId && requestIdMap.has(step.sourceId) ? requestIdMap.get(step.sourceId) : '';
      if (step.request && typeof step.request === 'object') {
        const req = clone(step.request);
        if (req.id && requestIdMap.has(req.id)) req.id = requestIdMap.get(req.id);
        req.dirId = req.dirId && dirIdMap.has(req.dirId) ? dirIdMap.get(req.dirId) : '';
        remapScriptRefs(req);
        copy.request = req;
      }
      return copy;
    });
    const row = {
      ...clone(pl),
      name,
      steps,
      groupId: pl.groupId && planGroupIdMap.has(pl.groupId) ? planGroupIdMap.get(pl.groupId) : '',
    };

    const hit = planSnap.find((x) => !usedPlanIds.has(x.id) && x.name === name);
    if (hit) {
      usedPlanIds.add(hit.id);
      const { id: _old, rev: _incomingRev, ...rest } = row;
      Object.assign(hit, rest);
      planIdMap.set(pl.id, hit.id);
      touchedPlans.push(hit);
      summary.plans.updated += 1;
      return;
    }
    row.id = 'plan-' + uid();
    project.plans.push(row);
    planIdMap.set(pl.id, row.id);
    touchedPlans.push(row);
    summary.plans.added += 1;
  });

  // 环境引用只对**这次导入涉及到的**方案重指：本地方案没有 envName 字段，
  // 一起过一遍会把它们各自配好的环境和账号清成空
  summary.unresolvedPlans = applyPlanEnvRefs(touchedPlans, envs.envByName);

  // ---- 7. 同步到后端（一个事务，merge 语义不删载荷外行，历史与运行记录同事务落库）：成功才回填权威 rev ----
  const mappedRuns = mapPlanRuns(payload.planRuns, planIdMap, projectId);
  const historyRows = mapHistory(payload.history, projectId, requestIdMap);
  let importRes = null;
  try {
    importRes = await repo.replaceProjectContent(projectId, {
      merge: true,
      project: clone(project),
      environments: clone(state.environments.filter((e) => e && e.projectId === projectId)),
      history: historyRows,
      planRuns: mappedRuns,
    });
    if (importRes && importRes.project) {
      const fresh = normalizeProject(importRes.project);
      Object.keys(project).forEach((key) => {
        if (!(key in fresh)) delete project[key];
      });
      Object.assign(project, fresh);
      acceptServerEnvs(importRes.environments);
      state.environments.forEach((e) => {
        if (e && e.projectId === projectId) trackLocalEnv(e);
      });
      syncSeq(importRes.seq);
    }
  } catch (e) {
    Object.keys(project).forEach((key) => delete project[key]);
    Object.assign(project, projectBackup);
    state.environments = [
      ...state.environments.filter((x) => !x || x.projectId !== projectId),
      ...clone(envBackup),
    ];
    state.activeEnvId = prevActiveEnvId;
    state.activeUserId = prevActiveUserId;
    reportWriteError(e, '导入落库失败');
    throw e;
  }

  // ---- 8. 会话镜像：后端已原子写入历史与运行记录；当前项目拉一次权威历史对齐 id / 时间 ----
  summary.history = historyAddedOf(importRes, historyRows.length);
  summary.warnings.push(...((importRes && importRes.warnings) || []));
  if (projectId === state.activeProjectId) {
    mergePlanRunsIntoState(mappedRuns);
    if (summary.history > 0) {
      try {
        const hRes = await fetch(`/api/history?projectId=${encodeURIComponent(projectId)}`);
        const hData = await hRes.json().catch(() => ({}));
        if (hRes.ok && Array.isArray(hData.entries)) {
          state.history = hData.entries.slice(0, HISTORY_LIMIT);
        }
      } catch {
        // 拉镜像失败不影响已提交的数据；下次打开历史页会重新拉取
      }
    }
  }
  summary.touchedRequestIds = touchedReqIds;
  summary.touchedPlanIds = touchedPlans.map((p) => p && p.id).filter(Boolean);

  return summary;
}

// ------------------------------- 摘要文案 -------------------------------

/**
 * 把 summary 拼成弹窗里的那段话。
 *
 * 为什么不只说一句「导入完成」：这次修的正是「看不见发生了什么」——
 * 环境引用置空、包里重名被跳过，这些只有说出来，用户才知道该去补什么。
 * 行首用 · 分隔而不是对齐的表格：弹窗宽度会变，对不齐反而更乱。
 */
export function describeImport(summary) {
  if (!summary) return '';
  const pct = (b) => {
    if (!any(b)) return '';
    const parts = [];
    if (b.added) parts.push(`新增 ${b.added}`);
    if (b.updated) parts.push(`更新 ${b.updated}`);
    return parts.join(' / ');
  };
  const line = (label, b) => {
    const text = pct(b);
    return text ? `${label} · ${text}` : '';
  };

  const head =
    summary.mode === 'new'
      ? `已作为新项目「${summary.projectName}」导入`
      : `已并入当前项目「${summary.projectName}」`;

  const rows = [
    line('目录', summary.dirs),
    line('请求', summary.requests),
    line('方案', summary.plans),
    line('方案目录', summary.planGroups),
    line('公共脚本', summary.scripts),
    line('环境', summary.envs),
    summary.history ? `历史 · ${summary.history} 条` : '',
  ].filter(Boolean);

  const tail = [];
  if (summary.unresolvedPlans) {
    tail.push(`⚠ ${summary.unresolvedPlans} 个方案的环境在本地找不到同名环境，已置空 —— 请到方案页重新选一下`);
  }
  (summary.warnings || []).forEach((w) => tail.push(`⚠ ${w}`));

  return [head, '', ...rows, ...(tail.length ? ['', ...tail] : [])].join('\n');
}
