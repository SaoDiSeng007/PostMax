// ---------------------------------------------------------------------------
// 文本当 JSON 解析（frontend/js/jsonText.js）
//
// 三处展示（响应面板 / 历史详情 / 方案报告）共用同一条判空规则：
// 不是字符串、空串、解析失败一律 undefined；解析成功要保留 falsy 值（0 / false / null）。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonText } from '../frontend/js/jsonText.js';

test('对象、数组、字符串正常解析', () => {
  assert.deepEqual(parseJsonText('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonText('[1,2]'), [1, 2]);
  assert.equal(parseJsonText('"x"'), 'x');
});

test('falsy 的 JSON 值不能被当成解析失败', () => {
  assert.equal(parseJsonText('0'), 0);
  assert.equal(parseJsonText('false'), false);
  assert.equal(parseJsonText('null'), null, 'null 是合法结果，不等于 undefined');
  assert.equal(parseJsonText('""'), '');
});

test('空串、纯空白、非法 JSON 都返回 undefined', () => {
  assert.equal(parseJsonText(''), undefined);
  assert.equal(parseJsonText('   '), undefined);
  assert.equal(parseJsonText('{oops'), undefined);
  assert.equal(parseJsonText('{"a":}'), undefined);
});

test('非字符串输入一律返回 undefined，不靠异常兜底', () => {
  for (const value of [undefined, null, 0, 123, true, {}, [], () => {}]) {
    assert.equal(parseJsonText(value), undefined, String(value));
  }
});

test('带 BOM 的 JSON 文本解析失败（与 JSON.parse 行为一致）', () => {
  assert.equal(parseJsonText('\uFEFF{"a":1}'), undefined);
});
