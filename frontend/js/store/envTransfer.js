// ---------------------------------------------------------------------------
// 环境的搬运
//
// 为什么单独一个模块：同一件事以前在四个地方各写了一遍 —— 复制项目时抄一套、
// 导出 OpenAPI 时序列化一份、导入 OpenAPI 时按名字还原一份、导出 / 导入项目包
// 干脆没做。四处各写各的，「同名环境怎么办 / 运行时值带不带 / 保留分组 id 怎么还原」
// 这些规则必然慢慢分叉，最后是「同一个文件从不同入口导进来结果不一样」。
//
// 这里只做数据的搬运，不 import store：目标数组由调用方传进来，
// 于是能直接写单测，也不会掺进 store 那堆循环引用里。
//
// 两种语义，别混：
//   bundleEnvironments      导出用 —— 写成「按名字、不带 id」的文件形状
//   mergeBundleEnvironments 导入用 —— 落到某个项目下，同名就地更新
//   cloneEnvironmentsForProject 复制项目用 —— 整份复制，含运行时值
// ---------------------------------------------------------------------------
import { clone, uid } from './base.js';

/**
 * 「基础配置」按名字还原 id。
 *
 * g-base 是环境页的约定（见 store.js 的 createEnv），它不是自动分组，所以存档里
 * 会一直留着这个 id。导出时 id 不进文件，导入时不按名字还原的话，同一个分组
 * 会变成 g-a1b2c3 —— 老存档里指它的地方（比如手写的脚本）就对不上了。
 */
const RESERVED_ENV_GROUP_IDS = { 基础配置: 'g-base' };

/**
 * 变量行：只留两条真数据 + 一个停用标记。
 *
 * 和 openapiExport.cleanVars 同一套规矩：停用的行写 `enabled: false`，
 * 启用的行**不写这个字段** —— 手写 / 别的工具生成的文件里没有 enabled 时按启用算。
 */
export function cleanVars(rows) {
  return (rows || [])
    .filter((v) => String(v?.key ?? '').trim())
    .map((v) => {
      const row = {
        key: String(v.key).trim(),
        value: v.value === undefined || v.value === null ? '' : String(v.value),
      };
      if (v.enabled === false) row.enabled = false;
      return row;
    });
}

/**
 * 导入侧变量行：落库 / 进 state 的行必须显式带 `enabled` 布尔值。
 *
 * 不能复用导出用的 cleanVars：导出为了文件干净，启用行会省略 enabled，
 * 而 envVars 过滤只看 `v.enabled !== false`（部分旧路径看 `v.enabled`），
 * 更关键的是后续编辑/快照与启用开关都以布尔字段为准。这里统一补齐。
 */
function toImportedVars(rows) {
  return (rows || [])
    .filter((v) => v && String(v.key ?? '').trim())
    .map((v) => ({
      key: String(v.key).trim(),
      value: v.value === undefined || v.value === null ? '' : String(v.value),
      enabled: v.enabled !== false,
    }));
}

/**
 * 环境 → 项目包里的形状：**按名字，不带任何 id**。
 *
 * id 是这台机器上的东西，写进文件换台机器就没有意义了；名字才是用户认得的锚点，
 * 也是「导入后能不能对回原处」唯一的依据（方案里记的也是 envName / userName）。
 *
 * `runtime` 是脚本 env.set() / 声明式提取写出来的值，属于**跑出来的产物**：
 * 搬过去往往已经过期（token 早失效），体积还不小，所以不写进文件。
 * 真要保它，导出前自己复制一份项目即可（duplicateProject 走的是另一条路）。
 */
export function bundleEnvironments(list) {
  return (list || [])
    .filter((env) => env && String(env.name || '').trim())
    .map((env) => ({
      name: String(env.name).trim(),
      groups: (env.groups || [])
        .filter((g) => g && String(g.name || '').trim())
        .map((g) => ({ name: String(g.name).trim(), vars: cleanVars(g.vars) })),
      users: (env.users || [])
        .filter((u) => u && String(u.name || '').trim())
        .map((u) => ({ name: String(u.name).trim(), vars: cleanVars(u.vars) })),
    }));
}

/**
 * 把包里的环境落到 `target`（通常是 state.environments）里的某个项目下。
 *
 * 匹配范围**只有本项目**：项目 A 的「测试」和项目 B 的「测试」是两回事，
 * 拿一份包去覆盖另一个项目的同名环境，是最容易造成「别人的 token 不见了」的写法。
 *
 * 命中同名时：
 *   · 环境 id 沿用（指着它的地方不用改）；
 *   · 分组整体换成包里的（分组没有稳定身份，只能按名字对，索性整份换）；
 *   · 账号按名字对上就沿用 id，并且**保留本地已有的 runtime** ——
 *     运行时值不在包里，不特意留着的话，反复导同一份包会把人家的 token 清光。
 *
 * @returns {{created:number, updated:number, envByName:Map<string,Object>, warnings:string[]}}
 */
