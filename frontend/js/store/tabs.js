// ---------------------------------------------------------------------------
// 请求标签页：打开 / 保存 / 关闭，以及抓包载入的临时页签
//
// 草稿（draft）与已保存的真身分两份，只有 saveTab* 会把改动写回项目。
// ---------------------------------------------------------------------------
import { clone, state, uid } from './base.js';
import {
  activateTab,
  activeProject,
  dropTab,
  restoreActive,
  setConfirm,
  unwatchDraft,
  watchDraft,
} from './core.js';
import { reportWriteError, syncSeq } from './persist.js';
import * as repo from './repo.js';
import { tabIsDirty } from './tabState.js';
import { interfaceTree, nextSort } from './tree.js';

/**
 * 抓包页「载入请求」：把抓到的请求作为临时标签页开到接口调试页。
 *
 * 和项目里的请求标签页共用 state.tabs（标签条、编辑器、响应区都是同一套），
 * 但**不写接口目录**：requestId 为空、isNew 为 false、fromCapture 为 true，
 * 关掉标签页就丢弃。同一个抓包条目已经开着就切过去，保留用户的编辑。
 *
 * @param {{key:string, kind:string, id:string, draft:Object, captured?:Object|null}} payload
 */
export function openCaptureTab(payload) {
  if (!payload || !payload.draft) return null;
  const tabId = 'cap:' + String(payload.key || '');
  state.nav = 'api';
  const existing = state.tabs.find((t) => t.id === tabId);
  if (existing) {
    activateTab(tabId);
    return existing;
  }
  const draft = clone(payload.draft);
  const captured = payload.captured ? clone(payload.captured) : null;
  const tab = {
    id: tabId,
    requestId: '',
    isNew: false,
    chooseDir: false,
    fromCapture: true,
    capture: {
      key: String(payload.key || ''),
      kind: payload.kind || 'raw',
      id: payload.id || '',
      captured,
      source: captured ? 'captured' : 'sent',
      sent: false,
    },
    draft,
    baseline: clone(draft),
    draftRev: 0,
    savedRev: 0,
    response: null, error: '', assertionResults: [], extractResults: [], scriptWrites: [], scriptWriteStatus: null, scriptWriteAt: 0, scriptRun: null,
  };
  state.tabs.push(tab);
  // 在 push 之后挂监听：拿响应式代理，草稿一改修订号 +1
  watchDraft(state.tabs[state.tabs.length - 1]);
  activateTab(tabId);
  return tab;
}

/** 关掉全部标签页，回到「什么都没打开」。 */
export function resetTabs() {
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
export async function saveTabNow(id, dirId) {
  const tab = state.tabs.find((t) => t.id === id);
  const project = activeProject.value;
  if (!tab || !project || tab.fromCapture) return false;
  if (!Array.isArray(project.requests)) project.requests = [];

  if (tab.isNew) {
    // 目录由外面定（「保存到哪个目录」那一步问来的）；不给就照草稿上的
    if (dirId !== undefined) tab.draft.dirId = dirId || '';
    // 新请求落到同级末尾：sort 得在这儿补 —— 序号取决于落库那一刻的同级现状
    if (typeof tab.draft.sort !== 'number') {
      tab.draft.sort = nextSort(project, tab.draft.dirId || '');
    }
    const sentDraftRev = tab.draftRev;
    const payload = clone(tab.draft);
    delete payload.rev;
    try {
      const res = await repo.createRequest(project.id, {
        request: payload,
        dirId: payload.dirId || '',
        sort: payload.sort,
      });
      const saved = res.request || payload;
      // 写回发起保存时的那个项目：等待期间用户切到别的项目也不能塞错地方
      if (!project.requests.some((r) => r.id === saved.id)) project.requests.push(saved);
      tab.isNew = false;
      tab.chooseDir = false;
      tab.baseRev = typeof saved.rev === 'number' ? saved.rev : tab.baseRev;
      tab.baseline = clone(payload);
      tab.savedRev = sentDraftRev;
      syncSeq(res.seq);
      return true;
    } catch (e) {
      reportWriteError(e, '保存请求失败');
      return false;
    }
  }

  const index = project.requests.findIndex((r) => r.id === tab.requestId);
  if (index < 0) return false;
  const current = project.requests[index];
  // 基准用打开草稿时的版本（外部改名挪目录后本地行 rev 变了也应同步 baseRev 的地方同步），
  // 不能用 live current.rev，否则多窗口同步刷新行版本后旧草稿会静默覆盖远端修改
  const baseRev = typeof tab.baseRev === 'number' ? tab.baseRev : current.rev;
  const sentDraftRev = tab.draftRev;
  const payload = clone(tab.draft);
  try {
    const res = await repo.updateRequest(tab.requestId, payload, baseRev);
    // 原地赋值，不换对象 —— 别处缓存的引用不悬空（写回的是已保存列表行，不动草稿）
    if (res.request) Object.assign(current, res.request);
    tab.baseRev = res.request && typeof res.request.rev === 'number' ? res.request.rev : tab.baseRev;
    // 对齐到「发出去的那一份」：等待期间用户继续输入的新内容仍保持脏标记
    tab.baseline = clone(payload);
    tab.savedRev = sentDraftRev;
    syncSeq(res.seq);
    return true;
  } catch (e) {
    reportWriteError(e, '保存请求失败');
    return false;
  }
}

/**
 * 把抓包载入的临时标签页转正：写进接口目录，成为项目里的一个普通请求。
 *
 * 临时标签页原本 requestId 为空、不落项目；保存时补一个真正的请求 id 和目录，
 * 把草稿整份放进 project.requests。标签页本身留着（不换对象），只把身份换成
 * 普通标签页：fromCapture 关掉、requestId 挂上新请求、基准对齐到当前草稿，
 * 之后「保存 / 关闭确认 / 再载入同一抓包条目」都按普通请求那套走。
 *
 * capture 那份数据保留：响应区还在摆抓包原始响应（发送后照旧切到重发结果）。
 *
 * @param {string} id 标签页 id
 * @param {string} [dirId] 存到哪个目录；不给就用草稿上的
 * @returns {Object|null} 落库后的请求
 */
async function saveCaptureTabNow(id, dirId) {
  const tab = state.tabs.find((t) => t.id === id);
  const project = activeProject.value;
  if (!tab || !project || !tab.fromCapture) return null;
  if (!Array.isArray(project.requests)) project.requests = [];

  const draft = tab.draft;
  const targetDir = dirId === undefined ? draft.dirId || '' : dirId || '';
  draft.id = 'req-' + uid();
  draft.dirId = targetDir;
  draft.sort = nextSort(project, targetDir);
  const payload = clone(draft);
  delete payload.rev;
  const sentDraftRev = tab.draftRev;
  let saved;
  try {
    const res = await repo.createRequest(project.id, {
      request: payload,
      dirId: targetDir,
      sort: payload.sort,
    });
    saved = res.request || payload;
    syncSeq(res.seq);
  } catch (e) {
    reportWriteError(e, '保存请求失败');
    return null;
  }
  if (!project.requests.some((r) => r.id === saved.id)) project.requests.push(saved);

  // 换掉 'cap:' 临时 id：否则之后再载入同一条抓包，会被当成「已开着」切到这个
  // 普通标签页上，开不出新的临时副本
  const oldId = tab.id;
  const newId = 'tab-' + uid();
  tab.id = newId;
  if (state.activeTabId === oldId) {
    state.activeTabId = newId;
    state.activeRequestId = saved.id;
  }
  tab.requestId = saved.id;
  tab.isNew = false;
  tab.chooseDir = false;
  tab.fromCapture = false;
  tab.baseRev = typeof saved.rev === 'number' ? saved.rev : undefined;
  tab.baseline = clone(payload);
  tab.savedRev = sentDraftRev;
  return saved;
}

/**
 * 抓包载入的临时标签页 → 保存到接口目录。
 *
 * 和凭空新建的请求一样先问「存到哪个目录」，选完才落库；取消就什么都不发生，
 * 标签页仍是临时请求。
 */
export function saveCaptureTab(id = state.activeTabId) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab || !tab.fromCapture) return;
  if (!activeProject.value) return;
  askSaveDir(tab);
}

