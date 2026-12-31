// ---------------------------------------------------------------------------
// 抓包条目 → 可编辑请求草稿 / 响应视图 / 列表筛选（纯函数，无 Vue、无 DOM）
//
// 这里的口径和后端 backend/capture_parse.py、backend/capture.py 一一对应：
//   · 自动请求头名单 AUTO_HEADERS / AUTO_PREFIXES 两边各存一份，由
//     tests/contract.test.js 与 tests/capture-headers.test.js 钉住一致；
//   · 上限常量 MAX_* 同样两边一致（contract.test.js 比对）；
//   · defaultRecordName / summaryFromRecord 镜像后端同名函数（展示与本地
//     摘要更新用，最终落盘的还是后端生成的内容）。
//
// 所有转换都只读入参，不改原始条目或保存记录 —— 抓包条目是「证据」，草稿才是
// 用户编辑的那一份。
// ---------------------------------------------------------------------------
import { buildQuery, splitUrlParts, withUrlQuery } from './api.js';

// 上限：与 backend/capture_parse.py 同名常量一致（改这里要同步改那边与契约测试）
export const MAX_CAPTURE_ITEMS = 500;
export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_ITEMS_MEMORY_BYTES = 64 * 1024 * 1024;
export const MAX_CHANGE_LOG = 2000;
export const MAX_SAVED_PER_PROJECT = 100;
export const MAX_SAVED_RESPONSE_BYTES = 128 * 1024;

// 重发时一律丢弃、由发送端重新生成的浏览器自动请求头
export const AUTO_HEADERS = [
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'accept-encoding',
  'expect',
  'http2-settings',
];
export const AUTO_PREFIXES = ['sec-', ':'];

/** 是不是浏览器自动头（大小写不敏感；空名字不算） */
export function isAutoHeader(key) {
  const low = String(key ?? '').trim().toLowerCase();
  if (!low) return false;
  if (AUTO_HEADERS.includes(low)) return true;
  return AUTO_PREFIXES.some((prefix) => low.startsWith(prefix));
}

/** 从 [{key, value}] 里挑出自动头（保持原顺序，只读展示用） */
export function autoHeadersOf(headers) {
  return (Array.isArray(headers) ? headers : [])
    .filter((h) => h && isAutoHeader(h.key))
    .map((h) => ({ key: String(h.key ?? ''), value: String(h.value ?? '') }));
}

/** 从 [{key, value}] 里挑出业务头，转成可编辑表格的行 */
export function businessHeadersOf(headers) {
  return (Array.isArray(headers) ? headers : [])
    .filter((h) => h && !isAutoHeader(h.key))
    .map((h) => ({ enabled: true, key: String(h.key ?? ''), value: String(h.value ?? '') }));
}

/**
 * 重发前再过滤一次请求头（设计 7.3）：
 * 只留启用 + key 非空 + 不是自动头的行。用户手填 Host / sec-foo / :path 也在这里被丢掉。
 */
export function filterReplayHeaders(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter(
      (row) =>
        row &&
        row.enabled !== false &&
        String(row.key ?? '').trim() !== '' &&
        !isAutoHeader(row.key)
    )
    .map((row) => ({
      enabled: true,
      key: String(row.key ?? ''),
      value: String(row.value ?? ''),
    }));
}

// ---------------------------------------------------------------------------
// URL / Params
// ---------------------------------------------------------------------------

/**
 * 按接口页 syncParamsFromUrl 的同一套规则拆查询串。
 *
 * 与接口页的差别只有一处：**不解码**。抓包条目是「浏览器当时发出去的证据」，
 * 改写它的编码形态就等于篡改证据 —— 所以这里保留原始编码文本，
 * 由此产生的 & # 歧义由使用者自己看着办。
 * 空段跳过；无值键 value 为空串。
 */
export function paramsFromUrl(url) {
  const { hasQuery, query } = splitUrlParts(url);
  if (!hasQuery || !query) return [];
  return query
    .split('&')
    .filter((pair) => pair !== '')
    .map((pair) => {
      const eq = pair.indexOf('=');
      return eq >= 0
        ? { enabled: true, key: pair.slice(0, eq), value: pair.slice(eq + 1) }
        : { enabled: true, key: pair, value: '' };
    });
}

