// ---------------------------------------------------------------------------
// 落盘与读档
//
// 从 store.js 拆出来：快照 / 防抖保存 / 冲突处理 / 老存档迁移 / 启动装载。
// 和 store 循环引用，但这里顶层只定义对象和函数；两个 watcher 收在
// startPersistence() 里，由 store 在模块末尾调用 —— 那时 state / planDraft
// 都已经初始化，不会踩 TDZ。
// ---------------------------------------------------------------------------
import { nextTick, reactive, watch } from 'vue';
import { SCHEMA_VERSION, clone, state, uid } from './base.js';
import { runtime } from './runtime.js';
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
} from '../store.js';

/**
 * 老存档里 planRuns[方案] 存的是**一次**运行，现在是「最近几次」的数组。
 * 读盘时统一成数组 —— 不迁移的话，历次运行那块会拿到一个没有 length 的东西。
 */
function normalizePlanRuns() {
  const next = {};
  Object.entries(state.planRuns || {}).forEach(([id, value]) => {
    if (Array.isArray(value)) next[id] = value;
    else if (value && value.at) next[id] = [value];
  });
  state.planRuns = next;
}

/**
 * 老存档没有目录树那套字段，读盘时补齐。
 *
 * 只给**缺字段的**补：已经有 sort 的绝不动，否则每次刷新都会把用户排好的次序
 * 按数组顺序重排一遍。老请求一律落到项目根（未分组），排在现有目录之后。
 */
/**
 * 老存档 / 手改过的环境可能缺 `groups` / `users` / `vars`。
 *
 * 读盘时补齐 —— 这些字段在 envVars、变量解析、方案运行里都是直接遍历的，
 * 缺一个就会抛 TypeError，界面表现是「整个顶栏和预览都没了」。
 *
 * `user.runtime` 是这次新加的**用户专属运行时分区**（见 userRuntime）。这里
 * 只把**已经存在的**分区修齐，不给老用户凭空造一个：老存档里没有这个字段，
 * 说明还没有按用户隔离过的数据，保持原样最不容易看出差别。真要写的时候
 * `userRuntime()` 会懒补齐，读端 `userRuntimeGroups()` 也吃得住缺字段。
 */
function normalizeEnvironments() {
  (state.environments || []).forEach((env) => {
    if (!env || typeof env !== 'object') return;
    if (!Array.isArray(env.groups)) env.groups = [];
    if (!Array.isArray(env.users)) env.users = [];
    // 升级前的环境级运行时分组（g-script / g-extract）已废弃：不读不写不展示。
    // 读盘时直接剔除，别让老存档里的死数据继续挂在内存里、跟着每次保存回流。
    env.groups = env.groups.filter((g) => !g || !AUTO_GROUP_IDS.has(g.id));
    env.groups.forEach((group) => {
      if (group && !Array.isArray(group.vars)) group.vars = [];
    });
    env.users.forEach((user) => {
      if (!user || typeof user !== 'object') return;
      if (!Array.isArray(user.vars)) user.vars = [];
      if (user.runtime && !Array.isArray(user.runtime.groups)) user.runtime.groups = [];
      (user.runtime?.groups || []).forEach((group) => {
        if (group && !Array.isArray(group.vars)) group.vars = [];
      });
    });
  });
}

/**
 * 把老存档里的「集合」并进项目的接口树（一次性迁移）。
 *
 * 规则：**第一个集合直接落到项目根上** —— 只有一个集合的存档（绝大多数）升级后
 * 看不出任何差别；**其余每个集合整体变成一个顶层目录**，名字就是它原来的集合名，
 * 里面的目录和请求原样包着，不多一层也不少一层。
 *
 * 之所以能这么并：集合和目录本来就是同一种东西（都是「装东西的容器」），
 * 原来的集合根 = 现在的项目根，集合里的目录 = 顶层目录。
 */
