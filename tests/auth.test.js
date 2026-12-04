// 「引用了鉴权方案」这件事的纯逻辑：拼脚本、合请求头。
//
// 这两条规则一旦写歪，表现都是「签名对不上」或者「请求头被悄悄换掉」，
// 在界面上点一遍很难发现 —— 所以单独钉住。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { composePreScript, mergeAuthHeaders } from '../frontend/js/auth.js';

// ------------------------------- 拼脚本 -------------------------------

test('composePreScript：鉴权那段排在接口自己的脚本前面', () => {
  const out = composePreScript({ name: '默认', script: 'env.set("a", 1)' }, 'env.set("b", 2)');
  assert.ok(out.indexOf('env.set("a", 1)') < out.indexOf('env.set("b", 2)'));
});

test('composePreScript：两段都在，中间留空行（不然注释会和上一行粘在一起）', () => {
  const out = composePreScript({ name: '默认', script: 'var a = 1' }, 'var b = 2');
  assert.equal(out, '// ---- 鉴权：默认 ----\nvar a = 1\n\n// ---- 本接口的前置脚本 ----\nvar b = 2');
});

test('composePreScript：只引用了鉴权，没有自己的脚本', () => {
  const out = composePreScript({ name: '默认', script: 'var a = 1' }, '');
  assert.ok(out.includes('var a = 1'));
  assert.ok(!out.includes('本接口的前置脚本'));
});

test('composePreScript：没引用鉴权，只有自己的脚本', () => {
  const out = composePreScript(null, 'var b = 2');
  assert.equal(out, '// ---- 本接口的前置脚本 ----\nvar b = 2');
});

test('composePreScript：两边都没有 —— 返回空串，调用方据此跳过不建 Worker', () => {
  assert.equal(composePreScript(null, ''), '');
  assert.equal(composePreScript(null, undefined), '');
});

test('composePreScript：纯空白的脚本算没有', () => {
  assert.equal(composePreScript({ name: 'x', script: '  \n\t ' }, '   '), '');
});

test('composePreScript：方案名里的换行压平，别把下一行代码截成注释', () => {
  const out = composePreScript({ name: '默认\n鉴权', script: 'var a = 1' }, '');
  assert.ok(out.startsWith('// ---- 鉴权：默认 鉴权 ----'));
});

// ------------------------------- 合请求头 -------------------------------

test('mergeAuthHeaders：接口自己写的头优先，方案里同名的不要', () => {
  const out = mergeAuthHeaders(
    [{ key: 'Authorization', value: '本接口的' }],
    [{ key: 'Authorization', value: '方案的' }]
  );
  assert.deepEqual(out, [{ key: 'Authorization', value: '本接口的' }]);
});

test('mergeAuthHeaders：接口没有的，方案补上', () => {
  const out = mergeAuthHeaders(
    [{ key: 'Accept', value: 'json' }],
    [
      { key: 'Authorization', value: 'x' },
      { key: 'X-Timestamp', value: '1' },
    ]
  );
  assert.deepEqual(
    out.map((h) => h.key),
    ['Accept', 'Authorization', 'X-Timestamp']
  );
});

test('mergeAuthHeaders：同名判断不分大小写（HTTP 头本来就一样）', () => {
  const out = mergeAuthHeaders(
    [{ key: 'authorization', value: 'a' }],
    [{ key: 'Authorization', value: 'b' }]
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].value, 'a');
});

test('mergeAuthHeaders：不改动入参（合并结果要能安全地继续往里 push Content-Type）', () => {
  const own = [{ key: 'A', value: '1' }];
  const extra = [{ key: 'B', value: '2' }];
  const out = mergeAuthHeaders(own, extra);
  out.push({ key: 'C', value: '3' });
  assert.equal(own.length, 1);
  assert.equal(extra.length, 1);
});

test('mergeAuthHeaders：空 key 的行跳过（发出去没意义，还会占住名字）', () => {
  const out = mergeAuthHeaders([], [{ key: '', value: 'whatever' }]);
  assert.deepEqual(out, []);
});

test('mergeAuthHeaders：两个入参都可以是 undefined', () => {
  assert.deepEqual(mergeAuthHeaders(undefined, undefined), []);
});
