// ---------------------------------------------------------------------------
// OpenAPI 文档导入：预览 + 确认落库
//
// 从 store.js 拆出来：store 一个人背着 状态 / 持久化 / 方案执行 / 导入导出
// 四摊事，谁也读不动。这一块和 store 是循环引用（导库要改 store 的状态，
// store 又要把这几个入口 re-export 给界面）—— ESM 的活绑定撑得住：
// 依赖只在函数调用时才解引用，模块装载顺序无所谓。
// ---------------------------------------------------------------------------
import { parseDocument, toBundles } from '../openapi.js';
import { isProjectFileText } from '../projectFile.js';
import {
  activeProject,
  allRequests,
  AUTO_GROUP_IDS,
  clone,
  dropTabsOf,
  ensureActiveEnvValid,
  importProjectFile,
  openRequest,
  projectEnvironments,
  RESERVED_GROUP_NAME_TO_ID,
  state,
  uid,
} from '../store.js';
import { reactive } from 'vue';

/** 「基础配置」按名字还原 id（导入的分组名 → store 的保留分组 id） */
const RESERVED_ENV_GROUP_IDS = { 基础配置: 'g-base' };

export const importPreview = reactive({
  open: false,
  name: '',
  /** 扁平的全部请求，只用于预览列表与计数 */
  requests: [],
  /**
   * 文档里分好的导入内容：`[{ name, dirs, requests }]`。
   *
   * 单份文档就一项；多份文档（导出范围选「全部」）有几项就是几份 ——
   * 以前一律并成一份，文档里的分组就没了。
   *
   * PostMax 自家导出的文档（native）目录层级原样还原，不按捆包外壳；
   * 别人的文档每捆落成一个顶层目录（见 confirmImport）。
   */
  bundles: [],
  /** 文档是不是 PostMax 自家导出的（带 x-posmax-version）—— 决定落库的层级语义 */
  native: false,
  /** 文档内嵌的环境与账号，确认时写进环境变量页 */
  environments: [],
  /** 文档里记着导出时选中的环境 / 账号名，导入后顺手选上 */
  activeEnvName: '',
  activeUserName: '',
  warnings: [],
  error: '',
});

/**
 * 读一个本地文件，解析成待确认的导入。
 *
 * 出错也把预览框打开 —— 让用户看到「为什么没导进来」，
 * 总好过点了按钮没反应、不知道发生了什么。
 */
export async function readOpenApiFile(file) {
  resetImport();
  try {
    const text = await file.text();

    // 两个导入口长得像，拿错文件是常事 —— 是项目文件就转交「项目包」那条路，
    // 别甩一句「不是 OpenAPI 文档」让人自己猜该去哪导。
    //
    // 传 into: 'current'：用户是在某个项目的工作区里点的这个按钮，他要的是
    // 「把这份包并进眼前这个项目」。以前这里转交时不带落点，于是静默多出一个
    // 项目、当前项目一点没变 —— 这是「导入没导进来」最常见的一条来源。
    if (isProjectFileText(text)) {
      return importProjectFile(file, { into: 'current' });
    }

    const doc = await parseDocument(text);

    // 取不到 info.title 时用文件名兜底，去掉扩展名
    const fallback = String(file.name || '').replace(/\.(ya?ml|json)$/i, '').trim();
    const { bundles, native, requests, environments, activeEnvName, activeUserName, warnings } =
      toBundles(doc, fallback || '导入的接口');

    importPreview.name = bundles[0]?.name || '';
    importPreview.requests = requests;
    importPreview.bundles = bundles;
    importPreview.native = native;
    importPreview.environments = environments;
    importPreview.activeEnvName = activeEnvName;
    importPreview.activeUserName = activeUserName;
    importPreview.warnings = warnings;
    importPreview.open = true;
  } catch (e) {
    importPreview.error = e?.message || String(e);
    importPreview.open = true;
  }
}