function migrateCollections(project) {
  const collections = Array.isArray(project.collections) ? project.collections : [];
  if (!collections.length) return;

  const dirs = [];
  const requests = [];
  /** 下一个可用的顶层 sort：新建的 wrapper 要排在既有顶层目录之后 */
  const nextTopSort = () =>
    dirs.reduce((max, d) => (d.parentId ? max : Math.max(max, d.sort || 0)), -1) + 1;

  collections.forEach((collection, index) => {
    const sourceDirs = collection.dirs || [];
    const sourceRequests = collection.requests || [];

    // 第一个集合：内容原样提升到根上（目录还是目录，未分组的还是未分组）
    if (index === 0) {
      sourceDirs.forEach((d) => dirs.push(clone(d)));
      sourceRequests.forEach((r) => requests.push(clone(r)));
      return;
    }

    // 第 2..n 个集合：整棵树装进一个新建的顶层目录里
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

/**
 * 一个项目的兜底：先把老存档并成接口树，再修掉坏指针。
 *
 * 两类坏指针都会让侧栏显示不出来，必须在读档时修掉：
 *   目录的 parentId 指向不存在的目录，或者顺着它绕成了环 —— 树转不出来，整页卡死；
 *   请求的 dirId 指向不存在的目录 —— 这个请求会从侧栏上消失。
 * 一律提到根上：宁可位置不对，也不能让东西看不见。
 */
/** 导入项目文件时也要走同一套兜底（见 store 的 importProjectFile） */
export function normalizeProject(project) {
  migrateCollections(project);

  if (!Array.isArray(project.dirs)) project.dirs = [];
  if (!Array.isArray(project.requests)) project.requests = [];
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

  /*
   * 公共脚本的引用：加载时绝不能按 id 把库里的脚本体覆盖到请求上 —— 那会把
   * 用户没保存的编辑吞掉。这里只清掉指向已删除脚本的悬空 id，免得右栏留个
   * 选不中的值；草稿原样跟着请求走。
   */
  const dropDanglingRef = (r) => {
    if (!r) return;
    if (r.preScriptId && !scriptById.has(r.preScriptId)) r.preScriptId = '';
    if (r.postScriptId && !scriptById.has(r.postScriptId)) r.postScriptId = '';
  };

  project.requests.forEach((r, i) => {
    if (r.dirId === undefined) r.dirId = '';
    if (r.dirId && !dirIds.has(r.dirId)) r.dirId = '';
    if (typeof r.sort !== 'number') r.sort = dirs.length + i;
    migrateCheckout(r);
    dropDanglingRef(r);
  });
  // 方案步骤里存的是请求副本，引用同样要校验，不然方案里那次执行会指向空脚本
  (project.plans || []).forEach((plan) => {
    (plan.steps || []).forEach((step) => {
      migrateCheckout(step && step.request);
      dropDanglingRef(step && step.request);
    });
  });
}

/**
 * 老数据迁移：检出式的那个版本把库里内容直接抄进了 request.script / afterScript，
 * 自定义脚本被顶掉。现在自定义字段只放本接口自己写的，公共脚本的副本按 id
 * 收进 scriptDrafts —— 有引用、但没有对应草稿的，就把字段里那段搬进草稿再清空。
 *
 * 执行内容一个字节都不变（scriptOf 取的就是这份草稿），只是从此两边各存各的。
 */
/** 同上：导入的历史 / 方案步骤里也可能带着检出式脚本，迁移规则只此一份 */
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

function normalizeProjects() {
  (state.projects || []).forEach(normalizeProject);
}

/** 历史里也存着请求副本：同一套迁移走一遍，旧记录才还显示当时真正跑的那段脚本。 */
function normalizeHistory() {
  (state.history || []).forEach((entry) => migrateCheckout(entry && entry.request));
}

/**
 * 老存档里的环境没有归属项目 —— 全归到第一个项目。
 *
 * 第一个就是存档里最早建的那个，老环境本来就是给它配的。后来新建的项目
 * 本来没配过环境，凭空分它一份只会多出一堆没用的空环境。
 *
 * 幂等：已经有 projectId 的一个都不动，所以每次读盘跑一遍没问题。
 */
function adoptOrphanEnvironments() {
  const home = state.projects[0]?.id;
  if (!home) return false;
  let changed = false;
  (state.environments || []).forEach((env) => {
    if (env && !env.projectId) {
      env.projectId = home;
      changed = true;
    }
  });
  return changed;
}

// ------------------------------- 与后端同步 -------------------------------
//
// 数据落在后端的一个 JSON 文件里（见 backend/storage.py）。
// 前端不做离线存储：换个浏览器、清一次站点数据，数据都还在。

/**
 * 会被写进文件的字段，必须和 backend/storage.py 的 PERSISTED_KEYS 保持一致。
 *
 * 其余字段（当前视图、侧栏宽度、拖拽出的高度、响应内容、发送历史里选中的那条…）
 * 都是会话状态 —— 刷新就该回到默认，刻意不存。
 */
const PERSISTED_KEYS = [
  'projects',
  'environments',
  'activeEnvId',
  'activeUserId',
  'settings',
  'history',
  'planRuns',
  // 存档格式版本：跟着写回去，后端才知道这份数据是哪个版本写的
  'version',
];

/** 同步状态，用来在界面上提示「已保存 / 保存中 / 连不上后端」。 */
export const syncState = reactive({
  ready: false,
  saving: false,
  /**
   * 有改动还没落盘 —— 含两种情况：防抖等待里（定时器还没到点），
   * 以及写完了但期间又改过。
   *
   * 光看 `saving` 说不准这件事：它只在真正发请求那一刻才置位，改完到发请求
   * 中间那 400ms 徽标会一直挂着上一次的「已保存」，等于骗人。
   */
  pending: false,
  error: '',
  savedAt: 0,
  /** 后端每次写入自增的号。保存时带回去，后端就能发现「别处也改过」 */
  revision: 0,
  /**
   * 按字段的版本号（{'environments': 3, ...}）。
   *
   * 保存时带回「这几个字段我读到的是第几版」，后端只比这几个 —— 两个窗口改
   * 不同字段时互不冲突。只有全局 revision 的话，改个环境变量会和另一个窗口
   * 改项目撞在一起，明明没碰同一个东西。
   */
  keyRevisions: {},
  /**
   * 磁盘那份文件的指纹（mtime）。revision 只能发现「通过接口写进来的改动」，
   * 手工编辑 / 备份恢复不改 revision，只能靠它认出来。
   */
  mtime: '',
  /** 检测到另一个实例改过：暂停自动保存，等用户选「载入磁盘」还是「用我的覆盖」 */
  conflict: false,
  /** 冲突原因：'revision' | 'keys' | 'external'。横幅据此说人话 */
  conflictReason: '',
  /** 'keys' 那种冲突涉及哪几个字段，用来指名道姓 */
  conflictKeys: [],
  /**
   * 磁盘上的数据比本页新：别的窗口写过了，或者文件被外部改过。
   *
   * **只标不载**。「载入磁盘」会整份换掉 state（清标签页草稿、收起选中项），
   * 不能因为另一个窗口存了一次就替用户把正在编辑的东西擦掉 —— 亮出来，
   * 点一下才载入（见 SyncAlert）。
   */
  stale: false,
  /** 磁盘上那份是第几版，用在提示里 */
  remoteRevision: 0,
  /** 存档版本比本程序新，已停用自动保存（只看不写） */
  readOnly: false,
  /** 读到的那份存档的版本号（比本程序新时非 0，用来给顶栏写提示） */
  newerVersion: 0,
});

/**
 * 改动序号：每安排一次保存就 +1。
 *
 * `pending` 要准，就得知道「发起这次写的时候，内存里的改动是不是就地停住了」。
 * 一次写往返几百毫秒，期间用户接着改，回来时若直接清 `pending`，界面就是
 * 「已保存」而磁盘上还是上一版。所以发起前记下当时的号，回来对得上才算全部落盘。
 */
let dirtySeq = 0;

/**
 * 还没落盘的顶层字段。
 *
 * 记「哪几个变了」而不是「变没变」：保存时只发这几个（见 saveState）。这不只是
 * 省流量 —— 后端按字段比对版本，两个窗口改不同字段时各写各的，不会互相覆盖；
 * 整份发的话，改一个环境变量也会把另一个窗口刚写的项目顶掉。
 *
 * 由 startPersistence 里的按字段 watcher 维护。
 */
const dirtyKeys = new Set();

/**
 * 正在把磁盘那份装进内存（见 applyState）。
 *
 * 载入是**整份替换**：每个持久字段都被重新赋值，深度 watcher 一律当成「用户
 * 改了」，跟着排一次自动保存。那次写盘一个字节都没变，却会把 revision 往前
 * 推一格 —— 对面窗口收到广播就标成「过期」，点一下载入又推一格，两个窗口
 * 就这样轮流要求对方重新载入，永远停不下来。
 *
 * 所以载入期间不记差量、不排保存。watcher 的回调在微任务里跑，清标志必须
 * 排在它们之后（见 applyState 末尾的 nextTick）。
 */
let applying = 0;

/**
 * 磁盘基准（mtime / revision）换过几次。
 *
 * checkRemote 是异步的：请求飞出去时还是旧基准，回来时本窗口可能刚载入过磁盘。
 * 拿旧基准的结论去比新状态，只会把刚载入的那一版又标成「外部改动」。
 */
let metaEpoch = 0;

/** 这次要发出去的字段子集。别处不要直接拼 payload —— 漏一个字段就是一次静默丢失 */
function snapshot(keys) {
  const payload = {};
  keys.forEach((key) => {
    payload[key] = state[key];
  });
  return payload;
}

/**
 * 落盘：在途的那次能不能和后面排队的那次合并（那几个开关在文件顶部的 runtime 里）。
 *
 * 防抖只保证「不会连发一串」，保证不了两次请求不重叠：慢盘上第一次还没回来
 * 就又改了，两次 PUT 的 body 是各自发起那一刻的快照 —— 先发的后到就会把
 * 新数据盖回旧值。所以同时只允许一个在途，期间的改动排队补写一次。
 */

/**
 * 立刻把当前数据整份写回后端。
 *
 * @param {{force?: boolean}} [options] force 只有「用我的覆盖」会传：跳过冲突检查。
 */
export async function saveState(options = {}) {
  // 存档比自己新就别写了（见 SCHEMA_VERSION）；冲突没解决前也别写 ——
  // 每 400ms 撞一次 409 只会刷屏
  if (syncState.readOnly) return;
  if (syncState.conflict && !options.force) return;

  if (runtime.saving) {
    runtime.saveAgain = true;
    return runtime.saving;
  }

  /*
   * 只发变过的字段。
   *
   * 「用我的覆盖」和「一个字段都没记着」这两种情况退回整份：前者的意思就是
   * 整份盖过去，后者（刚启动 / 刚载入磁盘）没有可依据的差量，宁可多传一轮，
   * 也不能出现「什么都没写却报已保存」。
   */
  const keys = options.force || dirtyKeys.size === 0
    ? [...PERSISTED_KEYS]
    : [...dirtyKeys];

  // 每个字段各自带回「我读到的是第几版」，后端只比这几个
  const baseKeyRevisions = {};
  keys.forEach((key) => {
    baseKeyRevisions[key] = syncState.keyRevisions[key] || 0;
  });

  // 这次写的是哪个版本的改动 —— 回来时要拿它对一下（见 dirtySeq）
  const seq = dirtySeq;
  /** 写之前盘上是第几版：后端会跳过「内容没变」的空写，那种情况不该惊动别的窗口 */
  const revisionBefore = syncState.revision;
  syncState.saving = true;
  runtime.saving = (async () => {
    try {
      const res = await fetch('/api/state', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...snapshot(keys),
          baseKeyRevisions,
          // 还是带上全局基线：后端用它区分「别的窗口写过」和「文件被手工改过」
          baseRevision: syncState.revision,
          force: !!options.force,
        }),
      });

      if (res.status === 409) {
        // 另一个窗口改过这份数据（或者文件在背后被改过）。不写，也不再自动
        // 重试 —— 等用户决定「载入磁盘」还是「用我的覆盖」
        const data = await res.json().catch(() => ({}));
        syncState.conflict = true;
        syncState.conflictReason = data.reason || 'revision';
        syncState.conflictKeys = Array.isArray(data.keys) ? data.keys : [];
        syncState.error = '';
        return;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);

      const data = await res.json().catch(() => ({}));
      if (typeof data.revision === 'number') syncState.revision = data.revision;
      if (data.keyRevisions && typeof data.keyRevisions === 'object') {
        // 合并不替换：后端只推进这次写进去的那几个字段，别的字段的基线还是
        // 本窗口上次看到的那一版 —— 整份替换等于把别人改过的字段也认成「我见过」
        syncState.keyRevisions = { ...syncState.keyRevisions, ...data.keyRevisions };
      }
      if (typeof data.mtime === 'string') syncState.mtime = data.mtime;
      syncState.conflict = false;
      syncState.conflictReason = '';
      syncState.conflictKeys = [];
      syncState.error = '';
      syncState.savedAt = Date.now();

      // 这中间又改过（号变了、或者排着一次补写）：还不能说「已保存」，
      // 也不能把这些字段从差量里摘掉 —— 那一笔改动还得靠下一次写出去
      if (seq === dirtySeq && !runtime.saveAgain) keys.forEach((key) => dirtyKeys.delete(key));
      if (seq === dirtySeq && !runtime.saveAgain) syncState.pending = false;

      // 同浏览器的其它窗口：立刻知道「盘上变了」，走 BroadcastChannel（零成本）。
      // 跨浏览器 / 跨进程靠 checkRemote 那圈轮询。
      // revision 没动就说明这次是空写（内容与盘上一致），别去惊动别人 ——
      // 那只会让对方亮一条「载入磁盘」，点了又回敬这边一条，来回没完
      if (syncState.revision !== revisionBefore) announce(syncState.revision);
    } catch (e) {
      syncState.error = (e && e.message) || String(e);
    } finally {
      syncState.saving = false;
      runtime.saving = null;
    }
  })();

  const inflight = runtime.saving;
  await inflight;

  // 期间又改过：补一次，确保磁盘上停的是最后那份状态
  if (runtime.saveAgain) {
    runtime.saveAgain = false;
    await saveState(options);
  }
}

