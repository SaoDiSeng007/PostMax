// ---------------------------------------------------------------------------
// 接口树与请求 / 目录操作
//
// 派生：interfaceTree、搜索命中判定；操作：请求与目录的增删改、拖拽移动、
// 排序重编号。树的作用域是当前项目（activeProject）。
// ---------------------------------------------------------------------------
import { computed } from 'vue';
import { state, uid } from './base.js';
import {
  activeProject,
  allRequests,
  askConfirm,
  askInput,
  blankRequest,
  dropTabsOf,
  locate,
  openRequest,
  pushTab,
} from './core.js';
import { reloadProject, reportWriteError, syncSeq } from './persist.js';
import * as repo from './repo.js';
import { clearPickedRequests, pickedDirIds, pickedRequestIds } from './selection.js';
import { quietDraftEdit, syncTabPos } from './tabState.js';

// ------------------------------- 派生状态 -------------------------------

/**
 * 接口树的作用域 = 当前项目。
 *
 * 结构和拿掉「集合」之前一样，只是从「每个集合一份」变成「每个项目一份」：
 *   项目 dirs[]      目录，靠 parentId 成树，可无限嵌套
 *   项目 requests[]  请求，扁平存放，靠 dirId 挂在目录下，空串 = 根（「未分组」）
 * 同级次序一律看 sort。
 *
 * 下面那组函数都收一个 scope（就是 activeProject）—— 整棵树的读写只有这一套。
 */
const projectDirs = computed(() => activeProject.value?.dirs || []);

/** 某个父节点下的子节点（目录 + 请求混在一起），已按 sort 排好序。 */
function siblingEntries(scope, parentId) {
  const parent = parentId || '';
  const entries = [];
  (scope.dirs || []).forEach((d) => {
    if ((d.parentId || '') === parent) entries.push({ kind: 'dir', node: d });
  });
  (scope.requests || []).forEach((r) => {
    if ((r.dirId || '') === parent) entries.push({ kind: 'req', node: r });
  });
  entries.sort((a, b) => {
    const diff = (a.node.sort || 0) - (b.node.sort || 0);
    // sort 相同（比如老存档）时按 id 兜底，保证顺序稳定
    return diff !== 0 ? diff : String(a.node.id).localeCompare(String(b.node.id));
  });
  return entries;
}

