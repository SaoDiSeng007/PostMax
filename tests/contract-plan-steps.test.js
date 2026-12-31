// ---------------------------------------------------------------------------
// 前后端双实现契约测试（方案步骤纯判断）
//
// 和后端共用 tests/fixtures/contract-plan-steps.json：这里用前端 planSteps.js
// 跑一遍，把结果写成 JSON（由 CONTRACT_JS_PLAN_OUT 指定路径），
// Python 端 tests/test_contract_plan_steps.py 读取同一份结果逐条比对。
// 直接在这里也跑一遍「自洽」断言，保证 fixture 有意义。
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import {
  requestVarTexts,
  requestVarNames,
  usesData,
  usesTestData,
  stepVerdict,
  stepScopes,
  runSchedule,
  rerunTargets,
  stepProduces,
} from '../frontend/js/planSteps.js';

const fixtureUrl = new URL('./fixtures/contract-plan-steps.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8'));

const rerunOut = (c) =>
  [...rerunTargets(c.run, c.steps, c.columns, c.dataScope || 'step').entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
  );

const jsResult = {
  requestVarTexts: fixture.requestVarCases.map((c) =>
    requestVarTexts(c.request, { enabledOnly: !!c.enabledOnly })
  ),
  requestVarNames: fixture.requestVarCases.map((c) =>
    requestVarNames(c.request, { enabledOnly: !!c.enabledOnly })
  ),
  usesData: fixture.usesDataCases.map((c) => usesData(c.step, c.columns)),
  usesTestData: fixture.usesDataCases.map((c) => usesTestData(c.step, c.columns)),
  stepVerdict: fixture.stepVerdictCases.map((c) => stepVerdict(c.result, c.assertions)),
  stepScopes: fixture.stepScopesCases.map((c) => stepScopes(c.steps, c.columns)),
  runSchedule: fixture.runScheduleCases.map((c) =>
    runSchedule(c.steps, c.columns, c.dataScope || 'step')
  ),
  rerunTargets: fixture.rerunTargetsCases.map(rerunOut),
  stepProduces: fixture.stepProducesCases.map((c) => [...stepProduces(c.step)].sort()),
};

// 只在显式指定 CONTRACT_JS_PLAN_OUT 时写文件（tests/run_contract.py 会设），平时的 npm test 不碰工作区
if (process.env.CONTRACT_JS_PLAN_OUT) {
  writeFileSync(process.env.CONTRACT_JS_PLAN_OUT, JSON.stringify(jsResult, null, 2));
}

test('fixture 覆盖了各种判定结果（每类都有正反两种）', () => {
  const allScopes = jsResult.stepScopes.flat();
  assert.ok(allScopes.includes('each'), '至少有一个步骤按行跑');
  assert.ok(allScopes.includes('once'), '至少有一个步骤整轮跑');
  assert.ok(jsResult.runSchedule.some((s) => s.shared.length > 0), '至少有一次计划有 shared 步骤');
  assert.ok(jsResult.runSchedule.some((s) => s.perRow.length > 0), '至少有一次计划有 perRow 步骤');
  assert.ok(jsResult.stepVerdict.some((v) => v.ok), '至少有一条判定通过');
  assert.ok(jsResult.stepVerdict.some((v) => !v.ok), '至少有一条判定失败');
  assert.ok(jsResult.rerunTargets.flat().some(([, kind]) => kind === 'target'));
  assert.ok(jsResult.rerunTargets.flat().some(([, kind]) => kind === 'dep'));
  assert.ok(jsResult.usesData.includes(true));
  assert.ok(jsResult.usesData.includes(false));
  assert.ok(jsResult.stepProduces.some((names) => names.length > 0));
});

test('前端结果与 fixture 条数一一对应', () => {
  assert.equal(jsResult.requestVarTexts.length, fixture.requestVarCases.length);
  assert.equal(jsResult.usesData.length, fixture.usesDataCases.length);
  assert.equal(jsResult.stepVerdict.length, fixture.stepVerdictCases.length);
  assert.equal(jsResult.stepScopes.length, fixture.stepScopesCases.length);
  assert.equal(jsResult.runSchedule.length, fixture.runScheduleCases.length);
  assert.equal(jsResult.rerunTargets.length, fixture.rerunTargetsCases.length);
  assert.equal(jsResult.stepProduces.length, fixture.stepProducesCases.length);
});