/**
 * 冲突处理之一：**用本窗口的数据覆盖磁盘**。
 *
 * 会丢掉另一个窗口的改动，所以只在用户明确点了之后才走（force 跳过冲突检查）。
 */
export async function resolveConflictKeepMine() {
  // 先解开闸门，否则 saveState 一看 conflict 就直接返回了
  syncState.conflict = false;
  await saveState({ force: true });
  if (syncState.error) {
    // 没写成就还是冲突态，让用户再选
    syncState.conflict = true;
    return;
  }
  // 整份都盖过去了：磁盘和本页现在是同一份，「过期」这条提示没有意义了
  syncState.stale = false;
  syncState.remoteRevision = 0;
}

/**
 * 冲突处理之二：**丢掉本窗口没落盘的改动，改成磁盘上的那份**。
 *
 * 走的是和启动时同一套装载逻辑（applyState），所以字段补齐、选中项兜底、
 * 标签页清理只有一份实现，两条路径不会慢慢长歪。
 */
export async function reloadFromDisk() {
  try {
    const res = await fetch('/api/state');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    // 本窗口那些没落盘的改动就此丢掉，载入的是盘上那份
    syncState.pending = false;
    applyState(await res.json());
    const revisionAfterLoad = syncState.revision;
    syncState.conflict = false;
    syncState.conflictReason = '';
    syncState.conflictKeys = [];
    syncState.stale = false;
    syncState.remoteRevision = 0;
    syncState.error = '';
    syncState.savedAt = Date.now();
    // 指纹重新记一次：否则下一圈轮询会把「刚载入的这一版」当成外部改动，
    // 提示又弹回来
    const meta = await seedMeta();
    /*
     * 读数据和读指纹之间，另一个窗口又写了一次 —— 手上这份刚载入的其实已经旧了。
     * 这里必须自己认出来：seedMeta 会把 revision 直接改成最新的，看上去就像
     * 「我看到的就是最新那版」，于是这一页再也不会提示，用户一直对着旧数据改。
     */
    if (meta && typeof meta.revision === 'number' && meta.revision > revisionAfterLoad) {
      markRemoteChange(meta.revision);
    }
  } catch (e) {
    syncState.error = (e && e.message) || String(e);
  }
}