/** 参数表格改动后重写 URL 的查询串（拼法用 api.js 的 buildQuery，和接口页一致，保留 #fragment） */
export function syncUrlFromParams(url, rows) {
  return withUrlQuery(url, buildQuery(rows));
}

/** 去掉查询串的基地址（只给列表/输入框变体用，不参与发送） */
export function baseUrlOf(url) {
  return splitUrlParts(url).base;
}

// ---------------------------------------------------------------------------
// 请求头 / Content-Type / body 类型
// ---------------------------------------------------------------------------

/** 取 content-type 的媒体类型部分：第一个值、去参数、转小写 */
export function contentTypeOfHeaders(headers) {
  const row = (Array.isArray(headers) ? headers : []).find(
    (h) => h && String(h.key ?? '').trim().toLowerCase() === 'content-type'
  );
  if (!row) return '';
  return String(row.value ?? '')
    .split('\n')[0]
    .split(';')[0]
    .trim()
    .toLowerCase();
}

function isJsonContentType(ct) {
  return ct === 'application/json' || ct === 'text/json' || /^application\/[^/]+\+json$/.test(ct);
}

function isXmlContentType(ct) {
  return ct === 'application/xml' || ct === 'text/xml' || /^application\/[^/]+\+xml$/.test(ct);
}

function isTextContentType(ct) {
  return (
    ct.startsWith('text/') ||
    ct === 'application/javascript' ||
    ct === 'application/x-javascript'
  );
}

/** 明确是二进制的媒体类型：既不是 JSON/XML/表单/文本，也不是 multipart */
export function isBinaryContentType(ct) {
  const type = String(ct ?? '').trim().toLowerCase();
  if (!type) return false;
  if (isJsonContentType(type) || isXmlContentType(type)) return false;
  if (type === 'application/x-www-form-urlencoded') return false;
  if (isTextContentType(type)) return false;
  if (type.startsWith('multipart/')) return false;
  return true;
}

/**
 * 按 Content-Type（或正文特征）判定 bodyType：'json' | 'text' | 'xml' | 'form'。
 * 二进制 / 无 Content-Type 且不像 JSON 或表单的，都归 'text'（仅展示）。
 */
export function bodyTypeOfContent(text, headers) {
  const body = String(text ?? '');
  const ct = contentTypeOfHeaders(headers);
  if (ct) {
    if (isJsonContentType(ct)) return 'json';
    if (ct === 'application/x-www-form-urlencoded') return 'form';
    if (isXmlContentType(ct)) return 'xml';
    if (ct.startsWith('multipart/')) return 'text';
    if (isTextContentType(ct)) return 'text';
    return 'text';
  }
  const trimmed = body.trim();
  if (!trimmed) return 'text';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch (e) {
      // 不是合法 JSON：继续往下按表单特征判断
    }
  }
  if (looksLikeFormBody(trimmed)) return 'form';
  return 'text';
}

function looksLikeFormBody(text) {
  if (!text.includes('=') || /\s/.test(text)) return false;
  const segments = text.split('&').filter((seg) => seg !== '');
  if (!segments.length) return false;
  return segments.every((seg) => seg.includes('='));
}

/**
 * 条目该用哪种 body 类型。截断 / 缺失 / 二进制一律 'text'（不做结构判定）。
 */
export function bodyTypeOfItem(item) {
  const it = item || {};
  const rb = it.requestBody && typeof it.requestBody === 'object' ? it.requestBody : null;
  if (!rb || rb.missing || rb.binary || rb.truncated) return 'text';
  return bodyTypeOfContent(rb.text, it.requestHeaders);
}

/** x-www-form-urlencoded 正文 → 表格行；+ 先当空格，解码失败原样保留，不抛异常 */
export function parseFormRows(text) {
  const src = String(text ?? '');
  if (!src) return [];
  return src
    .split('&')
    .filter((pair) => pair !== '')
    .map((pair) => {
      const eq = pair.indexOf('=');
      const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
      const rawVal = eq >= 0 ? pair.slice(eq + 1) : '';
      return { enabled: true, key: decodeFormPart(rawKey), value: decodeFormPart(rawVal) };
    });
}

function decodeFormPart(part) {
  const plus = String(part).replace(/\+/g, ' ');
  try {
    return decodeURIComponent(plus);
  } catch (e) {
    return String(part);
  }
}

