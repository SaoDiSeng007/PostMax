// ---------------------------------------------------------------------------
// 抓包条目 → 草稿 / 响应 / 筛选（frontend/js/captureMap.js）
//
// 纯函数测试：不碰 DOM、不碰 fetch。跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as M from '../frontend/js/captureMap.js';

const hdr = (key, value) => ({ key, value });

/** 一条最普通的抓包原始条目（字段与后端 capture_parse.public_item 一致） */
const rawItem = (over = {}) => ({
  id: 'cap-1',
  type: 'fetch',
  cdpType: 'Fetch',
  preflight: false,
  state: 'done',
  method: 'POST',
  url: 'https://api.example.com/api/auth/login?channel=web&from=password',
  host: 'api.example.com',
  path: '/api/auth/login',
  requestHeaders: [
    hdr('content-type', 'application/json;charset=UTF-8'),
    hdr('cookie', '_m_token=abc; _ga=GA1.2'),
    hdr('accept', 'application/json, text/plain, */*'),
    hdr('Host', 'api.example.com'),
    hdr('Content-Length', '84'),
    hdr('Accept-Encoding', 'gzip, deflate, br'),
  ],
  requestBody: {
    text: '{\n  "account": "13800138000"\n}',
    base64: false,
    bytes: 29,
    truncated: false,
    binary: false,
    missing: false,
    missingReason: '',
  },
  status: 200,
  statusText: 'OK',
  mimeType: 'application/json',
  responseHeaders: [hdr('content-type', 'application/json;charset=UTF-8'), hdr('set-cookie', 'a=1')],
  responseBody: {
    text: '{\n  "code": 0\n}',
    bytes: 16,
    truncated: false,
    binary: false,
    missing: false,
    missingReason: '',
  },
  sizeBytes: 1126,
  timeMs: 132,
  fromCache: false,
  fromServiceWorker: false,
  startedAt: 1766284951000,
  endedAt: 1766284951132,
  error: '',
  savedId: '',
  ...over,
});

const responseBody = (over = {}) => ({
  text: 'hello',
  bytes: 5,
  truncated: false,
  binary: false,
  missing: false,
  missingReason: '',
  ...over,
});

// ------------------------------- toDraft -------------------------------

test('toDraft：URL 原样保留，params 按原始编码拆（重复键 / 无值键 / 空 query）', () => {
  const { draft } = M.toDraft(rawItem({
    url: 'https://a.test/x?q=%E4%B8%AD%E6%96%87&q=2&flag&empty=&a+b=1',
  }));
  assert.equal(draft.url, 'https://a.test/x?q=%E4%B8%AD%E6%96%87&q=2&flag&empty=&a+b=1');
  assert.deepEqual(draft.params, [
    { enabled: true, key: 'q', value: '%E4%B8%AD%E6%96%87' },
    { enabled: true, key: 'q', value: '2' },
    { enabled: true, key: 'flag', value: '' },
    { enabled: true, key: 'empty', value: '' },
    { enabled: true, key: 'a+b', value: '1' },
  ]);
  assert.deepEqual(draft.pathParams, []);
  assert.equal(draft.dirId, '');
  assert.equal(draft.script, '');
  assert.equal(draft.afterScript, '');
  assert.deepEqual(draft.assertions, []);
  assert.deepEqual(draft.extracts, []);

  const { draft: noQuery } = M.toDraft(rawItem({ url: 'https://a.test/x' }));
  assert.deepEqual(noQuery.params, []);
});

test('toDraft：输入条目一个字都不改', () => {
  const item = rawItem();
  const before = JSON.stringify(item);
  M.toDraft(item);
  assert.equal(JSON.stringify(item), before);
});

test('toDraft：业务头进草稿表格，自动头进 meta 只读清单（大小写不敏感）', () => {
  const { draft, meta } = M.toDraft(rawItem());
  assert.deepEqual(draft.headers.map((h) => h.key), ['content-type', 'cookie', 'accept']);
  assert.ok(draft.headers.every((h) => h.enabled === true));
  assert.deepEqual(meta.autoHeaders.map((h) => h.key), ['Host', 'Content-Length', 'Accept-Encoding']);
  assert.equal(meta.binaryBody, false);
  assert.equal(meta.bodyNote, '');
});