/** 防抖保存：连着改十几处（比如拖拽、批量命名）也只写一次文件。 */
function scheduleSave() {
  if (!syncState.ready) return;
  // 存档比自己新 / 冲突没解决：先别写，等用户处理（见 syncState 上那几行说明）
  if (syncState.readOnly || syncState.conflict) return;
  // 从这一刻起就算「没落盘」：哪怕定时器还要等 400ms，界面也该这么说
  dirtySeq += 1;
  syncState.pending = true;
  clearTimeout(runtime.saveTimer);
  runtime.saveTimer = setTimeout(saveState, 400);
}

/**
 * 「立即保存」：把防抖里排着的那次提前写掉。
 *
 * 和直接调 saveState 的区别只有一个 —— 先掐掉定时器，否则它到点还会再补一遍。
 * 冲突 / 只读 / 后端没连上时不能硬写（写了也会被 saveState 挡回来，或者把
 * 另一个窗口的改动盖掉），返回 false，让调用方去解释为什么没动。
 *
 * @returns {boolean} 是否真的发起了写入
 */
export function flushSave() {
  if (!syncState.ready) return false;
  if (syncState.readOnly || syncState.conflict) return false;
  clearTimeout(runtime.saveTimer);
  runtime.saveTimer = null;
  saveState();
  return true;
}

