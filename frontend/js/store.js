// ---------------------------------------------------------------------------
// 全局状态与数据操作
//
// 这里只有「数据」和「改数据的方法」，不碰 DOM、不碰视图。
// 页面骨架和模板在 main.js，拖拽 / 快捷键这类视图行为在 ui.js。
//
// 数据整份落在后端的 JSON 文件里（见 store/persist.js）：
// 改动被防抖收集后写回 /api/state，刷新和换浏览器都还在。
// ---------------------------------------------------------------------------
import { computed, reactive, toRaw, watch } from 'vue';
import { dump as dumpYaml } from 'js-yaml';
import { requestInfo } from './api.js';
import { applyPick, toggleOne } from './pickScope.js';
import { formatValue, runAssertions, runExtracts } from './assert.js';
import { parseDocument, toBundles } from './openapi.js';
import { buildDocument, exportFileName } from './openapiExport.js';
import { downloadText, safeFileName } from './download.js';
import { parseCsv } from './csv.js';
import { parseProjectFile } from './projectFile.js';
import { requestVarNames } from './planSteps.js';
import { isBuiltinVar } from './varsuggest.js';
import {
  VAR_STATUS,
  buildVarCatalog,
  declsOfExtracts,
  declsOfScript,
  varEntryOf,
} from './varCatalog.js';
import { runtime } from './store/runtime.js';
import {
  allPlanRuns,
  planRunFor,
  refreshPlanRuns,
  syncActivePlanRun,
} from './store/planRunner.js';
import { clone, state, uid } from './store/base.js';
import {
  flushSave,
  loadState,
  migrateCheckout,
  reloadFromDisk,
  resolveConflictKeepMine,
  saveState,
  startPersistence,
  syncState,
} from './store/persist.js';
// 项目包的拼包 / 落库（导入成新项目、并入当前项目）在子模块里；
// 依赖方向是单向的：这边 import 它，它只碰 base.js / persist.js
import {
  buildProjectBundle,
  cloneProjectWithNewIds,
  describeImport,
  importAsNewProject,
  importIntoProject,
} from './store/projectTransfer.js';
import { cloneEnvironmentsForProject } from './store/envTransfer.js';

// 状态容器与落盘入口在子模块里；这里 re-export，界面与测试的导入路径不变。
export { SCHEMA_VERSION, clone, state, uid } from './store/base.js';
export {
  flushSave,
  loadState,
  reloadFromDisk,
  resolveConflictKeepMine,
  saveState,
  syncState,
} from './store/persist.js';

const header = (key, value, enabled = true) => ({ enabled, key, value });





// ------------------------------- 派生状态 -------------------------------

export const activeProject = computed(
  () => state.projects.find((p) => p.id === state.activeProjectId) || null
);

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

export const allRequests = computed(() => activeProject.value?.requests || []);

// ------------------------------- 批量勾选 -------------------------------

/**
 * 眼下有效的勾选（读的那一份）。
 *
 * 顺手对一次账：单个删除、批量删除、导入替换、换项目之后，原始数组里会留下
 * 已经不存在的 id —— 不过滤的话「已选 N」虚高，删除确认框里的数字也是错的。
 * 放在读取这一侧，写入那边就不用到处补清理。
 */
export const pickedRequestIds = computed(() => {
  const alive = new Set(allRequests.value.map((r) => r.id));
  return state.pickedRequestIds.filter((id) => alive.has(id));
});

/** 勾选的目录（读的那份）：目录没了（删掉 / 换项目）就自动滤掉，不用到处补清理 */
export const pickedDirIds = computed(() => {
  const alive = new Set((activeProject.value?.dirs || []).map((d) => d.id));
  return state.pickedDirIds.filter((id) => alive.has(id));
});

/** 整批勾上 / 移出勾选（「全选」、整目录勾选、未分组那一格走它） */
export function pickRequests(ids, checked) {
  state.pickedRequestIds = applyPick(state.pickedRequestIds, ids, checked);
}

/** 空目录的勾选框：勾 / 取消的是目录本身（会连子目录与请求一起算进删除范围） */
export function toggleDirSelfPick(id, checked) {
  state.pickedDirIds = applyPick(state.pickedDirIds, [id], checked);
}

/** 单条勾 / 取消 */
export function toggleRequestPick(id) {
  state.pickedRequestIds = toggleOne(state.pickedRequestIds, id);
}

/** 清空勾选：批量操作做完、拖完、点「取消」 */
export function clearPickedRequests() {
  state.pickedRequestIds = [];
  state.pickedDirIds = [];
}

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

