// ---------------------------------------------------------------------------
// 前后端契约测试：JSON body 插值（interpolateJson / interpolate_json）
//
// 断言 / 提取的执行已收归后端唯一实现，不再做双实现比对；
// 剩下真正双端各跑一份的是变量插值：脚本插值见 contract-script-interp.test.js，
// JSON body 插值在这里与后端 vars.interpolate_json 用同一份 fixture 比对。
// ---------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { interpolateJson, stripJsonComments } from '../frontend/js/api.js';

const fixtureUrl = new URL('./fixtures/contract-json-interp.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8'));

const outputs = fixture.cases.map((c) => interpolateJson(stripJsonComments(c.body), fixture.vars));

if (process.env.CONTRACT_JSON_OUT) {
  writeFileSync(process.env.CONTRACT_JSON_OUT, JSON.stringify({ jsonInterp: outputs }, null, 2));
}

test('JSON 插值自洽：有值的产出全部是合法 JSON 且字符串内容原样还原', () => {
  for (let i = 0; i < fixture.cases.length; i++) {
    const name = fixture.cases[i].name;
    if (fixture.cases[i].name.includes('漏配')) continue;
    assert.doesNotThrow(() => JSON.parse(outputs[i]), `${name} 产出的应是合法 JSON：${outputs[i]}`);
  }
  const first = JSON.parse(outputs[0]);
  assert.equal(first.pass, fixture.vars.pass, '双引号、反斜杠、换行、制表符都要原样还原');
  assert.equal(JSON.parse(outputs[1]).pass, ` ${fixture.vars.pass} `);
  assert.equal(JSON.parse(outputs[2]).pass, fixture.vars.pass);
  assert.deepEqual(JSON.parse(outputs[3]), { n: 42, b: true, a: [1, 2] });
  assert.deepEqual(JSON.parse(outputs[4]), { code: '01' });
});

test('漏配变量原样保留占位符', () => {
  assert.ok(outputs[5].includes('{{missing}}'));
  assert.ok(outputs[5].includes('hello'));
});