/** 一个目录连同它所有层级的子孙目录 id。 */
function subtreeDirIds(scope, rootId) {
  const ids = new Set([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    (scope.dirs || []).forEach((d) => {
      if (d.parentId && ids.has(d.parentId) && !ids.has(d.id)) {
        ids.add(d.id);
        changed = true;
      }
    });
  }
  return ids;
}

function countRequestsUnder(scope, dirId) {
  const ids = subtreeDirIds(scope, dirId);
  return (scope.requests || []).filter((r) => ids.has(r.dirId)).length;
}

/**
 * 按数组顺序给同级节点重新编号，并把新位置同步进开着的标签页。
 *
 * 同步这一步不能省：保存标签页是**整份 draft 写回**，而 draft 里带着开标签那一刻
 * 的旧 sort。不同步的话，别人重排之后你在这个请求上点保存，位置就被写回旧值
 * （还会和新同级撞 sort）。
 */
function applyOrder(entries) {
  entries.forEach((entry, index) => {
    entry.node.sort = index;
    if (entry.kind === 'req') syncTabPos(entry.node);
  });
}

/** 把某个父节点下的子节点按当前顺序重编号（0,1,2…）。移动 / 删除后收拾现场用。 */
function renumber(scope, parentId) {
  applyOrder(siblingEntries(scope, parentId));
}

/** 结构变动后从后端重拉了整包：把开着的标签页的目录 / 次序同步过去 */
function syncTabsFromProject(project) {
  if (!project) return;
  (state.tabs || []).forEach((tab) => {
    if (!tab.requestId) return;
    const request = (project.requests || []).find((r) => r.id === tab.requestId);
    if (request) syncTabPos(request);
  });
}

/** 下一个可用的 sort：排在同级最后。 */
export function nextSort(scope, parentId) {
  return siblingEntries(scope, parentId).reduce((max, e) => Math.max(max, e.node.sort || 0), -1) + 1;
}

/**
 * 左栏那棵树，摊平成一行行、带 depth。
 *
 * **不管折叠**：全部铺平，每个目录行带着 `collapsed` 标记，折叠由侧栏渲染时
 * 跳过子孙实现 —— 这样搜索时能直接复用这份完整数据，强制展开。
 *
 * 项目根上的**请求**不进这里，它们归到「未分组」那一栏（可单独折叠）；
 * 项目根上的目录才是树的主干。目录里的请求和子目录则混在一起铺开。
 */
export const interfaceTree = computed(() => {
  const scope = activeProject.value;
  if (!scope) {
    return { rows: [], ungrouped: [], count: 0, hasDirs: false, ungroupedCollapsed: false };
  }

  const rows = [];
  const pushDirRow = (node, depth, index, parentId) => {
    rows.push({
      kind: 'dir',
      id: node.id,
      name: node.name,
      depth,
      parentId,
      index,
      collapsed: !state.expandedDirs.includes(node.id),
      count: countRequestsUnder(scope, node.id),
    });
  };

  const walk = (parentId, depth) => {
    siblingEntries(scope, parentId).forEach((entry, index) => {
      if (entry.kind === 'dir') {
        pushDirRow(entry.node, depth, index, parentId || '');
        walk(entry.node.id, depth + 1);
      } else {
        rows.push({
          kind: 'req',
          id: entry.node.id,
          request: entry.node,
          depth,
          parentId: parentId || '',
          index,
        });
      }
    });
  };

  // 根：只从目录铺起；根上的请求单独进「未分组」
  siblingEntries(scope, '').forEach((entry, index) => {
    if (entry.kind === 'dir') {
      pushDirRow(entry.node, 1, index, '');
      walk(entry.node.id, 2);
    }
  });

  const ungrouped = (scope.requests || [])
    .filter((r) => !r.dirId)
    .slice()
    .sort((a, b) => (a.sort || 0) - (b.sort || 0));

  return {
    rows,
    ungrouped,
    count: (scope.requests || []).length,
    hasDirs: rows.length > 0,
    ungroupedCollapsed: !state.expandedUngrouped,
  };
});

/**
 * 搜索命中：**接口名或 URL**（不分大小写，片段对上就算）；关键词是空的 = 全命中。
 *
 * URL 也要算：接口名是人随手起的、长短不一，真正记得住的往往是路径
 * （`/vqd/tasks/stop` 这种），只能按名字搜等于搜不到自己知道的那个接口。
 *
 * 抽成一份是因为「谁算命中」有四个地方要问：侧栏那棵树、「未分组」那一栏、
 * 目录整批勾选、顶上那格「全选」—— 各写各的，迟早就出现「看着命中了，
 * 全选却没勾上」这种对不上的错。
 */
export function requestMatches(request, keyword) {
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) return true;
  const name = String((request && request.name) || '').toLowerCase();
  if (name.includes(kw)) return true;
  return String((request && request.url) || '').toLowerCase().includes(kw);
}

/**
 * 每个目录下**所有后代请求**的 id（子目录里的也算）。
 *
 * 行是前序铺开的，所以从这一行往后走、遇到 `depth` 不再更大就是走出了这棵子树。
 * **不看 `collapsed`**：折叠只是收起来不显示，不代表里面没有 —— 勾一个目录
 * 就该把折叠着的那部分也带上（侧栏那个「整批勾选」就是这么用的）。
 * 给了 `keyword` 就只算命中的请求（接口名或 URL 命中，见 requestMatches）——
 * 搜索是明确的筛选意图。
 *
 * 抽出来是因为它是纯逻辑、要能单测：嵌套三层 + 折叠 + 搜索这种组合，
 * 在界面上点一遍试不出来。
 *
 * @param {Array} rows interfaceTree.rows
 * @param {string} [keyword]
 * @returns {Object<string, string[]>} 目录 id → 请求 id 数组
 */
export function requestsUnderEach(rows, keyword = '') {
  const list = rows || [];
  const map = {};
  list.forEach((row, start) => {
    if (row.kind !== 'dir') return;
    const ids = [];
    for (let i = start + 1; i < list.length; i += 1) {
      const next = list[i];
      if (next.depth <= row.depth) break;
      if (next.kind !== 'req') continue;
      if (!requestMatches(next.request, keyword)) continue;
      ids.push(next.id);
    }
    map[row.id] = ids;
  });
  return map;
}

