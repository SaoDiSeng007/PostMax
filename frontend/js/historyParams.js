// ---------------------------------------------------------------------------
// 历史列表行上的参数摘要。
//
// 列表一行放不下整条地址：这里只把 Query 参数拼成一小截，完整 URL 仍在行的 title
// 和详情里（详情顶部另有「实际地址」一行，取的是当时真正发出去的那份）。
//
// 只放纯函数，界面和测试都从这一份出发，别在组件里再写一遍切串。
// ---------------------------------------------------------------------------

/** URL 解码只为了好读；解不开（半截 %xx）就原样留着，不擅自改掉发出的值 */
function decodePart(text) {
  try {
    return decodeURIComponent(String(text));
  } catch {
    return String(text);
  }
}

/** 把 `a=1&b=&a=2` 拆成一行一个，不丢空值也不合并同名 key */
function splitPairs(text) {
  return String(text || '')
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf('=');
      return {
        key: decodePart(at < 0 ? pair : pair.slice(0, at)),
        value: at < 0 ? '' : decodePart(pair.slice(at + 1)),
      };
    });
}

/** @returns {{key:string, value:string}[]} 实际发出 URL 上的 Query 参数 */
export function queryParamsOf(url) {
  const text = String(url || '');
  const qAt = text.indexOf('?');
  if (qAt < 0) return [];
  const hashAt = text.indexOf('#', qAt + 1);
  const query = text.slice(qAt + 1, hashAt < 0 ? undefined : hashAt);
  return query ? splitPairs(query) : [];
}

/** 左栏列表行上的一小截参数摘要，太长了截断，完整 URL 仍在 title 里 */
export function querySummary(url, limit = 48) {
  const rows = queryParamsOf(url);
  if (!rows.length) return '';
  const text = '?' + rows.map((r) => `${r.key}=${r.value}`).join('&');
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}