test('toDraft：sec-* 与 : 伪头也算自动头，不进表格', () => {
  const { draft, meta } = M.toDraft(rawItem({
    requestHeaders: [
      hdr(':method', 'POST'),
      hdr(':path', '/x'),
      hdr('Sec-Fetch-Site', 'same-site'),
      hdr('sec-ch-ua', '"Chromium";v="131"'),
      hdr('X-Request-Id', 'r-1'),
      hdr('Authorization', 'Bearer t'),
      hdr('User-Agent', 'Mozilla/5.0'),
    ],
  }));
  assert.deepEqual(draft.headers.map((h) => h.key), ['X-Request-Id', 'Authorization', 'User-Agent']);
  assert.deepEqual(meta.autoHeaders.map((h) => h.key), [':method', ':path', 'Sec-Fetch-Site', 'sec-ch-ua']);
});

test('toDraft：请求体类型判定全表', () => {
  const typeOf = (contentType, text = 'a=1', extraHeaders = []) => {
    const headers = contentType ? [hdr('Content-Type', contentType), ...extraHeaders] : extraHeaders;
    const { draft, meta } = M.toDraft(rawItem({
      requestHeaders: headers,
      requestBody: { text, bytes: text.length, truncated: false, binary: false, missing: false },
    }));
    return { bodyType: draft.bodyType, body: draft.body, bodyForm: draft.bodyForm, meta };
  };

  assert.equal(typeOf('application/json').bodyType, 'json');
  assert.equal(typeOf('application/json;charset=UTF-8').bodyType, 'json');
  assert.equal(typeOf('text/json').bodyType, 'json');
  assert.equal(typeOf('application/vnd.api+json').bodyType, 'json');
  assert.equal(typeOf('application/problem+json; charset=utf-8').bodyType, 'json');
  assert.equal(typeOf('application/xml').bodyType, 'xml');
  assert.equal(typeOf('text/xml;charset=utf-8').bodyType, 'xml');
  assert.equal(typeOf('application/soap+xml').bodyType, 'xml');
  assert.equal(typeOf('text/plain').bodyType, 'text');
  assert.equal(typeOf('text/html;charset=utf-8').bodyType, 'text');
  assert.equal(typeOf('application/javascript').bodyType, 'text');
  assert.equal(typeOf('application/x-javascript').bodyType, 'text');

  // form：bodyForm 解析出来，body 原文保留
  const form = typeOf('application/x-www-form-urlencoded', 'a=1&b=hello+world&c=%E4%B8%AD');
  assert.equal(form.bodyType, 'form');
  assert.equal(form.body, 'a=1&b=hello+world&c=%E4%B8%AD');
  assert.deepEqual(form.bodyForm, [
    { enabled: true, key: 'a', value: '1' },
    { enabled: true, key: 'b', value: 'hello world' },
    { enabled: true, key: 'c', value: '中' },
  ]);

  // multipart：按原文重发，提示
  const mp = typeOf('multipart/form-data; boundary=----x', '--x\r\ncontent');
  assert.equal(mp.bodyType, 'text');
  assert.equal(mp.meta.bodyNote, 'multipart');
  assert.equal(mp.meta.binaryBody, false);

  // 无 Content-Type：JSON / form 启发式
  assert.equal(typeOf('', '{"a":1}').bodyType, 'json');
  assert.equal(typeOf('', ' [1,2] ').bodyType, 'json');
  assert.equal(typeOf('', '{not json').bodyType, 'text');
  assert.equal(typeOf('', 'a=1&b=2').bodyType, 'form');
  assert.equal(typeOf('', 'a=1&b').bodyType, 'text');
  assert.equal(typeOf('', 'a = 1&b=2').bodyType, 'text', '含空白不算表单外形');
  assert.equal(typeOf('', 'hello world').bodyType, 'text');
  assert.equal(typeOf('', '').bodyType, 'text');
});