/**
 * 「全选」的范围：项目里能勾的请求 id。给了 keyword 就只算命中的。
 *
 * **不看折叠**，和 requestsUnderEach 一个口径：折叠只是收起来不显示，不代表里面
 * 没有。以前「全选」只勾屏幕上看得见的那几行，于是折叠着的目录整批漏掉 ——
 * 界面上看着全选完了，一删除却留下一堆，而且没有任何提示。
 * 搜索才是有意为之的筛选（只勾命中的，判据同 requestMatches：接口名或 URL）。
 *
 * 同一个函数也是「现存请求」的权威名单：侧栏拿它给勾选集合对账，
 * 删掉请求、换项目之后不留影子勾选（批量条上的「已选 N」虚高就是这么来的）。
 *
 * @param {Array} rows interfaceTree.rows（完整那棵树，不是渲染用的那几行）
 * @param {Array} ungrouped interfaceTree.ungrouped
 * @param {string} [keyword]
 * @returns {string[]} 请求 id，按树里的顺序
 */
export function selectableRequestIds(rows, ungrouped, keyword = '') {
  const hit = (r) => requestMatches(r, keyword);
  const ids = [];
  (rows || []).forEach((row) => {
    if (row.kind === 'req' && hit(row.request)) ids.push(row.id);
  });
  (ungrouped || []).forEach((r) => {
    if (hit(r)) ids.push(r.id);
  });
  return ids;
}

export const requestCount = computed(() => allRequests.value.length);

/**
 * 新建请求。
 *
 * 延迟创建：只开一个标签页，项目里什么都不加，点保存才真正落库。
 * 这样「建完反悔」关掉标签页就干净了，不会在侧栏里留个空请求；
 * 也正因如此，新建的标签页关闭时提示「有未保存的改动」才名副其实。
 *
 * @param {string} dirId 挂到哪个目录下；空串 = 根（「未分组」那一栏）
 * @param {boolean} chooseDir 保存时先弹「存到哪个目录」（凭空新建的那些用）
 */
export function createRequest(dirId = '', chooseDir = false) {
  if (!activeProject.value) return;
  pushTab(blankRequest(dirId), true, chooseDir);
}

/** 空项目时的引导：直接加第一个请求（挂根上，也就是「未分组」）。 */
export function createFirstRequest() {
  if (!activeProject.value) return;
  createRequest('');
}

export function removeRequest(requestId) {
  const project = activeProject.value;
  const found = locate(requestId);
  if (!project || !found) return;

  askConfirm('删除请求', `确定删除请求「${found.request.name}」吗？`, async () => {
    try {
      await repo.deleteRequest(requestId, found.request.rev);
    } catch (e) {
      reportWriteError(e, '删除请求失败');
      return;
    }
    const live = activeProject.value;
    const at = (live?.requests || []).findIndex((r) => r.id === requestId);
    if (at >= 0) live.requests.splice(at, 1);
    // 请求都没了，标签页留着是空壳。这里不再弹提示 ——
    // 上一步的删除确认问的就是「确定要丢掉它吗」
    dropTabsOf([requestId]);
  });
}

/**
 * 批量删除勾选的请求与目录（批量操作条上的「删除」走这条）。
 *
 * 勾选是项目级的，选中的散在目录树各处 —— 所以按 id 扫一遍。
 * 目录那部分按**整棵子树**算（勾的是目录，删的是它连同子目录与里面的请求）；
 * 界面上目录勾选框只出现在空目录上，这里按子树处理是保底。
 *
 * 删完**随之清空的目录一并收走**：全选删除后不该剩一串空壳目录。
 * 规则从简 —— 子树里一个请求都不剩的目录全删（本来就是空的也算），
 * 反正空目录没有内容可丢，要用再建一个就是一下的事。
 */
