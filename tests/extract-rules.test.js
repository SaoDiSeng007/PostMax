// ---------------------------------------------------------------------------
// 「配了提取 / 脚本，发送后变量还是空的」的两个静默坑
//
//   1. 提取行填了一半（缺变量名 / 缺路径）→ runExtracts 直接跳过，界面不说；
//   2. 脚本框的占位符是一整段能跑的示例代码 → 看着像「已经写了脚本」，
//      实际 textarea 是空的，一个字都没执行。
//
// 前者测 extractRuleIssues 的判定；后者按老规矩从源码核「占位符必须是一行」。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { extractRuleIssues, getByPath } from '../frontend/js/assert.js';

// 脚本页在 ScriptEditor 里，占位符与「为什么不能运行」的文案都在那边
const src =
  readFileSync(
    fileURLToPath(new URL('../frontend/js/components/RequestEditor.js', import.meta.url)),
    'utf8'
  ) +
  readFileSync(
    fileURLToPath(new URL('../frontend/js/components/ScriptEditor.js', import.meta.url)),
    'utf8'
  );

test('提取行填全了不报问题', () => {
  assert.deepEqual(extractRuleIssues([{ from: 'body', path: 'data.token', to: 'token' }]), []);
});

test('没填变量名要点出来 —— 这正是「发送成功但变量没落」的常见原因', () => {
  const issues = extractRuleIssues([{ from: 'body', path: 'data.token', to: '' }]);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /没填变量名/);
});

test('没填路径也要点出来，但 status 来源不需要路径', () => {
  assert.match(extractRuleIssues([{ from: 'body', path: '', to: 'token' }])[0], /没填路径/);
  assert.deepEqual(extractRuleIssues([{ from: 'status', path: '', to: 'code' }]), []);
});

test('一行都没填的空行单独算一种，且下标从 1 数', () => {
  const issues = extractRuleIssues([
    { from: 'body', path: 'ok', to: 'ok' },
    { from: 'body', path: '', to: '' },
  ]);
  assert.deepEqual(issues, ['第 2 条是空行']);
});

test('老数据没有 from 字段时按 body 处理，不会误判', () => {
  assert.deepEqual(extractRuleIssues([{ path: 'token', to: 'token' }]), []);
  assert.match(extractRuleIssues([{ path: '', to: 'token' }])[0], /没填路径/);
});

test('没有提取规则时不报问题', () => {
  assert.deepEqual(extractRuleIssues([]), []);
  assert.deepEqual(extractRuleIssues(undefined), []);
});

test('脚本占位符必须是一行 —— 多行示例会被当成「已经写好的脚本」', () => {
  for (const name of ['scriptPlaceholder', 'afterScriptPlaceholder']) {
    const m = src.match(new RegExp(`const ${name} =\\s*\\n?\\s*(["'][\\s\\S]*?["']);`));
    assert.ok(m, `${name} 得抠得出来 —— 改了写法就同步改这个测试`);
    assert.ok(!m[1].includes('\\n'), `${name} 不能是多行示例`);
  }
});

test('空脚本要说清为什么不能运行；示例只在要用的地方出现一下', () => {
  // 运行按钮置灰时，用 title 说清原因 —— 不再单独摆一句「空脚本」占着工具带
  assert.match(src, /脚本是空的，没有可运行的东西/);
  assert.ok(!/insertScriptSample/.test(src), '示例不再常驻工具带');
  assert.ok(!/>示例</.test(src), '工具带上没有那颗「示例」了');
  // 库空着、编辑框也空着时，片段栏才给一个「插入一段示例」
  const panel = readFileSync(
    fileURLToPath(new URL('../frontend/js/components/SnippetPanel.js', import.meta.url)),
    'utf8'
  );
  assert.match(panel, /v-if="sample && !hasScript"/, '已经写了脚本就别再塞示例');
  assert.match(panel, /插入一段示例/);
});

test('提取表格下面要能显示不合格的行', () => {
  assert.match(src, /extractIssues\.length/, '模板里得真的渲染出来');
  assert.match(src, /error-text/, '用红字，别混在灰色说明里');
});

test('$.data.token 这种 JSONPath 写法要认 —— 从 Postman 过来的人顺手就这么写', () => {
  const body = { data: { token: 'abc' }, list: [{ id: 1 }] };
  assert.equal(getByPath(body, '$.data.token'), 'abc');
  assert.equal(getByPath(body, '$.list[0].id'), 1);
  assert.equal(getByPath(body, 'data.token'), 'abc', '不带 $ 的写法当然还要能用');
  assert.equal(getByPath(body, '$'), body, '单独一个 $ 就是整个响应体，和 JSONPath 一致');
});

test('响应区要把提取结果列出来，成功给值、失败给原因 —— 单开一页，不和断言混在一起', () => {
  const panel = readFileSync(
    fileURLToPath(new URL('../frontend/js/components/ResponsePanel.js', import.meta.url)),
    'utf8'
  );
  assert.match(panel, /extracts: \{ type: Array/, '组件得收这一份结果');
  assert.match(panel, /tab === 'extract'/, '提取要有自己的页签');
  assert.match(panel, /没取到/);

  /*
   * 断言页里不能再出现提取：以前提取结果塞在断言页当第二段，
   * 看着像一条断言，而规则配在另一页 —— 结果和配置对不上。
   */
  const assertPane = panel.slice(
    panel.indexOf('<template v-else-if="tab === \'assert\'">'),
    panel.indexOf('<template v-else-if="tab === \'extract\'">')
  );
  assert.ok(assertPane.length > 0, '断言页与提取页的模板都要在');
  assert.doesNotMatch(assertPane, /extracts/, '提取结果别塞回断言页');
});
