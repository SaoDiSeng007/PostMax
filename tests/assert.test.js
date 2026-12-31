// ---------------------------------------------------------------------------
// 断言与提取的前端「配置 / 展示」辅助测试
//
// 执行语义由后端 backend/engine/assertions.py 承担（见 tests/test_assertions.py），
// 这里只测下拉清单、提取规则预检、路径拼接/读取与 JSON 树展平搜索。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  EXTRACT_SOURCES,
  OP_LABELS,
  extractRuleIssues,
  flattenTree,
  formatValue,
  getByPath,
  joinBodyPath,
  joinIndexPath,
  parseBody,
} from '../frontend/js/assert.js';

test('操作符清单与提取来源下拉齐全', () => {
  assert.equal(OP_LABELS.type, '类型是');
  assert.equal(OP_LABELS.length, '长度');
  assert.equal(OP_LABELS.schema, '符合 schema');
  assert.deepEqual(EXTRACT_SOURCES.map((s) => s.value), ['body', 'header', 'text', 'status']);
});

test('提取规则预检：空行 / 缺变量名 / 缺路径都能提前指出来', () => {
  assert.deepEqual(extractRuleIssues([
    { from: 'body', path: 'data.token', to: 'tk' },
    { from: 'status', to: 'code' },
  ]), []);
  const issues = extractRuleIssues([
    {},
    { from: 'body', path: 'a.b' },
    { from: 'header', to: 'tk' },
    { from: 'text', path: 'x', to: '' },
  ]);
  assert.deepEqual(issues, [
    '第 1 条是空行',
    '第 2 条没填变量名',
    '第 3 条没填路径',
    '第 4 条没填变量名',
  ]);
});

test('路径读取与拼接：getByPath 认得 joinBodyPath / joinIndexPath 拼出的路径', () => {
  const src = { data: { list: [{ token: 'T0' }, { token: 'T1' }] } };
  const p = joinBodyPath(joinBodyPath('data', 'list'), '0');
  assert.equal(joinIndexPath('data.list', 1) + '.token', 'data.list[1].token');
  assert.ok(joinBodyPath('data', 'a.b') === null, '键里带点时拼不出路径，返回 null');
  assert.equal(getByPath(src, '$.data.list[1].token'), 'T1');
  assert.equal(getByPath(src, p + '.token'), 'T0');
  assert.equal(parseBody({ body: '{"a":1}' }).a, 1);
  assert.equal(parseBody({ body: 'not json' }), undefined);
});

test('展平遍历：不传上限时走完整棵树', () => {
  const nodes = flattenTree({ a: { b: { c: 1 } }, d: [1, 2] });
  assert.deepEqual(
    nodes.map((n) => n.path),
    ['', 'a', 'a.b', 'a.b.c', 'd', 'd.0', 'd.1']
  );
});

test('展平遍历：给了上限就到顶即停（大响应里每次按键全量遍历会卡手）', () => {
  const tree = { a: { b: { c: 1 } }, d: [1, 2, 3] };
  const capped = flattenTree(tree, '', '', [], 3);
  assert.equal(capped.length, 3);
  assert.deepEqual(capped.map((n) => n.path), ['', 'a', 'a.b'], '深度优先，取到上限为止');
});

test('格式化取值结果', () => {
  assert.equal(formatValue(undefined), 'undefined');
  assert.equal(formatValue(null), 'null');
  assert.equal(formatValue({ a: 1 }), '{"a":1}');
  assert.equal(formatValue('x'), 'x');
});