/**
 * 问一句「存到哪个目录」。
 *
 * 只有**凭空新建**的请求和抓包载入的临时请求会走这条路 —— 它们保存前
 * 还没定落点；从某个目录的 ＋ 建的，落点早就定了，不该再问一遍。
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
    action: async (dirId) => {
      const ok = tab.fromCapture
        ? !!(await saveCaptureTabNow(tab.id, dirId))
        : await saveTabNow(tab.id, dirId);
      // 「保存并关闭」那条路：存成功才关 —— 失败时保留标签页和草稿
      if (ok && typeof after === 'function') after();
    },
  });
}

/**
 * 保存标签页（编辑器那个「保存」、关闭前那个「保存并关闭」）。
 *
 * 凭空新建的请求先问目录，答案回来才落库 —— 取消（点弹层外面 / Esc）就什么都没
 * 发生：标签页还开着，改动也还在。
 */
export async function saveTab(id = state.activeTabId) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return false;
  // 抓包临时标签页：Ctrl+S 等同于点横幅上的「保存到接口目录」
  if (tab.fromCapture) {
    saveCaptureTab(id);
    return false;
  }
  if (tab.isNew && tab.chooseDir) {
    askSaveDir(tab);
    return false;
  }
  return saveTabNow(id);
}

/** 批量保存走这个：不再逐个问目录（和「汇总问一次」同一个道理） */
async function saveTabQuiet(id) {
  return saveTabNow(id);
}

/**
 * 关标签页。有未提交的改动就先问一句 —— 三个出口缺一不可：
 *   只有「保存 / 取消」   → 想丢弃改动时无路可走
 *   只有「保存 / 不保存」 → 少一个反悔的机会
 */
export function closeTab(id) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  // 抓包载入的临时标签页不写盘，关掉就直接丢，不用问「保存 / 不保存」
  if (tab.fromCapture) {
    dropTab(id);
    return;
  }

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
    action: async () => {
      // 凭空新建的还得先问目录 —— 那种情况下「存」要等答案回来才发生，
      // 所以关也得排在后面，不能在这儿直接 dropTab
      const tab = state.tabs.find((t) => t.id === id);
      if (tab && tab.isNew && tab.chooseDir) {
        askSaveDir(tab, () => dropTab(tab.id));
        return;
      }
      // 先存再关：存失败（409 / 断网）绝不关标签页，保住草稿让用户处理
      if (await saveTab(id)) dropTab(id);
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

  const dirty = targets.filter((t) => !t.fromCapture && tabIsDirty(t));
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
    action: async () => {
      const targets = state.tabs.filter((t) => t.id !== exceptId);
      for (const t of targets) {
        // 存成功的才关；失败的留着标签页和草稿，不跟着一起丢
        if (await saveTabQuiet(t.id)) dropTab(t.id);
      }
    },
    thirdAction: () => {
      state.tabs.filter((t) => t.id !== exceptId).forEach((t) => dropTab(t.id));
    },
  });
}

