// ---------------------------------------------------------------------------
// 脚本解析的唯一规则（纯函数，不 import store，避免循环依赖）
//
// 与 backend/script_source.py 的 script_of 一一对应：
//   1. 引用了公共脚本（preScriptId / postScriptId）：
//      优先取本请求里的本地草稿 scriptDrafts[id]（字符串）；
//      草稿缺失时取公共脚本库 publicScripts 里的本体 item.script；
//      库也找不到该 id 时回落到请求自定义脚本。
//   2. 未引用公共脚本：取 request.script（前置）/ request.afterScript（后置）。
//
// 发送、单独运行脚本、方案调度依赖分析、变量漏配盘点都必须走这里，
// 不再各写一份（曾经的 planSteps.scriptTextOf 只认草稿、缺草稿就返回空串）。
// ---------------------------------------------------------------------------

/**
 * @param {Object} request
 * @param {'pre'|'post'} [phase]
 * @param {Array} [publicScripts] 当前项目的公共脚本库数组
 * @returns {string}
 */
export function scriptSourceOf(request, phase = 'pre', publicScripts = []) {
  if (!request || typeof request !== 'object') return '';
  const post = phase === 'post';
  const id = post ? request.postScriptId : request.preScriptId;
  if (id) {
    const drafts = request.scriptDrafts;
    if (drafts && typeof drafts[id] === 'string') return drafts[id];
    const item = (publicScripts || []).find((s) => s && s.id === id);
    if (item) return String(item.script || '');
  }
  return String((post ? request.afterScript : request.script) || '');
}