// ---------------------------------------------------------------------------
// 条目 → 草稿 / 草稿元数据
// ---------------------------------------------------------------------------

const emptyMeta = () => ({ binaryBody: false, bodyNote: '', autoHeaders: [], dirtyAt: 0 });

/** 原始抓包条目 → { draft, meta }（只读 item，不改它） */
export function toDraft(item) {
  const it = item || {};
  const headersAll = Array.isArray(it.requestHeaders) ? it.requestHeaders : [];
  const rb = it.requestBody && typeof it.requestBody === 'object' ? it.requestBody : null;
  const ct = contentTypeOfHeaders(headersAll);

  const truncated = !!(rb && rb.truncated);
  const missing = !!(rb && rb.missing);
  const binary = !!(rb && (rb.binary || isBinaryContentType(ct)));

  const bodyText = rb && !rb.missing && !rb.binary ? String(rb.text ?? '') : '';
  let bodyType = 'text';
  if (rb && !missing && !binary && !truncated) {
    bodyType = bodyTypeOfContent(bodyText, headersAll);
  }

  let bodyNote = '';
  if (truncated) bodyNote = 'truncated';
  else if (missing) bodyNote = 'missing';
  else if (binary) bodyNote = 'binary';
  else if (ct.startsWith('multipart/')) bodyNote = 'multipart';

  const draft = {
    id: 'capdraft-' + String(it.id ?? ''),
    name: '',
    dirId: '',
    method: String(it.method || 'GET').toUpperCase(),
    url: String(it.url ?? ''),
    params: paramsFromUrl(it.url),
    pathParams: [],
    headers: businessHeadersOf(headersAll),
    bodyType,
    body: bodyText,
    bodyForm: bodyType === 'form' ? parseFormRows(bodyText) : [],
    preScriptId: '',
    postScriptId: '',
    scriptDrafts: {},
    script: '',
    afterScript: '',
    assertions: [],
    extracts: [],
  };

  const meta = {
    binaryBody: binary,
    bodyNote,
    autoHeaders: autoHeadersOf(headersAll),
    dirtyAt: 0,
  };
  return { draft, meta };
}

function normRows(rows, withEnabled = true) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && typeof row === 'object')
    .map((row) =>
      withEnabled
        ? {
            enabled: row.enabled !== false,
            key: String(row.key ?? ''),
            value: String(row.value ?? ''),
          }
        : { key: String(row.key ?? ''), value: String(row.value ?? '') }
    );
}

/** 保存记录 → { draft, meta }（草稿 = 克隆 record.request；抓包原始内容另存） */
export function draftFromRecord(record) {
  const rec = record || {};
  const req = rec.request && typeof rec.request === 'object' ? rec.request : {};
  const bodyType = ['json', 'text', 'xml', 'form'].includes(req.bodyType) ? req.bodyType : 'text';
  const draft = {
    id: String(rec.id || req.id || ''),
    name: String(req.name || rec.name || ''),
    dirId: '',
    method: String(req.method || 'GET').toUpperCase(),
    url: String(req.url ?? ''),
    params: normRows(req.params, true),
    pathParams: normRows(req.pathParams, false),
    headers: normRows(req.headers, true),
    bodyType,
    body: String(req.body ?? ''),
    bodyForm: normRows(req.bodyForm, true),
    preScriptId: '',
    postScriptId: '',
    scriptDrafts: {},
    script: '',
    afterScript: '',
    assertions: [],
    extracts: [],
  };
  return { draft, meta: emptyMeta() };
}

/** 保存记录摘要（镜像后端 summary_of，供 PUT/取消保存后本地更新列表用） */
export function summaryFromRecord(record) {
  const rec = record || {};
  const req = rec.request && typeof rec.request === 'object' ? rec.request : {};
  const cap = rec.captured && typeof rec.captured === 'object' ? rec.captured : {};
  const body = typeof cap.body === 'string' ? cap.body : '';
  return {
    id: rec.id || '',
    projectId: rec.projectId || '',
    sourceItemId: rec.sourceItemId || '',
    name: rec.name || '',
    type: rec.type || 'other',
    preflight: !!rec.preflight,
    savedAt: Number(rec.savedAt) || 0,
    updatedAt: Number(rec.updatedAt) || 0,
    method: req.method || '',
    url: req.url || '',
    status: cap.status ?? null,
    timeMs: Number(cap.timeMs) || 0,
    sizeBytes: Number(cap.sizeBytes) || 0,
    mimeType: cap.mimeType || '',
    bodyType: req.bodyType || 'text',
    hasCaptured: !!rec.captured,
    hasResponseBody: !!body && !cap.bodyMissing,
    truncated: !!cap.truncated,
  };
}

