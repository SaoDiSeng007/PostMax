// ---------------------------------------------------------------------------
// 前后端双实现契约测试（内置变量 / 过滤器 / 变量表合成）
//
// 和后端共用 tests/fixtures/contract-var-rules.json：这里用前端
// varsuggest.js（内置变量识别、过滤器）和 store.js 的 vars（变量表合成）跑一遍，
// 把结果写成 JSON（由 CONTRACT_JS_VARRULES_OUT 指定路径），
// Python 端 tests/test_contract_var_rules.py 读取同一份结果逐条比对。
// 直接在这里也跑一遍「自洽」断言，保证 fixture 有意义。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';

register('./vue-loader.mjs', import.meta.url);

await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = { documentElement: { dataset: {} } };

const { BUILTIN_VARS, VAR_FILTERS, isBuiltinVar } = await import('../frontend/js/varsuggest.js');
const S = await import('../frontend/js/store.js');

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/contract-var-rules.json', import.meta.url), 'utf8')
);

const clone = (o) => JSON.parse(JSON.stringify(o));

const jsHasBuiltin = fixture.builtinNames.map((name) => isBuiltinVar(name));
const jsShares = {};
for (const filter of fixture.filters.names) {
  jsShares[filter] = fixture.filters.values.map((v) => VAR_FILTERS[filter](v));
}

const jsVars = fixture.varCases.map((c) => {
  S.state.projects = [{ id: c.projectId, name: 'P', dirs: [], requests: [], plans: [] }];
  S.state.environments = clone(c.environments);
  S.state.activeProjectId = c.projectId;
  S.state.activeEnvId = c.envId;
  S.state.activeUserId = c.userId;
  return { ...S.vars.value };
});

const result = {
  builtinNames: fixture.builtinNames,
  hasBuiltin: jsHasBuiltin,
  builtinList: BUILTIN_VARS.map((b) => b.name),
  filterNames: Object.keys(VAR_FILTERS),
  filterOutputs: jsShares,
  vars: jsVars,
};

// 只在显式指定 CONTRACT_JS_VARRULES_OUT 时写文件（tests/run_contract.py 会设），平时的 npm test 不碰工作区
if (process.env.CONTRACT_JS_VARRULES_OUT) {
  writeFileSync(process.env.CONTRACT_JS_VARRULES_OUT, JSON.stringify(result, null, 2));
}

test('fixture 覆盖内置与非内置、过滤器与变量表各类情况', () => {
  assert.ok(jsHasBuiltin.includes(true), '至少有一个名字是内置变量');
  assert.ok(jsHasBuiltin.includes(false), '至少有一个名字不是内置变量');
  assert.ok(fixture.filters.names.length > 0, '至少有一个过滤器');
  assert.ok(fixture.filters.values.length > 0, '过滤器至少有一个输入');
  assert.ok(jsVars.some((v) => Object.keys(v).length > 0), '至少有一种情况有变量');
  assert.ok(jsVars.some((v) => Object.keys(v).length === 0), '至少有一种情况是空表');
});

test('前端结果与 fixture 条数一一对应', () => {
  assert.equal(jsHasBuiltin.length, fixture.builtinNames.length);
  assert.equal(jsVars.length, fixture.varCases.length);
});
