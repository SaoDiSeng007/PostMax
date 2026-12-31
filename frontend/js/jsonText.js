/**
 * 把一段文本当 JSON 解析，解析不出来就返回 undefined。
 *
 * 三处展示各写过一遍 try/catch：响应面板（:parsed）、历史详情（:parsed）、
 * 方案报告（:parsedResp）。顺带统一了判空 —— 方案报告那处是直接读
 * `response.body`，response 为 null 时靠 catch 兜住，看着能用，其实是侥幸。
 */

// 单槽缓存：一次渲染里 BodyView（parsed / pretty / tooLarge）与 useJsonSearch 会先后
// 用同一个 text 调用本函数，缓存最后一次结果避免同一份大响应重复 JSON.parse 4 次。
// 只保留 1 份引用，不会随着响应数量无限囤积内存。
let cachedText = null;
let cachedValue;

/** @returns 解析出来的值；不是 JSON 文本（或空）时 undefined */
export function parseJsonText(text) {
  if (typeof text !== 'string' || !text) return undefined;
  if (text === cachedText) return cachedValue;
  try {
    cachedValue = JSON.parse(text);
  } catch {
    cachedValue = undefined;
  }
  cachedText = text;
  return cachedValue;
}