/** 请求的短标签：`METHOD path`（取不到 path 用整个 url），最长 120 */
export function requestLabel(request) {
  const req = request || {};
  const method = String(req.method || 'GET').toUpperCase();
  const url = String(req.url ?? '');
  let path = '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol && parsed.host) path = parsed.pathname || '';
  } catch (e) {
    path = '';
  }
  if (!path) path = url;
  let name = `${method} ${path}`.trim();
  if (name.length > 120) name = name.slice(0, 120);
  return name || method;
}

/**
 * 保存记录留空名称时的默认名：保存时刻的 `YYYY-MM-DD HH:mm:ss`。
 * 镜像后端 default_record_name（改这里要同步改那边）。
 */
export function stampName(ts) {
  const d = new Date(ts == null ? Date.now() : ts);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** 保存记录的默认命名（request 参数只为兼容旧调用，名称只看保存时刻） */
export function defaultRecordName(request, ts) {
  return stampName(ts);
}

// ---------------------------------------------------------------------------
// 重发前清理（设计 7.3 / 第七章）
// ---------------------------------------------------------------------------

/**
 * 把草稿整理成发给 /api/execute 的请求：自动头过滤掉、二进制/缺失 body 强制清空。
 * 不改入参（返回独立对象）。
 */
export function buildReplayRequest(draft, meta) {
  const d = draft || {};
  const m = meta || {};
  const req = {
    id: String(d.id ?? ''),
    name: String(d.name ?? ''),
    dirId: '',
    method: String(d.method || 'GET').toUpperCase(),
    url: String(d.url ?? ''),
    params: normRows(d.params, true),
    pathParams: [],
    headers: filterReplayHeaders(d.headers),
    bodyType: ['json', 'text', 'xml', 'form'].includes(d.bodyType) ? d.bodyType : 'text',
    body: typeof d.body === 'string' ? d.body : '',
    bodyForm: normRows(d.bodyForm, true),
    preScriptId: '',
    postScriptId: '',
    scriptDrafts: {},
    script: '',
    afterScript: '',
    assertions: [],
    extracts: [],
  };
  if (m.binaryBody || m.bodyNote === 'binary' || m.bodyNote === 'missing') {
    req.body = '';
    req.bodyForm = [];
  }
  return req;
}

// ---------------------------------------------------------------------------
// 响应快照 → ResponsePanel 可吃的 response 形状
// ---------------------------------------------------------------------------

/** 原始抓包条目 → response */
export function toResponse(item) {
  const it = item || {};
  const rb = it.responseBody && typeof it.responseBody === 'object' ? it.responseBody : null;
  const reqBody = it.requestBody && typeof it.requestBody === 'object' ? it.requestBody : null;
  const bodyMissing = !!(rb && (rb.missing || rb.binary));
  const reason = rb ? String(rb.missingReason || (rb.binary ? 'binary' : '')) : '';
  return {
    request: {
      method: String(it.method || ''),
      url: String(it.url || ''),
      headers: Array.isArray(it.requestHeaders) ? it.requestHeaders : [],
      body: reqBody && !reqBody.missing && !reqBody.binary ? String(reqBody.text ?? '') : '',
    },
    status: it.status ?? null,
    statusText: String(it.statusText || ''),
    headers: Array.isArray(it.responseHeaders) ? it.responseHeaders : [],
    body: bodyMissing ? '' : String(rb?.text ?? ''),
    size: Number(it.sizeBytes) || 0,
    time: Number(it.timeMs) || 0,
    truncated: !!(rb && rb.truncated),
    fromCache: !!it.fromCache,
    bodyMissing,
    bodyMissingReason: bodyMissing ? reason : '',
    _capture: true,
  };
}

/** 保存记录里的 captured 快照 → response */
export function capturedToResponse(captured) {
  const c = captured && typeof captured === 'object' ? captured : {};
  const bodyMissing = !!(c.bodyMissing || c.binary);
  const reason = String(c.bodyMissingReason || (c.binary ? 'binary' : ''));
  return {
    request: { method: '', url: '', headers: [], body: '' },
    status: c.status ?? null,
    statusText: String(c.statusText || ''),
    headers: Array.isArray(c.headers) ? c.headers : [],
    body: bodyMissing ? '' : String(c.body ?? ''),
    size: Number(c.sizeBytes) || 0,
    time: Number(c.timeMs) || 0,
    truncated: !!c.truncated,
    fromCache: !!c.fromCache,
    bodyMissing,
    bodyMissingReason: bodyMissing ? reason : '',
    _capture: true,
  };
}

/** 响应快照缺失正文时的提示文案（设计 11.4 六种原因） */
export function missingReasonText(reason) {
  switch (String(reason || '')) {
    case 'evicted':
      return '响应体已被浏览器释放或缓存命中时未提供，仅保留状态与响应头';
    case 'cache':
      return '缓存命中的响应浏览器没有返回响应体';
    case 'stream':
      return '流式响应（SSE / WebSocket）不保存响应体';
    case 'incomplete':
      return '响应尚未结束页面就关闭了，只保留了响应头';
    case 'redirect':
      return '这是重定向响应，没有响应体';
    case 'binary':
      return '二进制响应不显示正文';
    case 'timeout':
      return '读取响应体超时，仅保留状态与响应头';
    default:
      return '浏览器没有提供响应体，仅保留状态与响应头';
  }
}

/** 请求体提示条的文案（设计 11.3 四种 note） */
export function bodyNoteText(note) {
  switch (String(note || '')) {
    case 'truncated':
      return '请求体超过 512 KB 已截断，当前只能编辑和重发前半段';
    case 'missing':
      return '浏览器没有提供请求体，重发时不会带请求体';
    case 'binary':
      return '二进制请求体不进入编辑，重发时不带请求体';
    case 'multipart':
      return 'multipart 按原文重发，文件部分可能不完整';
    default:
      return '';
  }
}

// ---------------------------------------------------------------------------
// 列表：类型标签 / 路径 / 筛选 / 计数
// ---------------------------------------------------------------------------

export const TYPE_LABELS = {
  fetch: 'Fetch',
  xhr: 'XHR',
  document: '页面',
  script: 'Script',
  stylesheet: 'CSS',
  image: '图片',
  font: '字体',
  media: '媒体',
  eventsource: 'SSE',
  websocket: 'WebSocket',
  other: '其它',
};

export function typeLabelOf(entry) {
  const e = entry || {};
  if (e.preflight) return '预检';
  return TYPE_LABELS[e.type] || '其它';
}

/** URL 的 path + query（列表行展示用；解析失败退回原始字符串） */
export function urlPath(url) {
  const text = String(url ?? '');
  try {
    const parsed = new URL(text);
    return (parsed.pathname || '/') + (parsed.search || '');
  } catch (e) {
    const noHash = text.split('#')[0];
    const at = noHash.indexOf('?');
    const base = at >= 0 ? noHash.slice(0, at) : noHash;
    const query = at >= 0 ? noHash.slice(at) : '';
    const m = base.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]*(.*)$/i);
    return (m ? m[1] || '/' : base) + query;
  }
}