test('toDraft：二进制 Content-Type 与截断 / 缺失请求体', () => {
  const binaryCt = M.toDraft(rawItem({
    requestHeaders: [hdr('Content-Type', 'application/octet-stream')],
    requestBody: { text: '', bytes: 100, truncated: false, binary: false, missing: false },
  }));
  assert.equal(binaryCt.meta.binaryBody, true);
  assert.equal(binaryCt.meta.bodyNote, 'binary');
  assert.equal(binaryCt.draft.bodyType, 'text');

  const imageCt = M.toDraft(rawItem({
    requestHeaders: [hdr('Content-Type', 'image/png')],
    requestBody: null,
  }));
  assert.equal(imageCt.meta.binaryBody, false, '根本没有请求体时不该提示二进制');
  assert.equal(imageCt.meta.bodyNote, '');

  const truncated = M.toDraft(rawItem({
    requestHeaders: [hdr('Content-Type', 'application/json')],
    requestBody: { text: '{"a":"很长', bytes: 999999, truncated: true, binary: false, missing: false },
  }));
  assert.equal(truncated.meta.bodyNote, 'truncated');
  assert.equal(truncated.draft.bodyType, 'text');
  assert.equal(truncated.draft.body, '{"a":"很长');

  const missing = M.toDraft(rawItem({
    requestHeaders: [hdr('Content-Type', 'application/x-www-form-urlencoded')],
    requestBody: { text: '', bytes: 0, truncated: false, binary: false, missing: true },
  }));
  assert.equal(missing.meta.bodyNote, 'missing');
  assert.equal(missing.draft.bodyType, 'text');
  assert.equal(missing.draft.body, '');
  assert.deepEqual(missing.draft.bodyForm, []);

  const binary = M.toDraft(rawItem({
    requestHeaders: [hdr('Content-Type', 'application/octet-stream')],
    requestBody: { text: '', bytes: 512, truncated: false, binary: true, missing: false },
  }));
  assert.equal(binary.meta.binaryBody, true);
  assert.equal(binary.meta.bodyNote, 'binary');
});

test('toDraft：正文里的 {{变量}} 原样保留，不报错', () => {
  const { draft } = M.toDraft(rawItem({
    requestHeaders: [hdr('Content-Type', 'application/json')],
    requestBody: { text: '{"tpl":"{{token}}"}', bytes: 18, truncated: false, binary: false, missing: false },
  }));
  assert.equal(draft.bodyType, 'json');
  assert.equal(draft.body, '{"tpl":"{{token}}"}');
});

// ------------------------------- parseFormRows -------------------------------

test('parseFormRows：+ 转空格、%XX 解码、非法编码原样、重复键、空 key、空段', () => {
  assert.deepEqual(M.parseFormRows('a=1+2&a=3&b=%E4%B8%AD&bad=%E4%B8&flag&=x&&'), [
    { enabled: true, key: 'a', value: '1 2' },
    { enabled: true, key: 'a', value: '3' },
    { enabled: true, key: 'b', value: '中' },
    { enabled: true, key: 'bad', value: '%E4%B8' },
    { enabled: true, key: 'flag', value: '' },
    { enabled: true, key: '', value: 'x' },
  ]);
  assert.deepEqual(M.parseFormRows(''), []);
  assert.deepEqual(M.parseFormRows(null), []);
});

// ------------------------------- URL 同步 -------------------------------

test('syncUrlFromParams：启用且 key 非空的行拼回 URL，去掉空 query 的问号', () => {
  const rows = [
    { enabled: true, key: 'a', value: '1' },
    { enabled: false, key: 'b', value: '2' },
    { enabled: true, key: ' ', value: 'x' },
    { enabled: true, key: 'c', value: '' },
  ];
  assert.equal(M.syncUrlFromParams('https://a.test/p?old=1', rows), 'https://a.test/p?a=1&c=');
  assert.equal(M.syncUrlFromParams('https://a.test/p?x=1', [{ enabled: false, key: 'x', value: '1' }]), 'https://a.test/p');
});