/**
 * 确认导入：把文档里的内容落进当前项目。
 *
 * 原则：**导出是什么样，导入就该是什么样**。
 *
 * PostMax 自家导出的文档（native，带 x-posmax-version）目录层级**原样还原**：
 * 文档里在顶层的目录导入后还在顶层，不另包一层外壳；文档根上的请求（未分组）
 * 也回到项目根。别人的文档没有层级信息，退回老办法：每一捆包成一个顶层目录。
 *
 * 落库是**合并**而不是替换：目录按「名字 + 父级」对上就沿用旧 id，请求按
 * 「名字 + 方法 + 所在目录」对上就沿用旧 id、内容更新成文档里的 —— 方案步骤
 * 靠 sourceId 记源头，id 一换，引用它的步骤就全「源头没了」。因此同一份文档
 * 导多少遍，树都不会越堆越深，也不会多出重复项；项目里文档没提到的东西
 * 一律不动（导入不负责删除）。
 */
export function confirmImport() {
  const project = activeProject.value;
  const bundles = importPreview.bundles || [];
  if (!project || !bundles.length) {
    closeImport();
    return;
  }
  if (!Array.isArray(project.dirs)) project.dirs = [];
  if (!Array.isArray(project.requests)) project.requests = [];

  const importedById = new Map();
  const importedIds = [];

  // 匹配只认「导入前就存在」的目录与请求：本次导入新建的不参与匹配，
  // 不然文档里本来就有两个同名兄弟目录时，会被并成一个
  const dirSnap = project.dirs.slice();
  const reqSnap = project.requests.slice();
  const usedDirIds = new Set();
  const usedReqIds = new Set();
  const nextTopSort = () =>
    project.dirs.reduce((max, d) => (d.parentId ? max : Math.max(max, d.sort || 0)), -1) + 1;

  /** 把一捆内容落进项目；topParent 是这捆里「文档根」的归宿（自家文档是项目根） */
  const landBundle = (bundle, topParent) => {
    // 文档里的目录逐层落地：父级先落，子级才知道自己该挂在哪个 id 下。
    // 文档目录 id → 项目里最终 id 的映射记进 dirIdMap，供子目录和请求重指
    const dirIdMap = new Map();
    const incomingDirs = bundle.dirs || [];
    if (incomingDirs.length) {
      const byId = new Map(incomingDirs.map((d) => [d.id, d]));
      const depthCache = new Map();
      const depthOf = (d) => {
        if (depthCache.has(d.id)) return depthCache.get(d.id);
        depthCache.set(d.id, 0); // 防御位：readDirs 已断环，这里兜住万一
        const depth = d.parentId ? depthOf(byId.get(d.parentId)) + 1 : 0;
        depthCache.set(d.id, depth);
        return depth;
      };
      const ordered = incomingDirs.slice().sort((a, b) => depthOf(a) - depthOf(b));
      ordered.forEach((d) => {
        const name = String(d.name || '').trim() || '未命名目录';
        // 自家文档：顶层的还是顶层（项目根）；外来文档：顶层那层就是上面的外壳
        const parentFinal = d.parentId ? dirIdMap.get(d.parentId) : topParent;
        // 「名字 + 父级」对上就沿用旧 id —— 重复导入不会堆出重名目录
        const hit = dirSnap.find(
          (x) => !usedDirIds.has(x.id) && x.parentId === parentFinal && x.name === name
        );
        if (hit) {
          usedDirIds.add(hit.id);
          if (typeof d.sort === 'number') hit.sort = d.sort;
          dirIdMap.set(d.id, hit.id);
        } else {
          const id = 'dir-' + uid();
          project.dirs.push({
            id,
            name,
            parentId: parentFinal,
            sort: typeof d.sort === 'number' ? d.sort : 0,
          });
          dirIdMap.set(d.id, id);
        }
      });
    }

    (bundle.requests || []).forEach((r, i) => {
      // 文档里在「项目根」上的请求：自家文档回项目根，外来文档进外壳目录
      const dirId = r.dirId && dirIdMap.has(r.dirId) ? dirIdMap.get(r.dirId) : topParent;
      // 「名字 + 方法 + 所在目录」对上就沿用旧 id、内容换成文档里的
      const hit = reqSnap.find(
        (e) =>
          !usedReqIds.has(e.id) &&
          e.name === r.name &&
          e.method === r.method &&
          (e.dirId || '') === dirId
      );
      const row = {
        ...r,
        dirId,
        // 文档里带着同级次序就用它，别按数组下标重排 —— 目录与请求共用一套 sort
        sort: typeof r.sort === 'number' ? r.sort : i,
      };
      if (hit) {
        usedReqIds.add(hit.id);
        const { id: _old, ...rest } = row;
        Object.assign(hit, rest); // 原地更新：别处拿的都是同一个对象
        importedById.set(hit.id, hit);
        importedIds.push(hit.id);
      } else {
        row.id = 'req-' + uid();
        project.requests.push(row);
        importedById.set(row.id, row);
        importedIds.push(row.id);
      }
    });
  };

  if (importPreview.native) {
    // 自家文档：层级信息在目录清单里（文档级），捆只是「集合」的记账 ——
    // 目录 id 本来就是文档全局的，所以并成一捆落，不按捆各建各的映射
    landBundle(
      {
        dirs: bundles.flatMap((b) => b.dirs || []),
        requests: bundles.flatMap((b) => b.requests || []),
      },
      ''
    );
  } else {
    bundles.forEach((bundle) => {
      // 外来文档：整捆包成一个顶层目录。同名顶层目录已存在就沿用它的 id
      // （指着它的东西都不用改）。老版这里会先摘掉整棵子树再装新的，
      // 但摘掉的外壳忘了放回数组 —— 二次导入时整棵树就成了挂在空气上的孤儿，
      // 树当场渲染成空。合并语义下不再摘任何东西，这条 bug 顺带消失
      const name = String(bundle.name || '').trim() || '导入的接口';
      const hit = dirSnap.find((d) => !usedDirIds.has(d.id) && !d.parentId && d.name === name);
      let topParent;
      if (hit) {
        usedDirIds.add(hit.id);
        topParent = hit.id;
      } else {
        topParent = 'dir-' + uid();
        project.dirs.push({ id: topParent, name, parentId: '', sort: nextTopSort() });
      }
      landBundle(bundle, topParent);
    });
  }

  // 文档里内嵌的环境与账号：写进环境变量页
  applyImportedEnvironments(
    importPreview.environments,
    importPreview.activeEnvName,
    importPreview.activeUserName
  );

  // 合并不删除任何东西，没有请求会因导入而消失；这里仍走一遍收尾，
  // 是防着存量数据里本来就有指向空气的标签页
  const alive = new Set(allRequests.value.map((r) => r.id));
  dropTabsOf(state.tabs.filter((t) => !alive.has(t.requestId)).map((t) => t.requestId));

  // 内容被文档更新（id 保留）的那些请求，开着的标签页得跟着刷新，
  // 否则下一次保存会拿导入前的旧 draft 把导入结果盖回去
  state.tabs.forEach((tab) => {
    const request = importedById.get(tab.requestId);
    if (!request) return;
    tab.draft = clone(request);
    tab.baseline = clone(request);
    tab.isNew = false;
    // 整份换成导入结果，等于「已是存着的那一版」—— 修订号也得对齐，
    // 否则换 draft 这一下就把标签页标成未保存（见 store.js 的 tabIsDirty）
    tab.savedRev = tab.draftRev;
  });

  // 直接切到第一个导入的请求，让用户马上看到结果
  if (importedIds.length) openRequest(importedIds[0]);

  closeImport();
}