export function removePickedNodes() {
  const project = activeProject.value;
  const reqIdSet = new Set(pickedRequestIds.value);
  const dirIdSet = new Set(pickedDirIds.value);
  if (!project || (!reqIdSet.size && !dirIdSet.size)) return;

  const doomedDirs = new Set();
  dirIdSet.forEach((id) => subtreeDirIds(project, id).forEach((x) => doomedDirs.add(x)));
  const doomedReqs = project.requests
    .filter((r) => doomedDirs.has(r.dirId))
    .map((r) => r.id);
  const allReqIds = new Set([...reqIdSet, ...doomedReqs]);

  const parts = [];
  if (reqIdSet.size) parts.push(`${reqIdSet.size} 个请求`);
  if (dirIdSet.size) parts.push(`${dirIdSet.size} 个目录`);
  askConfirm(
    '删除选中',
    `确定删除选中的 ${parts.join('、')}吗？目录会连同子目录与里面的请求一起删除。`,
    async () => {
      try {
        // 一个事务里删完：目录按整棵子树、空目录一并收走，由后端统一处理
        await repo.deleteTree(project.id, {
          requestIds: [...reqIdSet],
          dirIds: [...dirIdSet],
        });
      } catch (e) {
        reportWriteError(e, '删除选中失败');
        return;
      }
      const fresh = await reloadProject(project.id);
      syncTabsFromProject(fresh);
      // 请求都没了，标签页留着是空壳
      dropTabsOf([...allReqIds]);
      /*
       * 勾选在这儿清 —— 不能在调用方清：确认框是异步的，先清掉的话，
       * 点「取消」就等于把攒好的这一批选择白丢了（还得重新一个个勾回来）。
       * 删掉的 id 读的时候本来也会被滤掉，这里清的是「剩下的那点残留」。
       */
      clearPickedRequests();
    }
  );
}

/** 复制某个请求：插在它下面，名字加 copy，并切到副本上。 */
export async function duplicateRequest(requestId) {
  const project = activeProject.value;
  if (!project) return;

  const index = project.requests.findIndex((r) => r.id === requestId);
  if (index < 0) return;

  // 请求是纯数据，深拷贝一份再换掉 id 和名字
  const source = project.requests[index];
  const copy = JSON.parse(JSON.stringify(source));
  copy.id = 'req-' + uid();
  copy.name = source.name + 'copy';
  copy.dirId = source.dirId || '';
  // 排到原请求紧后面：给一个夹在中间的 sort，同级按它排序
  copy.sort = (source.sort || 0) + 0.5;
  delete copy.rev;

  // 副本直接落库（和新建不同）：复制是个明确的「造一个出来」的动作
  try {
    const res = await repo.createRequest(project.id, {
      request: copy,
      dirId: copy.dirId,
      sort: copy.sort,
    });
    syncSeq(res.seq);
  } catch (e) {
    reportWriteError(e, '复制请求失败');
    return;
  }
  const fresh = await reloadProject(project.id);
  syncTabsFromProject(fresh);
  openRequest(copy.id);
}

/** 侧栏点一个请求：打开它的标签页。 */
export function selectRequest(id) {
  openRequest(id);
}

/**
 * 重命名请求。
 *
 * 名字只能从侧栏改（编辑器里没有名字输入框），所以它不走「未提交的编辑」那套：
 * 在列表里改完就该立刻看到、立刻存下来。
 *
 * 但**必须**顺手把标签页里那份 draft 和它的基准一起改掉。draft 是打开标签页时
 * 拷贝出来的，里面揣着旧名字；不同步的话，用户改完名接着编辑 body、一点保存，
 * draft 就会把旧名字写回去 —— 改名被无声地盖掉。基准也要跟着改，
 * 否则这次同步会让标签页凭空变脏。
 */
export async function renameRequest({ requestId, name }) {
  const trimmed = (name || '').trim();
  if (!trimmed) return;

  const found = locate(requestId);
  if (!found) return;
  const current = found.request;
  try {
    const res = await repo.updateRequest(
      requestId,
      { ...JSON.parse(JSON.stringify(current)), name: trimmed },
      current.rev
    );
    Object.assign(current, res.request || { ...current, name: trimmed });
    syncSeq(res.seq);
  } catch (e) {
    reportWriteError(e, '重命名请求失败');
    return;
  }

  const tab = state.tabs.find((t) => t.requestId === requestId);
  if (tab) {
    quietDraftEdit(tab, (draft) => {
      draft.name = trimmed;
    });
    tab.baseline.name = trimmed;
  }
}

// ------------------------------- 目录 -------------------------------
//
// 项目下就是一棵目录树。目录可以无限嵌套（目录里还能建目录），请求落在任意目录下
// 或根上（根上的归到「未分组」那一栏）。目录只负责整理，删掉目录不删里面的东西。
//
// 拖拽是整棵树里通用的：请求和目录能拖到任意目录下，也能在同级里拖拽调整次序。