export function mergeBundleEnvironments({ list, projectId, target, keepRuntime = true }) {
  const out = { created: 0, updated: 0, envByName: new Map(), warnings: [] };
  if (!Array.isArray(list) || !list.length) return out;

  const mine = (target || []).filter((e) => e && e.projectId === projectId);
  const taken = new Set();

  list.forEach((raw) => {
    const name = String(raw?.name || '').trim();
    if (!name) return;
    // 包里有重名环境：只认第一份。两份同名硬并成一份，用户看到的就是"少了一个环境"
    if (out.envByName.has(name) || taken.has(name)) {
      out.warnings.push(`包里有两个同名环境「${name}」，只导入了第一份`);
      return;
    }
    taken.add(name);

    const existing = mine.find((e) => e.name === name) || null;

    const usedGroupIds = new Set();
    const groups = (raw.groups || [])
      .filter((g) => g && String(g.name || '').trim())
      .map((g) => {
        const groupName = String(g.name).trim();
        const reserved = RESERVED_ENV_GROUP_IDS[groupName];
        const id = reserved && !usedGroupIds.has(reserved) ? reserved : 'g-' + uid();
        usedGroupIds.add(id);
        return { id, name: groupName, vars: toImportedVars(g.vars) };
      });

    const oldUsers = existing?.users || [];
    const usedUserIds = new Set();
    const users = (raw.users || [])
      .filter((u) => u && String(u.name || '').trim())
      .map((u) => {
        const userName = String(u.name).trim();
        const hit = oldUsers.find((x) => x.name === userName && !usedUserIds.has(x.id));
        const id = hit ? hit.id : 'u-' + uid();
        usedUserIds.add(id);
        const row = { id, name: userName, vars: toImportedVars(u.vars) };
        // 跑出来的值不在包里，本地有就留着 —— 这是「重复导入不清 token」的关键
        if (keepRuntime && hit && hit.runtime) row.runtime = clone(hit.runtime);
        return row;
      });

    let env = existing;
    if (env) {
      env.groups = groups;
      env.users = users;
      out.updated += 1;
    } else {
      env = { id: 'env-' + uid(), projectId, name, groups, users };
      (target || []).push(env);
      out.created += 1;
    }
    out.envByName.set(name, env);
  });

  return out;
}

/**
 * 整份复制一套环境给另一个项目（复制项目用）。
 *
 * 和导入不同：这是「同一台机器上开一份副本」，所以运行时值也跟着走
 * （用户刚跑出来的 token 在副本里接着能用），id 全部换新。
 *
 * @returns {{environments:Array, envIdMap:Object, userIdMap:Object}}
 *   两张 id 映射给方案用：方案里记的是旧环境 / 旧账号 id
 */
export function cloneEnvironmentsForProject(list, projectId) {
  const environments = [];
  const envIdMap = {};
  const userIdMap = {};

  (list || []).forEach((env) => {
    if (!env) return;
    const copy = clone(env);
    copy.id = 'env-' + uid();
    copy.projectId = projectId;
    envIdMap[env.id] = copy.id;
    copy.users = (copy.users || []).map((u) => {
      userIdMap[u.id] = 'u-' + uid();
      return { ...u, id: userIdMap[u.id], vars: clone(u.vars || []) };
    });
    environments.push(copy);
  });

  return { environments, envIdMap, userIdMap };
}

/**
 * 方案里的环境引用：把文件里的 `envName / userName` 换成这台机器上的 id。
 *
 * 导出时特意只写名字（见 bundleEnvironments 上面那段）—— 于是换机器、换数据库之后
 * 只要环境名还在，方案就还能自己找回该用哪套环境和哪个账号。
 * 对不上的**置空**，而不是留一个指向空气的 id：空 id 会让运行页回退到「当前环境」，
 * 留个死 id 则是"变量一个都取不到、又看不出为什么"。
 *
 * @param {Array} plans 只传**这次导入涉及到的**方案，别把整个项目塞进来 ——
 *   本地方案没有 envName 字段，一起过一遍会被清成空
 * @returns {number} 对不上环境的方案数
 */
export function applyPlanEnvRefs(plans, envByName) {
  let unresolved = 0;
  (plans || []).forEach((plan) => {
    if (!plan || typeof plan !== 'object') return;
    const envName = String(plan.envName || '').trim();
    const userName = String(plan.userName || '').trim();
    const env = envName ? envByName.get(envName) : null;
    plan.envId = env ? env.id : '';
    const user =
      env && userName ? (env.users || []).find((u) => u.name === userName) : null;
    plan.userId = user ? user.id : '';
    // 名字只是文件里的中间态，落库之后不该留在项目数据里
    delete plan.envName;
    delete plan.userName;
    if (envName && !env) unresolved += 1;
  });
  return unresolved;
}