function resetImport() {
  importPreview.open = false;
  importPreview.name = '';
  importPreview.requests = [];
  importPreview.bundles = [];
  importPreview.native = false;
  importPreview.environments = [];
  importPreview.activeEnvName = '';
  importPreview.activeUserName = '';
  importPreview.warnings = [];
  importPreview.error = '';
}

/**
 * 文档里内嵌的环境与账号写进环境变量页。
 *
 * 同名环境**就地替换**（分组与账号整体覆盖），名字对不上的新建一个 ——
 * 反复导入同一份文档不会堆出一串重名环境。替换时同名用户的运行时分区
 * 会带过来（那份数据不写在导出文档里，丢了就找不回来）。
 */
function applyImportedEnvironments(list, activeEnvName, activeUserName) {
  if (!Array.isArray(list) || !list.length) return;

  const varsOf = (rows) =>
    (rows || [])
      .filter((v) => String(v?.key || '').trim())
      .map((v) => ({
        // 导出侧只给停用的行写 enabled: false；别的工具手写的文档没这个字段，按启用算
        enabled: v.enabled !== false,
        key: String(v.key).trim(),
        value: v.value === undefined || v.value === null ? '' : String(v.value),
      }));

  const applied = [];
  list.forEach((raw) => {
    const name = String(raw?.name || '').trim();
    if (!name) return;

    // 同名只在本项目内替换：项目 A 的「测试」和项目 B 的「测试」是两回事，
    // 导入一份文档不该把另一个项目的环境覆盖掉
    const existing = projectEnvironments.value.find((e) => e.name === name);
    /*
     * 用户自己的运行时数据（脚本 / 提取写出来的值）**不在导出文档里**，
     * 而下面会把同名环境的 users 整体换掉 —— 不先捞出来的话，反复导入同一份
     * 文档就会把这些值悄悄清光。按用户名对上就带着走，用户被删了才丢。
     */
    const runtimeByName = new Map(
      (existing?.users || []).filter((u) => u.runtime).map((u) => [u.name, u.runtime])
    );

    const usedGroupIds = new Set();
    const groups = [];
    (raw.groups || []).forEach((g) => {
      const groupName = String(g?.name || '').trim() || '未命名分组';
      // 废弃的运行时分组（老文档的「脚本变量 / 提取的变量」）不再导入：
      // 那层已不读不写不展示，导进来只会变成界面上看不见的死数据
      if (AUTO_GROUP_IDS.has(RESERVED_GROUP_NAME_TO_ID[groupName])) return;
      // 「基础配置」按名字还原 id（重名只认第一个），其余按新 id 落下来
      const reserved = RESERVED_ENV_GROUP_IDS[groupName];
      const id = reserved && !usedGroupIds.has(reserved) ? reserved : 'g-' + uid();
      usedGroupIds.add(id);
      groups.push({ id, name: groupName, vars: varsOf(g?.vars) });
    });
    const users = (raw.users || []).map((u) => {
      const userName = String(u?.name || '').trim() || '未命名用户';
      const runtime = runtimeByName.get(userName);
      return {
        id: 'u-' + uid(),
        name: userName,
        vars: varsOf(u?.vars),
        ...(runtime ? { runtime: clone(runtime) } : {}),
      };
    });

    if (existing) {
      existing.groups = groups;
      existing.users = users;
      applied.push(existing);
    } else {
      const env = { id: 'env-' + uid(), projectId: state.activeProjectId || '', name, groups, users };
      state.environments.push(env);
      applied.push(env);
    }
  });

  // 文档里记着导出时选中的环境 / 账号，导进来就顺手选上
  const target = applied.find((e) => e.name === String(activeEnvName || '').trim());
  if (target) {
    state.activeEnvId = target.id;
    const userName = String(activeUserName || '').trim();
    const user = userName ? target.users.find((u) => u.name === userName) : null;
    state.activeUserId = (user || target.users[0])?.id || '';
  }

  // 文档没记选中环境（或选中项已失效）时兜底，别让「页面显示着环境、操作却没反应」
  ensureActiveEnvValid();
}

export function closeImport() {
  resetImport();
}