/**
 * 把后端给的那份数据装进内存。
 *
 * 启动时与「冲突后载入磁盘」共用这一份：字段补齐、选中项兜底、标签页清理只有
 * 一处实现，两条路径不会慢慢长歪。
 */
function applyState(data) {
  // 从这里到 nextTick 收尾之间，watcher 看到的所有变化都是「载入」本身（见 applying）
  applying += 1;

  // 重载把整份状态都换了：挂起的测试数据同步是旧 draft 的，放出去会拿旧盖新
  clearTimeout(dataSyncTimer);
  dataSyncTimer = 0;

  // 存档版本比自己新：只看不写（写回去会抹掉只有新版本才有的字段）
  const incoming = Number(data.version) || 0;
  syncState.newerVersion = incoming > SCHEMA_VERSION ? incoming : 0;
  syncState.readOnly = incoming > SCHEMA_VERSION;
  if (typeof data.revision === 'number') syncState.revision = data.revision;
  // 字段版本是「我读到的是这一版」的基准，跟着这份数据一起换。
  // 不比它，就没法说清「我要写的这个字段，在别的窗口眼里已经被推进过了」
  syncState.keyRevisions =
    data.keyRevisions && typeof data.keyRevisions === 'object' ? data.keyRevisions : {};
  // 整份换过了：没有差量可言，下一次保存走整份（见 saveState 的 keys）
  dirtyKeys.clear();

  PERSISTED_KEYS.forEach((key) => {
    const value = data[key];
    if (value === undefined || value === null || value === '') return;

    if (key === 'settings') {
      // 与默认值合并，而不是整个替换：以后往设置里加新项时，老存档里没有这一项，
      // 直接替换会让它变成 undefined —— 界面上就是输入框空白、复选框没勾，
      // 但实际行为又还是默认值，看起来像坏了
      state.settings = { ...state.settings, ...value };
      return;
    }
    state[key] = value;
  });

  // 落盘那份永远记「本程序写的是哪个版本」：老存档里的 0 / 缺失不该被当成新版本写回去
  state.version = SCHEMA_VERSION;

  // 老存档里 planRuns 存的是单次运行，这里统一成数组
  normalizePlanRuns();
  // 老存档 / 手改过的环境补齐 groups、users、vars，顺带修齐已有的用户运行时分区
  normalizeEnvironments();
  // 老存档里的「集合」并进接口树，顺便把坏指针提到根上
  normalizeProjects();
  // 历史里的脚本快照也按同一套规则迁移（公共脚本的副本挪进草稿）
  normalizeHistory();
  // 环境按项目隔离：老存档里没有归属的环境，落到最早那个项目上。
  // 改了就顺手存一次 —— 不然这份归属只活在内存里，下次读盘又得重算一遍。
  const adopted = adoptOrphanEnvironments();
  // 存档里记的环境可能已经被删了，别让选中项悬空（环境页会回退显示，store 不会）
  ensureActiveEnvValid();
  // 同理，账号 id 必须真的属于选中的那个环境 —— 老存档里跨环境复用的 id 会
  // 让「用户自己的数据」挂到别人头上
  ensureActiveUserValid();

  // 磁盘上可能已经没有某些请求 / 方案了（另一个窗口删过）：收掉指向空气的标签页。
  // 只收「源已经不在」的那些，还在的标签页（哪怕有未保存的草稿）一律不动。
  const alive = new Set(allRequests.value.map((r) => r.id));
  dropTabsOf(state.tabs.filter((t) => !alive.has(t.requestId)).map((t) => t.requestId));
  const planIds = new Set((activeProject.value?.plans || []).map((p) => p.id));
  state.planTabs.filter((t) => t.planId && !planIds.has(t.planId)).forEach((t) => dropPlanTab(t.id));

  /*
   * 收尾排在 watcher 之后（微任务顺序：先 flush 掉这一轮 watch，再跑这里）。
   *
   * 不清的话，载入完立刻显示「未保存」，400ms 后还会发一次内容完全相同的
   * PUT —— 对面窗口因此被标成「过期」，用户点载入又触发一次，来回没完。
   */
  nextTick(() => {
    applying -= 1;
    if (applying > 0) return;

    dirtyKeys.clear();
    clearTimeout(runtime.saveTimer);
    runtime.saveTimer = null;
    syncState.pending = false;
    // 手上这份 meta 基准是载入前的：在飞的 checkRemote 拿它比，会把刚载入的
    // 这一版又标成「外部改动」，横幅刚点掉又亮回来
    metaEpoch += 1;

    // 例外：老环境归到项目上、悬空指针被修 —— 那是真改了数据，得写回去
    if (adopted) {
      dirtyKeys.add('environments');
      scheduleSave();
    }
  });
}