test('URL 带 fragment 时参数表正反向同步都不弄坏 #fragment', () => {
  const rows = [
    { enabled: true, key: 'b', value: '2' },
    { enabled: true, key: 'k', value: 'a&b#c' },
  ];
  assert.equal(M.syncUrlFromParams('https://a.test/p#frag', rows), 'https://a.test/p?b=2&k=a%26b%23c#frag');
  assert.equal(M.syncUrlFromParams('https://a.test/p?a=1#frag', rows), 'https://a.test/p?b=2&k=a%26b%23c#frag');
  assert.equal(M.syncUrlFromParams('https://a.test/p?a=1#frag', []), 'https://a.test/p#frag');

  assert.deepEqual(M.paramsFromUrl('https://a.test/p?a=1#frag'), [
    { enabled: true, key: 'a', value: '1' },
  ]);
  assert.deepEqual(M.paramsFromUrl('https://a.test/p#frag?x=1'), []);
  assert.deepEqual(M.paramsFromUrl('https://a.test/p?a=%E4%B8%AD&b=2#frag?x=1'), [
    { enabled: true, key: 'a', value: '%E4%B8%AD' },
    { enabled: true, key: 'b', value: '2' },
  ]);
});

test('urlPath / hostOf：正常 URL 与畸形输入都兜得住', () => {
  assert.equal(M.urlPath('https://api.example.com/api/auth/login?channel=web'), '/api/auth/login?channel=web');
  assert.equal(M.urlPath('https://api.example.com'), '/');
  assert.equal(M.urlPath('/relative/path?x=1'), '/relative/path?x=1');
  assert.equal(M.hostOf('https://api.example.com:8443/x'), 'api.example.com:8443');
  assert.equal(M.hostOf('not a url'), '');
});

// ------------------------------- toResponse / 文案 -------------------------------

test('toResponse：原始条目转 ResponsePanel 形状（含耗时、大小、截断、缓存）', () => {
  const item = rawItem();
  const r = M.toResponse(item);
  assert.equal(r.status, 200);
  assert.equal(r.statusText, 'OK');
  assert.equal(r.body, '{\n  "code": 0\n}');
  assert.equal(r.size, 1126);
  assert.equal(r.time, 132);
  assert.equal(r.truncated, false);
  assert.equal(r._capture, true);
  assert.equal(r.bodyMissing, false);
  assert.equal(r.fromCache, false);
  assert.deepEqual(r.headers.map((h) => h.key), ['content-type', 'set-cookie']);
  assert.equal(r.request.method, 'POST');
  assert.equal(r.request.url, item.url);
  assert.equal(r.request.body, item.requestBody.text);

  const cached = M.toResponse(rawItem({ fromCache: true, responseBody: responseBody({ truncated: true }) }));
  assert.equal(cached.fromCache, true);
  assert.equal(cached.truncated, true);
});

test('toResponse：响应体缺失 / 二进制带出原因', () => {
  const evicted = M.toResponse(rawItem({
    responseBody: responseBody({ text: '', missing: true, missingReason: 'evicted' }),
  }));
  assert.equal(evicted.bodyMissing, true);
  assert.equal(evicted.bodyMissingReason, 'evicted');
  assert.equal(evicted.body, '');

  const binary = M.toResponse(rawItem({
    responseBody: responseBody({ text: '', binary: true, missing: false }),
  }));
  assert.equal(binary.bodyMissing, true);
  assert.equal(binary.bodyMissingReason, 'binary');
  assert.equal(binary.body, '');

  // 正常但响应体为空（204 之类）：不算缺失
  const empty = M.toResponse(rawItem({ status: 204, responseBody: null }));
  assert.equal(empty.status, 204);
  assert.equal(empty.bodyMissing, false);
  assert.equal(empty.body, '');
});

test('capturedToResponse：保存记录的响应快照转 ResponsePanel 形状', () => {
  const c = M.capturedToResponse({
    status: 201,
    statusText: 'Created',
    mimeType: 'application/json',
    headers: [hdr('content-type', 'application/json')],
    body: '{"ok":true}',
    bodyBytes: 11,
    truncated: false,
    bodyMissing: false,
    bodyMissingReason: '',
    binary: false,
    sizeBytes: 120,
    timeMs: 45,
    fromCache: false,
  });
  assert.equal(c.status, 201);
  assert.equal(c.statusText, 'Created');
  assert.equal(c.body, '{"ok":true}');
  assert.equal(c.size, 120);
  assert.equal(c.time, 45);
  assert.equal(c.bodyMissing, false);
  assert.equal(c._capture, true);

  const miss = M.capturedToResponse({ status: 200, bodyMissing: true, bodyMissingReason: 'binary', headers: [] });
  assert.equal(miss.bodyMissing, true);
  assert.equal(miss.bodyMissingReason, 'binary');

  const blank = M.capturedToResponse(null);
  assert.equal(blank.status, null);
  assert.equal(blank.body, '');
});

