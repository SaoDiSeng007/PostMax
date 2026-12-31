// ---------------------------------------------------------------------------
// 后端实体接口薄封装（frontend/js/store/http.js 之上的一层）
//
// 一个函数对应一个接口，参数 / 返回值形状与 backend/routes_data.py 一致。
// 这里不碰 state：更新本地数据由调用方在成功后做。
// ---------------------------------------------------------------------------
import { requestJson } from './http.js';

const enc = encodeURIComponent;

function revQuery(baseRev) {
  return baseRev === undefined || baseRev === null ? '' : `?baseRev=${encodeURIComponent(baseRev)}`;
}

// ---- 启动 / 读取 / 变更流 ----
export const bootstrap = () => requestJson('/api/bootstrap');
export const getProject = (pid) => requestJson(`/api/projects/${enc(pid)}`);
export const listChanges = (since = 0, projectId = '', limit = 500) => {
  const qs = new URLSearchParams();
  qs.set('since', String(since || 0));
  if (projectId) qs.set('projectId', projectId);
  if (limit) qs.set('limit', String(limit));
  return requestJson(`/api/changes?${qs.toString()}`);
};

// ---- 项目 ----
export const createProject = (payload) => requestJson('/api/projects', { method: 'POST', body: payload });
export const updateProject = (pid, patch) =>
  requestJson(`/api/projects/${enc(pid)}`, { method: 'PATCH', body: patch });
export const deleteProject = (pid, baseRev) =>
  requestJson(`/api/projects/${enc(pid)}${revQuery(baseRev)}`, { method: 'DELETE' });
export const duplicateProject = (pid, payload = {}) =>
  requestJson(`/api/projects/${enc(pid)}/duplicate`, { method: 'POST', body: payload });
export const importProject = (payload) =>
  requestJson('/api/projects/import', { method: 'POST', body: payload });
export const replaceProjectContent = (pid, payload) =>
  requestJson(`/api/projects/${enc(pid)}/content`, { method: 'PUT', body: payload });

// ---- 目录 / 接口 ----
export const createDir = (pid, payload) =>
  requestJson(`/api/projects/${enc(pid)}/dirs`, { method: 'POST', body: payload });
export const updateDir = (did, patch) =>
  requestJson(`/api/dirs/${enc(did)}`, { method: 'PATCH', body: patch });
export const deleteDir = (did, baseRev) =>
  requestJson(`/api/dirs/${enc(did)}${revQuery(baseRev)}`, { method: 'DELETE' });
export const createRequest = (pid, payload) =>
  requestJson(`/api/projects/${enc(pid)}/requests`, { method: 'POST', body: payload });
export const updateRequest = (rid, request, baseRev) =>
  requestJson(`/api/requests/${enc(rid)}`, { method: 'PUT', body: { request, baseRev } });
export const deleteRequest = (rid, baseRev) =>
  requestJson(`/api/requests/${enc(rid)}${revQuery(baseRev)}`, { method: 'DELETE' });
export const moveTree = (pid, payload) =>
  requestJson(`/api/projects/${enc(pid)}/tree/move`, { method: 'POST', body: payload });
export const deleteTree = (pid, payload) =>
  requestJson(`/api/projects/${enc(pid)}/tree/delete`, { method: 'POST', body: payload });

// ---- 方案 / 方案目录 ----
export const createPlan = (pid, plan) =>
  requestJson(`/api/projects/${enc(pid)}/plans`, { method: 'POST', body: plan });
export const savePlan = (planId, plan, baseRev) =>
  requestJson(`/api/plans/${enc(planId)}`, { method: 'PUT', body: { plan, baseRev } });
export const getPlan = (planId) => requestJson(`/api/plans/${enc(planId)}`);
export const updatePlanMeta = (planId, patch) =>
  requestJson(`/api/plans/${enc(planId)}`, { method: 'PATCH', body: patch });
export const savePlanData = (planId, data, dataLimit) =>
  requestJson(`/api/plans/${enc(planId)}/data`, {
    method: 'PATCH',
    body: dataLimit === undefined ? { data } : { data, dataLimit },
  });
export const deletePlan = (planId, baseRev) =>
  requestJson(`/api/plans/${enc(planId)}${revQuery(baseRev)}`, { method: 'DELETE' });
export const createPlanGroup = (pid, payload) =>
  requestJson(`/api/projects/${enc(pid)}/plan-groups`, { method: 'POST', body: payload });
export const updatePlanGroup = (gid, patch) =>
  requestJson(`/api/plan-groups/${enc(gid)}`, { method: 'PATCH', body: patch });
export const deletePlanGroup = (gid, baseRev) =>
  requestJson(`/api/plan-groups/${enc(gid)}${revQuery(baseRev)}`, { method: 'DELETE' });

// ---- 环境 / 偏好 / 公共脚本 ----
export const listEnvironments = (pid) => requestJson(`/api/projects/${enc(pid)}/environments`);
export const createEnvironment = (pid, env) =>
  requestJson(`/api/projects/${enc(pid)}/environments`, { method: 'POST', body: { env } });
export const saveEnvironment = (eid, env, baseRev) =>
  requestJson(`/api/environments/${enc(eid)}`, { method: 'PUT', body: { env, baseRev } });
export const deleteEnvironment = (eid, baseRev) =>
  requestJson(`/api/environments/${enc(eid)}${revQuery(baseRev)}`, { method: 'DELETE' });
export const getPrefs = () => requestJson('/api/prefs');
export const savePrefs = (patch) => requestJson('/api/prefs', { method: 'PUT', body: patch });
export const createScript = (pid, payload) =>
  requestJson(`/api/projects/${enc(pid)}/scripts`, { method: 'POST', body: payload });
export const updateScript = (sid, patch) =>
  requestJson(`/api/scripts/${enc(sid)}`, { method: 'PUT', body: patch });
export const deleteScript = (sid, baseRev) =>
  requestJson(`/api/scripts/${enc(sid)}${revQuery(baseRev)}`, { method: 'DELETE' });
