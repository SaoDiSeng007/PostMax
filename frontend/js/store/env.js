// ---------------------------------------------------------------------------
// 环境 / 账号与当前生效的变量表
//
// 变量表覆盖顺序：环境级配置 → 当前用户认证信息 → 当前用户的运行时数据。
// 选中项按项目 / 环境记忆（会话级，不落盘）。
// ---------------------------------------------------------------------------
import { computed } from 'vue';
import { state, uid } from './base.js';
import { setCaptureDebugOpener, setCaptureVarsProvider } from './capture.js';
import { reportWriteError, syncSeq, trackLocalEnv } from './persist.js';
import * as repo from './repo.js';
import {
  AUTO_GROUP_IDS,
  activeEnv,
  askConfirm,
  askInput,
  projectEnvironments,
} from './core.js';
import { openCaptureTab } from './tabs.js';

/**
 * 每个项目上次选的环境（会话级，不落盘）。
 *
 * 不记的话：在 A 选了「生产」→ 切到 B（自动切到 B 的第一个）→ 切回 A，
 * 会掉回 A 的第一个「测试」。切来切去就选丢了，而顶栏只显示名字，
 * 很容易没注意就把请求发到了测试环境。
 */
export const lastEnvByProject = new Map();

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
export function pickUserForEnv(env) {
  const users = env?.users || [];
  const remembered = lastUserByEnv.get(env?.id);
  if (remembered && users.some((u) => u.id === remembered)) return remembered;
  return users[0]?.id || '';
}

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

/**
 * 环境配置里的变量 —— **不含**当前用户的认证信息。
 *
 * URL 栏用它：地址里该引用的永远是 baseUrl、版本号这类环境级配置；
 * token 之类的认证信息属于请求头，混进 URL 的候选里只会干扰。
 */
export function envVarsOf(env) {
  const out = {};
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
}

/**
 * 某个环境 + 账号下的生效变量表（不含方案变量 / 测试数据）。
 *
 * 与后端 plan_runner.snapshot_env_vars / vars_of_state 同口径：环境配置 →
 * 账号认证 → 账号运行时数据；userId 不属于这个环境时回落到第一个账号。
 */
export function varsOf(env, userId = '') {
  const out = { ...envVarsOf(env) };
  if (!env) return out;
  const users = env.users || [];
  const user = users.find((u) => u && u.id === userId) || users[0] || null;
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
}

/** 环境配置里的变量 —— **不含**当前用户的认证信息（URL 栏候选与步骤调试用）。 */
export const envVars = computed(() => envVarsOf(activeEnv.value));

/**
 * 当前生效的变量表，覆盖顺序就是「环境 → 用户 → 用户自己的运行时数据」。
 *
 * 第 3 层放在最后：本次运行是哪个用户跑出来的就该用哪个用户的值。切走用户后
 * 这一层整个不见，自然回落到手配的环境配置 —— 不会再拿到别人的运行时数据。
 */
export const vars = computed(() => varsOf(activeEnv.value, state.activeUserId));

/**
 * 方案运行 / 步骤调试实际用到的环境与账号。
 *
 * 优先级和方案运行（backend/jobs.py start_plan_run）一致：运行设置里的临时覆盖
 * （state.planEnvOverride / planUserOverride）→ 方案默认（plan.envId / userId）→
 * 当前选中环境 → 项目第一个环境；账号不属于环境时回落到该环境第一个账号。
 */
export function resolvePlanEnvUser(plan, projectId = state.activeProjectId) {
  const envs = projectId
    ? state.environments.filter((e) => e && e.projectId === projectId)
    : [];
  // 与方案运行一致：先看运行设置 / 方案默认指定的环境，找不到再回落当前环境 / 第一个
  const wantedEnv = state.planEnvOverride || plan?.envId || '';
  let env = wantedEnv ? envs.find((e) => e.id === wantedEnv) || null : null;
  if (!env) env = envs.find((e) => e.id === state.activeEnvId) || envs[0] || null;

  const users = (env?.users || []).filter(Boolean);
  let user = null;
  for (const wanted of [state.planUserOverride, plan?.userId]) {
    if (!wanted) continue;
    const hit = users.find((u) => u.id === wanted);
    if (hit) { user = hit; break; }
  }
  if (!user) user = users[0] || null;
  return { env, user };
}

// 抓包页重发也要用当前变量表（{{变量}} 与接口页同一份）；store/capture.js 不能
// 反向 import 这里（会成环），所以在定义好 vars 之后把取值函数注入过去。
setCaptureVarsProvider(() => vars.value);
// 抓包页的「载入请求」要在接口页开临时标签页：把 opener 注入给 capture.js（避免循环引用）
setCaptureDebugOpener(openCaptureTab);

// ------------------------------- 环境 -------------------------------

/** 进项目时把上次选的环境 / 账号恢复回来（环境正文加载完之后调） */
export function applyRememberedEnv(projectId) {
  const remembered = lastEnvByProject.get(projectId);
  if (!remembered) return;
  const env = projectEnvironments.value.find((e) => e.id === remembered);
  if (env) {
    state.activeEnvId = env.id;
    state.activeUserId = pickUserForEnv(env);
  }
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
  askInput('新建环境', '给这个环境起个名字：', '环境名称', '', async (name) => {
    const envName = (name || '').trim() || `新环境 ${projectEnvironments.value.length + 1}`;
    try {
      const res = await repo.createEnvironment(pid, { name: envName });
      const env = res.environment || res.env;
      state.environments.push(env);
      // 登记进 persist 的自动保存白名单和基线，否则后续改它的变量 / 用户永远不会落盘
      trackLocalEnv(state.environments[state.environments.length - 1]);
      state.activeEnvId = env.id;
      state.activeUserId = '';
      syncSeq(res.seq);
    } catch (e) {
      reportWriteError(e, '新建环境失败');
    }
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

  askConfirm('删除环境', `确定删除环境「${env.name}」及其全部变量和用户吗？`, async () => {
    const index = state.environments.findIndex((e) => e.id === id);
    if (index < 0) return;
    let res = null;
    try {
      res = await repo.deleteEnvironment(id, env.rev);
    } catch (e) {
      reportWriteError(e, '删除环境失败');
      return;
    }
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
      const next = res && res.prefs && typeof res.prefs.activeEnvId === 'string'
        ? res.prefs.activeEnvId
        : (projectEnvironments.value[0]?.id || '');
      state.activeEnvId = next;
      state.activeUserId = (res && res.prefs && res.prefs.activeUserId) || '';
      if (!state.activeUserId) {
        const first = projectEnvironments.value.find((e) => e.id === next);
        state.activeUserId = first?.users?.[0]?.id || '';
      }
    }
    syncSeq(res && res.seq);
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
