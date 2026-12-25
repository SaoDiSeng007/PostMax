// ---------------------------------------------------------------------------
// 响应体默认展开的预算（frontend/js/expandBudget.js）
//
// 盯三件事：换响应是发新预算、铺到上限就折起（余额清零）、余额不够时整层不展开。
// 预算是共享可变对象 —— 同一棵树上多层依次扣，顺序不同结果也会不同。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_EXPAND_ROWS,
  CHILD_BATCH,
  newExpandBudget,
  takeExpandBudget,
} from '../frontend/js/expandBudget.js';

test('新预算：初始余额为整棵树的上限', () => {
  assert.equal(AUTO_EXPAND_ROWS, 3000);
  assert.equal(CHILD_BATCH, 200);
  assert.deepEqual(newExpandBudget(), { left: AUTO_EXPAND_ROWS });
});

test('预算为 null 表示不限：永远允许，也不报错', () => {
  assert.equal(takeExpandBudget(null, 0), true);
  assert.equal(takeExpandBudget(null, 10), true);
  assert.equal(takeExpandBudget(null, 100000), true);
  assert.equal(takeExpandBudget(undefined, 5), true);
});

test('单层扣 min(子项数, CHILD_BATCH)，超出 200 的部分不预扣', () => {
  const budget = newExpandBudget();
  assert.equal(takeExpandBudget(budget, 10), true);
  assert.equal(budget.left, AUTO_EXPAND_ROWS - 10);

  assert.equal(takeExpandBudget(budget, 500), true);
  assert.equal(budget.left, AUTO_EXPAND_ROWS - 10 - CHILD_BATCH);
});

test('余额不够：拒绝展开并把余额清零（不会留下负余额）', () => {
  const budget = { left: 199 };
  assert.equal(takeExpandBudget(budget, 200), false);
  assert.equal(budget.left, 0);
});

test('余额刚好够：允许展开，余额归零，下一层折起', () => {
  const budget = { left: 200 };
  assert.equal(takeExpandBudget(budget, 200), true);
  assert.equal(budget.left, 0);

  assert.equal(takeExpandBudget(budget, 1), false);
  assert.equal(budget.left, 0);
});

test('子项数为 0 或负数：不扣行数，仍然允许展开', () => {
  const budget = { left: 5 };
  assert.equal(takeExpandBudget(budget, 0), true);
  assert.equal(budget.left, 5);
  assert.equal(takeExpandBudget(budget, -3), true);
  assert.equal(budget.left, 5);
});

test('共享预算：一层层铺到上限后，更深的层就折起来', () => {
  const budget = newExpandBudget();
  const layers = AUTO_EXPAND_ROWS / CHILD_BATCH; // 15 层 × 200 行 = 3000
  for (let i = 0; i < layers; i += 1) {
    assert.equal(takeExpandBudget(budget, CHILD_BATCH), true, `第 ${i + 1} 层应展开`);
  }
  assert.equal(budget.left, 0);
  assert.equal(takeExpandBudget(budget, CHILD_BATCH), false, '第 16 层折起');
  assert.equal(budget.left, 0);
});
