// ---------------------------------------------------------------------------
// 整批勾选（frontend/js/pickScope.js）
//
// 全选 / 半选 / 勾一批 / 取消一批 / 单条切换 —— 接口树、方案步骤、挑接口弹窗、
// 导出勾选树四处共用这一份，口径错一处就有一处「半选」看着像没勾。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allPicked, somePicked, applyPick, toggleOne } from '../frontend/js/pickScope.js';

test('allPicked：空批不算全选；全在 picked 里才算', () => {
  assert.equal(allPicked([], []), false, '没东西可选时复选框应是空的');
  assert.equal(allPicked([], ['a']), false);
  assert.equal(allPicked(['a', 'b'], ['a', 'b']), true);
  assert.equal(allPicked(['a', 'b'], ['b', 'a']), true, '不要求顺序');
  assert.equal(allPicked(['a', 'b'], ['a']), false);
});

test('allPicked：picked 里带着别的批次的 id 不影响', () => {
  assert.equal(allPicked(['a', 'b'], ['x', 'a', 'b', 'y']), true);
});

test('somePicked：勾了一部分才是半选', () => {
  assert.equal(somePicked(['a', 'b'], ['a']), true);
  assert.equal(somePicked(['a', 'b'], ['a', 'b']), false, '全选不算半选');
  assert.equal(somePicked(['a', 'b'], []), false, '都没勾不算半选');
  assert.equal(somePicked([], ['a']), false, '空批永远不是半选');
});

test('somePicked：picked 里额外带着别处的 id，不会按数量误判成未勾', () => {
  // 批次里勾了 1 个（共 2 个），picked 另有 5 个别的 id —— 仍然是半选
  assert.equal(somePicked(['a', 'b'], ['a', 'x1', 'x2', 'x3', 'x4', 'x5']), true);
  // 批次里全勾了，另外也有别处的 —— 不算半选
  assert.equal(somePicked(['a', 'b'], ['a', 'b', 'x1']), false);
});

test('applyPick 勾选整批：保留别处已勾的，把这一批放到末尾', () => {
  const picked = ['x', 'b', 'y'];
  const out = applyPick(picked, ['a', 'b', 'c'], true);
  assert.deepEqual(out, ['x', 'y', 'a', 'b', 'c']);
  assert.deepEqual(picked, ['x', 'b', 'y'], '不能改原数组');
});

test('applyPick 取消整批：只移出这一批，别处的不动', () => {
  const picked = ['x', 'a', 'y', 'b'];
  const out = applyPick(picked, ['a', 'b', 'c'], false);
  assert.deepEqual(out, ['x', 'y']);
  assert.deepEqual(picked, ['x', 'a', 'y', 'b']);
});

test('applyPick 勾选已经勾过的批次不产生重复', () => {
  const out = applyPick(['a', 'b'], ['a', 'b'], true);
  assert.deepEqual(out, ['a', 'b']);
});

test('toggleOne：单条切换返回新数组，不修改原数组', () => {
  const picked = ['a'];
  const added = toggleOne(picked, 'b');
  assert.deepEqual(added, ['a', 'b']);
  assert.deepEqual(picked, ['a']);

  const removed = toggleOne(added, 'a');
  assert.deepEqual(removed, ['b']);
  assert.deepEqual(added, ['a', 'b']);
});

test('toggleOne：不在列表里就加，在就删', () => {
  assert.deepEqual(toggleOne([], 'a'), ['a']);
  assert.deepEqual(toggleOne(['a'], 'a'), []);
  assert.deepEqual(toggleOne(['a', 'b', 'a'], 'a'), ['b'], '重复项一并删掉');
});