/** 新建目录。parentId 为空 = 建在项目根上（顶层目录）；给了就是它的子目录。 */
export function createDir(parentId = '') {
  const project = activeProject.value;
  if (!project) return;
  askInput('新建目录', '给这个目录起个名字：', '目录名称', '', async (name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
      const res = await repo.createDir(project.id, { name: trimmed, parentId: parentId || '' });
      const live = activeProject.value;
      if (!live) return;
      if (!Array.isArray(live.dirs)) live.dirs = [];
      live.dirs.push(res.dir);
      syncSeq(res.seq);
    } catch (e) {
      reportWriteError(e, '新建目录失败');
    }
  });
}

export function renameDir(dirId) {
  const dir = projectDirs.value.find((d) => d.id === dirId);
  if (!dir) return;

  askInput('重命名目录', '给这个目录起个新名字：', '目录名称', dir.name, async (name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
      const res = await repo.updateDir(dirId, { name: trimmed, baseRev: dir.rev });
      Object.assign(dir, res.dir);
      syncSeq(res.seq);
    } catch (e) {
      reportWriteError(e, '重命名目录失败');
    }
  }, '保存');
}

/**
 * 删掉一个目录。
 *
 * **里面的东西一个都不删**：子目录和请求都上移到它的父级 —— 目录是整理用的，
 * 顺手删掉一堆请求是最不该有的意外。删除确认里也照实说。
 */
export function removeDir(dirId) {
  const project = activeProject.value;
  const dir = projectDirs.value.find((d) => d.id === dirId);
  if (!project || !dir) return;

  const n = countRequestsUnder(project, dirId);
  askConfirm(
    '删除目录',
    n
      ? `确定删除目录「${dir.name}」吗？里面的 ${n} 个请求不会删，会移到上一级。`
      : `确定删除目录「${dir.name}」吗？`,
    async () => {
      try {
        // 后端把子目录与请求提到父级（同一个事务）
        await repo.deleteDir(dirId, dir.rev);
      } catch (e) {
        reportWriteError(e, '删除目录失败');
        return;
      }
      const fresh = await reloadProject(project.id);
      syncTabsFromProject(fresh);
      state.expandedDirs = state.expandedDirs.filter((id) => id !== dirId);
    }
  );
}

/**
 * 展开 / 收起一个目录。
 *
 * 只动**这一个**目录：子目录各有各的状态，默认都还是折着的，
 * 所以点开一层就只看到一层，不会整棵子树一起铺开。
 */
export function toggleDir(dirId) {
  const list = state.expandedDirs;
  const index = list.indexOf(dirId);
  if (index >= 0) list.splice(index, 1);
  else list.push(dirId);
}

/** 折叠全部目录：展开集合清空，「未分组」也一并收起（侧栏头部的「折叠全部」）。 */
export function collapseAllDirs() {
  state.expandedDirs = [];
  state.expandedUngrouped = false;
}

/** 「未分组」那一栏展开 / 收起。整棵树只有这一栏，一个布尔就够。 */
export function toggleUngrouped() {
  state.expandedUngrouped = !state.expandedUngrouped;
}

/**
 * 移动一批节点（请求或目录）到目标位置。
 *
 *   nodes          [{ kind:'req'|'dir', id }]
 *   targetParentId 落到哪个目录下（空串 = 根，也就是「未分组」）
 *   beforeId/afterId  插到哪个同级兄弟的前 / 后；都不给就排到末尾
 *
 * 单个拖拽、批量拖拽、拖拽排序全走这一个入口 —— 落点行为只有一套。
 */
export async function moveNodes({
  nodes,
  targetParentId = '',
  beforeId = '',
  afterId = '',
}) {
  const scope = activeProject.value;
  if (!scope) return;
  if (!Array.isArray(nodes) || !nodes.length) return;

  try {
    // 单个拖拽 / 批量拖拽 / 拖拽排序全走这一个接口：后端在事务里算好最终顺序
    const res = await repo.moveTree(scope.id, { nodes, targetParentId, beforeId, afterId });
    syncSeq(res.seq);
  } catch (e) {
    reportWriteError(e, '移动失败');
    return;
  }
  const fresh = await reloadProject(scope.id);
  syncTabsFromProject(fresh);
}