/** 下一个可用的 sort：排在同级最后。 */
function nextSort(scope, parentId) {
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
 * 标签页里有没有未提交的改动。
 *
 * 判定靠**修订号**：草稿每变一次 +1（watchDraft），保存时把「已存到哪一版」
 * 对齐（savedRev），脏就是两个整数不相等。
 *
 * 以前这里是每次读都 stringify 两份草稿再比字符串。请求草稿还能忍，方案草稿里
 * 挂着整张测试数据表 —— 方案页每敲一个字都要把整份方案连表序列化两遍（还得先
 * toRaw，否则 stringify 顺手把每个嵌套属性都注册成依赖，越比越慢）。攒到现在
 * 一共三处要读它（标签条圆点、侧栏脏点、关标签页前那句问），读一次贵一次。
 *
 * 换成计数之后：
 *   · 贵的活只剩「写」那一侧的深遍历 —— 不拼字符串、不分配，比 stringify 便宜；
 *   · 读的一侧只比两个整数，读多少次都不花钱；
 *   · flush: 'sync' 不是为了实时，是为了让「draft 和基准一起改」的地方
 *     （改名、挪目录、数据表同步）能在同一行里把两边对齐，不必等下一个 tick。
 *
 * 手工构造的标签页（测试里那种）没有修订号，退回现场比较 —— 语义同上。
 */
export function tabIsDirty(tab) {
  if (!tab) return false;
  if (typeof tab.draftRev === 'number') return tab.draftRev !== tab.savedRev;
  return JSON.stringify(tab.draft) !== JSON.stringify(tab.baseline);
}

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

function watchDraft(tab, pick = (draft) => draft) {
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
function unwatchDraft(tab) {
  const stop = draftStops.get(tab);
  if (!stop) return;
  stop();
  draftStops.delete(tab);
}

/**
 * 改 draft 里那些**不该算成用户改动**的字段：侧栏改名、拖去别的目录、
 * 公共脚本被删之后把悬空引用断掉。
 *
 * 做法是「两边一起走」：这几笔让修订号 +n，那就把已存版本也 +n。原来脏的还脏
 * （用户自己没保存的改动不会被抹掉），原来干净的还干净。不能反过来直接把
 * savedRev 对齐到 draftRev —— 那会把用户真没保存的改动一并标成已存。
 */
function quietDraftEdit(tab, mutate) {
  const before = tab.draftRev;
  mutate(tab.draft);
  tab.savedRev += tab.draftRev - before;
}

/**
 * 保存按钮能不能点。
 *
 * 新标签页一个字没改也允许保存 —— 否则建完就没法落库，
 * 只能靠先随便敲一下再撤销这种歪门邪道。
 */
export const tabCanSave = (tab) => !!tab && (tab.isNew || tabIsDirty(tab));
/** 侧栏用来标脏点：哪些请求还挂着未提交的改动。 */
export const dirtyRequestIds = computed(() =>
  state.tabs.filter(tabIsDirty).map((t) => t.requestId)
);

/**
 * 每个项目上次选的环境（会话级，不落盘）。
 *
 * 不记的话：在 A 选了「生产」→ 切到 B（自动切到 B 的第一个）→ 切回 A，
 * 会掉回 A 的第一个「测试」。切来切去就选丢了，而顶栏只显示名字，
 * 很容易没注意就把请求发到了测试环境。
 */
const lastEnvByProject = new Map();

/**
 * 每个环境上次选中的用户（会话级，不落盘）。
 *
 * 需求是「先选环境，再选用户，才有自己的数据」：来回切环境时如果每次都掉回
 * 第一个账号，看着就像自己那份数据被清了 —— 其实只是换了个归属。按环境记住
 * 上次那个人，切回来就还在原处。id 不属于所选环境时一律不认（见 selectEnv），
 * 免得两个环境里恰好重名的 id 把账号串过去。
 */
const lastUserByEnv = new Map();

/** 进某个环境时该落在哪个账号上：上次选的还在就用它，否则第一个 */
function pickUserForEnv(env) {
  const users = env?.users || [];
  const remembered = lastUserByEnv.get(env?.id);
  if (remembered && users.some((u) => u.id === remembered)) return remembered;
  return users[0]?.id || '';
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

/**
 * 「环境 → 用户 → 用户自己的数据」的最内层：某个用户在某个环境里的运行时数据分区。
 *
 * 环境级 `env.groups` 是共享配置（baseUrl 这类，该环境下所有人都看同一份）；
 * 而脚本 `env.set()` / 声明式「提取变量」写出来的值是**跑出来的**，属于当时选中的
 * 那个用户 —— 同一个环境里换个人，不该看见上一个人跑出来的 token；同一个用户
 * 换个环境，也各是一份。所以挂在 `env.users[].runtime` 下，天然按 (环境, 用户)
 * 两级分开，不用另外维护一张以 id 拼出来的索引表。
 *
 * `runtime` 预留成对象而不是直接一个数组：以后还要按用户隔离的「其他信息」
 * 往里加字段就行，不用再改一层数据归属。
 *
 * 这是**唯一**的写入口，懒补齐 —— 老存档没这个字段、导入时重建的用户没有、
 * normalize 还没跑过，读写都不该炸。
 */
export function userRuntime(user) {
  if (!user || typeof user !== 'object') return null;
  if (!user.runtime || typeof user.runtime !== 'object') user.runtime = { groups: [] };
  if (!Array.isArray(user.runtime.groups)) user.runtime.groups = [];
  user.runtime.groups.forEach((g) => {
    if (g && !Array.isArray(g.vars)) g.vars = [];
  });
  return user.runtime;
}

/** 只读版：computed 里不该顺手改状态，只问「有没有分区」 */
export function userRuntimeGroups(user) {
  const groups = user?.runtime?.groups;
  return Array.isArray(groups) ? groups : [];
}

/** 当前环境里选中的用户（认证信息挂在用户上）。 */
export const activeUser = computed(() => {
  const env = activeEnv.value;
  if (!env || !env.users) return null;
  return env.users.find((u) => u.id === state.activeUserId) || env.users[0] || null;
});

/**
 * 环境配置里的变量 —— **不含**当前用户的认证信息。
 *
 * URL 栏用它：地址里该引用的永远是 baseUrl、版本号这类环境级配置；
 * token 之类的认证信息属于请求头，混进 URL 的候选里只会干扰。
 */
export const envVars = computed(() => {
  const out = {};
  const env = activeEnv.value;
  if (!env) return out;

  (env.groups || []).forEach((group) => {
    // 两个自动分组现在是「用户自己的运行时数据」专用的，只住在 user.runtime.groups。
    // 老存档里可能还留着环境级的同名分组 —— 那层已被废弃，读进来会污染所有账号，
    // 一律跳过。界面上也不再展示它们（见 EnvPage）。
    if (AUTO_GROUP_IDS.has(group.id)) return;
    (group.vars || []).forEach((v) => {
      if (v.enabled && v.key.trim()) out[v.key.trim()] = v.value;
    });
  });

  return out;
});

/**
 * 当前生效的变量表，覆盖顺序就是「环境 → 用户 → 用户自己的运行时数据」：
 *
 *   1. 环境级手配分组（`env.groups`）：baseUrl 这类共享配置，与身份无关。
 *      两个自动分组（`g-script` / `g-extract`）已排除在外 —— 那层是升级前
 *      的遗留，不再读取、不再写入、也不在界面展示。
 *   2. 当前用户的认证信息（`user.vars`）。
 *   3. 当前用户的运行时分区（`user.runtime.groups`）：脚本 / 提取写出来的值，
 *      只属于当前这个 (环境, 用户) 组合。
 *
 * 第 3 层放在最后：本次运行是哪个用户跑出来的就该用哪个用户的值。切走用户后
 * 这一层整个不见，自然回落到手配的环境配置 —— 不会再拿到别人的运行时数据。
 */
export const vars = computed(() => {
  const out = { ...envVars.value };

  const user = activeUser.value;
  if (user) {
    (user.vars || []).forEach((v) => {
      if (v.enabled && String(v.key ?? '').trim()) out[String(v.key).trim()] = v.value;
    });
    userRuntimeGroups(user).forEach((group) => {
      (group.vars || []).forEach((v) => {
        if (v.enabled && String(v.key ?? '').trim()) out[String(v.key).trim()] = v.value;
      });
    });
  }

  return out;
});

export const requestCount = computed(() => allRequests.value.length);

// ------------------------------- 视图切换 -------------------------------

export function openProject(id) {
  state.activeProjectId = id;
  state.view = 'workspace';
  state.nav = 'api';
  // 标签页属于项目，换项目就全关掉。未提交的改动跟着一起丢 ——
  // 切项目本来就是「离开这一摊」，每关一个弹一次反而更烦人
  resetTabs();
  resetPlanTabs();
  // 环境是按项目分的：先恢复这个项目上次选的那个，没有或不合法再落到第一个
  const remembered = lastEnvByProject.get(id);
  if (remembered) {
    const env = state.environments.find((e) => e.id === remembered && e.projectId === id);
    if (env) {
      state.activeEnvId = remembered;
      state.activeUserId = pickUserForEnv(env);
    }
  }
  ensureActiveEnvValid();
  // 读盘 / 导入 / 手改过的存档里，activeUserId 可能指向别处环境的账号。
  // 不校一遍，下面那层「用户自己的数据」就会挂到错误的人头上
  ensureActiveUserValid();
  // 历史和方案运行记录各存独立文件（后端独占写入）：切进项目时按项目拉一份会话镜像
  loadHistory(id);
  refreshPlanRuns(id);
  /*
   * 进来**不自动打开任何请求**。
   *
   * 以前这里会顺手把 `allRequests[0]` 打开，看着像「帮你省一步」，实际是替人做了决定：
   * 刷新页面再进项目，标签条里就凭空多出一个请求（多半还是「未分组」里排第一那个），
   * 得先关掉才能干自己的事。主区现在有空态（main.js 的 empty 那块）指路，
   * 侧栏点一下就打开，不存在「进来不知道干什么」的问题。
   */
}

export function backToProjects() {
  state.view = 'projects';
  state.response = null;
  state.error = '';
}

export function openEnvPage() {
  state.view = 'environments';
}

export function closeEnvPage() {
  state.view = state.activeProjectId ? 'workspace' : 'projects';
}

export function setNav(nav) {
  state.nav = nav;
}

/** 工作台里换一个工具。只记「看哪个」，工具自己不落任何数据 */
export function selectWorkbenchTool(id) {
  state.workbenchTool = id;
}

// ------------------------------- 设置页 -------------------------------

export function openSettings() {
  state.view = 'settings';
}

export function closeSettings() {
  state.view = state.activeProjectId ? 'workspace' : 'projects';
}

export function toggleNav() {
  state.showNav = !state.showNav;
}

// ------------------------------- 页内确认弹层 -------------------------------

/**
 * 统一装配弹层内容。
 *
 * 每个字段都给默认值：state.confirm 是整体替换的，少写一个字段就会变成
 * undefined 传到组件里，那些 v-if 判断跟着一起失效。
 */
function setConfirm(patch) {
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
  if (typeof action === 'function') action(withInput || withSelect ? value : undefined);
}

/** 第三个按钮（只在「有未保存的改动」那类弹层里出现）。 */
export function confirmThird() {
  const { thirdAction } = state.confirm;
  closeConfirm();
  if (typeof thirdAction === 'function') thirdAction();
}

// ------------------------------- 标签页 -------------------------------

/** 在项目里找出这个请求和它的下标（项目只有一份请求数组了，不用再翻）。 */
function locate(requestId) {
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
  tab.scriptWriteAt = state.scriptWriteAt;
  tab.scriptRun = state.scriptRun;
}

function restoreActive(tab) {
  state.response = tab ? tab.response : null;
  state.error = tab ? tab.error : '';
  state.assertionResults = tab ? tab.assertionResults : [];
  state.extractResults = tab ? tab.extractResults || [] : [];
  state.scriptWrites = tab ? tab.scriptWrites || [] : [];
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
function blankRequest(dirId = '') {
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

function pushTab(request, isNew, chooseDir = false) {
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
    /** 草稿变过几次 / 已存到哪一版。脏判定只看这两个整数，见 tabIsDirty */
    draftRev: 0,
    savedRev: 0,
    response: null, error: '', assertionResults: [], extractResults: [], scriptWrites: [], scriptWriteAt: 0, scriptRun: null,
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
function dropTab(id) {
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

/** 关掉全部标签页，回到「什么都没打开」。 */
function resetTabs() {
  state.tabs.forEach(unwatchDraft);
  state.tabs = [];
  state.activeTabId = '';
  state.activeRequestId = '';
  restoreActive(null);
}

/**
 * 真的把改动写进项目 —— **这是唯一会改到持久化数据的入口**。
 *
 * 写回之后基准跟着更新，标签页随即回到「干净」状态。draft 本身不换对象：
 * 换了编辑器拿到的 prop 就是另一个引用，输入框会闪一下。
 *
 * @param {string} id 标签页 id
 * @param {string} [dirId] 新请求落在哪个目录；不给就用草稿上那个
 */
function saveTabNow(id, dirId) {
  const tab = state.tabs.find((t) => t.id === id);
  const project = activeProject.value;
  if (!tab || !project) return;
  if (!Array.isArray(project.requests)) project.requests = [];

  if (tab.isNew) {
    // 目录由外面定（「保存到哪个目录」那一步问来的）；不给就照草稿上的
    if (dirId !== undefined) tab.draft.dirId = dirId || '';
    // 新请求落到同级末尾：sort 得在这儿补 —— 序号取决于落库那一刻的同级现状
    if (typeof tab.draft.sort !== 'number') {
      tab.draft.sort = nextSort(project, tab.draft.dirId || '');
    }
    project.requests.push(clone(tab.draft));
    tab.isNew = false;
    tab.chooseDir = false;
    tab.baseline = clone(tab.draft);
    tab.savedRev = tab.draftRev;
    return;
  }

  const index = project.requests.findIndex((r) => r.id === tab.requestId);
  if (index < 0) return;
  // 原地赋值，不换对象 —— 换了的话，凡事先拿到过这个请求的地方
  // （列表里正渲染着的那一行、别处缓存的引用）全成了悬空引用。
  // 之所以敢直接 assign：右边是整个深拷贝，params / headers 都是新数组，
  // 不会和 draft 共享同一份
  Object.assign(project.requests[index], clone(tab.draft));
  tab.baseline = clone(tab.draft);
  // 落盘了：草稿这一刻的版本就是「已存到」的那一版
  tab.savedRev = tab.draftRev;
}

/**
 * 问一句「存到哪个目录」。
 *
 * 只有**凭空新建**的那些请求会走这条路 —— 它们是还没定落点就先开着的，保存时
 * 才让人挑。从某个目录的 ＋ 建的，落点早就定了，不该再问一遍。
 */
function askSaveDir(tab, after) {
  // 目录按缩进列出来，层级一眼看得出；「未分组」= 顶层
  const options = [{ value: '', label: '未分组（顶层）' }];
  (interfaceTree.value.rows || []).forEach((row) => {
    if (row.kind !== 'dir') return;
    options.push({ value: row.id, label: '　'.repeat(Math.max(0, row.depth - 1)) + row.name });
  });

  setConfirm({
    title: '保存到哪个目录',
    message: `「${tab.draft.name}」要存在哪个目录里？`,
    confirmText: '保存',
    withSelect: true,
    selectOptions: options,
    selectValue: tab.draft.dirId || '',
    action: (dirId) => {
      saveTabNow(tab.id, dirId);
      // 「保存并关闭」那条路：存完才关 —— 先关的话，等答案回来标签页已经没了
      if (typeof after === 'function') after();
    },
  });
}

/**
 * 保存标签页（编辑器那个「保存」、关闭前那个「保存并关闭」）。
 *
 * 凭空新建的请求先问目录，答案回来才落库 —— 取消（点弹层外面 / Esc）就什么都没
 * 发生：标签页还开着，改动也还在。
 */
export function saveTab(id = state.activeTabId) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  if (tab.isNew && tab.chooseDir) {
    askSaveDir(tab);
    return;
  }
  saveTabNow(id);
}

/** 批量保存走这个：不再逐个问目录（和「汇总问一次」同一个道理） */
function saveTabQuiet(id) {
  saveTabNow(id);
}

/**
 * 关标签页。有未提交的改动就先问一句 —— 三个出口缺一不可：
 *   只有「保存 / 取消」   → 想丢弃改动时无路可走
 *   只有「保存 / 不保存」 → 少一个反悔的机会
 */
export function closeTab(id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;

  if (!tabIsDirty(tab)) {
    dropTab(id);
    return;
  }

  setConfirm({
    title: '有未保存的改动',
    message: `「${tab.draft.name}」还有改动没保存，关掉这个标签页就会丢掉。`,
    confirmText: '保存并关闭',
    thirdText: '不保存',
    // 取消够得着（点弹层外面 / Esc），按钮区只留两个决定
    hideCancel: true,
    action: () => {
      // 凭空新建的还得先问目录 —— 那种情况下「存」要等答案回来才发生，
      // 所以关也得排在后面，不能在这儿直接 dropTab
      const tab = state.tabs.find((t) => t.id === id);
      if (tab && tab.isNew && tab.chooseDir) {
        askSaveDir(tab, () => dropTab(id));
        return;
      }
      // 先存再关。存完标签页可能已经被别的操作收走了，所以全程认 id
      saveTab(id);
      dropTab(id);
    },
    thirdAction: () => dropTab(id),
  });
}

/**
 * 关掉一批标签页：不传 `exceptId` 就全关，传了就保留它（「关闭其他」）。
 *
 * 有未保存的改动时**汇总问一次**（列出名字），不是挨个问 —— 一次关十几个的话
 * 逐个确认太折磨人；而「取消」这条路本来就在（点弹层外面 / Esc），所以弹层只有
 * 「全部保存并关闭 / 不保存」两个按钮。
 */
export function closeAllTabs(exceptId = '') {
  const targets = state.tabs.filter((t) => t.id !== exceptId);
  if (!targets.length) return;

  const dirty = targets.filter(tabIsDirty);
  if (!dirty.length) {
    targets.forEach((t) => dropTab(t.id));
    return;
  }

  const names = dirty.map((t) => t.draft.name).join('、');
  setConfirm({
    title: '有未保存的改动',
    message: `有 ${dirty.length} 个标签页还没保存（${names}），关掉就会丢掉这些改动。`,
    confirmText: '全部保存并关闭',
    thirdText: '不保存',
    hideCancel: true,
    // 这两个动作都在**点下去那一刻**重新取一遍列表：确认框开着的时候，
    // 标签页可能已经被别的操作收走了
    // 批量保存不再逐个问目录（和「汇总问一次」同一个道理），落草稿上那个目录
    action: () => {
      state.tabs
        .filter((t) => t.id !== exceptId)
        .forEach((t) => {
          saveTabQuiet(t.id);
          dropTab(t.id);
        });
    },
    thirdAction: () => {
      state.tabs.filter((t) => t.id !== exceptId).forEach((t) => dropTab(t.id));
    },
  });
}

// ------------------------------- 公共脚本 -------------------------------
//
// 一段 HMAC 签名、一个通用的 token 提取，本来每个接口的前置 / 后置脚本里都要抄一遍。
// 这里把它抽成项目级的「公共脚本」：脚本体存在项目上，请求记一个 id + 一份本地草稿。
//
// **改一次，所有引用一起变**是这件事的意义 —— 所以保存时写的是库里的本体，
// 再把所有引用的草稿同步过去；草稿只是「没保存的编辑先放这儿」，不是各改各的副本。

/** 当前项目的公共脚本库。老存档没有这个字段，兜一个空数组。 */
export const publicScripts = computed(() => activeProject.value?.publicScripts || []);

/** 这个请求在指定位置引用了哪份公共脚本；没引用（或已被删）给 null。 */
export function publicScriptOf(request, phase = 'pre') {
  const id = request && (phase === 'post' ? request.postScriptId : request.preScriptId);
  if (!id) return null;
  return publicScripts.value.find((s) => s.id === id) || null;
}

/**
 * 一个请求在某个位置真正要跑的脚本。
 *
 * 一个框、两个来源，二选一：
 *   · 引用了公共脚本 → request.scriptDrafts 里那份草稿（检出时从库复制的，可能改过）
 *   · 没引用 → request.script / afterScript，本接口自己写的
 *
 * 两边**各存各的字段**：选公共脚本不会动自定义那段，切回「自定义」原样还在。
 * 返回空串表示没有要跑的脚本。发送、单独运行、跑方案三条执行链都必须走这里，
 * 否则「点运行跑的和发送跑的不是同一段」。
 */
export function scriptOf(request, phase = 'pre') {
  if (!request) return '';
  const post = phase === 'post';
  const id = post ? request.postScriptId : request.preScriptId;
  if (id) {
    const drafts = request.scriptDrafts;
    if (drafts && typeof drafts[id] === 'string') return drafts[id];
    // 老数据 / 手工拼出来的请求没有草稿：按库里的本体跑；库也没了才回落到自己的
    const item = publicScripts.value.find((s) => s.id === id);
    if (item) return String(item.script || '');
  }
  return String(post ? request.afterScript || '' : request.script || '');
}

/**
 * 整个项目的变量声明：哪些脚本 / 提取会写出哪些名字。
 *
 * 派生，不落盘 —— 脚本改了、删了，声明自然跟着变，不会出现「库里改了名，
 * 别处还挂着一个永远产不出的旧声明」。扫的是 `scriptOf`（真正会跑的那段），
 * 所以公共脚本的本地草稿也算数，不是只认库里那份本体。
 *
 * 公共脚本库也整体扫一遍，`phase` 记成 `any`：没被插进任何请求时，
 * 它到底是发送前跑还是响应后跑还不知道，不能假装它是前置的。
 *
 * 这是给「其他地方引用脚本写入的变量」用的：在 B 请求里写 {{token}}，
 * 目录能说出它由「登录 · 前置脚本」产出，而不是当成一个没配的变量。
 */
export const projectVarDecls = computed(() => {
  const out = [];
  const seen = new Set();
  const push = (decl) => {
    const key = [decl.name, decl.phase, decl.kind, decl.label].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    out.push(decl);
  };

  (allRequests.value || []).forEach((request) => {
    const name = request.name || '未命名请求';
    [
      ['pre', 'before', '前置脚本'],
      ['post', 'after', '后置脚本'],
    ].forEach(([phase, at, suffix]) => {
      const text = scriptOf(request, phase);
      if (!String(text || '').trim()) return;
      const pub = publicScriptOf(request, phase);
      const label = pub
        ? `公共脚本「${pub.name}」· ${name}${phase === 'pre' ? '前置' : '后置'}`
        : `${name} · ${suffix}`;
      // ref = 产出请求的 id：告示里的变量名点了能跳到「去跑它」的地方
      declsOfScript(text, { phase: at, label, ref: request.id }).forEach(push);
    });
    declsOfExtracts(request, { label: `${name} · 提取`, ref: request.id }).forEach(push);
  });

  (publicScripts.value || []).forEach((item) => {
    declsOfScript(item.script, { phase: 'any', label: `公共脚本「${item.name}」` }).forEach(push);
  });

  return out;
});

/**
 * 从库里「检出」一份公共脚本到当前请求。
 *
 * 只写这份脚本的草稿（scriptDrafts[id]），**不碰自定义字段** —— 这就是
 * 「公共脚本和自定义脚本数据不混」的那条线。草稿按 id 存：切到自定义脚本
 * 看一眼再切回来，没保存的编辑还在；换到另一份才装另一份的内容。
 * 选空只清 id，草稿和自定义字段都原地留着 —— 「取消引用」不该删任何内容。
 */
export function checkoutPublicScript(request, id, phase = 'pre') {
  if (!request) return false;
  const idField = phase === 'post' ? 'postScriptId' : 'preScriptId';
  request[idField] = id || '';
  if (!id) return true;
  const item = publicScripts.value.find((s) => s.id === id);
  if (!item) return false;
  if (!request.scriptDrafts || typeof request.scriptDrafts !== 'object') request.scriptDrafts = {};
  const library = String(item.script || '');
  const current = request.scriptDrafts[id];
  /*
   * 草稿缺失，或草稿是一段空白、库里却有内容时，都用库里的内容检出。
   *
   * 老数据 / 跨标签页同步可能留下 `scriptDrafts[id] = ''`，而库里后来已经有内容；
   * 只认「有没有草稿」会让脚本框显示空白，同时底部还以为「左边有未保存的改动」。
   * 非空草稿不动（未保存的编辑仍然保留），库里也空就维持空白。
   */
  if (
    typeof current !== 'string' ||
    (!current.trim() && library.trim())
  ) {
    request.scriptDrafts[id] = library;
  }
  return true;
}

/**
 * 把当前脚本框的内容提交回公共脚本库。
 *
 * 和 savePublicScriptEdit 的区别：这里除了写库，还把所有检出同一份的请求
 * （含方案步骤里的请求副本）的**草稿**一起更新 —— 「保存到公共脚本」的语义
 * 就是让所有引用它的人都用上这一版，否则别的请求还拿着旧草稿，看着像没保存上。
 * 自定义字段一个字都不碰。
 */
export function commitPublicScript(id, script) {
  const item = publicScripts.value.find((s) => s.id === id);
  if (!item) return false;
  item.script = String(script || '');
  const project = activeProject.value;
  if (project) {
    const sync = (r) => {
      if (!r) return;
      if (r.preScriptId !== id && r.postScriptId !== id) return;
      if (!r.scriptDrafts || typeof r.scriptDrafts !== 'object') r.scriptDrafts = {};
      r.scriptDrafts[id] = item.script;
    };
    (project.requests || []).forEach(sync);
    (project.plans || []).forEach((plan) =>
      (plan.steps || []).forEach((step) => sync(step && step.request))
    );
  }
  return true;
}

/**
 * 一份空公共脚本。scope 只留作老存档兼容，界面不再按前置 / 后置区分，
 * 一律当通用处理；内容由调用方给，不预置示例 —— 猜不出来该写什么。
 */
function blankPublicScript(name, scope, script = '') {
  return { id: 'ps-' + uid(), name: name || '新建公共脚本', scope, script };
}

/**
 * 新建一份公共脚本，返回它（界面拿到 id 后自己去引用）。
 *
 * 不在这里改请求：同一份库可能被项目页、别的地方调用，谁引用谁负责写 id。
 */
export function createPublicScript({ name, scope = 'both', script = '' } = {}) {
  const project = activeProject.value;
  if (!project) return null;
  if (!Array.isArray(project.publicScripts)) project.publicScripts = [];
  const item = blankPublicScript((name || '').trim(), scope, script);
  project.publicScripts.push(item);
  return item;
}

/**
 * 提交一次编辑：把草稿写回库里那一份。
 *
 * 编辑时界面上改的是草稿（取消就丢），只有点「保存」才走这里。写回的是库里
 * 那一份本体，所以所有引用它的接口下一次执行一起变 —— 引用语义全靠这一点。
 * 不在这里动请求：引用 id 一直留在请求自己身上。
 */
export function savePublicScriptEdit(id, patch = {}) {
  const item = publicScripts.value.find((s) => s.id === id);
  if (!item) return false;
  if (patch.name !== undefined) item.name = patch.name;
  if (patch.scope !== undefined) item.scope = patch.scope;
  if (patch.script !== undefined) item.script = patch.script;
  return true;
}

export function renamePublicScript(id) {
  const item = publicScripts.value.find((s) => s.id === id);
  if (!item) return;
  askInput('重命名公共脚本', '新名字：', '公共脚本名称', item.name, (name) => {
    const trimmed = (name || '').trim();
    if (trimmed) item.name = trimmed;
  }, '保存');
}

/**
 * 删掉一份公共脚本。
 *
 * 引用它的接口不跟着删，只是回到「不引用」—— 但这件事必须说清楚：删完之后
 * 那些位置就少跑一段脚本，界面上还看不出来。所以确认框里点名还有几处在用。
 */
export function removePublicScript(id) {
  const project = activeProject.value;
  const item = publicScripts.value.find((s) => s.id === id);
  if (!project || !item) return;

  // 项目里的请求、方案步骤里的请求副本，都存着引用 id
  const refs = [];
  (project.requests || []).forEach((r) => {
    if (r.preScriptId === id || r.postScriptId === id) refs.push(r);
  });
  (project.plans || []).forEach((plan) => {
    (plan.steps || []).forEach((step) => {
      const r = step && step.request;
      if (r && (r.preScriptId === id || r.postScriptId === id)) refs.push(r);
    });
  });

  askConfirm(
    '删除公共脚本',
    refs.length
      ? `「${item.name}」还有 ${refs.length} 处在引用，删掉之后这些位置的脚本框会变空、不再执行它。确定删除？`
      : `确定删除公共脚本「${item.name}」吗？`,
    () => {
      project.publicScripts = (project.publicScripts || []).filter((s) => s.id !== id);
      const unlink = (r) => {
        if (!r) return;
        if (r.preScriptId === id) r.preScriptId = '';
        if (r.postScriptId === id) r.postScriptId = '';
      };
      // 开着标签页时编辑的是 draft，不跟着断，点保存又会把悬空 id 写回存档
      refs.forEach(unlink);
      (project.plans || []).forEach((plan) =>
        (plan.steps || []).forEach((step) => unlink(step && step.request))
      );
      state.tabs.forEach((tab) => {
        // 断掉悬空引用不是用户的编辑：草稿两边一起走（见 quietDraftEdit）
        quietDraftEdit(tab, unlink);
        unlink(tab.baseline);
      });
    }
  );
}

// ------------------------------- 项目 / 目录 / 请求 -------------------------------

export function createProject() {
  askInput('新建项目', '给这个项目起个名字：', '项目名称', '', (name) => {
    const project = {
      id: 'prj-' + uid(),
      name: (name || '').trim() || `未命名项目 ${state.projects.length + 1}`,
      description: '还没有描述',
      // 接口树：目录 + 请求（原来那层「集合」已经删掉）
      dirs: [],
      requests: [],
      plans: [],
      /** 公共脚本库：脚本体 + 适用位置。请求只存 id 引用，见上面的「公共脚本」一节 */
      publicScripts: [],
    };
    state.projects.push(project);
    openProject(project.id);
  });
}

export function removeProject(id) {
  const project = state.projects.find((p) => p.id === id);
  if (!project) return;
  askConfirm(
    '删除项目',
    `确定删除项目「${project.name}」吗？它下面的 ${(project.dirs || []).length} 个目录和 ${(project.requests || []).length} 个请求都会一起删掉。`,
    () => {
      const index = state.projects.findIndex((p) => p.id === id);
      if (index < 0) return;

      const planIds = new Set((project.plans || []).map((pl) => pl.id));
      state.projects.splice(index, 1);

      // 环境是项目的：项目没了，它名下那套环境和账号一起删。
      // 留着会变成永远看不见的孤儿 —— 环境页只列当前项目的，文件里却一直背着。
      const deadEnvIds = new Set(
        (state.environments || []).filter((e) => e.projectId === id).map((e) => e.id)
      );
      if (deadEnvIds.size) {
        state.environments = state.environments.filter((e) => e.projectId !== id);
        if (deadEnvIds.has(state.activeEnvId)) {
          state.activeEnvId = '';
          state.activeUserId = '';
        }
        if (state.planEnvOverride && deadEnvIds.has(state.planEnvOverride)) {
          state.planEnvOverride = '';
          state.planUserOverride = '';
        }
      }

      // 方案的历次运行 / 接口历史都另有落盘（data/plan-runs.json、history.json）：
      // 清掉本项目的后端记录，正在跑的方案任务后端也会一并叫停
      fetch(`/api/plan-runs?projectId=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      fetch(`/api/history?projectId=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});

      planIds.forEach((planId) => {
        delete state.planRuns[planId];
        delete state.planRunCache[planId];
      });

      if (state.planRunningId && planIds.has(state.planRunningId)) {
        state.planRunning = false;
        state.planRunningId = '';
        state.planPaused = false;
      }

      if (state.history.some((h) => h && h.projectId === id)) {
        state.history = (state.history || []).filter((h) => !h || h.projectId !== id);
      }
      if (
        state.activeHistoryId &&
        !(state.history || []).some((h) => h && h.id === state.activeHistoryId)
      ) {
        state.activeHistoryId = '';
      }

      if (state.activeProjectId === id) {
        state.activeProjectId = '';
        state.view = 'projects';
        resetTabs();
        resetPlanTabs();
      }
    }
  );
}

// ------------------------------- 项目文件：完整备份 -------------------------------
//
// 「导出 OpenAPI」是给别的工具看的接口文档，装不下方案、测试数据这些 PostMax
// 自己的东西。要整份搬走一个项目（换台机器、留个档），拿它当备份会「看起来成功、
// 其实少了一半」。这里另开一条通道：项目 JSON。
//
// 拼包与落库在 store/projectTransfer.js，文件格式与版本号在 projectFile.js。
// 这一节只剩两个入口（导出 / 导入）和它们对界面的收尾。
//
// 导入有两种落点，由**入口**决定，不由这里猜：
//   项目列表页「导入项目」       → 新建一个项目（importAsNewProject）
//   工作区里「导入项目包 / 文档」→ 并入当前项目（importIntoProject）
// 以前只有一个落点（函数结尾无条件 push 一个新项目），于是「在项目里导入」必然
// 凭空多出一个项目 —— 而用户明明已经站在项目里了。

/**
 * 复制项目：整份深拷一份，id 全部换新，历次运行记录一起跟过去。
 *
 * 会话级的运行结果缓存（planRunCache，带完整响应体、本来就不落盘）不带。
 */
/**
 * 复制项目时顺带把后端运行记录也复制一份：planId / projectId 换成新的，
 * jobId 也换新（避免和原记录撞上，取详情时认错任务）；按导入接口合并进后端。
 */
async function copyPlanRunRecords(fromProjectId, toProjectId, planIdMap) {
  try {
    const res = await fetch(`/api/plan-runs?projectId=${encodeURIComponent(fromProjectId)}`);
    if (!res.ok) return;
    const data = await res.json();
    const runs = {};
    Object.entries(data.runs || {}).forEach(([oldId, list]) => {
      const newId = planIdMap.get(oldId);
      if (!newId || !Array.isArray(list) || !list.length) return;
      runs[newId] = list.map((r) =>
        r && typeof r === 'object'
          ? { ...clone(r), planId: newId, projectId: toProjectId, jobId: `run-copy-${uid()}` }
          : r
      );
    });
    if (!Object.keys(runs).length) return;
    await fetch('/api/plan-runs/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runs }),
    });
  } catch {
    // 复制运行记录失败不影响项目复制本身
  }
}

export function duplicateProject(projectId) {
  const source = state.projects.find((p) => p.id === projectId);
  if (!source) return;

  askInput('复制项目', '新项目的名字：', '项目名称', `${source.name} copy`, (name) => {
    const { project, planIdMap } = cloneProjectWithNewIds(source);
    project.name = (name || '').trim() || `${source.name} copy`;
    state.projects.push(project);

    // 环境跟着项目走：给新项目单独复制一套（换新 id）。不复制的话新项目一进去
    // 就是空的，还得把 token 重敲一遍；共用同一份则会「改 A 把 B 也改了」。
    // 复制和导入的差别在这里：这是同一台机器上开副本，运行时值（跑出来的 token）
    // 也跟着走，所以走 cloneEnvironmentsForProject 而不是 bundle 那套。
    const { environments, envIdMap, userIdMap } = cloneEnvironmentsForProject(
      (state.environments || []).filter((e) => e.projectId === projectId),
      project.id
    );
    environments.forEach((env) => state.environments.push(env));

    // 方案里记的是旧环境 / 旧账号的 id，跟着重指到复制出来的那一套
    (project.plans || []).forEach((pl) => {
      if (pl.envId && envIdMap[pl.envId]) pl.envId = envIdMap[pl.envId];
      if (pl.userId && userIdMap[pl.userId]) pl.userId = userIdMap[pl.userId];
    });

    copyPlanRunRecords(projectId, project.id, planIdMap);
  }, '保存');
}

/**
 * 导出一个项目的完整 JSON：接口树（含目录 / 次序）+ 方案（含步骤 / 测试数据 /
 * 运行设置）+ **环境变量** + 历次运行记录 + 该项目的历史。
 *
 * 环境是 state 顶层的兄弟数组（靠 `env.projectId` 归属），**不在 project 对象里** ——
 * 所以只 `clone(project)` 是带不出环境变量的。这一条真漏过：导出的文件里没有环境，
 * 导回去之后方案的环境引用还悬空，运行起来「变量一个都取不到」。
 */
export async function exportProject(projectId) {
  // 历史与运行记录在后端独立文件里：导出前按项目取一次最新，取不到才退回会话镜像
  const [planRuns, history] = await Promise.all([
    fetchRunsOfProject(projectId),
    fetchHistoryOfProject(projectId),
  ]);
  const payload = buildProjectBundle(projectId, {
    planRuns: planRuns || undefined,
    history: history || undefined,
  });
  if (!payload) return;
  const filename = `${safeFileName(payload.project.name) || 'project'}.posmax.json`;
  downloadText(filename, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
}

async function fetchRunsOfProject(projectId) {
  try {
    const res = await fetch(`/api/plan-runs?projectId=${encodeURIComponent(projectId)}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data.runs && typeof data.runs === 'object' ? data.runs : null;
  } catch {
    return null;
  }
}

async function fetchHistoryOfProject(projectId) {
  try {
    const res = await fetch(`/api/history?projectId=${encodeURIComponent(projectId)}`);
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data.entries) ? data.entries : null;
  } catch {
    return null;
  }
}

/**
 * 导入项目文件。
 *
 * @param {File} file 用户选的文件
 * @param {{into?: 'current'|'new'}} [options] 落点：
 *   `current` = 并入当前项目（工作区里的入口）；其余 = 新建项目（列表页的入口）。
 *   传了 `current` 但当前没有项目时退回新建 —— 总比点了没反应强。
 */
export async function importProjectFile(file, options = {}) {
  try {
    // 「是不是项目文件」「版本比本程序新吗」的判定与提示都在 projectFile.js
    const payload = parseProjectFile(await file.text());
    const intoCurrent = options.into === 'current' && !!state.activeProjectId;
    const result = intoCurrent
      ? await importIntoProject(payload, state.activeProjectId)
      : await importAsNewProject(payload);

    if (!result) {
      askAlert('导入项目失败', '当前项目不在了（可能在另一个窗口被删掉）。回项目列表再导一次。');
      return;
    }

    // 被覆盖的请求，开着的标签页得跟着刷新 —— 否则下一次保存会拿导入前的旧草稿
    // 把导入结果盖回去（openapiImport 那边踩过同一个坑）
    refreshTabsAfterImport(result.touchedRequestIds);

    // 新环境可能正是当前项目的第一套：不校一遍，环境页会停在空态
    ensureActiveEnvValid();
    ensureActiveUserValid();

    // 只说「导入完成」等于什么都没说：新增/更新了多少、哪些引用对不上，
    // 都得让用户看见（见 projectTransfer.js 的 describeImport）
    askAlert('导入完成', describeImport(result));
  } catch (e) {
    askAlert('导入项目失败', (e && e.message) || String(e));
  }
}

/**
 * 导入覆盖了哪些请求，就把对应标签页的草稿换成新数据。
 *
 * 换草稿时必须把「已保存那一版」和修订号一起对齐（savedRev ← draftRev），
 * 否则换 draft 这一下就把标签页标成未保存，用户看到莫名其妙的小圆点。
 */
function refreshTabsAfterImport(requestIds) {
  if (!requestIds || !requestIds.length) return;
  const project = activeProject.value;
  if (!project) return;
  const wanted = new Set(requestIds);
  state.tabs.forEach((tab) => {
    if (!wanted.has(tab.requestId)) return;
    const request = (project.requests || []).find((r) => r.id === tab.requestId);
    if (!request) return;
    tab.draft = clone(request);
    tab.baseline = clone(request);
    tab.isNew = false;
    tab.savedRev = tab.draftRev;
  });
}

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

  askConfirm('删除请求', `确定删除请求「${found.request.name}」吗？`, () => {
    const at = project.requests.findIndex((r) => r.id === requestId);
    if (at < 0) return;
    project.requests.splice(at, 1);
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
    () => {
      // 原地改这两个数组（不换引用）：别处拿的都是同一个
      const keptReqs = project.requests.filter((r) => !allReqIds.has(r.id));
      project.requests.splice(0, project.requests.length, ...keptReqs);
      // 子树里还有幸存请求的目录才留下 —— 勾选要删的目录在上面已经进 doomedDirs 了
      const keptDirs = project.dirs.filter(
        (d) => !doomedDirs.has(d.id) && countRequestsUnder(project, d.id) > 0
      );
      project.dirs.splice(0, project.dirs.length, ...keptDirs);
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
export function duplicateRequest(requestId) {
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
  // 排到原请求紧后面：先给个夹在中间的 sort，再把同级重排一遍
  copy.sort = (source.sort || 0) + 0.5;

  // 副本直接落库（和新建不同）：复制是个明确的「造一个出来」的动作，
  // 复制完侧栏里就该看到它，不该再等一次保存
  project.requests.splice(index + 1, 0, copy);
  renumber(project, copy.dirId);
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
export function renameRequest({ requestId, name }) {
  const trimmed = (name || '').trim();
  if (!trimmed) return;

  const found = locate(requestId);
  if (found) found.request.name = trimmed;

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

/**
 * 把某个请求的目录归属与同级次序同步进它开着的标签页（draft 和基准一起）。
 *
 * draft 是开标签页时拷出来的，揣着旧的 dirId / sort；不同步的话，之后再点保存
 * 就会拿旧 draft 把位置写回去 —— 刚拖好的位置又跳回去。基准一起改才不凭空变脏。
 */
function syncTabPos(request) {
  const tab = state.tabs.find((t) => t.requestId === request.id);
  if (!tab) return;
  const dirId = request.dirId || '';
  const sort = typeof request.sort === 'number' ? request.sort : 0;
  quietDraftEdit(tab, (draft) => {
    draft.dirId = dirId;
    draft.sort = sort;
  });
  tab.baseline.dirId = dirId;
  tab.baseline.sort = sort;
}

/** 新建目录。parentId 为空 = 建在项目根上（顶层目录）；给了就是它的子目录。 */
export function createDir(parentId = '') {
  const project = activeProject.value;
  if (!project) return;
  askInput('新建目录', '给这个目录起个名字：', '目录名称', '', (name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    if (!Array.isArray(project.dirs)) project.dirs = [];
    project.dirs.push({
      id: 'dir-' + uid(),
      name: trimmed,
      parentId: parentId || '',
      sort: nextSort(project, parentId || ''),
    });
  });
}

export function renameDir(dirId) {
  const dir = projectDirs.value.find((d) => d.id === dirId);
  if (!dir) return;

  askInput('重命名目录', '给这个目录起个新名字：', '目录名称', dir.name, (name) => {
    const trimmed = (name || '').trim();
    if (trimmed) dir.name = trimmed;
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
    () => {
      const parent = dir.parentId || '';
      // 子目录、请求都提到父级
      (project.dirs || []).forEach((d) => {
        if (d.parentId === dirId) d.parentId = parent;
      });
      const affected = (project.requests || []).filter((r) => r.dirId === dirId);
      affected.forEach((r) => {
        r.dirId = parent;
      });
      // 原地改数组，不换引用：别处拿的都是同一个
      const kept = (project.dirs || []).filter((d) => d.id !== dirId);
      project.dirs.splice(0, project.dirs.length, ...kept);
      renumber(project, parent);
      affected.forEach(syncTabPos);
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
export function moveNodes({
  nodes,
  targetParentId = '',
  beforeId = '',
  afterId = '',
}) {
  const scope = activeProject.value;
  if (!scope) return;
  if (!Array.isArray(scope.dirs)) scope.dirs = [];
  if (!Array.isArray(scope.requests)) scope.requests = [];

  const parent = targetParentId || '';
  const moved = [];

  (nodes || []).forEach(({ kind, id }) => {
    if (!kind || !id) return;

    if (kind === 'dir') {
      const dir = scope.dirs.find((d) => d.id === id);
      if (!dir) return;
      // 不能把目录拖进它自己或它的子孙里，那会把树接成一个环
      if (parent && (parent === id || subtreeDirIds(scope, id).has(parent))) return;

      // 连整棵子树一起摘下来再挂到新位置（形状不变，只是父级换了）
      const dirIds = subtreeDirIds(scope, id);
      const movingDirs = scope.dirs.filter((d) => dirIds.has(d.id));
      const movingReqs = scope.requests.filter((r) => dirIds.has(r.dirId));
      scope.dirs.splice(0, scope.dirs.length, ...scope.dirs.filter((d) => !dirIds.has(d.id)));
      scope.requests.splice(0, scope.requests.length, ...scope.requests.filter((r) => !dirIds.has(r.dirId)));

      dir.parentId = parent;
      scope.dirs.push(...movingDirs);
      scope.requests.push(...movingReqs);
      moved.push({ kind: 'dir', node: dir });
      return;
    }

    const index = scope.requests.findIndex((r) => r.id === id);
    if (index < 0) return;
    const [request] = scope.requests.splice(index, 1);
    request.dirId = parent;
    scope.requests.push(request);
    moved.push({ kind: 'req', node: request });
  });

  if (!moved.length) return;

  // 把移动的节点整体插到目标位置，再按最终顺序重编号。
  // 落点下标在**含被移动节点的原列表**上算，再换算到去掉它们的基线里 ——
  // 否则「拖到某个兄弟前」时，那个兄弟若正是被拖的节点，会算错位置。
  const entries = siblingEntries(scope, parent);
  const movedIds = new Set(moved.map((m) => m.node.id));
  let at = entries.length;
  if (beforeId) {
    const i = entries.findIndex((e) => e.node.id === beforeId);
    if (i >= 0) at = i;
  } else if (afterId) {
    const i = entries.findIndex((e) => e.node.id === afterId);
    if (i >= 0) at = i + 1;
  }
  const rest = entries.filter((e) => !movedIds.has(e.node.id));
  let restIndex = 0;
  for (let i = 0; i < at && i < entries.length; i++) {
    if (!movedIds.has(entries[i].node.id)) restIndex++;
  }
  // 位置定下来后统一重编号：**同一父级下的所有兄弟**都要同步标签页，
  // 不只是被拖的那几个（受影响的兄弟若开着标签页，同样会被旧 sort 写回）
  const ordered = [...rest.slice(0, restIndex), ...moved, ...rest.slice(restIndex)];
  applyOrder(ordered);
}

// ------------------------------- 自动化方案 -------------------------------
//
// 方案存的是请求的**副本**：在方案里改一步，项目里那个请求不受影响。
// 每步记着 sourceId（来自项目里的哪个请求），「同步」靠它把项目里的最新版拉过来。
//
// 方案挂在 project 下，跟着 projects 一起持久化，不用动 PERSISTED_KEYS。

/** 当前项目的方案列表。老存档里没有 plans 字段，兜一下。 */
export const plans = computed(() => activeProject.value?.plans || []);

export const activePlanTab = computed(
  () => state.planTabs.find((t) => t.id === state.activePlanTabId) || null
);

/** 正在编辑的那份方案。左栏和右侧操作的都是它，点保存才写回 plans。 */
export const planDraft = computed(() => activePlanTab.value?.draft || null);

/**
 * 某个方案标签页有没有未保存的改动。左栏列表和标签页上的点都用它。
 *
 * 和请求标签页同一条路：看修订号（见 tabIsDirty），不再整份 stringify。
 * 这里原来还有一层 200ms 防抖版本号 —— 那是为了压住 stringify 的代价：
 * 方案草稿里挂着整张测试数据表，每个按键都要把它序列化两遍。换成计数之后
 * 不需要防抖了，「未保存」当场就亮。
 *
 * 方案草稿的深监听特意摘掉了 data / dataLimit（见 watchDraft 调用处）：
 * 测试数据是「录进来的资料」，改完自动落盘（syncPlanData），从来不算改动。
 */
export const planTabIsDirty = (tab) => {
  if (!tab) return false;
  if (typeof tab.draftRev === 'number') return tab.draftRev !== tab.savedRev;
  return JSON.stringify(toRaw(tab.draft)) !== JSON.stringify(toRaw(tab.baseline));
};

export const planIsDirty = computed(() => planTabIsDirty(activePlanTab.value));

/**
 * 左栏那份扁平方案列表。
 *
 * 名字取的是**草稿**那份，不是 plans 里已保存的 —— 否则「重命名」和
 * 「从接口树添加接口」之后左栏纹丝不动，人会以为没生效。没开标签页就没有草稿，
 * 用已保存的那份（和它一致）。
 */
export const planTree = computed(() =>
  plans.value.map((plan) => {
    const tab = state.planTabs.find((t) => t.planId === plan.id);
    const draft = tab ? tab.draft : plan;
    return {
      id: plan.id,
      name: draft.name,
      steps: draft.steps || [],
      groupId: draft.groupId || '',
      dirty: planTabIsDirty(tab),
    };
  })
);

/**
 * 左栏的两级树：目录 → 方案。
 *
 * `ungrouped` 单独一栏而不是塞进某个目录：老方案没有 `groupId` 字段，
 * 新方案默认也不进任何目录 —— 自动归到「默认目录」只会让那个目录变成大杂烩。
 *
 * 方案没开标签页时 `planTree` 里也有它（走已保存那份），所以这里不用补。
 */
export const planGroupTree = computed(() => {
  const list = planTree.value;
  const groups = activeProject.value?.planGroups || [];
  const byGroup = new Map(groups.map((g) => [g.id, []]));
  const ungrouped = [];

  list.forEach((plan) => {
    const bucket = plan.groupId && byGroup.has(plan.groupId) ? byGroup.get(plan.groupId) : null;
    // 目录被删掉、方案还指着它的那种，也算未分组 —— 不能让方案凭空消失
    (bucket || ungrouped).push(plan);
  });

  return {
    groups: groups.map((g) => ({
      ...g,
      plans: byGroup.get(g.id),
      collapsed: state.collapsedPlanGroups.includes(g.id),
    })),
    ungrouped,
  };
});

/** 把方案归到某个目录下（空串 = 移出目录） */
export function setPlanGroup(planId, groupId) {
  const plan = plans.value.find((p) => p.id === planId);
  if (!plan) return;
  plan.groupId = groupId || '';

  // 开着标签页的话草稿要跟上，否则之后再点保存会把旧值写回去；
  // **基准也要跟上** —— 归到哪个目录是「整理」，不是方案内容的改动，
  // 只改 draft 会让标签页凭空变脏
  const tab = state.planTabs.find((t) => t.planId === planId);
  if (tab) {
    quietDraftEdit(tab, (draft) => {
      draft.groupId = plan.groupId;
    });
    tab.baseline.groupId = plan.groupId;
  }
}

export function createPlanGroup() {
  askInput('新建目录', '给这个目录起个名字：', '目录名称', '', (name) => {
    const project = activeProject.value;
    if (!project) return;
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    if (!project.planGroups) project.planGroups = [];
    project.planGroups.push({ id: 'pg-' + uid(), name: trimmed });
  });
}

export function renamePlanGroup(groupId) {
  const project = activeProject.value;
  const group = (project?.planGroups || []).find((g) => g.id === groupId);
  if (!group) return;

  askInput('重命名目录', '给这个目录起个新名字：', '目录名称', group.name, (name) => {
    const trimmed = (name || '').trim();
    if (trimmed) group.name = trimmed;
  }, '保存');
}

/**
 * 删掉一个目录。
 *
 * **里面的方案一个都不删**，只是回到「未分组」—— 目录是整理用的，
 * 删目录顺带删掉十几个方案，是最不该有的意外。删除确认里也照实说。
 */
export function removePlanGroup(groupId) {
  const project = activeProject.value;
  const group = (project?.planGroups || []).find((g) => g.id === groupId);
  if (!group) return;

  const n = plans.value.filter((p) => p.groupId === groupId).length;
  askConfirm(
    '删除目录',
    n
      ? `确定删除目录「${group.name}」吗？里面的 ${n} 个方案不会删，会回到「未分组」。`
      : `确定删除目录「${group.name}」吗？`,
    () => {
      project.planGroups = (project.planGroups || []).filter((g) => g.id !== groupId);
      plans.value.forEach((p) => {
        if (p.groupId !== groupId) return;
        p.groupId = '';
        const tab = state.planTabs.find((t) => t.planId === p.id);
        if (tab) {
          quietDraftEdit(tab, (draft) => {
            draft.groupId = '';
          });
          tab.baseline.groupId = '';
        }
      });
      state.collapsedPlanGroups = state.collapsedPlanGroups.filter((id) => id !== groupId);
    }
  );
}

export function togglePlanGroup(groupId) {
  const list = state.collapsedPlanGroups;
  const index = list.indexOf(groupId);
  if (index >= 0) list.splice(index, 1);
  else list.push(groupId);
}

/** 收起 / 展开步骤段。 */
export function togglePlanSection(kind) {
  const list = state.collapsedPlanSections;
  const index = list.indexOf(kind);
  if (index >= 0) list.splice(index, 1);
  else list.push(kind);
}

export const activeStep = computed(() => findStep(state.activeStepId)?.step || null);

/**
 * 测试数据的列名。
 *
 * 编辑接口时它们也要出现在 {{ }} 的候选里，否则只能靠记列名。
 */
export const planDataColumns = computed(() => planDraft.value?.data?.columns || []);

/**
 * 找一步的源头请求。
 *
 * 先按 id 认（sourceId，或步骤里那份请求自己带的 id）；认不出 —— 接口被
 * OpenAPI 重新导入覆盖过、请求 id 全换了 —— 再按「名字 + 方法」认：
 * 同名同方法且只有一个，就认它是源头。认不出唯一一个才算真的没了。
 */
function findStepSource(step) {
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

function blankStep(request, sourceId) {
  return { id: 'step-' + uid(), sourceId, enabled: true, request: clone(request) };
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

/** 关掉全部方案标签页，回到「什么都没打开」。 */
function resetPlanTabs() {
  state.planTabs = [];
  state.activePlanTabId = '';
  state.activeStepId = '';
  state.stepView = 'steps';
  state.planRun = null;
  // 切项目时把会话里那几份完整结果丢掉：它们的方案已经不在眼前了
  state.planRunCache = {};
}

export function activatePlanTab(id) {
  if (state.activePlanTabId === id) return;
  state.activePlanTabId = id;
  state.stepView = 'steps';
  // 不自动展开任何一步：主区那一列步骤本身就是这一页要看的东西，
  // 一进来就摊开一个编辑器，反而把整条流程挤下去了
  state.activeStepId = '';

  // 把最近一次的结果端出来。会话里跑过的优先（那份带响应体），
  // 其次是落盘那份里最新的（数组第一个）—— 报告读的一直是 state.planRun，
  // 历次运行切换是另外去改它，两边不用分叉
  const tab = state.planTabs.find((t) => t.id === id);
  state.planRun = planRunFor(tab?.planId);
}

/** 打开一个方案。已经开着就切过去，不重复开。 */
export function openPlanTab(planId) {
  const opened = state.planTabs.find((t) => t.planId === planId);
  if (opened) {
    activatePlanTab(opened.id);
    // 页面刷新后回到方案：后端可能还在跑，接上进度
    syncActivePlanRun(planId);
    return;
  }
  const plan = plans.value.find((p) => p.id === planId);
  if (!plan) return;

  const draft = clone(plan);
  /*
   * 老方案可能把步骤放在前置 / 后置段（功能已废弃）。合并进主流程，让 UI 和模型统一：
   * 不依赖测试数据的步运行时自动只跑一次（等价于原来的前置），依赖数据的按行重复。
   *
   * 判的是「字段在不在」而不是「非不非空」：早先的版本给每个新方案都建了这两个空数组，
   * 只看非空的话，它们会一直留在存档里。
   */
  if ('setupSteps' in draft || 'teardownSteps' in draft) {
    draft.steps = [
      ...(draft.setupSteps || []),
      ...(draft.steps || []),
      ...(draft.teardownSteps || []),
    ];
    delete draft.setupSteps;
    delete draft.teardownSteps;
  }
  const tab = {
    id: 'ptab-' + uid(),
    planId,
    draft,
    baseline: clone(draft),
    /** 同请求标签页：脏判定只看这两个数，见 planTabIsDirty */
    draftRev: 0,
    savedRev: 0,
  };
  state.planTabs.push(tab);
  // 深监听把 data / dataLimit 摘出去：那是「录进来的资料」，走的是自动落盘，
  // 不算改动 —— 几千行的表也不该在打字时被遍历一遍。
  // 注意是「不读」而不是「读完再删」：读一眼这个属性，它就进了依赖，
  // 之后改数据照样会把修订号顶上去（白摘）。
  watchDraft(state.planTabs[state.planTabs.length - 1], (draftNow) => {
    if (!draftNow) return draftNow;
    const rest = {};
    Object.keys(draftNow).forEach((key) => {
      if (key === 'data' || key === 'dataLimit') return;
      rest[key] = draftNow[key];
    });
    return rest;
  });
  // 切方案时把上一摊的运行环境临时选择清掉，回到这个方案自己的默认
  state.planEnvOverride = '';
  state.planUserOverride = '';
  activatePlanTab(tab.id);
  syncActivePlanRun(planId);
}

/**
 * 关方案标签页。有未保存的改动先问一句 —— 三个出口缺一不可，
 * 和请求标签页一个道理：少了「不保存」就没法丢弃，少了「取消」就没法反悔。
 */
export function closePlanTab(id = state.activePlanTabId) {
  const tab = state.planTabs.find((t) => t.id === id);
  if (!tab) return;

  // 判的是**要关的这个标签页**脏不脏，不是当前激活那个 —— 关后台的脏标签页
  // 也该弹提示，否则改完切走再关，改动就无声地没了
  if (!planTabIsDirty(tab)) {
    dropPlanTab(id);
    return;
  }

  setConfirm({
    title: '有未保存的改动',
    message: `「${tab.draft.name}」还有改动没保存，关掉这个标签页就会丢掉。`,
    confirmText: '保存并关闭',
    thirdText: '不保存',
    // 同 closeTab：取消靠点外面 / Esc
    hideCancel: true,
    action: () => {
      savePlanTab(id);
      dropPlanTab(id);
    },
    thirdAction: () => dropPlanTab(id),
  });
}

/** 保存草稿 —— **唯一**会改到 project.plans 的入口。 */
export function savePlanTab(id = state.activePlanTabId) {
  const project = activeProject.value;
  const tab = state.planTabs.find((t) => t.id === id);
  if (!project || !tab) return;
  if (!project.plans) project.plans = [];

  const data = clone(tab.draft);
  const index = project.plans.findIndex((p) => p.id === data.id);
  if (index >= 0) project.plans[index] = data;
  else project.plans.push(data);

  tab.baseline = clone(data);
  // 落盘了：草稿这一刻的版本就是「已存到」的那一版
  tab.savedRev = tab.draftRev;
}

/**
 * 新建一个方案。
 *
 * @param {string} groupId 归到哪个目录下，空串 = 未分组。
 *   目录头那个 ＋ 传目录 id，底部那颗「新建方案」不传。
 */
export function createPlan(groupId = '') {
  const project0 = activeProject.value;
  if (!project0) return;
  if (!project0.planGroups) project0.planGroups = [];
  const group = project0.planGroups.find((g) => g.id === groupId);
  const where = group ? `（放进「${group.name}」）` : '';

  askInput('新建方案', `给这个方案起个名字${where}：`, '方案名称', '', (name) => {
    const project = activeProject.value;
    if (!project) return;
    if (!project.plans) project.plans = [];
    const plan = {
      id: 'plan-' + uid(),
      name: (name || '').trim() || `新方案 ${project.plans.length + 1}`,
      groupId: group && (project.planGroups || []).some((g) => g.id === groupId) ? groupId : '',
      envId: state.activeEnvId,
      userId: state.activeUserId,
      // 某一步挂了怎么办。默认**继续跑完** —— 一轮就能把问题看全：挂在第三步，
      // 后面几步照样跑到，不至于只剩一堵「因为缺变量而失败」的红墙
      onError: 'continue',
      // 运行节奏。默认逐个跑、不限速，也就是原来的行为
      concurrency: 1,
      intervalMs: 0,
      /** 失败重试次数。默认 2，见 planRetry */
      retry: 2,
      /** 方案自己的请求超时（ms）。0 = 用全局设置 */
      timeoutMs: 0,
      /**
       * 步骤：一条有序的流程。依赖测试数据的按数据行重复，不依赖的整轮只跑一次
       * （判定见 runPlan）
       */
      steps: [],
      /** 方案自己的变量。环境 / 账号只读，要自己的东西放这儿 */
      vars: [],
      data: null,
      /** 只跑测试数据的前多少行。0 = 全部 */
      dataLimit: 0,
      /**
       * 数据行作用范围：'step'（默认）= 每个步骤各自按行跑完再下一步；
       * 'round' = 取一行把所有步骤依次跑完，再换下一行。老方案没这个字段按 'step'。
       */
      dataScope: 'step',
    };
    project.plans.push(plan);
    openPlanTab(plan.id);
  });
}

/**
 * 改方案名。按 id 认方案，不认「当前打开的那个」——
 * 左栏每一行都能改名，改的可能是个没打开的方案。
 *
 * 名字是给左栏列表读的，而它读的是 plans（已保存那份），所以这里**直接落到三处**，
 * 不靠保存按钮 —— 否则改完名字列表里还是旧的。
 * 也不能直接 savePlanTab()：那会把草稿里其他没保存的改动一起提交了。
 */
export function renamePlan(planId) {
  const saved = plans.value.find((p) => p.id === planId);
  if (!saved) return;

  askInput('重命名方案', '给这个方案起个新名字：', '方案名称', saved.name, (name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    saved.name = trimmed;

    // 开着标签页的话，草稿和它的基准都要跟上 ——
    // 不同步的话，之后再点保存会把旧名字写回去
    const tab = state.planTabs.find((t) => t.planId === planId);
    if (tab) {
      quietDraftEdit(tab, (draft) => {
        draft.name = trimmed;
      });
      tab.baseline.name = trimmed;
    }
  }, '保存');
}

/**
 * 复制一个方案。
 *
 * 步骤要换新 id：不然两个方案的步骤 id 撞上，运行报告里按 stepId 找结果会串。
 * 上次的运行结果不带过来 —— 那是原方案跑出来的，复制品还没跑过。
 */
export function duplicatePlan(planId) {
  const project = activeProject.value;
  const plan = plans.value.find((p) => p.id === planId);
  if (!project || !plan) return;

  const copy = clone(plan);
  copy.id = 'plan-' + uid();
  copy.name = `${plan.name} 副本`;
  copy.steps = (copy.steps || []).map((s) => ({ ...s, id: 'step-' + uid() }));

  const index = project.plans.findIndex((p) => p.id === planId);
  project.plans.splice(index + 1, 0, copy);
  openPlanTab(copy.id);
}

export function removePlan(planId) {
  const plan = plans.value.find((p) => p.id === planId);
  if (!plan) return;

  askConfirm('删除方案', `确定删除方案「${plan.name}」吗？`, () => {
    const list = activeProject.value?.plans || [];
    const index = list.findIndex((p) => p.id === planId);
    if (index >= 0) list.splice(index, 1);

    // 它的运行结果也一并丢掉，别在后端留一堆孤儿（正在跑的话后端会叫停）
    delete state.planRuns[planId];
    delete state.planRunCache[planId];
    fetch(`/api/plan-runs?planId=${encodeURIComponent(planId)}`, { method: 'DELETE' }).catch(() => {});
    if (state.planRunningId === planId) {
      state.planRunning = false;
      state.planRunningId = '';
      state.planPaused = false;
    }

    // 标签页也收掉。走 dropPlanTab，不再问一次「有未保存的改动」——
    // 上一步的删除确认问的就是这个
    const tab = state.planTabs.find((t) => t.planId === planId);
    if (tab) dropPlanTab(tab.id);
  });
}

/**
 * 从接口树里挑接口加进方案：每个挑中的复制一份当步骤，追加在末尾。
 *
 * @param {string[]} requestIds
 */
export function addStepsToPlan(requestIds) {
  const draft = planDraft.value;
  if (!draft) return;
  if (!draft.steps) draft.steps = [];

  const before = draft.steps.length;
  (requestIds || []).forEach((requestId) => {
    const source = allRequests.value.find((r) => r.id === requestId);
    if (source) draft.steps.push(blankStep(source, requestId));
  });

  // 跳到刚加进来的第一步并把它摊开 —— 加完总得配点什么，省一次点击。
  // 视图要回到「步骤」：这一步是在那个列表里摊开的，停在数据 / 报告页会看不到
  if (draft.steps.length > before) {
    state.activeStepId = draft.steps[before].id;
    state.stepView = 'steps';
  }

  // 加完就关掉挑接口那个弹层：它是「挑一次、加一批」的动作，事办完了还杵在那儿，
  // 得再点一次「取消」才能看到刚加的步骤 —— 而这一步多半正是接着要做的事
  closeStepPicker();
}

/**
 * 换一份测试数据。数据是方案级的，见 runPlan 里对「按行重复」的说明。
 *
 * 顺手把「只跑前 N 行」清掉：那个数字是针对上一份数据的，换了数据还留着
 * 只会让人少跑了几百行却不知道为什么。
 */
export function setPlanData(data) {
  const draft = planDraft.value;
  if (!draft) return;
  draft.data = data;
  draft.dataLimit = 0;
}

export function clearPlanData() {
  const draft = planDraft.value;
  if (!draft) return;

  // 清空是不可逆的（导进来的 CSV、手敲的一整张表都会没），必须先问一句
  const rows = (draft.data && draft.data.rows && draft.data.rows.length) || 0;
  askConfirm(
    '清空测试数据',
    rows
      ? `确定清空这张表吗？${rows} 行数据会一起删掉，且不可恢复。`
      : '确定清空这张表吗？',
    () => {
      draft.data = null;
      draft.dataLimit = 0;
    },
    // 不写「确认删除」：它不是删一条，是清空整张表。破坏性动作的确认按钮
    // 一律用中性的「确定」——把动词写在标题和正文里（「清空测试数据」），
    // 按钮上不需要再重复一遍
    '确定'
  );
}

/** 手动新建一张空表：两列一行，够开个头；列名和单元格都是能改的 */
export function createPlanData() {
  setPlanData({ name: '手动填写', columns: ['列1', '列2'], rows: [['', '']] });
}

/** 这次只跑前多少行。0 = 全部 */
export function planDataLimit(plan) {
  const n = Math.floor(Number(plan?.dataLimit));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 数据行作用范围。老方案没这个字段 → 'step'，行为完全不变 */
export function planDataScope(plan) {
  return plan?.dataScope === 'round' ? 'round' : 'step';
}

/**
 * 这次运行真正要跑的数据行。
 *
 * 「只跑前 N 行」是给调试用的：200 行要跑三分钟，改了一处先跑 10 行看看。
 * 超出行数时按全部算 —— 填了 999 还当成 999 行，进度条会显示成跑不完。
 */
/** 方案运行引擎要用「这一轮实际跑哪些行」，见 planRunner.runPlan */
export function planDataRows(plan) {
  const rows = plan?.data?.rows || [];
  const limit = planDataLimit(plan);
  return limit ? rows.slice(0, limit) : rows;
}

export function setPlanDataLimit(value) {
  const draft = planDraft.value;
  if (!draft) return;
  const n = Math.floor(Number(value));
  draft.dataLimit = Number.isFinite(n) && n > 0 ? n : 0;
}

/** 导入一份 CSV 当测试数据。解析交给 csv.js，这里只管读文件和报错。 */
export async function importPlanData(file) {
  if (!file || !planDraft.value) return;
  try {
    const { columns, rows, duplicates } = parseCsv(await file.text());
    if (!columns.length) {
      askAlert('这个文件读不出内容', '没有解析到任何列。确认一下是逗号 / 分号分隔的 CSV。');
      return;
    }
    setPlanData({ name: file.name, columns, rows });
    if (duplicates.length) {
      askAlert(
        '有重复的列名',
        `${[...new Set(duplicates)].join('、')} 出现了不止一次，已自动加序号区分（如 ${duplicates[0]}_2）。\n` +
          '接口里取值要用改过之后的名字。'
      );
    }
  } catch (e) {
    askAlert('导入失败', e?.message || String(e));
  }
}

/** 右侧切到 步骤 / 测试数据 / 报告。 */
export function setStepView(view) {
  state.stepView = view;
}

/** 方案里的步骤。就一份列表 —— 前置 / 后置两段已经并进主流程了 */
function planSteps(plan) {
  return plan?.steps || [];
}

/**
 * 按 id 找一步。
 *
 * 勾选 / 删除 / 同步都是「按 id 认步」，调用方不用说明它在哪儿 ——
 * 过去要传「在哪一段」，漏传一次就改错地方。
 */
function findStep(stepId) {
  const draft = planDraft.value;
  const index = planSteps(draft).findIndex((s) => s.id === stepId);
  return index < 0 ? null : { index, step: draft.steps[index] };
}

export function removeStep(stepId) {
  const draft = planDraft.value;
  if (!draft) return;
  const found = findStep(stepId);
  if (!found) return;

  draft.steps.splice(found.index, 1);

  // 删掉的正是当前这一步，就顺势落到原位置那一步上，和关标签页一个道理。
  // 右侧要是空着，人会以为整个方案都空了
  if (state.activeStepId === stepId) {
    const next = draft.steps[found.index] || draft.steps[found.index - 1] || null;
    state.activeStepId = next ? next.id : '';
  }
}

export function toggleStep(stepId) {
  const found = findStep(stepId);
  if (found) found.step.enabled = !found.step.enabled;
}



/**
 * 一次删掉多步。
 *
 * 单步删除是不问的 —— 删错了再挑一次就行。批量不一样：二十步删掉要重新挑
 * 二十次，所以先问一句，而且把数字写进问题里。
 */
export function removeSteps(stepIds) {
  const draft = planDraft.value;
  if (!draft) return;

  const ids = new Set(stepIds);
  const doomed = planSteps(draft).filter((s) => ids.has(s.id));
  if (!doomed.length) return;

  askConfirm(
    '删除步骤',
    `确定删掉这 ${doomed.length} 步吗？项目里的接口不动。`,
    () => {
      draft.steps = draft.steps.filter((s) => !ids.has(s.id));

      // 摊开着的那一步被删掉了，就落到还剩的第一步上。
      // 右侧要是空着，人会以为整个方案都空了
      if (ids.has(state.activeStepId)) {
        state.activeStepId = draft.steps[0]?.id || '';
      }
    }
  );
}

/** 拖拽排序。数组内的移动，直接用 splice 换位置。 */
export function moveStep(from, to) {
  const steps = planDraft.value?.steps;
  if (!steps || from === to) return;
  if (from < 0 || from >= steps.length || to < 0 || to >= steps.length) return;
  const [moved] = steps.splice(from, 1);
  steps.splice(to, 0, moved);
}

/** 单步同步：拿项目里那个请求的最新版覆盖这一步。 */
export function syncStep(stepId) {
  const found = findStep(stepId);
  const source = findStepSource(found?.step);
  if (found && source) {
    found.step.request = clone(source);
    // 顺手把失效的 sourceId 修过来：下次按 id 就能直接认到
    found.step.sourceId = source.id;
  }
}

/** 整体同步：所有还能找到源头的步骤都拉一遍。 */
export function syncAllSteps() {
  const draft = planDraft.value;
  if (!draft) return;
  planSteps(draft).forEach((step) => {
    const source = findStepSource(step);
    if (source) {
      step.request = clone(source);
      // 顺手把失效的 sourceId 修过来：下次按 id 就能直接认到
      step.sourceId = source.id;
    }
  });
}

/**
 * 换方案的运行环境：账号跟着切到那个环境的第一个，和外面 selectEnv 一个道理。
 *
 * 注意：只写**会话级**覆盖（state.planEnvOverride），不碰 draft。环境和账号是
 * 「这次跑用哪个」的临时选择，不该被存进方案、也不该让标签页变「未保存」——
 * 刷新页面就回到方案自己的默认配置。真正要落盘的环境在 plan.envId 里。
 */
export function setPlanEnv(envId) {
  state.planEnvOverride = envId;
  // 只在本项目里找：方案不该切到别的项目的环境上去（账号权限、baseUrl 都不是一套）
  const env = projectEnvironments.value.find((e) => e.id === envId);
  state.planUserOverride = env?.users?.[0]?.id || '';
}

export function setPlanUser(userId) {
  state.planUserOverride = userId;
}

/**
 * 某一步挂了怎么办：stop 停下（默认）/ continue 继续跑完。
 *
 * 默认「继续跑完」：一轮就能把问题看全 —— 十二步挂在第三步，不至于后面九步
 * 压根跑不到。老方案没这个字段也走这条。
 */
export function setPlanOnError(mode) {
  // 是方案自己的设置：写进草稿，点「保存」才落盘
  if (planDraft.value) planDraft.value.onError = mode === 'continue' ? 'continue' : 'stop';
}

/**
 * 并发上限，20。
 *
 * 并发由后端执行引擎实际调度（backend/engine/plan_runner.py 的 MAX_CONCURRENCY），
 * 前端不再受浏览器同源 6 连接的限制：任务在后端跑，刷新页面也继续。
 */
export const MAX_CONCURRENCY = 20;

/** 方案的并发数，夹在 1..MAX_CONCURRENCY。老方案没这个字段 → 1（= 原来的串行） */
export function planConcurrency(plan) {
  const n = Math.floor(Number(plan?.concurrency));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_CONCURRENCY, n);
}

/** 两次发起之间至少等多少毫秒。老方案没这个字段 → 0，不限速 */
export function planInterval(plan) {
  const ms = Math.floor(Number(plan?.intervalMs));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** 重试次数上限。填 999 也不会真有人等，夹住免得一个输入框把整轮拖死 */
export const MAX_RETRY = 5;

/**
 * 某一步发失败后重试几次。
 *
 * **默认 2，和并发 / 间隔不一样 —— 这里默认值不是「关」。**
 * 一次网络抖动毁掉一整轮，代价太大，所以默认开着。想关就填 0。
 *
 * 填的是**重试次数**，不是总次数：填 2 = 首发 1 次 + 重试 2 次 = 一共发 3 次。
 * 触发条件是「这一步没成」—— 连不上、超时、状态码 ≥ 400、断言不过，都算，
 * 见 sendStep。被手动叫停不算失败，不重试。
 */
export function planRetry(plan) {
  const n = Math.floor(Number(plan?.retry));
  if (!Number.isFinite(n) || n < 0) return 2;
  return Math.min(MAX_RETRY, n);
}

/** 方案自己的请求超时（毫秒）。0 = 用全局设置里那个 30 秒 */
export function planTimeoutMs(plan) {
  const ms = Math.floor(Number(plan?.timeoutMs));
  return Number.isFinite(ms) && ms > 0 ? Math.min(600000, ms) : 0;
}

/** 两次重试之间先歇一下，别把一个本来就不舒服的服务端打得更死 */
export const RETRY_GAP_MS = 400;

/**
 * 方案自己的变量表，摊平成 { 名: 值 }。
 *
 * 这是方案唯一**可写**的一份数据。环境 / 账号对方案来说是只读的 —— 跑一次
 * 测试就悄悄改掉手配的环境变量，是最不该有的副作用；方案要自己的东西，
 * 就放这儿，和别处隔离。
 */
export function planVarMap(plan) {
  const out = {};
  (plan?.vars || []).forEach((v) => {
    if (v.enabled === false) return;
    const key = String(v.key || '').trim();
    if (key) out[key] = v.value ?? '';
  });
  return out;
}

/**
 * 换掉整个方案变量表。
 *
 * 整表收而不是逐行增删：键值表格本来就是整表提交的（改一个字也发一份新数组），
 * 两边形状一致，不用维护两套更新方式。
 */
export function setPlanVars(rows) {
  if (planDraft.value) planDraft.value.vars = (rows || []).map((r) => ({ ...r }));
}

/**
 * 改运行设置：并发 / 间隔 / 重试 / 超时 / 数据行作用范围。
 *
 * 写进**方案草稿**，和步骤、测试数据一样，点「保存」才落盘。
 *
 * 这里以前是会话级临时覆盖（改完刷新就没了），结果是：方案的数据结构里有这几个
 * 字段、界面上也有输入框，但**没有任何路径能把它写进去** —— 用户每次跑都得重设
 * 一遍。节奏参数本来就是方案的一部分，跟「这次跑用哪个环境」不是一回事。
 *
 * 传哪些就改哪些。几个值都在这里夹到合法范围 —— 界面上的输入框可以随便敲，
 * 但落进方案的一定是能跑的。
 */
export function setPlanRunOptions({ concurrency, intervalMs, retry, timeoutMs, dataScope } = {}) {
  const draft = planDraft.value;
  if (!draft) return;
  if (dataScope !== undefined) draft.dataScope = dataScope === 'round' ? 'round' : 'step';
  /**
   * 空串 / 非法值 = 「清掉这一项」，回落到默认（各 plan* 函数里的兜底）；
   * 给个数字才写进方案，并在这里夹到合法范围。
   */
  const setNum = (key, raw, clamp) => {
    if (raw === undefined) return;
    if (raw === '' || raw === null) {
      delete draft[key];
      return;
    }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n)) {
      delete draft[key];
      return;
    }
    draft[key] = clamp(n);
  };
  setNum('concurrency', concurrency, (n) => Math.min(MAX_CONCURRENCY, Math.max(1, n)));
  setNum('intervalMs', intervalMs, (n) => (n > 0 ? n : 0));
  setNum('retry', retry, (n) => Math.min(MAX_RETRY, Math.max(0, n)));
  // 上限 10 分钟：再长就不像「超时」了，更像挂在那儿不动
  setNum('timeoutMs', timeoutMs, (n) => (n > 0 ? Math.min(600000, n) : 0));
}



// ------------------------------- 方案运行 -------------------------------
// 引擎在 store/planRunner.js。这里只 re-export，界面与测试的导入路径不变。
export {
  BIG_RUN_ROWS,
  activePlanRun,
  activePlanRunning,
  allPlanRuns,
  closePlanRunPage,
  historyRun,
  openHistoryRun,
  openPlanRunPage,
  pausePlan,
  planRunFor,
  planRunHistory,
  planRunIndex,
  refreshPlanRuns,
  rerunFailedPlan,
  resumePlan,
  runPlan,
  sessionPlanRun,
  setHistoryTab,
  showPlanRun,
  stopPlan,
  syncActivePlanRun,
} from './store/planRunner.js';

/**
 * 点某一步 —— 设置「现在摊开的是哪一步」。
 *
 * 折叠由 PlanView 负责：它算好要摊开哪一行，再把结果发过来（同一行再点一次
 * 就发空）。这里只负责记下来，自己不去翻面 —— 否则「点一下」到底是开还是关，
 * 取决于调用方已经点过几次，两处状态各算各的，迟早对不上。
 */
export function selectStep(stepId) {
  state.activeStepId = stepId;
}

/** 打开「从接口树添加接口」。挑完统一加进方案的主流程步骤。 */
export function openStepPicker() {
  if (!planDraft.value) return;
  state.stepPickerOpen = true;
}

export function closeStepPicker() {
  state.stepPickerOpen = false;
}

/**
 * 手动加一个空白步骤。
 *
 * 「从接口树添加接口」是照着接口树里已有的复制一份；但常常这一步是刚想出来的、
 * 接口树里还没有，得能空着手起个头。加完直接把它摊开，接着就能写。
 *
 * 和「从接口树添加」同一个入口，手动加的空白步骤也进主流程。
 */
export function addBlankStep() {
  const draft = planDraft.value;
  if (!draft) return;

  closeStepPicker();

  // 先要个名字：步骤名是从接口带过来的，手动加的没有源头，不给个命名的地方，
  // 这一行就会一直挂着个「新建请求」，列表里认不出谁是谁
  askInput('手动写入接口', '给这个接口起个名字（加到方案步骤）：', '接口名称', '', (name) => {
    if (!draft.steps) draft.steps = [];
    const step = blankStep(blankRequest(), '');
    step.request.name = (name || '').trim() || '新接口';

    draft.steps.push(step);
    state.activeStepId = step.id;
    state.stepView = 'steps';
  }, '添加');
}


// ------------------------------- 环境 -------------------------------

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

export function selectEnv(id) {
  // 只认当前项目的环境：跨项目 / 传错 id 时直接忽略，不把选中项弄成悬空值
  const env = projectEnvironments.value.find((e) => e.id === id);
  if (!env) return;
  state.activeEnvId = id;
  // 换环境时选该环境上次用过的账号（没有就第一个）：数据是按 (环境, 用户)
  // 分开存的，切回来还落在原处，才不会看着像数据丢了
  state.activeUserId = pickUserForEnv(env);
  // 记住这个项目上次选的是哪个：切到别的项目再回来，不该被换成第一个
  if (state.activeProjectId) lastEnvByProject.set(state.activeProjectId, id);
}

export function selectUser(id) {
  // 用户必须属于当前环境。别处（脚本、导入、老存档）传来的 id 一律不认：
  // 「先选环境，再选用户」的次序不能被人绕过
  const env = activeEnv.value;
  if (!env || !(env.users || []).some((u) => u.id === id)) return;
  state.activeUserId = id;
  lastUserByEnv.set(env.id, id);
}

export function createEnv() {
  const pid = state.activeProjectId;
  // 环境挂在项目下：没进项目就没有落点（新建按钮本来也只在项目里出现）
  if (!pid) return;
  askInput('新建环境', '给这个环境起个名字：', '环境名称', '', (name) => {
    const env = {
      id: 'env-' + uid(),
      projectId: pid,
      name: (name || '').trim() || `新环境 ${projectEnvironments.value.length + 1}`,
      // 预置一行空的 baseUrl：它是每个环境都必然要配的，先摆在这儿省得每次手动加
      groups: [
        {
          id: 'g-base',
          name: '基础配置',
          vars: [{ enabled: true, key: 'baseUrl', value: '' }],
        },
      ],
      // 不默认预置用户：默认建出来的「默认账号」没法直接用，还得改，
      // 不如让用户自己点「＋ 新建用户」手动添加
      users: [],
    };
    state.environments.push(env);
    state.activeEnvId = env.id;
    state.activeUserId = '';
  });
}

export function createUser() {
  const env = activeEnv.value;
  if (!env) return;
  askInput('新建用户', '给这个用户起个名字：', '用户名称', '', (name) => {
    const user = {
      id: 'u-' + uid(),
      name: (name || '').trim() || `新用户 ${env.users.length + 1}`,
      vars: [],
    };
    env.users.push(user);
    state.activeUserId = user.id;
  });
}

/**
 * 下面三个「改名」是给界面用的写入口。
 *
 * 以前环境页是**直接改传进去的对象**（`env.name = …`）—— 那是 store 里的数据，
 * 等于绕开这一层在背后改。改名的规则（空名字不生效）就这么散在组件里了，
 * 别处想改名也没处可调。
 */

/** 改环境名。按 id 找，不必是当前选中的那个 */
export function renameEnv(id, name) {
  const env = state.environments.find((e) => e.id === id);
  const trimmed = (name || '').trim();
  if (env && trimmed) env.name = trimmed;
}

/** 改当前环境里某个用户的名字 */
export function renameUser(userId, name) {
  const user = activeEnv.value?.users?.find((u) => u.id === userId);
  const trimmed = (name || '').trim();
  if (user && trimmed) user.name = trimmed;
}

/** 改当前环境里某个分组名（分组挂在环境下面，所以先认环境） */
export function renameGroup(groupId, name) {
  const group = (activeEnv.value?.groups || []).find((g) => g.id === groupId);
  const trimmed = (name || '').trim();
  if (group && trimmed) group.name = trimmed;
}

export function removeUser(id) {
  const env = activeEnv.value;
  if (!env) return;
  const user = env.users.find((u) => u.id === id);
  if (!user) return;

  askConfirm('删除用户', `确定删除用户「${user.name}」及其认证信息吗？`, () => {
    const index = env.users.findIndex((u) => u.id === id);
    if (index < 0) return;
    env.users.splice(index, 1);
    // 这个用户自己的运行时数据跟着用户一起删掉，别留一份谁也访问不到的孤儿数据
    if (lastUserByEnv.get(env.id) === id) lastUserByEnv.delete(env.id);
    // 运行设置里临时选的账号正是它的话，一并清掉 —— 不然下次跑方案会拿
    // 失效的 id 去设 activeUserId，账号信息取不到
    if (state.planUserOverride === id) state.planUserOverride = '';
    if (state.activeUserId === id) state.activeUserId = env.users[0]?.id || '';
  });
}

export function removeEnv(id) {
  const env = state.environments.find((e) => e.id === id);
  if (!env) return;

  askConfirm('删除环境', `确定删除环境「${env.name}」及其全部变量和用户吗？`, () => {
    const index = state.environments.findIndex((e) => e.id === id);
    if (index < 0) return;
    const removedUserIds = new Set((env.users || []).map((u) => u.id));
    state.environments.splice(index, 1);
    lastUserByEnv.delete(id);

    // 运行设置里临时选的环境 / 账号属于这个环境的话一并清掉 —— 否则下次跑方案
    // 会拿失效 id 去设 activeEnvId，环境变量整轮取不到，报的还是「变量没配」
    if (state.planEnvOverride === id) {
      state.planEnvOverride = '';
      state.planUserOverride = '';
    } else if (state.planUserOverride && removedUserIds.has(state.planUserOverride)) {
      state.planUserOverride = '';
    }

    if (state.activeEnvId === id) {
      const first = projectEnvironments.value[0];
      state.activeEnvId = first?.id || '';
      state.activeUserId = first?.users?.[0]?.id || '';
    }
  });
}

/** 删除环境里的某个变量分组（由环境变量页触发）。 */
export function removeGroup(groupId) {
  const env = activeEnv.value;
  if (!env) return;
  const group = env.groups.find((g) => g.id === groupId);
  if (!group) return;

  askConfirm(
    '删除分组',
    `确定删除分组「${group.name}」及其中的 ${group.vars.length} 个变量吗？`,
    () => {
      const groups = env.groups || (env.groups = []);
      const index = groups.findIndex((g) => g.id === groupId);
      if (index >= 0) groups.splice(index, 1);
    }
  );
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
const RESERVED_GROUPS = {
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
function reservedGroup(groups, { id, name }) {
  let group = groups.find((g) => g.id === id);
  if (!group) {
    group = { id, name, vars: [] };
    groups.push(group);
  }
  if (!Array.isArray(group.vars)) group.vars = [];
  return group;
}

/**
 * 取一个能写变量的环境；一个环境都没有就当场建一个「默认环境」。
 *
 * 为什么非得兜这一层：`setEnvVar` 原先在 `activeEnv` 为空时直接 return ——
 * 而**新装的存档里 environments 就是空的**（见 backend/storage.py 的 _EMPTY）。
 * 于是脚本 env.set() 和声明式提取都变成「发送成功、日志里也有，但变量一个没落下」，
 * 界面上还什么都不说。写变量的人显然是想把它存下来，那就给它一个地方存。
 *
 * 选中项指向已删掉的环境时（activeEnvId 悬空），先按读取端的老规矩回落到第一个，
 * 不另建 —— 环境是用户自己建的，不能因为一次发送就多出一个。
 */
function writableEnv() {
  ensureActiveEnvValid();
  if (activeEnv.value) return activeEnv.value;

  const pid = state.activeProjectId;
  // 没有当前项目就没有落点。正常路径走不到（发送请求只发生在项目里），
  // 但状态坏了也不能凭空往全局塞一个没归属的环境
  if (!pid) return null;

  const env = {
    id: 'env-' + uid(),
    projectId: pid,
    name: '默认环境',
    // 初始形状和「新建环境」一致：baseUrl 是每个环境都要配的，先摆一行空的
    groups: [
      {
        id: 'g-base',
        name: '基础配置',
        vars: [{ enabled: true, key: 'baseUrl', value: '' }],
      },
    ],
    users: [],
  };
  state.environments.push(env);
  state.activeEnvId = env.id;
  state.activeUserId = '';
  return env;
}

/**
 * 写入变量：找**真正生效的那一处**改值，没有就落进该落的那一层。
 *
 * 数据归属是「环境 → 用户 → 用户自己的运行时数据」：
 *   1. 当前用户认证信息里的同名变量：优先级最高，就地改；
 *   2. 环境级**手配**分组里的同名变量：那是共享配置（baseUrl 之类），就地改，
 *      该环境下所有人生效 —— 这是用户明确要保留的语义；
 *   3. 其余「跑出来的值」（脚本 env.set / 声明式提取）：只写**当前用户**的
 *     `runtime.groups`。同环境换用户、同用户换环境都看不见彼此。
 *
 * 环境里一个用户都没有时**不写运行时数据**：现在的隔离模型里没有「大家共用
 * 一份跑出来的值」这回事，写下来也不知道算谁的。发送照常完成，日志里报落点
 * 时空着 userName，界面据此提示要先建账号（见 planSteps / ResponsePanel）。
 *
 * 老存档里留在 `env.groups` 的 `g-script` / `g-extract` 已彻底废弃：不读、不写、
 * 不展示。每一层里同一 key 可能出现多次，生效的是**最后一个**（读端后覆盖前），
 * 所以要改最后一个；改被遮住的那个等于没改。
 *
 * @param {'script'|'extract'} [source] 谁在写：脚本 / 声明式提取。默认脚本那条路
 */
export function setEnvVar(key, value, source = 'script') {
  const env = writableEnv();
  // 没有当前项目 / 环境，没地方写。静默跳过：发送流程不该因为这一步中断
  if (!env) return null;

  // 写入是按用户记账的：先把悬空 / 跨环境的 activeUserId 对齐到真正生效的用户
  ensureActiveUserValid();
  const user = activeUser.value;

  const group = RESERVED_GROUPS[source] || RESERVED_GROUPS.script;
  const otherId =
    group.id === RESERVED_GROUPS.script.id ? RESERVED_GROUPS.extract.id : RESERVED_GROUPS.script.id;
  const scopeOf = (id) =>
    id === RESERVED_GROUPS.script.id ? 'script' : id === RESERVED_GROUPS.extract.id ? 'extract' : 'group';

  // 1) 当前用户的认证信息里已有同名变量
  if (user) {
    const found = (user.vars || []).find((v) => v.key === key);
    if (found) {
      found.value = value;
      found.enabled = true;
      // 写入时间：界面用它说明「这是上一次跑出来的值」，而不是这次现算的。
      // 老存档没有这个字段，读端按「时间未知」处理，不影响任何替换逻辑
      found.at = Date.now();
      // 落点是**账号**而不是「脚本变量」组。界面上原来不说这件事，用户只看
      // 「脚本写入的变量」那块就以为没写 —— 返回值就是给界面报落点用的
      return { key, value, scope: 'user', envName: env.name, groupName: user.name, updated: true };
    }
  }

  // 没有用户就没有运行时数据的落点（见本函数注释）。手配分组是共享配置，
  // 跟「这次跑出来的值」无关，不该被脚本写入 —— 那种值必须按用户隔离。
  if (!user) return null;

  // 2) 环境级手配分组里的同名变量：共享配置，就地改。
  //    两个自动分组跳过 —— 老存档里可能还有，但那层已废弃，绝不往里写
  let target = null;
  let targetGroup = null;
  (env.groups || []).forEach((item) => {
    if (AUTO_GROUP_IDS.has(item.id)) return;
    const found = (item.vars || []).find((v) => v.key === key);
    if (found) {
      target = found;
      targetGroup = item;
    }
  });
  if (target) {
    target.value = value;
    target.enabled = true;
    target.at = Date.now();
    return {
      key,
      value,
      scope: 'group',
      envName: env.name,
      groupName: targetGroup?.name || '',
      updated: true,
    };
  }

  // 3) 只写当前用户的运行时分区。两层的结构虽然一样（都是 [{id,name,vars}]），
  //    但环境级那层已不再用，这里固定取用户分区
  const groups = userRuntime(user).groups;

  // 这一层里已有同名变量：取最后一个命中的就地改。另一个保留组先跳过 ——
  // 落在那边说明来源换了一路，交给第 4 步「搬家」
  target = null;
  targetGroup = null;
  groups.forEach((item) => {
    if (item.id === otherId) return;
    const found = (item.vars || []).find((v) => v.key === key);
    if (found) {
      target = found;
      targetGroup = item;
    }
  });
  if (target) {
    target.value = value;
    target.enabled = true;
    target.at = Date.now();
    // 落在两个自动分组里时仍按「脚本 / 提取」报落点：说成「某个分组里已有同名
    // 变量」会让人去找那个分组，而它就在环境页最下面那块只读区
    return {
      key,
      value,
      scope: scopeOf(targetGroup?.id),
      envName: env.name,
      groupName: targetGroup?.name || '',
      updated: true,
    };
  }

  // 4) 没有现成落点 -> 进自己那一组。要是同一个 key 之前落在另一个保留组里，
  //    先把它删掉：两份并存的话「哪一份生效」就取决于分组顺序，而这个函数最怕
  //    的恰恰是「写进去了却没生效」
  const other = groups.find((g) => g.id === otherId);
  const stale = other ? (other.vars || []).find((v) => v.key === key) : null;
  if (stale) other.vars.splice(other.vars.indexOf(stale), 1);

  reservedGroup(groups, group).vars.push({ enabled: true, key, value, at: Date.now() });
  return {
    key,
    value,
    scope: scopeOf(group.id),
    envName: env.name,
    groupName: group.name,
    updated: false,
    // 写进用户专属分区时把归属一并报出去，界面上要写明「是谁的数据」
    userName: user?.name || '',
  };
}

/**
 * 删除变量：环境级手配分组、当前用户的认证信息、当前用户的运行时分区各找一遍。
 *
 * 只碰「当前用户」那一份和真正共享的手配配置。环境级已废弃的 `g-script` /
 * `g-extract` 不读不写 —— 老存档里即使还留着也不动它，任其成为死数据。
 */
export function unsetEnvVar(key) {
  const env = activeEnv.value;
  if (!env) return;
  const user = activeUser.value;
  const scopes = [
    ...(env.groups || []).filter((g) => !AUTO_GROUP_IDS.has(g.id)),
    ...(user ? [user, ...userRuntimeGroups(user)] : []),
  ];
  scopes.forEach((scope) => {
    if (!Array.isArray(scope.vars)) return;
    const index = scope.vars.findIndex((v) => v.key === key);
    if (index >= 0) scope.vars.splice(index, 1);
  });
}

// ------------------------------- 导入 OpenAPI -------------------------------

/**
 * 待确认的导入。
 *
 * 解析完先放这儿，等用户看过预览、点了确认才真正写进项目。
 * 不直接落盘的理由：真实文档的写法千差万别，解析出 0 个请求、
 * 或者跳过了大半个文档的情况都不少见 —— 先让人看一眼，
 * 好过导进去一个残缺的接口、再自己费劲删掉。
 */
// OpenAPI 文档导入：预览 + 确认落库 —— 已拆到 store/openapiImport.js，这里 re-export 给界面
export { importPreview, readOpenApiFile, confirmImport, closeImport } from "./store/openapiImport.js";
// ---------------------------------------------------------------------------
// 接口导出（OpenAPI 3.0）
//
// 只读快照：不碰任何存档数据，导出失败也不会留下半截状态。
// 弹窗导出完不自动关 —— warnings 值得人看一眼，关了就再也找不回来。
// ---------------------------------------------------------------------------

export const exportDialog = reactive({
  open: false,
  error: '',
  warnings: [],
  /** 成功导出后写这里，弹窗拿它显示「已导出：xxx」 */
  exportedName: '',
});

export function openExport() {
  exportDialog.open = true;
  exportDialog.error = '';
  exportDialog.warnings = [];
  exportDialog.exportedName = '';
}

export function closeExport() {
  exportDialog.open = false;
  exportDialog.error = '';
  exportDialog.warnings = [];
  exportDialog.exportedName = '';
}

/**
 * 按弹窗选项生成文档并触发浏览器下载。
 *
 * 文档里的 `x-posmax-collections` 是**文件格式**的一部分（别的工具不认，但 PostMax
 * 自己回导要靠它），所以照旧写一个条目：名字取项目名，目录树与请求原样带出去。
 * 回导时这个条目会变成一个同名顶层目录（见 confirmImport）—— 也叫「接口」，
 * 划分清楚，导两次不会越堆越深。
 *
 * @param {{scope:'project'|'selected', selection?:string[],
 *          includeEnv?:boolean, format?:'json'|'yaml', version?:'3.0'|'3.1'}} opts
 */
export function runExport(opts = {}) {
  const project = activeProject.value;
  if (!project) {
    exportDialog.error = '没有活动项目。';
    return;
  }

  const all = project.requests || [];
  const picked =
    opts.scope === 'selected' ? all.filter((r) => (opts.selection || []).includes(r.id)) : all;
  if (!picked.length) {
    exportDialog.error = '选定的范围里没有可导出的请求。';
    return;
  }

  // 目录树：全量导出原样全带（空目录也是项目样子的一部分）；
  // 选定范围只带被选请求所在的目录及其祖先 —— 文档就该是它导出的样子，
  // 选 3 个请求却带着 28 个目录，回导会凭空多出一堆空壳
  let dirs = project.dirs || [];
  if (opts.scope === 'selected') {
    const byId = new Map(dirs.map((d) => [d.id, d]));
    const keep = new Set();
    picked.forEach((r) => {
      let cursor = r.dirId;
      while (cursor && byId.has(cursor) && !keep.has(cursor)) {
        keep.add(cursor);
        cursor = byId.get(cursor).parentId;
      }
    });
    dirs = dirs.filter((d) => keep.has(d.id));
  }

  const title = project.name;
  const collections = [
    {
      name: project.name,
      // 目录树一并带上，回导时能还原层级
      dirs,
      requests: picked,
    },
  ];

  try {
    const withEnv = opts.includeEnv === true;
    const { doc, warnings } = buildDocument({
      title,
      description: project.description,
      specVersion: opts.version === '3.1' ? '3.1' : '3.0',
      collections,
      // 引用了公共脚本的请求，导出时写出实脚本（草稿优先，库里兜底）
      publicScripts: project.publicScripts || [],
      // 环境的值（含账号里的 token）原样写出 —— 勾选项上的警示归弹窗管。
      // 只导当前项目的环境：别的项目的账号不该跟着这份文档跑到别人手里
      environments: withEnv ? projectEnvironments.value : undefined,
      activeEnvName: withEnv ? activeEnv.value?.name || '' : '',
      activeUserName: withEnv ? activeUser.value?.name || '' : '',
    });

    const asYaml = opts.format === 'yaml';
    const text = asYaml ? dumpYaml(doc) : JSON.stringify(doc, null, 2);
    const filename = exportFileName(title, asYaml ? 'yaml' : 'json');
    downloadText(filename, text, asYaml ? 'text/yaml;charset=utf-8' : 'application/json;charset=utf-8');

    exportDialog.warnings = warnings;
    exportDialog.exportedName = filename;
  } catch (e) {
    exportDialog.error = e?.message || String(e);
  }
}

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
 * 新记录：发送那一刻就存下来了。老记录：文件里只有请求和响应 —— 按当时留存的
 * 响应和请求上的规则重算一份（和发送用的是同一套 runAssertions / runExtracts），
 * 不拿现在的环境、不重发请求，不会把「现在的值」冒充成「当时的结果」。
 * 连响应都没留下（更早的摘要记录）就只能给空，让界面自己说没有。
 *
 * @returns {{assertions: Array, extracts: Array, rebuilt: boolean}} rebuilt 表示是补算的
 */
export function historyChecks(entry) {
  if (!entry) return { assertions: [], extracts: [], rebuilt: false };
  // 新格式：两个字段都是发送当刻的结果，空数组也是有效结果（当时就没配规则）
  const savedAssertions = Array.isArray(entry.assertions) ? entry.assertions : null;
  const savedExtracts = Array.isArray(entry.extracts) ? entry.extracts : null;
  if (savedAssertions && savedExtracts) {
    return { assertions: savedAssertions, extracts: savedExtracts, rebuilt: false };
  }
  const rules = entry.request || {};
  const needAssertions = !savedAssertions && !!rules.assertions?.length;
  const needExtracts = !savedExtracts && !!rules.extracts?.length;
  if (!entry.detail || (!needAssertions && !needExtracts)) {
    return {
      assertions: savedAssertions || [],
      extracts: savedExtracts || [],
      rebuilt: false,
    };
  }
  // 半新半旧的数据也认：存下来的那份不动，只补缺的那一份
  return {
    assertions: savedAssertions || runAssertions(rules.assertions, entry.detail),
    extracts: savedExtracts || extractResultsForView(runExtracts(rules.extracts, entry.detail)),
    rebuilt: true,
  };
}

function clipHistory(result) {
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
 */
export function openHistory(entry) {
  state.activeHistoryId = entry.id;
}

export function clearHistory() {
  if (!state.history.length) return;
  askConfirm('清空历史', `确定清空全部 ${state.history.length} 条历史记录吗？`, () => {
    const projectId = state.activeProjectId;
    state.history = [];
    state.activeHistoryId = '';
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    fetch(`/api/history${qs}`, { method: 'DELETE' }).catch(() => {});
  }, '确定');
}

/**
 * 从后端拉当前项目的接口历史（独立文件 data/history.json）到会话镜像。
 * 切项目 / 启动 / 导入后调用；后端没连上时保留现有列表。
 */
export async function loadHistory(projectId = state.activeProjectId) {
  if (!projectId) {
    state.history = [];
    state.activeHistoryId = '';
    return;
  }
  try {
    const res = await fetch(`/api/history?projectId=${encodeURIComponent(projectId)}`);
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
    const keep = (state.history || []).filter(
      (h) => h && h.projectId === projectId && !fetchedIds.has(h.id)
    );
    state.history = [...keep, ...entries].sort(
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
  askConfirm('清空运行历史', `确定清空全部 ${total} 条运行记录吗？`, () => {
    const projectId = state.activeProjectId;
    const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}&keepActive=1` : '';
    // keepActive=1：正在跑的那一轮不中断，它跑完还会把自己的记录写回来
    if (qs) fetch(`/api/plan-runs${qs}`, { method: 'DELETE' }).catch(() => {});
    state.planRuns = {};

    const running = state.planRunning ? state.planRunningId : '';
    Object.keys(state.planRunCache).forEach((planId) => {
      if (planId !== running) delete state.planRunCache[planId];
    });

    state.activeHistoryRunPlanId = '';
    state.activeHistoryRunAt = 0;
    // 报告页摊开的那份可能刚被清掉：收回「这个方案现在该显示的那一份」
    state.planRun = planRunFor(running || activePlanTab.value?.planId);
  }, '确定');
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

/**
 * 前置脚本报错里最常见的一条：想拿响应。
 *
 * 前置阶段确实没有 response（还没发出去），但浏览器原样抛出来的是一句
 * 「Cannot read properties of undefined (reading 'json')」—— 看着像工具坏了，
 * 实际上只是写错了位置。把「该去哪儿写」直接补在错误后面。
 */
function preErrorHint(message) {
  const text = String(message || '');
  // 沙箱自己已经说清楚了（见 script-worker.js 的 NO_RESPONSE），别重复
  if (text.includes('前置脚本拿不到响应')) return text;
  if (/response/i.test(text)) {
    return text + '（前置脚本拿不到响应；要用响应里的值得写到「后置脚本」）';
  }
  return text;
}

/** 脚本执行结果里要落进结果对象/界面那几项 */
const pickRun = (run) => ({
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

// ------------------------------- 发请求 -------------------------------

/**
 * 正在飞的那一次发送。点「停止」就是把它叫停。
 *
 * 为什么要有：api.send 本来就收 signal（方案运行的「停止」在用），单个请求却没接上 ——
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
function sendErrorText(request, e, canRunScript = true) {
  const message = e?.message || String(e);
  if (!request.afterScript) return message;
  return (
    message +
    '（请求没成功，后置脚本没有执行' +
    (canRunScript ? '；可在「后置脚本」里点「运行」单独验证' : '') +
    '）'
  );
}

/**
 * runExtracts 的结果留给界面看的那一份：成功带上值，失败带上原因。
 *
 * 发送当时的响应区、写进历史的、老记录按留存响应补算的，都走这一个口径 ——
 * 三处各写一遍 map，迟早有一处少个字段，历史页就又空了。
 */
function extractResultsForView(items) {
  return items.map((item) => ({
    key: item.key || '',
    path: item.path || '',
    from: item.from || 'body',
    ok: item.ok,
    value: item.ok ? formatValue(item.value) : '',
    reason: item.reason || '',
  }));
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
  requestVarNames(request, { enabledOnly: true }).forEach((name) => {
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

async function sendThrough(request, { signal, onStep } = {}) {
  const step = onStep || (() => {});
  const source = request.name || '未命名请求';
  const out = {
    response: null,
    assertions: [],
    extracts: [],
    writes: [],
    pre: null,
    post: null,
    error: '',
    /** 发送前仍没有值的变量（缺口盘点，见 unresolvedBeforeSend） */
    unresolved: [],
    /** 后端写入历史后的条目 id（有项目时才有） */
    historyId: '',
  };

  const preCode = scriptOf(request, 'pre');
  const afterCode = scriptOf(request, 'post');
  const scripts = {};
  if (preCode) scripts.pre = preCode;
  if (afterCode) scripts.post = afterCode;

  // 整条流水线在后端执行：前置脚本 → 转发 → 断言 → 提取 → 后置脚本。
  // 脚本在 QuickJS 沙箱里跑，单请求转发、取消、元素超时都由后端管。
  let data = {};
  try {
    const res = await fetch('/api/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        request,
        scripts,
        vars: vars.value,
        settings: state.settings,
        meta: {
          projectId: state.activeProjectId,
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

  // 1) 前置脚本结果：写入落到当前环境（会话里那套 setEnvVar 规则在后端不复刻）
  if (data.pre) {
    out.pre = data.pre;
    pushConsole(source, 'pre', data.pre);
    Object.entries(data.pre.changes || {}).forEach(([key, value]) => {
      const landed = setEnvVar(key, value);
      if (landed) out.writes.push({ ...landed, stage: 'pre' });
    });
    (data.pre.removals || []).forEach((key) => unsetEnvVar(key));
  }
  // 缺口盘点放在这里：脚本写入已落表、请求还没发 —— 这份名单就是「这次发出去
  // 时仍没有值」的最终答案。发送本身不被拦（拦了就没法照原样复现问题）。
  out.unresolved = unresolvedBeforeSend(request);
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

  // 3) 断言 + 4) 提取结果（后端已算好；提取值按现有规则写回环境）
  out.assertions = data.assertions || [];
  (data.extracts || []).forEach((item) => {
    if (item && item.ok && String(item.key ?? '').trim()) {
      setEnvVar(item.key, item.value, 'extract');
    }
  });
  out.extracts = data.extracts || [];
  step('checks', out);

  // 5) 后置脚本结果
  if (data.post) {
    out.post = data.post;
    pushConsole(source, 'post', data.post);
    Object.entries(data.post.changes || {}).forEach(([key, value]) => {
      const landed = setEnvVar(key, value);
      if (landed) out.writes.push({ ...landed, stage: 'post' });
    });
    (data.post.removals || []).forEach((key) => unsetEnvVar(key));
    step('post', out);
  }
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
  if (tab && !tab.isNew && tabIsDirty(tab)) {
    saveTabNow(tab.id);
  }

  /*
   * 后置脚本要 response。手上没有响应时给一份空响应而不是直接拦下：
   * 纯计算的脚本（拼签名、写常量）照样能验证；取响应字段的会拿到 null，
   * 界面上同时写明「这次没有真实响应」，不会把它当成接口真的返回了空。
   */
  const noResponse = isPost && !state.response;
  const stub = { status: 0, statusText: '', time: 0, size: 0, headers: [], body: '' };

  state.scriptRunning = true;
  try {
    const info = requestInfo(request, vars.value);
    // 脚本在后端沙箱里执行（和发送同一条实现），这里只把 {{变量}} 替换后的代码
    // 和当前变量表递过去
    let run;
    try {
      const res = await fetch('/api/script/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phase: isPost ? 'post' : 'pre',
          code,
          vars: vars.value,
          request: info,
          response: isPost ? state.response || stub : null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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

    // 写入走的是发送时同一条路：setEnvVar 负责找真正生效的落点（账号 / 分组），
    // 不是直接改 JSON —— 落点也一并回传，界面上照实列出来
    const writes = [];
    Object.entries(run.changes).forEach(([key, value]) => {
      const landed = setEnvVar(key, value);
      if (landed) writes.push({ ...landed, stage: phase });
    });
    run.removals.forEach((key) => unsetEnvVar(key));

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
      saved: false,
      saving: true,
    };
    state.scriptRun = { ...base, requestId: request.id, at, [phase]: entry };

    // 立刻落盘：不等 400ms 的防抖，用户点完就去看环境页，必须已经在了
    await saveState();
    const saved =
      !syncState.error &&
      !syncState.readOnly &&
      !syncState.conflict &&
      syncState.savedAt >= state.scriptWriteAt;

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

export async function sendRequest() {
  const request = activeRequest.value;
  // 双保险：别的入口（快捷键、脚本）调进来时，若已不在接口页就不该发送，
  // 否则「停在自动化页按 Ctrl+Enter」这类误触会拿接口页草稿静默发请求。
  if (!request || state.sending || state.view !== 'workspace' || state.nav !== 'api') return;

  /*
   * 发送前先把草稿写回项目。
   *
   * 编辑器改的是 draft，项目里那份要等点「保存」才更新 —— 而发送用的是 draft。
   * 于是「发出去的是新的、存下来的是旧的」：配好提取 / 脚本、发一次变量确实进了
   * 环境，但草稿不持久化，刷新一下配置就没了，再发就变成「什么都没提取、脚本也没跑」
   * —— 看起来像「变量没写入」，其实是配置压根没落在请求上。
   *
   * 发送本来就是「按现在这样跑」，那就按现在这样存。手动「保存」照旧留着。
   * 新请求例外：它还没定落到哪个目录，保存要先问一句，不该卡在发送前面。
   */
  const tab = activeTab.value;
  if (tab && !tab.isNew && tabIsDirty(tab)) {
    saveTabNow(tab.id);
  }

  state.sending = true;
  state.error = '';
  state.cancelled = false;
  state.response = null;
  state.assertionResults = [];
  state.extractResults = [];
  state.scriptWrites = [];
  state.scriptWriteAt = Date.now();
  state.unresolvedAtSend = [];
  // 控制台只反映这一次：发之前先清掉上一批的输出，免得新旧混在一起分不清
  clearConsole();
  runtime.sendAbort = new AbortController();

  try {
    const out = await sendThrough(request, {
      signal: runtime.sendAbort.signal,
      // 中间状态一路照旧摆出来：脚本跑完就有「执行成功 / 写入几处」，
      // 响应一到就能看，断言结果也不用等后置脚本跑完
      onStep: (name, r) => {
        if (name === 'pre') {
          state.scriptRun = {
            requestId: request.id,
            at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            pre: r.pre,
            post: null,
          };
          // 先记一份：后面 send 抛错 / 没有后置脚本时，这份也得留在界面上
          state.scriptWrites = r.writes;
          // 缺口名单跟着前置一起落定：跑完脚本还缺的，这次发出去就是原样占位符
          state.unresolvedAtSend = r.unresolved;
        } else if (name === 'response') {
          state.response = r.response;
        } else if (name === 'checks') {
          state.assertionResults = r.assertions;
          state.extractResults = r.extracts;
        } else if (name === 'post') {
          state.scriptRun = { ...state.scriptRun, post: r.post };
          state.scriptWrites = r.writes;
        }
      },
    });

    state.error = out.error;
    // 前置脚本失败 / 请求没回来：没有结果可记，历史里不该多出一条空壳
    if (!out.response) return;

    // 历史：后端在 /api/execute 里已经写了一份，id 就是它返回的 historyId；
    // 本地镜像按同一个 id 插到最前，刷新后再从 /api/history 读回来
    state.history.unshift({
      id: out.historyId || 'h-' + uid(),
      at: Date.now(),
      projectId: state.activeProjectId,
      requestId: request.id,
      name: request.name,
      method: out.response.request.method,
      url: out.response.request.url,
      status: out.response.status,
      time: out.response.time,
      request: clone(request),
      detail: clipHistory(out.response),
      // 断言 / 提取是这次调用的结果，不是现在环境里的值 —— 跟着请求一起冻进历史，
      // 历史页点开就有，不用先重发一次才看得见
      assertions: out.assertions,
      extracts: out.extracts,
    });
    state.history = state.history.slice(0, 200);
  } catch (e) {
    // 自己叫停的别说成「失败」—— 那是我们发的信号，不是接口挂了
    if (isAbort(e)) state.cancelled = true;
    else state.error = sendErrorText(request, e);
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

  // 发送期间用户还可能接着改编辑框：先拍一份快照，发出去的、记进历史的必须是同一份
  const request = clone(draft);

  state.historySend = { entryId: entry.id, sending: true, error: '', cancelled: false, run: null };
  runtime.historyAbort = new AbortController();

  try {
    const out = await sendThrough(request, { signal: runtime.historyAbort.signal });

    // 前置脚本失败：请求压根没发出去，别记一条什么都没有的历史
    if (!out.response) {
      state.historySend = {
        ...state.historySend,
        sending: false,
        error: out.error || '这次没有拿到响应',
      };
      return false;
    }

    const id = out.historyId || 'h-' + uid();
    state.history.unshift({
      id,
      at: Date.now(),
      projectId: state.activeProjectId,
      requestId: request.id || entry.requestId || '',
      name: request.name || entry.name,
      method: out.response.request.method,
      url: out.response.request.url,
      status: out.response.status,
      time: out.response.time,
      request: clone(request),
      detail: clipHistory(out.response),
      // 和接口页发送一样落盘：刷新 / 重启后点开这条，断言和提取结果还在
      assertions: out.assertions,
      extracts: out.extracts,
    });
    state.history = state.history.slice(0, 200);

    // 换成刚记下的这条：右边摊开的响应、左边高亮的那一行，都是这一次的结果。
    // 会话里那份 run 还带着脚本日志和写入落点（它们不入历史）；断言 / 提取
    // 已经随这条记录落盘，刷新后照样能看到「几条过、几条没取到」
    state.activeHistoryId = id;
    state.historySend = {
      entryId: id,
      sending: false,
      error: out.error,
      cancelled: false,
      run: {
        assertions: out.assertions,
        extracts: out.extracts,
        writes: out.writes,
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

// 落盘 watcher 在 persist 里定义、在这里注册：模块走到这一行时，state /
// planDraft 都已经初始化，watch 的首次取值不会踩 TDZ。
startPersistence();
