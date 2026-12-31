// ---------------------------------------------------------------------------
// 前后端双实现契约测试：脚本里的 {{变量}} 插值（interpolateScript）
//
// 同一个 fixture 前端 assert 与后端 vars.interpolate_script 各跑一遍：
// 前端结果写到 CONTRACT_JS_OUT（tests/run_contract.py 设置），Python 端逐条比。
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { interpolateScript } from '../frontend/js/api.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/contract-script-interp.json', import.meta.url), 'utf8'));
const results = fixture.cases.map((c) => interpolateScript(c.code, fixture.vars));

if (process.env.CONTRACT_JS_OUT) {
  writeFileSync(process.env.CONTRACT_JS_OUT, JSON.stringify({ scriptInterp: results }, null, 2));
}

test('脚本插值：几条关键语义自洽（字符串带引号 / 字面量保型 / 漏配保留原名）', () => {
  assert.equal(results[0].code, 'var app_id = "a-123";');
  assert.equal(results[1].code, 'var x = 42, y = true, z = [1,2], o = {"a":1}, n = null;');
  assert.equal(results[3].code, 'var u = "https://a.com/u-1";');
  assert.deepEqual(results[6].missing, ['missing', 'other']);
  assert.equal(results[6].code.includes('{{missing}}'), true);
});
