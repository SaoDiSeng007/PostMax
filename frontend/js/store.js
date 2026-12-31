// ---------------------------------------------------------------------------
// 全局状态与数据操作（barrel）
//
// 这里只有「数据」和「改数据的方法」，不碰 DOM、不碰视图。
// 页面骨架和模板在 main.js，拖拽 / 快捷键这类视图行为在 ui.js。
//
// 具体实现按功能拆在 store/ 下，这里统一 re-export，界面与测试的导入路径不变：
//   base.js          状态容器（state / clone / uid / SCHEMA_VERSION）
//   core.js          会话态、标签页辅助、确认框 / toast / 控制台
//   persist.js       落盘（读档 / 防抖保存 / 冲突处理）
//   selection.js     批量勾选
//   tree.js          接口树派生 + 请求 / 目录操作
//   tabState.js      标签页脏判定与草稿同步
//   tabs.js          请求标签页与抓包临时页签
//   publicScript.js  公共脚本
//   env.js           环境 / 账号与变量表
//   nav.js           视图切换与导航
//   projects.js      项目新建 / 删除 / 复制 / 整包导出
//   plan.js          自动化方案
//   planRunner.js    方案运行引擎
//   exportDialog.js  导出接口文档
//   history.js       历史记录 / 方案运行记录
//   send.js          发请求流水线
//   capture.js       抓包（含临时页签的数据侧）
//   openapiImport.js / projectImport.js  导入
// ---------------------------------------------------------------------------
import { startPersistence } from './store/persist.js';

// 状态容器、core、落盘与导入的入口保持原样
export { SCHEMA_VERSION, clone, state, uid } from './store/base.js';
export { importProjectFile } from './store/projectImport.js';
export {
  AUTO_GROUP_IDS,
  RESERVED_GROUP_NAME_TO_ID,
  activeEnv,
  activePlanTab,
  activeProject,
  activeRequest,
  activeTab,
  activeUser,
  activateTab,
  allRequests,
  askAlert,
  askConfirm,
  askInput,
  clearConsole,
  clearToast,
  closeConfirm,
  confirmThird,
  confirmYes,
  consoleLog,
  dropPlanTab,
  dropTabsOf,
  ensureActiveEnvValid,
  ensureActiveUserValid,
  openRequest,
  planDraft,
  plans,
  projectEnvironments,
  pushConsole,
  showToast,
  stepChanged,
  stepSourceMissing,
} from './store/core.js';
export {
  flushSave,
  loadState,
  reloadFromDisk,
  resolveConflictKeepMine,
  saveState,
  syncState,
} from './store/persist.js';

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

export { importPreview, readOpenApiFile, confirmImport, closeImport } from "./store/openapiImport.js";

// 以下按功能模块 re-export
export {
  clearPickedRequests,
  pickedDirIds,
  pickedRequestIds,
  pickRequests,
  toggleDirSelfPick,
  toggleRequestPick,
} from './store/selection.js';
export {
  dirtyRequestIds,
  tabCanSave,
  tabIsDirty,
} from './store/tabState.js';
export {
  collapseAllDirs,
  createDir,
  createFirstRequest,
  createRequest,
  duplicateRequest,
  interfaceTree,
  moveNodes,
  removeDir,
  removePickedNodes,
  removeRequest,
  renameDir,
  renameRequest,
  requestCount,
  requestMatches,
  requestsUnderEach,
  selectableRequestIds,
  selectRequest,
  toggleDir,
  toggleUngrouped,
} from './store/tree.js';
export {
  closeAllTabs,
  closeTab,
  openCaptureTab,
  saveCaptureTab,
  saveTab,
} from './store/tabs.js';
export {
  checkoutPublicScript,
  commitPublicScript,
  createPublicScript,
  projectVarDecls,
  publicScriptOf,
  publicScripts,
  removePublicScript,
  renamePublicScript,
  savePublicScriptEdit,
  scriptOf,
} from './store/publicScript.js';
export {
  createEnv,
  createUser,
  envVars,
  envVarsOf,
  removeEnv,
  removeGroup,
  removeUser,
  renameEnv,
  renameGroup,
  renameUser,
  resolvePlanEnvUser,
  selectEnv,
  selectUser,
  userRuntime,
  userRuntimeGroups,
  vars,
  varsOf,
} from './store/env.js';
export {
  backToProjects,
  closeEnvPage,
  closeSettings,
  openEnvPage,
  openProject,
  openSettings,
  selectWorkbenchTool,
  setNav,
  toggleNav,
} from './store/nav.js';
export {
  createProject,
  duplicateProject,
  exportProject,
  removeProject,
} from './store/projects.js';
export {
  activatePlanTab,
  activeStep,
  addBlankStep,
  addStepsToPlan,
  clearPlanData,
  closePlanTab,
  closeStepPicker,
  createPlan,
  createPlanData,
  createPlanGroup,
  duplicatePlan,
  importPlanData,
  MAX_CONCURRENCY,
  MAX_RETRY,
  moveStep,
  openPlanTab,
  openStepPicker,
  planConcurrency,
  planDataColumns,
  planDataLimit,
  planDataRows,
  planDataScope,
  planGroupTree,
  planInterval,
  planIsDirty,
  planRetry,
  planTabIsDirty,
  planTimeoutMs,
  planTree,
  planVarMap,
  removePlan,
  removePlanGroup,
  removeStep,
  removeSteps,
  renamePlan,
  renamePlanGroup,
  RETRY_GAP_MS,
  savePlanTab,
  selectStep,
  setPlanData,
  setPlanDataLimit,
  setPlanEnv,
  setPlanGroup,
  setPlanOnError,
  setPlanRunOptions,
  setPlanUser,
  setPlanVars,
  setStepRepeat,
  setStepView,
  syncAllSteps,
  syncStep,
  togglePlanGroup,
  togglePlanSection,
  toggleStep,
} from './store/plan.js';
export {
  closeExport,
  exportDialog,
  openExport,
  runExport,
} from './store/exportDialog.js';
export {
  activeHistory,
  attachScriptRun,
  clearHistory,
  clearPlanRunHistory,
  historyChecks,
  loadHistory,
  openHistory,
} from './store/history.js';
export {
  resendHistory,
  runActiveScript,
  sendRequest,
  stopHistorySend,
  stopSend,
  unresolvedBeforeSend,
} from './store/send.js';
export {
  EMPTY_STEP_DEBUG,
  planStepDebugOf,
  sendPlanStep,
  stepDebugKey,
  stepDebugVars,
  stopPlanStep,
} from './store/stepDebug.js';

// 落盘 watcher 在 persist 里定义、在这里注册：模块走到这一行时，所有子模块都已初始化
// （state / planDraft 都已就绪），watch 的首次取值不会踩 TDZ。
startPersistence();