/**
 * 启动时读后端存档。
 *
 * 后端是空的时候也先写一次 —— 让数据文件立刻落地，
 * 用户能马上在磁盘上看到它，而不用等第一次改动才出现。
 */
export async function loadState() {
  try {
    const res = await fetch('/api/state');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();

    // 「后端是空的」只看项目和环境下有没有内容。
    // 不能把 settings 算进来 —— 设置永远带着默认值，永远不为空
    const isEmpty =
      (data.projects || []).length === 0 && (data.environments || []).length === 0;

    syncState.ready = true;
    // 刚读到的就是盘上那份，没有待落盘的改动（applyState 里的迁移可能又排上一次，那是新改动）
    syncState.pending = false;
    applyState(data);

    if (isEmpty) {
      // 立刻写一次，让数据文件落地（此时盘上还没有旧档，备份逻辑自己会跳过）
      await saveState();
    }
    // 记下磁盘指纹。之后每圈轮询就靠它认出「文件在背后被改过」
    await seedMeta();
  } catch (e) {
    // 后端没起来也要能用：数据留在内存里，只是刷新会丢，界面顶部会提示
    syncState.ready = false;
    syncState.error = (e && e.message) || String(e);
  }
}

/**
 * 测试数据同步的防抖定时器。
 *
 * 回调里的「先比再写」是对整张表 stringify —— 几百行的表逐键比三遍，比打字还卡。
 * 等手停了再同步；重载存档（applyState）时直接丢弃挂起的同步，免得拿旧数据盖新的。
 */