test('missingReasonText / bodyNoteText：各档文案', () => {
  assert.match(M.missingReasonText('evicted'), /响应体已被浏览器释放/);
  assert.match(M.missingReasonText('cache'), /缓存命中/);
  assert.match(M.missingReasonText('stream'), /流式响应/);
  assert.match(M.missingReasonText('incomplete'), /响应尚未结束/);
  assert.match(M.missingReasonText('redirect'), /重定向响应/);
  assert.match(M.missingReasonText('binary'), /二进制响应/);
  assert.match(M.missingReasonText('unavailable'), /没有提供响应体/);
  assert.match(M.missingReasonText(''), /没有提供响应体/);
  assert.equal(M.missingReasonText('cache'), '缓存命中的响应浏览器没有返回响应体');
  assert.equal(M.missingReasonText('stream'), '流式响应（SSE / WebSocket）不保存响应体');

  assert.match(M.bodyNoteText('truncated'), /512 KB 已截断/);
  assert.match(M.bodyNoteText('missing'), /没有提供请求体/);
  assert.match(M.bodyNoteText('binary'), /二进制请求体不进入编辑/);
  assert.match(M.bodyNoteText('multipart'), /multipart 按原文重发/);
  assert.equal(M.bodyNoteText(''), '');
});

// ------------------------------- 筛选 / 计数 -------------------------------

test('filterItems：只收 HTTP / HTTPS 请求，按时间倒序，输入不变', () => {
  const items = [
    rawItem({ id: 'a', type: 'xhr', startedAt: 100 }),
    rawItem({ id: 'b', type: 'document', startedAt: 300 }),
    rawItem({ id: 'c', type: 'fetch', preflight: true, method: 'OPTIONS', startedAt: 200 }),
    rawItem({ id: 'd', type: 'image', startedAt: 400 }),
    rawItem({ id: 'e', type: 'fetch', startedAt: 500 }),
    rawItem({ id: 'f', type: 'other', preflight: true, method: 'OPTIONS', startedAt: 250 }),
    rawItem({ id: 'ws', type: 'websocket', url: 'ws://a.test/socket', startedAt: 600 }),
    rawItem({ id: 'ext', type: 'other', url: 'chrome-extension://abc/x.js', startedAt: 700 }),
  ];
  const before = JSON.stringify(items);

  assert.deepEqual(M.filterItems(items, 'all').map((i) => i.id), ['e', 'd', 'b', 'f', 'c', 'a']);
  assert.deepEqual(M.filterItems(items, 'fetch').map((i) => i.id), ['e', 'd', 'b', 'f', 'c', 'a'], '旧筛选值按「全部」处理');
  assert.deepEqual(M.filterItems(items, 'fetchxhr').map((i) => i.id), ['e', 'f', 'c', 'a'], 'Fetch/XHR：fetch / xhr / 预检');
  assert.deepEqual(M.filterItems(items, 'saved'), []);
  assert.equal(JSON.stringify(items), before, '筛选不改输入');
  assert.deepEqual(M.FILTERS, ['all', 'fetchxhr', 'saved']);
});

test('filterItems：URL 多关键词全命中，空格分隔、不区分大小写', () => {
  const items = [
    rawItem({ id: 'a', method: 'POST', url: 'https://api.example.com/api/auth/login', startedAt: 1 }),
    rawItem({ id: 'b', type: 'image', url: 'https://cdn.test/logo.png', startedAt: 2 }),
    rawItem({ id: 'c', type: 'document', url: 'https://www.example.com/login', startedAt: 3 }),
  ];
  assert.deepEqual(M.filterItems(items, 'all', 'login').map((i) => i.id), ['c', 'a']);
  assert.deepEqual(M.filterItems(items, 'fetchxhr', 'login').map((i) => i.id), ['a'], 'Fetch/XHR 里继续按 URL 过滤');
  assert.deepEqual(M.filterItems(items, 'all', 'api.example').map((i) => i.id), ['a']);
  assert.deepEqual(M.filterItems(items, 'all', 'example login').map((i) => i.id), ['c', 'a']);
  assert.deepEqual(M.filterItems(items, 'all', 'example 图片').map((i) => i.id), [], '多词要同时命中 URL');
  assert.deepEqual(M.filterItems(items, 'all', '不存在的词'), []);
  assert.equal(M.filterItems(items, 'all', '  ').length, 3);
});

