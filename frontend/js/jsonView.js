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
import { findTextMatches } from './searchText.js';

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

const wrapToken = (text, cls) => {
  const safe = escapeHtml(text);
  return cls && cls !== 'var' ? `<span class="tk-${cls}">${safe}</span>` : safe;
};

const markClass = (matchIndex, currentIndex) => (
  matchIndex === currentIndex ? 'jt-current' : 'jt-hit'
);

/**
 * 把一段纯文本转成安全 HTML，并在当前搜索关键词上套高亮标记。
 * Raw 档、以及大到跳过格式化的 JSON 原文都用它。
 */
export function highlightText(text, options = {}) {
  const src = String(text ?? '');
  if (!src) return '';
  const keyword = options.keyword || '';
  if (!keyword) return escapeHtml(src);
  const decodeEscapes = options.decodeEscapes !== false;
  const current = Number.isInteger(options.currentIndex) ? options.currentIndex : -1;
  const matches = findTextMatches(src, keyword, { decodeEscapes });
  if (!matches.length) return escapeHtml(src);

  let html = '';
  let cursor = 0;
  matches.forEach((m, i) => {
    if (m.start > cursor) html += escapeHtml(src.slice(cursor, m.start));
    const cls = markClass(i, current);
    html += `<mark class="${cls}">${escapeHtml(src.slice(m.start, m.end))}</mark>`;
    cursor = m.end;
  });
  if (cursor < src.length) html += escapeHtml(src.slice(cursor));
  return html;
}

/**
 * 把一段 JSON 文本扫成安全的 HTML。
 *
 * 响应体来自被测服务，可能带 <script>；先转义再拼标签，顺序反了就是 XSS。
 * `scanJson` 认出的 {{变量}} token 在这里不当变量标色（那是编辑器的事），按普通文本输出。
 * 传入 keyword 时把命中的片段包成 <mark>（当前条用 jt-current），语法着色与高亮并存。
 */
export function highlightJson(text, options = {}) {
  const src = String(text ?? '');
  if (!src) return '';

  const keyword = options.keyword || '';
  const decodeEscapes = options.decodeEscapes !== false;
  const current = Number.isInteger(options.currentIndex) ? options.currentIndex : -1;
  const matches = keyword ? findTextMatches(src, keyword, { decodeEscapes }) : [];

  if (!matches.length) {
    if (src.length > JSON_COLOR_LIMIT) return escapeHtml(src);
    return scanJson(src)
      .map((token) => wrapToken(token.text, token.cls))
      .join('');
  }

  const tokens = src.length > JSON_COLOR_LIMIT ? [{ text: src, cls: '' }] : scanJson(src);
  const tokenRanges = [];
  let offset = 0;
  tokens.forEach((tok) => {
    const len = tok.text.length;
    if (len) tokenRanges.push({ start: offset, end: offset + len, cls: tok.cls });
    offset += len;
  });
  if (offset < src.length) tokenRanges.push({ start: offset, end: src.length, cls: '' });

  const pieces = [];
  let ti = 0;
  let mi = 0;
  let cursor = 0;
  const total = src.length;
  while (cursor < total) {
    while (mi < matches.length && matches[mi].end <= cursor) mi += 1;
    const m = mi < matches.length ? matches[mi] : null;
    if (m && cursor >= m.start && cursor < m.end) {
      pieces.push({ start: cursor, end: m.end, match: mi });
      cursor = m.end;
      mi += 1;
      continue;
    }
    while (ti < tokenRanges.length && tokenRanges[ti].end <= cursor) ti += 1;
    if (ti >= tokenRanges.length) {
      pieces.push({ start: cursor, end: total, cls: '' });
      break;
    }
    const tr = tokenRanges[ti];
    let end = tr.end;
    if (m && m.start > cursor && m.start < end) end = m.start;
    if (end <= cursor) end = Math.min(total, cursor + 1);
    pieces.push({ start: cursor, end, cls: tr.cls });
    cursor = end;
  }

  return pieces
    .map((p) => {
      const raw = src.slice(p.start, p.end);
      if (p.match !== undefined) {
        return `<mark class="${markClass(p.match, current)}">${escapeHtml(raw)}</mark>`;
      }
      return wrapToken(raw, p.cls);
    })
    .join('');
}
