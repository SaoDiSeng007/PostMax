// ---------------------------------------------------------------------------
// 脚本里的 request：路径怎么取、查询串怎么算
//
// 这段逻辑只有一处，但被四个地方用（发请求的前置 / 后置、跑方案的前置 / 后置）。
// 签名对不上的坑基本都在这里：url 没做变量替换、path 里带了 ?a=1、
// 相对地址直接抛错。所以单独钉住。
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { requestInfo } from '../frontend/js/api.js';

const req = (over = {}) => ({
  method: 'get',
  url: '{{baseUrl}}/api/devstatus',
  params: [],
  pathParams: [],
  ...over,
});

const vars = { baseUrl: 'http://localhost:8000' };

test('path 从最终地址取：变量已替换、不含查询串', () => {
  const info = requestInfo(req({ url: '{{baseUrl}}/api/devstatus?x=1&y=2' }), vars);
  assert.equal(info.url, 'http://localhost:8000/api/devstatus?x=1&y=2');
  assert.equal(info.path, '/api/devstatus');
  assert.equal(info.host, 'http://localhost:8000');
  assert.deepEqual(info.query, { x: '1', y: '2' });
});

test('method 一律大写 —— 脚本里拿它拼签名串，大小写不能看人怎么写', () => {
  assert.equal(requestInfo(req({ method: 'post' }), vars).method, 'POST');
  assert.equal(requestInfo(req({ method: undefined }), vars).method, 'GET');
});

test('路径参数先填再取 path：否则占位符会原样进签名', () => {
  const info = requestInfo(
    req({ url: '{{baseUrl}}/api/users/{id}/detail', pathParams: [{ key: 'id', value: '42' }] }),
    vars
  );
  assert.equal(info.path, '/api/users/42/detail');
});

test('只写了相对地址：path 照样有，host 空着，不抛错', () => {
  const info = requestInfo(req({ url: '/api/devstatus?a=1' }), {});
  assert.equal(info.path, '/api/devstatus');
  assert.equal(info.host, '');
  assert.deepEqual(info.query, { a: '1' });
});

test('同名查询参数只留最后一个（对象装不下数组，别假装能）', () => {
  const info = requestInfo(req({ url: 'http://h/x?a=1&a=2' }), {});
  assert.equal(info.query.a, '2');
});

test('变量没配时保留占位符，不静默变成空串', () => {
  const info = requestInfo(req(), {});
  assert.equal(info.url, '{{baseUrl}}/api/devstatus');
  // 占位符不是合法 URL，退回字符串截取，path 仍是接口那一段
  assert.equal(info.path, '{{baseUrl}}/api/devstatus');
});