test('filterSavedRecords：只收 HTTP / HTTPS，按 URL 多词过滤，按 savedAt 倒序', () => {
  const saved = [
    { id: 's1', name: '登录', method: 'POST', url: 'https://a.test/api/login', status: 200, savedAt: 10, type: 'fetch' },
    { id: 's2', name: '用户', method: 'GET', url: 'https://b.test/users', status: 500, savedAt: 30, type: 'xhr' },
    { id: 's3', name: '页面', method: 'GET', url: 'https://a.test/page', status: 200, savedAt: 20, type: 'document' },
    { id: 's4', name: '扩展', method: 'GET', url: 'chrome-extension://abc/x', status: 200, savedAt: 40, type: 'other' },
  ];
  assert.deepEqual(M.filterSavedRecords(saved).map((r) => r.id), ['s2', 's3', 's1']);
  assert.deepEqual(M.filterSavedRecords(saved, 'login').map((r) => r.id), ['s1']);
  assert.deepEqual(M.filterSavedRecords(saved, 'a.test page').map((r) => r.id), ['s3']);
  assert.deepEqual(M.filterSavedRecords(saved, 'b.test').map((r) => r.id), ['s2']);
  assert.deepEqual(M.filterSavedRecords(saved, '500').map((r) => r.id), [], '只按 URL 筛选');
  assert.deepEqual(M.filterSavedRecords(saved, '无'), []);
});

test('countsOf：只统计 HTTP / HTTPS 的三段计数', () => {
  const items = [
    rawItem({ id: 'a', type: 'fetch' }),
    rawItem({ id: 'b', type: 'xhr' }),
    rawItem({ id: 'c', type: 'fetch', preflight: true }),
    rawItem({ id: 'd', type: 'document' }),
    rawItem({ id: 'e', type: 'image' }),
    rawItem({ id: 'ws', type: 'websocket', url: 'ws://a.test/s' }),
  ];
  assert.deepEqual(
    M.countsOf(items, [
      { id: 's1', url: 'https://a.test/1' },
      { id: 's2', url: 'https://a.test/2' },
      { id: 's3', url: 'file:///x' },
    ]),
    { all: 5, fetchxhr: 3, saved: 2 }
  );
  assert.deepEqual(M.countsOf(null, null), { all: 0, fetchxhr: 0, saved: 0 });
});

test('isHttpUrl / keywordTerms / highlightSegments', () => {
  assert.equal(M.isHttpUrl('https://a.test/x'), true);
  assert.equal(M.isHttpUrl('HTTP://A.TEST'), true);
  assert.equal(M.isHttpUrl('ws://a.test'), false);
  assert.equal(M.isHttpUrl('chrome-extension://x'), false);
  assert.equal(M.isHttpUrl(''), false);

  assert.deepEqual(M.keywordTerms('  Goods /API  '), ['goods', '/api']);
  assert.deepEqual(M.keywordTerms(null), []);
  assert.deepEqual(M.keywordTerms('   '), []);

  assert.deepEqual(M.highlightSegments('https://api.test/goods/list', ['goods']), [
    { text: 'https://api.test/', hit: false },
    { text: 'goods', hit: true },
    { text: '/list', hit: false },
  ]);
  assert.deepEqual(M.highlightSegments('abc', ['a', 'c']), [
    { text: 'a', hit: true },
    { text: 'b', hit: false },
    { text: 'c', hit: true },
  ]);
  assert.deepEqual(M.highlightSegments('abc', []), [{ text: 'abc', hit: false }]);
  assert.deepEqual(M.highlightSegments('', ['a']), []);
  assert.deepEqual(M.highlightSegments('abc', ['zzz']), [{ text: 'abc', hit: false }]);
});