let dataSyncTimer = 0;

function syncPlanData(draft, plan) {
  dataSyncTimer = 0;

  // 写之前先比：值一样就别碰。给一个本来没有这个键的对象赋一次值（哪怕值也是
  // 空的），键就凭空多出来了。
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const keep = (v) => (v == null ? v : clone(v));

  if (!same(plan.data, draft.data)) plan.data = keep(draft.data);
  if (plan.dataLimit !== draft.dataLimit) plan.dataLimit = draft.dataLimit;
  // 基准不用跟着改了：脏判定走修订号，而方案草稿的监听本来就把 data / dataLimit
  // 摘在外面（见 store.js 的 watchDraft）—— 数据是「录进来的资料」，不算改动
}


// ------------------------------ 发现「磁盘变了」 ------------------------------
//
// 本页只在启动时读一次存档，之后什么都不问 —— 于是另一个窗口写进去的东西，
// 这边一直看不见，直到刷新。三条发现路径，按成本从低到高：
//
//   BroadcastChannel  同一个浏览器里的其它窗口：写成功的那方喊一声，零成本；
//   轮询 + 焦点        跨浏览器 / 另一个 PostMax 进程 / 手工改文件：只能定期问；
//   保存时的指纹校验   真正兜底：哪怕前三步全没发现，也不会把别人的改动盖掉。
//
// 发现之后**只标记不载入**（见 syncState.stale）：载入是整份替换，会清掉标签页
// 草稿和选中项，不能由「另一个窗口存了一次」替用户决定。

const CHANNEL_NAME = 'postmax-state';
/** 跨浏览器那条路：多久问一次「盘上还是第几版」 */
const META_POLL_MS = 30000;

let channel = null;
let metaPoll = 0;
let lastMetaAt = 0;

/** 写成功了：同浏览器的其它窗口立刻能知道（跨进程的只能等轮询） */
function announce(revision) {
  if (!channel) return;
  try {
    channel.postMessage({ type: 'saved', revision });
  } catch {
    // 窗口正在关 / 浏览器不让发：不影响这次保存本身
  }
}

/**
 * 记下磁盘那份文件的指纹。
 *
 * 只在「刚读过磁盘」的时刻调用：启动、载入磁盘之后。它记的是基准，不是当前
 * 状态 —— 乱调就等于替用户宣称「这一版我已经看到了」，外部改动再也发现不了。
 */
async function seedMeta() {
  try {
    const res = await fetch('/api/state/meta', { cache: 'no-store' });
    if (!res.ok) return null;
    const meta = await res.json();
    if (typeof meta.mtime === 'string') syncState.mtime = meta.mtime;
    if (typeof meta.revision === 'number' && !syncState.saving) {
      syncState.revision = meta.revision;
    }
    return meta;
  } catch {
    // 拿不到就算了：只是少了基准，保存照常走
    return null;
  }
}

/** 磁盘变了。只标记，不载入 */
function markRemoteChange(remoteRevision) {
  // 自己的保存还在路上：这会儿 revision 落后是正常的，会误报成「别人改过」
  if (syncState.saving) return;
  syncState.stale = true;
  if (typeof remoteRevision === 'number' && remoteRevision > syncState.remoteRevision) {
    syncState.remoteRevision = remoteRevision;
  }
}

