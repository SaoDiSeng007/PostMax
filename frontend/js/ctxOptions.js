/**
 * 「环境 / 账号」选择器的候选表。
 *
 * 顶栏那两颗胶囊和方案右栏那两颗是同一个东西，只是摆的地方不同 ——
 * 拼小字（几个变量、几个账号）的规则必须一致，否则同一份数据在两处显示得不一样。
 * 所以这件事只在这里写一遍，两边都调它。
 *
 * 小字只拼**非零**的那几段：账号一条变量都没有时写「0 变量」，
 * 读起来像"这个账号是坏的"，其实只是没配而已 —— 干脆不写。
 */

/** @returns {{id: string, name: string, note: string}[]} */
export function envChoices(environments) {
  return (environments || []).map((e) => {
    const vars = (e.groups || []).reduce((n, g) => n + (g.vars || []).length, 0);
    const users = (e.users || []).length;
    const parts = [];
    if (vars) parts.push(`${vars} 变量`);
    if (users) parts.push(`${users} 账号`);
    return { id: e.id, name: e.name, note: parts.join(' · ') };
  });
}

/** @returns {{id: string, name: string, note: string}[]} */
export function userChoices(users) {
  return (users || []).map((u) => {
    const vars = (u.vars || []).length;
    return { id: u.id, name: u.name, note: vars ? `${vars} 变量` : '' };
  });
}
