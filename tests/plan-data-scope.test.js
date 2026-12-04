// ---------------------------------------------------------------------------
// 数据行作用范围：step（每步各自逐行） / round（整轮共用一行）
//
// 这里只测执行计划这件纯事 —— 真正发请求的循环在 store.runPlan 里，
// 但它只按 runSchedule 给出的分组来跑，所以分组对了，顺序就对了。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runSchedule, rerunTargets } from '../frontend/js/planSteps.js';

const step = (name, request, extra = {}) => ({
  id: name,
  enabled: true,
  request: { name, method: 'GET', ...request },
  ...extra,
});

test('默认 / step：沿用原判定，老方案不受影响', () => {
  const steps = [
    step('登录', { url: '/login', extracts: [{ to: 'token' }] }),
    step('取用户', { url: '/u/{{uid}}' }),
    // 用「整轮步骤」产出的 token → 还是整轮一遍
    step('探活', { url: '/ping', headers: [{ key: 'x', value: '{{token}}' }] }),
  ];
  const expected = { shared: [0, 2], perRow: [1] };
  assert.deepEqual(runSchedule(steps, ['uid']), expected, '不传 dataScope 按 step 处理');
  assert.deepEqual(runSchedule(steps, ['uid'], 'step'), expected);
});

test('round：自动判成 once 的步骤也跟着每轮跑', () => {
  const steps = [
    step('登录', { url: '/login', extracts: [{ to: 'token' }] }),
    step('取用户', { url: '/u/{{uid}}' }),
    step('探活', { url: '/ping', headers: [{ key: 'x', value: '{{token}}' }] }),
  ];
  // 一轮 = 三个接口依次跑完；自动 once 不单独拎出来
  assert.deepEqual(runSchedule(steps, ['uid'], 'round'), { shared: [], perRow: [0, 1, 2] });
});

test('round：三个接口都引用数据列，每轮三个都跑', () => {
  const steps = [
    step('接口1', { url: '/a?id={{id}}' }),
    step('接口2', { url: '/b?id={{id}}' }),
    step('接口3', { url: '/c?id={{id}}' }),
  ];
  assert.deepEqual(runSchedule(steps, ['id'], 'round'), { shared: [], perRow: [0, 1, 2] });
});

test('round：手动标 once 的步骤前置只跑一次', () => {
  const steps = [
    step('登录', { url: '/login', extracts: [{ to: 'token' }] }, { scope: 'once' }),
    step('创建', { url: '/c?id={{id}}' }),
    step('查询', { url: '/q?t={{token}}' }),
  ];
  assert.deepEqual(runSchedule(steps, ['id'], 'round'), { shared: [0], perRow: [1, 2] });
});

test('round：手动标 each 的步骤不被数据判定带跑偏', () => {
  const steps = [
    step('固定', { url: '/fixed' }, { scope: 'each' }),
    step('按行', { url: '/u?id={{id}}' }),
  ];
  assert.deepEqual(runSchedule(steps, ['id'], 'round'), { shared: [], perRow: [0, 1] });
});

test('round：只重跑失败时，自动 once 步骤记在真实行而不是 -1', () => {
  const steps = [
    step('登录', { url: '/login' }), // 自动 once
    step('下单', { url: '/o?id={{id}}' }),
  ];
  const run = {
    shared: [],
    rows: [
      { steps: [{ status: 'ok' }, { status: 'ok' }] },
      { steps: [{ status: 'failed' }, { status: 'ok' }] },
    ],
  };
  assert.ok(rerunTargets(run, steps, ['id']).has('-1:0'), 'step 模式仍是老口径');

  const round = rerunTargets(run, steps, ['id'], 'round');
  assert.ok(round.has('1:0'), 'round 下它每轮都跑，失败在第 2 行');
  assert.ok(!round.has('-1:0'));
});

test('round：手动 once 步骤失败仍记在 -1', () => {
  const steps = [
    step('登录', { url: '/login' }, { scope: 'once' }),
    step('下单', { url: '/o?id={{id}}' }),
  ];
  const run = { shared: [{ status: 'failed' }], rows: [] };
  const marks = rerunTargets(run, steps, ['id'], 'round');
  assert.ok(marks.has('-1:0'));
});
