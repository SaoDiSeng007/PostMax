// ---------------------------------------------------------------------------
// 视图切换与导航：项目列表 / 工作区 / 环境页 / 设置页
// ---------------------------------------------------------------------------
import { state } from './base.js';
import { ensureActiveEnvValid, ensureActiveUserValid } from './core.js';
import { applyRememberedEnv, lastEnvByProject, pickUserForEnv } from './env.js';
import { loadHistory } from './history.js';
import { loadProjectData } from './persist.js';
import { resetPlanTabs } from './plan.js';
import { refreshPlanRuns } from './planRunner.js';
import { resetTabs } from './tabs.js';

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
  // 项目整包（目录 / 接口 / 方案 / 脚本）与环境正文按需从后端拉一次；
  // 拉回来后再恢复这个项目上次选的环境 / 账号（环境正文这时才到手上）
  return Promise.resolve(loadProjectData(id)).then(() => {
    if (state.activeProjectId !== id) return;
    applyRememberedEnv(id);
    ensureActiveEnvValid();
    ensureActiveUserValid();
  });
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

