// ---------------------------------------------------------------------------
// 项目：新建 / 删除 / 复制 / 整包导出
//
// 写操作一律先调后端实体接口，成功后才改本地 state；失败本地不动。
// 项目包拼装与导入在 projectTransfer.js / projectImport.js。
// ---------------------------------------------------------------------------
import { downloadText, safeFileName } from '../download.js';
import { state } from './base.js';
import { handleCaptureProjectRemoved } from './capture.js';
import { askConfirm, askInput, plans, showToast } from './core.js';
import { openProject } from './nav.js';
import { loadProjectData, normalizeProject, reportWriteError, syncSeq } from './persist.js';
import { resetPlanTabs } from './plan.js';
import { buildProjectBundle } from './projectTransfer.js';
import * as repo from './repo.js';
import { resetTabs } from './tabs.js';

// ------------------------------- 项目 -------------------------------

export function createProject() {
  askInput('新建项目', '给这个项目起个名字：', '项目名称', '', async (name) => {
    const projectName = (name || '').trim() || `未命名项目 ${state.projects.length + 1}`;
    try {
      const res = await repo.createProject({ name: projectName, description: '还没有描述' });
      const project = normalizeProject(res.project);
      state.projects.push(project);
      syncSeq(res.seq);
      openProject(project.id);
    } catch (e) {
      reportWriteError(e, '新建项目失败');
    }
  });
}

export function removeProject(id) {
  const project = state.projects.find((p) => p.id === id);
  if (!project) return;
  const dirCount = (project.dirs || []).length;
  const reqCount = (project.requests || []).length;
  const countText =
    reqCount || dirCount
      ? `它下面的 ${dirCount} 个目录和 ${reqCount} 个请求都会一起删掉。`
      : '它名下的环境、历史和运行记录也会一起删掉。';
  askConfirm('删除项目', `确定删除项目「${project.name}」吗？${countText}`, async () => {
    if (!state.projects.some((p) => p.id === id)) return;
    try {
      // 一个事务级联删掉项目与全部附属数据（后端同时叫停正在跑的任务）
      await repo.deleteProject(id, project.rev);
    } catch (e) {
      // 后端没删成功，界面保持原样
      reportWriteError(e, '删除项目失败');
      return;
    }

    const index = state.projects.findIndex((p) => p.id === id);
    if (index >= 0) state.projects.splice(index, 1);

    // 环境是项目的：项目没了，它名下那套环境和账号一起删。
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

    const planIds = new Set([
      ...(project.plans || []).map((pl) => pl.id),
      ...state.planTabs.filter((t) => t && t.planId).map((t) => t.planId),
    ]);
    handleCaptureProjectRemoved(id);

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
      state.activePlanTabId = '';
      state.activeStepId = '';
      state.planRun = null;
      state.planRunCache = {};
    }
  });
}

// ------------------------------- 项目文件：完整备份 -------------------------------

export function duplicateProject(projectId) {
  const source = state.projects.find((p) => p.id === projectId);
  if (!source) return;

  askInput('复制项目', '新项目的名字：', '项目名称', `${source.name} copy`, async (name) => {
    const projectName = (name || '').trim() || `${source.name} copy`;
    try {
      // 后端整份复制：实体全部换新 id（接口 / 目录 / 方案 / 步骤 / 脚本 / 环境），运行记录不带
      const res = await repo.duplicateProject(projectId, { name: projectName });
      const project = normalizeProject(res.project);
      state.projects.push(project);
      syncSeq(res.seq);
      // 复制出来的环境要拉回来（新项目一进去就该有自己的一套）
      await loadProjectData(project.id);
    } catch (e) {
      reportWriteError(e, '复制项目失败');
    }
  }, '保存');
}

/**
 * 导出一个项目的完整 JSON：接口树 + 方案 + 环境变量 + 历次运行记录 + 该项目的历史。
 */
export async function exportProject(projectId) {
  if (!state.projects.some((p) => p.id === projectId)) return;
  try {
    // 直接从后端读该项目的完整正文与完整环境（含 groups/users）：
    // 未激活项目在会话缓存里只是摘要（环境甚至没有分组变量），拼包不能拿缓存凑数
    const [projRes, envRes, planRuns, history] = await Promise.all([
      repo.getProject(projectId),
      repo.listEnvironments(projectId),
      fetchRunsOfProject(projectId),
      fetchHistoryOfProject(projectId),
    ]);
    const freshProject = normalizeProject(projRes.project);
    const fullEnvs = Array.isArray(envRes.environments) ? envRes.environments : [];
    const payload = buildProjectBundle(projectId, {
      project: freshProject,
      environments: fullEnvs,
      planRuns,
      history,
    });
    if (!payload) return;
    const filename = `${safeFileName(payload.project.name) || 'project'}.posmax.json`;
    downloadText(filename, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
  } catch (e) {
    reportWriteError(e, '导出项目失败');
  }
}

async function fetchRunsOfProject(projectId) {
  const res = await fetch(`/api/plan-runs?projectId=${encodeURIComponent(projectId)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.runs || typeof data.runs !== 'object') {
    throw new Error(data.error || `读取运行记录失败（HTTP ${res.status}），已取消导出，避免导出缺记录的项目包`);
  }
  return data.runs;
}

async function fetchHistoryOfProject(projectId) {
  const res = await fetch(`/api/history?projectId=${encodeURIComponent(projectId)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !Array.isArray(data.entries)) {
    throw new Error(data.error || `读取历史失败（HTTP ${res.status}），已取消导出，避免导出缺历史的项目包`);
  }
  return data.entries;
}
