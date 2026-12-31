// ---------------------------------------------------------------------------
// 项目文件导入入口：导入成新项目 / 并入当前项目
//
// 从 store.js 拆出来（openapiImport 也要用它）。依赖单向：core / projectTransfer。
// ---------------------------------------------------------------------------
import { clone, state } from './base.js';
import { parseProjectFile } from '../projectFile.js';
import { describeImport, importAsNewProject, importIntoProject } from './projectTransfer.js';
import { tabIsDirty } from './tabState.js';
import { planTabIsDirty } from './plan.js';
import {
  activeProject,
  askAlert,
  ensureActiveEnvValid,
  ensureActiveUserValid,
} from './core.js';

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
    refreshPlanTabsAfterImport(result.touchedPlanIds);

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
    // 用户手改未存的草稿不能被导入静默覆盖；只刷新干净标签页并同步行乐观锁基准
    if (!wanted.has(tab.requestId) || tabIsDirty(tab)) return;
    const request = (project.requests || []).find((r) => r.id === tab.requestId);
    if (!request) return;
    tab.draft = clone(request);
    tab.baseline = clone(request);
    tab.isNew = false;
    tab.baseRev = request.rev;
    tab.savedRev = tab.draftRev;
  });
}

/** 导入覆盖到的方案同样刷新干净的已开标签页（正文、测试数据与乐观锁 planRev 一起对齐） */
function refreshPlanTabsAfterImport(planIds) {
  if (!planIds || !planIds.length) return;
  const project = activeProject.value;
  if (!project) return;
  const wanted = new Set(planIds);
  state.planTabs.forEach((tab) => {
    if (!wanted.has(tab.planId) || planTabIsDirty(tab)) return;
    const plan = (project.plans || []).find((p) => p.id === tab.planId);
    if (!plan) return;
    tab.draft = clone(plan);
    tab.baseline = clone(plan);
    tab.planRev = typeof plan.rev === 'number' ? plan.rev : undefined;
    tab.savedRev = tab.draftRev;
  });
}