test('typeLabelOf / statusBadgeClass / itemKey / parseKey / methodClass', () => {
  assert.equal(M.typeLabelOf({ type: 'fetch' }), 'Fetch');
  assert.equal(M.typeLabelOf({ type: 'fetch', preflight: true }), '预检');
  assert.equal(M.typeLabelOf({ type: 'document' }), '页面');
  assert.equal(M.typeLabelOf({ type: 'weird' }), '其它');

  assert.equal(M.statusBadgeClass(200), 'ok');
  assert.equal(M.statusBadgeClass(204), 'ok');
  assert.equal(M.statusBadgeClass(301), 'warn');
  assert.equal(M.statusBadgeClass(404), 'err');
  assert.equal(M.statusBadgeClass(500), 'err');
  assert.equal(M.statusBadgeClass(null), 'mute');
  assert.equal(M.statusBadgeClass(undefined), 'mute');

  assert.equal(M.itemKey('raw', 'cap-1'), 'raw:cap-1');
  assert.deepEqual(M.parseKey('saved:cap-s-123'), { kind: 'saved', id: 'cap-s-123' });
  assert.deepEqual(M.parseKey('bad'), { kind: '', id: '' });

  assert.equal(M.methodClass('post'), 'POST');
  assert.equal(M.methodClass('TRACE'), 'OTHER');
});

// ------------------------------- 保存记录 / 重发 -------------------------------

test('draftFromRecord：克隆保存的 request，脚本 / 断言 / 提取被清空', () => {
  const record = {
    id: 'cap-s-1',
    name: 'POST /api/login',
    request: {
      id: 'cap-s-1',
      name: 'POST /api/login',
      method: 'POST',
      url: 'https://a.test/login?x=1',
      params: [{ enabled: true, key: 'x', value: '1' }],
      pathParams: [{ key: 'id', value: '9' }],
      headers: [{ enabled: false, key: 'cookie', value: 'a=1' }],
      bodyType: 'form',
      body: 'a=1',
      bodyForm: [{ enabled: true, key: 'a', value: '1' }],
      script: 'env.set("x",1)',
      afterScript: 'console.log(1)',
      assertions: [{ target: 'status', op: 'eq', expect: '200' }],
      extracts: [{ from: 'body', path: 't', to: 't' }],
      scriptDrafts: { pre: 'x' },
    },
  };
  const { draft, meta } = M.draftFromRecord(record);
  assert.equal(draft.id, 'cap-s-1');
  assert.equal(draft.method, 'POST');
  assert.equal(draft.url, 'https://a.test/login?x=1');
  assert.deepEqual(draft.params, [{ enabled: true, key: 'x', value: '1' }]);
  assert.deepEqual(draft.headers, [{ enabled: false, key: 'cookie', value: 'a=1' }]);
  assert.equal(draft.bodyType, 'form');
  assert.equal(draft.body, 'a=1');
  assert.deepEqual(draft.bodyForm, [{ enabled: true, key: 'a', value: '1' }]);
  assert.equal(draft.script, '');
  assert.equal(draft.afterScript, '');
  assert.deepEqual(draft.assertions, []);
  assert.deepEqual(draft.extracts, []);
  assert.deepEqual(draft.scriptDrafts, {});
  assert.equal(draft.preScriptId, '');
  assert.equal(meta.binaryBody, false);
  assert.equal(meta.bodyNote, '');
  // 不与记录共享引用
  draft.headers.push({ enabled: true, key: 'x', value: 'y' });
  assert.equal(record.request.headers.length, 1);
});

