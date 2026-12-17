// ---------------------------------------------------------------------------
// 鉴权的纯逻辑：拼脚本、合请求头
//
// 单独一个文件只为一件事：能直接测。store.js 背着整份响应式状态，而这两段
// 只认参数 —— 「鉴权脚本排在接口自己的脚本前面」「同名请求头接口优先」
// 这种规则，靠在界面上点一遍是试不出来的。
// ---------------------------------------------------------------------------

/**
 * 把引用的鉴权脚本和接口自己的前置脚本拼成一段。
 *
 * **鉴权在前**：它多半要先算出 sign / authorization 写进变量，接口自己的脚本
 * 才有得用。反过来拼的话，那段脚本读到的还是发送前的快照。
 *
 * 拼成一段而不是跑两趟，是因为沙箱里 env.set 写的东西同一段代码后面就读得到；
 * 跑两趟的话第二趟拿到的还是旧快照，得手动把 changes 并回去，白白多一层。
 *
 * @param {{name?:string, script?:string}|null} auth 引用的方案，没有就传 null
 * @param {string} ownScript 接口自己的前置脚本
 * @returns {string} 空串表示这一段压根没有要跑的，调用方据此跳过
 */
export function composePreScript(auth, ownScript) {
  const parts = [];

  if (auth && String(auth.script || '').trim()) {
    // 名字里的换行会把下面这行注释截断，先压平
    const name = String(auth.name || '').replace(/\s+/g, ' ');
    parts.push(`// ---- 鉴权：${name} ----\n${auth.script}`);
  }

  if (String(ownScript || '').trim()) {
    parts.push(`// ---- 本接口的前置脚本 ----\n${ownScript}`);
  }

  return parts.join('\n\n');
}

/**
 * 合并请求头：接口自己写的优先，鉴权方案只补它没有的那些。
 *
 * 为什么接口优先而不是方案优先：某个接口临时换一个 token 是合理需求，
 * 方案要是能把它盖回去，那次覆盖就是静默的 —— 界面上看不出发生过，
 * 只能靠抓包猜。
 *
 * 比较用大小写不敏感：HTTP 头名本来就不分大小写，接口里写 `authorization`、
 * 方案里写 `Authorization`，是同一个头。
 *
 * @param {Array<{key:string, value:string}>} own 接口自己的头
 * @param {Array<{key:string, value:string}>} extra 鉴权方案带的头
 * @returns {Array<{key:string, value:string}>} 新数组，不改动入参
 */
export function mergeAuthHeaders(own, extra) {
  const out = (own || []).slice();
  const taken = new Set(out.map((h) => String(h.key || '').toLowerCase()));

  (extra || []).forEach((h) => {
    const name = String(h.key || '').toLowerCase();
    // 空 key 的头发出去没有意义，还会把「已占用」名单搅乱
    if (!name || taken.has(name)) return;
    taken.add(name);
    out.push(h);
  });

  return out;
}