/** URL 的主机名（含端口） */
export function hostOf(url) {
  const text = String(url ?? '');
  try {
    return new URL(text).host;
  } catch (e) {
    const m = text.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i);
    return m ? m[1] : '';
  }
}

/** 抓包列表只收 http / https 请求（浏览器扩展、data:、blob: 等都不进列表） */
export function isHttpUrl(url) {
  return /^https?:\/\//i.test(String(url ?? '').trim());
}

/** 筛选页签：全部 / Fetch/XHR / 已保存 */
export const FILTERS = ['all', 'fetchxhr', 'saved'];

/** 是否属于「Fetch/XHR」：JS 发出的接口请求 + CORS 预检 */
export function isInterfaceItem(item) {
  if (!item) return false;
  return item.type === 'fetch' || item.type === 'xhr' || !!item.preflight;
}

/** 页签计数：{ all, fetchxhr, saved }，都只算 http(s) 请求（搜索不改变计数） */
export function countsOf(items, saved) {
  const list = Array.isArray(items) ? items : [];
  const savedList = Array.isArray(saved) ? saved : [];
  const http = list.filter((item) => item && isHttpUrl(item.url));
  return {
    all: http.length,
    fetchxhr: http.filter((item) => isInterfaceItem(item)).length,
    saved: savedList.filter((item) => item && isHttpUrl(item.url)).length,
  };
}