test('buildReplayRequest：过滤自动头 / 停用行 / 空 key，清空二进制与缺失 body，不改原草稿', () => {
  const draft = {
    id: 'capdraft-cap-1',
    name: '',
    method: 'post',
    url: 'https://a.test/x?a=1',
    params: [{ enabled: true, key: 'a', value: '1' }],
    pathParams: [{ key: 'p', value: '1' }],
    headers: [
      { enabled: true, key: 'Cookie', value: 'sid=1' },
      { enabled: true, key: 'Host', value: 'evil.test' },
      { enabled: true, key: 'sec-foo', value: '1' },
      { enabled: true, key: ':path', value: '/x' },
      { enabled: false, key: 'Authorization', value: 'Bearer t' },
      { enabled: true, key: '  ', value: 'blank' },
      { enabled: true, key: 'User-Agent', value: 'UA' },
    ],
    bodyType: 'json',
    body: '{"a":1}',
    bodyForm: [],
    script: 'should be dropped',
    assertions: [{ target: 'status' }],
  };
  const before = JSON.stringify(draft);

  const req = M.buildReplayRequest(draft, { binaryBody: false, bodyNote: '' });
  assert.equal(req.method, 'POST');
  assert.deepEqual(req.headers, [
    { enabled: true, key: 'Cookie', value: 'sid=1' },
    { enabled: true, key: 'User-Agent', value: 'UA' },
  ]);
  assert.equal(req.body, '{"a":1}');
  assert.equal(req.bodyType, 'json');
  assert.equal(req.script, '');
  assert.deepEqual(req.assertions, []);
  assert.deepEqual(req.pathParams, []);
  assert.equal(JSON.stringify(draft), before, '不改原草稿');

  const binary = M.buildReplayRequest(
    { ...draft, bodyType: 'form', body: 'a=1', bodyForm: [{ enabled: true, key: 'a', value: '1' }] },
    { binaryBody: true, bodyNote: 'binary' }
  );
  assert.equal(binary.body, '');
  assert.deepEqual(binary.bodyForm, []);

  const missing = M.buildReplayRequest(draft, { binaryBody: false, bodyNote: 'missing' });
  assert.equal(missing.body, '');
  assert.deepEqual(missing.bodyForm, []);

  const truncated = M.buildReplayRequest(draft, { binaryBody: false, bodyNote: 'truncated' });
  assert.equal(truncated.body, '{"a":1}', '截断的前半段照常发');
});

test('stampName / defaultRecordName：YYYY-MM-DD HH:mm:ss 时间戳命名；requestLabel 仍是 METHOD path', () => {
  const ts = new Date(2026, 11, 21, 16, 55, 3).getTime();
  assert.equal(M.stampName(ts), '2026-12-21 16:55:03');
  assert.equal(
    M.defaultRecordName({ method: 'POST', url: 'https://api.example.com/api/auth/login' }, ts),
    '2026-12-21 16:55:03'
  );
  assert.match(M.defaultRecordName({}), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(
    M.requestLabel({ method: 'POST', url: 'https://api.example.com/api/auth/login?channel=web' }),
    'POST /api/auth/login'
  );
  assert.equal(M.requestLabel({ method: 'get', url: 'https://a.test' }), 'GET /');
  assert.equal(M.requestLabel({ method: 'GET', url: '{{baseUrl}}/users' }), 'GET {{baseUrl}}/users');
  assert.equal(M.requestLabel({ method: 'GET', url: '' }), 'GET');
  const long = 'https://a.test/' + 'x'.repeat(200);
  assert.equal(M.requestLabel({ method: 'POST', url: long }).length, 120);
});

test('summaryFromRecord：字段与后端 summary_of 一致', () => {
  const record = {
    id: 'cap-s-1',
    projectId: 'p1',
    sourceItemId: 'cap-1',
    name: 'POST /api/login',
    type: 'fetch',
    preflight: false,
    savedAt: 1000,
    updatedAt: 2000,
    request: { method: 'POST', url: 'https://a.test/login', bodyType: 'json' },
    captured: {
      status: 200, statusText: 'OK', mimeType: 'application/json', headers: [],
      body: '{"ok":1}', bodyBytes: 8, truncated: false, bodyMissing: false,
      bodyMissingReason: '', binary: false, sizeBytes: 50, timeMs: 12, fromCache: false,
    },
  };
  const s = M.summaryFromRecord(record);
  assert.deepEqual(s, {
    id: 'cap-s-1',
    projectId: 'p1',
    sourceItemId: 'cap-1',
    name: 'POST /api/login',
    type: 'fetch',
    preflight: false,
    savedAt: 1000,
    updatedAt: 2000,
    method: 'POST',
    url: 'https://a.test/login',
    status: 200,
    timeMs: 12,
    sizeBytes: 50,
    mimeType: 'application/json',
    bodyType: 'json',
    hasCaptured: true,
    hasResponseBody: true,
    truncated: false,
  });
  assert.equal(Object.keys(s).length, 18);
  assert.equal(M.summaryFromRecord({ id: 'x' }).hasCaptured, false);
  assert.equal(M.summaryFromRecord({ id: 'x', captured: { body: '' } }).hasResponseBody, false);
});