/**
 * 问一次后端：磁盘上还是我们看到的那一版吗。
 *
 * 两条判据缺一不可：revision 管「通过接口写进来的」，指纹管「绕过接口改的」
 * （手工编辑 / 备份恢复都不推进 revision）。
 */
async function checkRemote() {
  if (!syncState.ready || syncState.readOnly) return;
  if (syncState.saving || runtime.saving) return;
  const now = Date.now();
  // 焦点抖动、来回切标签页会连着触发：3 秒内只问一次
  if (now - lastMetaAt < 3000) return;
  lastMetaAt = now;

  // 出发时的基准代次：回来时对不上就说明中途载入过，这次结论作废
  const epoch = metaEpoch;

  try {
    const res = await fetch('/api/state/meta', { cache: 'no-store' });
    if (!res.ok) return;
    const meta = await res.json();
    // 这期间载入过磁盘：手上这份是旧基准的结论，扔掉（见 metaEpoch）
    if (epoch !== metaEpoch) return;
    if (syncState.saving) return;

    const versionChanged =
      typeof meta.revision === 'number' && meta.revision !== syncState.revision;
    const fileChanged = !!meta.mtime && !!syncState.mtime && meta.mtime !== syncState.mtime;
    if (versionChanged || fileChanged) markRemoteChange(meta.revision);
  } catch {
    // 后端没起来：顶栏那颗徽标已经在说「连不上」，这里不必再刷一条
  }
}

/**
 * 注册落盘用的两个 watcher。由 store 在模块末尾调用一次。
 */
export function startPersistence() {
  /*
   * 按字段记差量（见 dirtyKeys）。
   *
   * 和大 watcher 各干各的：这条只管「是哪几个字段变了」，那条管「该安排一次保存了」。
   * 之所以能分开，是因为差量要到 400ms 后的 saveState 里才被读走。
   */
  PERSISTED_KEYS.forEach((key) => {
    watch(
      () => state[key],
      () => {
        // 载入磁盘期间：这是整份替换，不是用户改的（见 applying）
        if (applying) return;
        dirtyKeys.add(key);
      },
      { deep: true }
    );
  });

  // 数据一变就安排保存。深度监听是必要的：往项目里加个请求、改个环境变量，
  // 都发生在嵌套层级里。
  watch(
    () => PERSISTED_KEYS.map((key) => state[key]),
    () => {
      if (applying) return;
      scheduleSave();
    },
    { deep: true }
  );

  /*
   * 测试数据一改就落盘。
   *
   * 步骤、变量那些改了都得按「保存」，数据不一样 —— 它要么是导进来的一份 CSV，
   * 要么是手敲的一张表，都是「录进来的资料」。忘了保存就刷新，整张表没了。
   *
   * 它也不算「未保存的改动」：方案草稿的修订号监听把 data / dataLimit 摘在外面，
   * 所以这条自动落盘的路不会让标签页一直亮着那个点（见 store.js 的 watchDraft）。
   */
  watch(
    () => [planDraft.value?.data, planDraft.value?.dataLimit],
    () => {
      const draft = planDraft.value;
      const tab = activePlanTab.value;
      const plan = (activeProject.value?.plans || []).find((p) => p.id === tab?.planId);
      if (!draft || !tab || !plan) return;

      clearTimeout(dataSyncTimer);
      dataSyncTimer = setTimeout(() => syncPlanData(draft, plan), 250);
    },
    { deep: true }
  );

  /*
   * 「发现磁盘变了」的两条主动路径，只在真正的浏览器里起。
   *
   * 判据用 document.addEventListener 而不是 typeof window：Node 单测里 window
   * 是假的、没有这个函数，而一个活着的 setInterval 会让 `node --test` 卡住不退。
   */
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
    return;
  }

  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = (event) => {
        const msg = event.data;
        if (!msg || msg.type !== 'saved') return;
        if (msg.revision === syncState.revision) return; // 自己那条不会回传，兜个底
        markRemoteChange(msg.revision);
      };
    }
  } catch {
    // 老浏览器 / 被策略挡掉：还有下面那圈轮询
  }

  if (metaPoll) return; // 只起一次（startPersistence 由 store 在模块末尾调一次）
  metaPoll = setInterval(checkRemote, META_POLL_MS);
  // 切回这个窗口时立刻查一次：人回来了才最想知道「数据还是不是我看到的那份」
  window.addEventListener('focus', checkRemote);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkRemote();
  });
}
