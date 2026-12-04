// ---------------------------------------------------------------------------
// 「JSON 展示」这一档：把服务端那段文本格式化成缩进对齐、带语法着色的 JSON。
//
// 和 Raw 分工清楚：Raw 一个字都不动（空格、换行、字段顺序原样留着），
// JSON 视图则是重新序列化过的**看法**，只用来读，复制出去也不影响原文。
// 树形「展开折叠」是第三档，仍由 JsonNode 负责。
// ---------------------------------------------------------------------------

import { parseJsonText } from './jsonText.js';
// 扫描器和编辑器高亮层共用一份（jsonScan.js）。它只上色、不改内容，
// 拼回去和输入一字不差 —— 拿来给只读的响应体着色正合适。
import { scanJson } from './jsonScan.js';

/**
 * 超过这个长度就不重新序列化了。
 * 响应体上限 10MB（见 backend/proxy.py），对着 10MB 再 stringify 一遍会在主线程
 * 卡很久；这时 JSON 档改显示原文并明说原因，树形视图另有行数预算可以照常看。
 */
export const JSON_VIEW_LIMIT = 1_000_000;

/**
 * 超过这个长度就只显示格式化文本、不再逐 token 上色。
 * 1MB 的 JSON 能扫出十几万个 token，全变成 `<span>` 节点铺进 DOM 比扫描本身
 * 更费；这时颜色让位给「不卡」，内容一个字不少，照旧能选中复制。
 */
export const JSON_COLOR_LIMIT = 300_000;

/** @returns {string|null} 格式化后的 JSON；不是 JSON / 太大时返回 null */
export function prettyJson(text) {
  const parsed = parseJsonText(text);
  if (parsed === undefined) return null;
  if (String(text).length > JSON_VIEW_LIMIT) return null;
  try {
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

/** 是合法 JSON，但大到不重新格式化（界面要说明，别让人以为是解析失败） */
export function tooLargeForJson(text) {
  return parseJsonText(text) !== undefined && String(text).length > JSON_VIEW_LIMIT;
}

const escapeHtml = (text) =>
  String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/**
 * 把一段 JSON 文本扫成安全的 HTML。
 *
 * 响应体来自被测服务，可能带 <script>；先转义再拼标签，顺序反了就是 XSS。
 * `scanJson` 认出的 {{变量}} token 在这里不当变量标色（那是编辑器的事），按普通文本输出。
 */
export function highlightJson(text) {
  const src = String(text ?? '');
  if (!src) return '';
  if (src.length > JSON_COLOR_LIMIT) return escapeHtml(src);
  return scanJson(src)
    .map((token) => {
      const safe = escapeHtml(token.text);
      return token.cls && token.cls !== 'var'
        ? `<span class="tk-${token.cls}">${safe}</span>`
        : safe;
    })
    .join('');
}