/** 关键词拆词：空格分隔、全小写 */
export function keywordTerms(keyword) {
  return String(keyword ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/** URL 是否同时包含所有关键词 */
export function matchesUrlTerms(url, terms) {
  const text = String(url ?? '').toLowerCase();
  const list = Array.isArray(terms) ? terms : keywordTerms(terms);
  return list.every((term) => text.includes(term));
}

/**
 * 原始条目筛选：只收 http(s) 请求；filter='fetchxhr' 只留 Fetch/XHR（含预检）；
 * filter='saved' 返回空（已保存记录走 filterSavedRecords）；
 * keyword 按 URL 多词全命中过滤；按 startedAt 倒序。输入不会被修改。
 */
export function filterItems(items, filter = 'all', keyword = '') {
  const list = Array.isArray(items) ? items : [];
  if (filter === 'saved') return [];
  const terms = keywordTerms(keyword);
  let chosen = list.filter((it) => it && isHttpUrl(it.url));
  if (filter === 'fetchxhr') chosen = chosen.filter((it) => isInterfaceItem(it));
  if (terms.length) chosen = chosen.filter((it) => matchesUrlTerms(it.url, terms));
  return chosen.slice().sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0));
}

/** 已保存记录筛选：只收 http(s)，按 URL 多词全命中过滤，按 savedAt 倒序 */
export function filterSavedRecords(saved, keyword = '') {
  const list = Array.isArray(saved) ? saved : [];
  const terms = keywordTerms(keyword);
  let chosen = list.filter((rec) => rec && isHttpUrl(rec.url));
  if (terms.length) chosen = chosen.filter((rec) => matchesUrlTerms(rec.url, terms));
  return chosen.slice().sort((a, b) => (Number(b.savedAt) || 0) - (Number(a.savedAt) || 0));
}

/**
 * URL 关键词高亮分段：把 text 按命中的关键词切成 [{ text, hit }]。
 * 返回数组而不是 HTML 字符串 —— 模板里直接 v-for 渲染，不用 v-html。
 */
export function highlightSegments(text, terms) {
  const src = String(text ?? '');
  if (!src) return [];
  const list = (Array.isArray(terms) ? terms : keywordTerms(terms)).filter(Boolean);
  if (!list.length) return [{ text: src, hit: false }];
  const lower = src.toLowerCase();
  const marks = new Array(src.length).fill(false);
  list.forEach((term) => {
    if (!term) return;
    let at = lower.indexOf(term);
    while (at >= 0) {
      for (let j = at; j < at + term.length && j < src.length; j++) marks[j] = true;
      at = lower.indexOf(term, at + term.length);
    }
  });
  const out = [];
  let start = 0;
  for (let i = 1; i <= src.length; i++) {
    if (i === src.length || marks[i] !== marks[start]) {
      out.push({ text: src.slice(start, i), hit: marks[start] });
      start = i;
    }
  }
  return out;
}

/** 状态码徽标配色：2xx 绿 / 3xx 琥珀 / 4xx-5xx 红 / pending 灰 */
export function statusBadgeClass(status) {
  if (status === null || status === undefined) return 'mute';
  const s = Number(status);
  if (s >= 200 && s < 300) return 'ok';
  if (s >= 300 && s < 400) return 'warn';
  if (s >= 400) return 'err';
  return 'mute';
}

/** 选区 key 与反解：{ kind:'raw'|'saved', id } ⇄ 'raw:cap-1' */
export function itemKey(kind, id) {
  return `${kind || ''}:${id || ''}`;
}

export function parseKey(key) {
  const text = String(key ?? '');
  const at = text.indexOf(':');
  if (at < 0) return { kind: '', id: '' };
  return { kind: text.slice(0, at), id: text.slice(at + 1) };
}

/** 方法名对应 CSS class（GET / POST / ... / 其它） */
export const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

export function methodClass(method) {
  const m = String(method || 'GET').toUpperCase();
  return METHODS.includes(m) ? m : 'OTHER';
}
