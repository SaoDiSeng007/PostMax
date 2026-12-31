// ---------------------------------------------------------------------------
// 前后端双实现契约测试（脚本静态扫描）
//
// 和后端共用 tests/fixtures/contract-var-catalog.json：这里用前端 varCatalog.js
// 跑一遍，把结果写成 JSON（由 CONTRACT_JS_VARCAT_OUT 指定路径），
// Python 端 tests/test_contract_var_catalog.py 读取同一份结果逐条比对。
// 直接在这里也跑一遍「自洽」断言，保证 fixture 有意义。
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { hasDynamicScriptWrites, varNamesOfScript } from '../frontend/js/varCatalog.js';

const fixtureUrl = new URL('./fixtures/contract-var-catalog.json', import.meta.url);
const cases = JSON.parse(readFileSync(fixtureUrl, 'utf8')).scriptCases;

const jsVarNames = cases.map((c) => varNamesOfScript(c.text));
const jsHasDynamic = cases.map((c) => hasDynamicScriptWrites(c.text));

// 只在显式指定 CONTRACT_JS_VARCAT_OUT 时写文件（tests/run_contract.py 会设），平时的 npm test 不碰工作区
if (process.env.CONTRACT_JS_VARCAT_OUT) {
  writeFileSync(
    process.env.CONTRACT_JS_VARCAT_OUT,
    JSON.stringify({ varNames: jsVarNames, hasDynamic: jsHasDynamic }, null, 2)
  );
}

test('fixture 覆盖静态识别、动态识别与空脚本', () => {
  assert.ok(jsVarNames.some((names) => names.length > 0), '至少有一条识别出变量名');
  assert.ok(jsVarNames.some((names) => names.length === 0), '至少有一条不识别出变量名');
  assert.ok(jsHasDynamic.includes(true), '至少有一条判定有动态写入');
  assert.ok(jsHasDynamic.includes(false), '至少有一条判定没有动态写入');
});

test('前端扫描结果与 fixture 条数一一对应', () => {
  assert.equal(jsVarNames.length, cases.length);
  assert.equal(jsHasDynamic.length, cases.length);
});
