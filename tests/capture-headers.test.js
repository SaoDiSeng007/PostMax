// ---------------------------------------------------------------------------
// 自动请求头常量与重发前过滤（frontend/js/captureMap.js）
//
// 自动头名单在前后端各存一份：这里用固定清单钉住前端这一份，
// tests/contract.test.js 再比对前后端两份是否一致。
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_HEADERS,
  AUTO_PREFIXES,
  isAutoHeader,
  autoHeadersOf,
  businessHeadersOf,
  filterReplayHeaders,
  toDraft,
  buildReplayRequest,
} from '../frontend/js/captureMap.js';

const EXPECTED_HEADERS = [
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

test('AUTO_HEADERS / AUTO_PREFIXES 是固定清单', () => {
  assert.deepEqual([...AUTO_HEADERS], EXPECTED_HEADERS);
  assert.deepEqual([...AUTO_PREFIXES], ['sec-', ':']);
});

test('isAutoHeader：名单内全部命中（含大小写），sec- / : 前缀命中', () => {
  for (const name of EXPECTED_HEADERS) {
    assert.equal(isAutoHeader(name), true, name);
    assert.equal(isAutoHeader(name.toUpperCase()), true, name.toUpperCase());
    assert.equal(isAutoHeader('  ' + name + ' '), true, '带空白也算：' + name);
  }
  assert.equal(isAutoHeader('Sec-Fetch-Site'), true);
  assert.equal(isAutoHeader('sec-ch-ua'), true);
  assert.equal(isAutoHeader('sec-websocket-key'), true);
  assert.equal(isAutoHeader(':authority'), true);
  assert.equal(isAutoHeader(':method'), true);
});

test('isAutoHeader：业务头不误伤', () => {
  for (const name of [
    'cookie', 'Cookie', 'authorization', 'Authorization', 'user-agent', 'User-Agent',
    'accept', 'content-type', 'Content-Type', 'origin', 'referer', 'x-request-id',
    'x-token', 'x-sec-token', 'section', 'te-st', '', '   ', null, undefined,
  ]) {
    assert.equal(isAutoHeader(name), false, String(name));
  }
});

test('autoHeadersOf / businessHeadersOf：按名单分桶且保持原顺序', () => {
  const headers = [
    { key: 'Host', value: 'a.test' },
    { key: 'Cookie', value: 'a=1' },
    { key: 'Sec-Fetch-Site', value: 'same-origin' },
    { key: 'Accept', value: '*/*' },
    { key: ':path', value: '/x' },
    { key: 'content-type', value: 'application/json' },
  ];
  assert.deepEqual(autoHeadersOf(headers), [
    { key: 'Host', value: 'a.test' },
    { key: 'Sec-Fetch-Site', value: 'same-origin' },
    { key: ':path', value: '/x' },
  ]);
  assert.deepEqual(businessHeadersOf(headers), [
    { enabled: true, key: 'Cookie', value: 'a=1' },
    { enabled: true, key: 'Accept', value: '*/*' },
    { enabled: true, key: 'content-type', value: 'application/json' },
  ]);
});

test('filterReplayHeaders：用户手填 Host / sec-foo / :path 一律丢掉，Cookie / Authorization / User-Agent 保留', () => {
  const rows = [
    { enabled: true, key: 'Host', value: 'evil.test' },
    { enabled: true, key: 'sec-foo', value: '1' },
    { enabled: true, key: ':path', value: '/x' },
    { enabled: true, key: 'Content-Length', value: '999' },
    { enabled: true, key: 'Accept-Encoding', value: 'br' },
    { enabled: true, key: 'Cookie', value: 'sid=1' },
    { enabled: true, key: 'Authorization', value: 'Bearer t' },
    { enabled: true, key: 'User-Agent', value: 'UA' },
    { enabled: true, key: 'content-type', value: 'application/json' },
    { enabled: false, key: 'X-Off', value: '1' },
    { enabled: true, key: '   ', value: 'x' },
    { enabled: true, key: 'X-Keep', value: 'v' },
  ];
  assert.deepEqual(filterReplayHeaders(rows), [
    { enabled: true, key: 'Cookie', value: 'sid=1' },
    { enabled: true, key: 'Authorization', value: 'Bearer t' },
    { enabled: true, key: 'User-Agent', value: 'UA' },
    { enabled: true, key: 'content-type', value: 'application/json' },
    { enabled: true, key: 'X-Keep', value: 'v' },
  ]);
  // 大小写与空白变体同样被丢掉
  assert.deepEqual(
    filterReplayHeaders([
      { enabled: true, key: ' HOST ', value: 'x' },
      { enabled: true, key: 'SEC-X', value: 'y' },
      { enabled: true, key: ' :authority', value: 'z' },
    ]),
    []
  );
  assert.deepEqual(filterReplayHeaders(null), []);
});

test('toDraft + buildReplayRequest：抓包得到的请求重发时只带业务头', () => {
  const item = {
    id: 'cap-9',
    method: 'GET',
    url: 'https://a.test/api/me?x=1',
    requestHeaders: [
      { key: 'Host', value: 'a.test' },
      { key: 'accept-encoding', value: 'gzip, br' },
      { key: 'sec-ch-ua', value: '"Chromium"' },
      { key: 'Cookie', value: 'sid=1' },
      { key: 'Accept', value: 'application/json' },
    ],
    requestBody: null,
  };
  const { draft, meta } = toDraft(item);
  // 用户又在表格里手填了自动头
  draft.headers.push({ enabled: true, key: 'Connection', value: 'keep-alive' });
  draft.headers.push({ enabled: true, key: 'Sec-Fetch-Mode', value: 'cors' });
  draft.headers.push({ enabled: true, key: 'X-Custom', value: '1' });

  const req = buildReplayRequest(draft, meta);
  assert.deepEqual(req.headers.map((h) => h.key), ['Cookie', 'Accept', 'X-Custom']);
  assert.equal(req.method, 'GET');
  assert.equal(req.url, 'https://a.test/api/me?x=1');
});
