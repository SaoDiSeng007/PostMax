// ---------------------------------------------------------------------------
// 脚本里的环境变量：写进去（补全 / 插入浮层）、跑起来（执行前替换）
//
// 这两件事断哪一头都很安静：只让插不让跑，界面上看着是变量，沙箱里是一句
// SyntaxError；只让跑不让插，功能存在但没人找得到。所以除了插值纯函数，
// 这里还用一个假 Worker 真跑一次调度链，确认送进沙箱的已经是替换后的代码。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { interpolateScript } from '../frontend/js/api.js';
import { scriptEditorSuggest } from '../frontend/js/scriptsuggest.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

// ---------------- 插值：{{var}} → JS 字面量 ----------------

test('独立成表达式时字符串自动带引号，这就是 var app_id = {{appid}}; 能跑的原因', () => {
  const out = interpolateScript('var app_id = {{appid}};', { appid: 'a-123' });
  assert.equal(out.code, 'var app_id = "a-123";');
  assert.deepEqual(out.missing, []);
});

test('值本身是合法 JSON 字面量时保留原类型（数字 / 布尔 / 数组 / 对象 / null）', () => {
  const cases = [
    ['42', '42'],
    ['true', 'true'],
    ['[1,2]', '[1,2]'],
    ['{"a":1}', '{"a":1}'],
    ['null', 'null'],
    ['01', '"01"'], // 不是合法 JSON，仍按字符串
  ];
  cases.forEach(([value, expected]) => {
    assert.equal(interpolateScript('var x = {{v}};', { v: value }).code, `var x = ${expected};`);
  });
});

test('两侧已有引号时值是字符串内容，只转义、不再补一层引号', () => {
  assert.equal(
    interpolateScript('var u = "https://a.com/{{userId}}?t={{ts}}"', {
      userId: 'u1',
      ts: '12',
    }).code,
    'var u = "https://a.com/u1?t=12"'
  );
  assert.equal(
    interpolateScript("var s = 'x={{v}}'", { v: "a'b" }).code,
    "var s = 'x=a\\'b'"
  );
});

test('值里的反斜杠 / 换行 / 引号都按纯文本转义，不会被当成代码', () => {
  const out = interpolateScript('var s = "{{v}}"; var t = {{v}};', {
    v: 'C:\\tmp\n"; evil() //',
  });
  assert.equal(
    out.code,
    'var s = "C:\\\\tmp\\n\\"; evil() //"; var t = "C:\\\\tmp\\n\\"; evil() //";'
  );
  // 拼出来的两段都还是合法 JS（不是靠断言机构想出来的，真解析一遍）
  assert.doesNotThrow(() => new Function(out.code));
});

test('模板字符串里的 ${ 被挡住，不会被值劫持成插值表达式', () => {
  const out = interpolateScript('var s = `x={{v}}`', { v: '${evil}' });
  assert.equal(out.code, 'var s = `x=\\${evil}`');
});

test('取不到值：原样留着，并把变量名报出来（免得进沙箱吃一句 SyntaxError）', () => {
  const out = interpolateScript('var a = {{appid}}; var b = {{appid}}; var c = {{nope}}', {});
  assert.equal(out.code, 'var a = {{appid}}; var b = {{appid}}; var c = {{nope}}');
  assert.deepEqual(out.missing, ['appid', 'nope']);
});

test('注释里的 {{}} 不替换也不算漏配；字符串里的 // 不被误判成注释', () => {
  const out = interpolateScript(
    '// 说明：{{nope}} 从环境取\nvar u = "https://a.com/{{id}}";\n/* {{alsoNope}} */',
    { id: '7' }
  );
  assert.equal(out.code, '// 说明：{{nope}} 从环境取\nvar u = "https://a.com/7";\n/* {{alsoNope}} */');
  assert.deepEqual(out.missing, []);
});

test('明文 / 过滤器 / 内置变量和 URL 里是同一套规则', () => {
  const hashed = interpolateScript("var s = {{'abc'|sha256}}", {});
  assert.equal(
    hashed.code,
    'var s = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"'
  );
  assert.deepEqual(hashed.missing, []);

  const ts = interpolateScript('var t = {{$timestamp}}', {});
  assert.match(ts.code, /^var t = \d+$/);
  assert.deepEqual(ts.missing, []);
});

test('公共脚本里的变量照样替换，注释里的 {{}} 不扰事', () => {
  // 公共脚本 + 自己的脚本会拼成一段送进沙箱（老数据走的路；新数据是一次跑一段）
  const code = [
    '// ---- 公共脚本：签名 {{key}} ----',
    'var app_id = {{appid}};',
    '',
    '// ---- 本接口的前置脚本 ----',
    "env.set('ok', app_id)",
  ].join('\n');
  const out = interpolateScript(code, { appid: 'abc' });
  assert.match(out.code, /公共脚本：签名 \{\{key\}\}/, '注释里的占位符原样留着');
  assert.match(out.code, /var app_id = "abc";/);
  assert.deepEqual(out.missing, []);
});

// ---------------- 编辑器：敲 {{ 就能补变量，和代码词表共存 ----------------

test('敲 {{ 给环境变量候选，选中后插进去的是 {{名字}}', () => {
  const strategy = scriptEditorSuggest();
  const trigger = strategy.detect('var app_id = {{app', 18);
  assert.equal(trigger.active, true);
  assert.equal(trigger.mode, 'var');
  assert.equal(trigger.start, 13, '替换从 {{ 的起点开始');

  const vars = { appid: 'a-123', token: 't' };
  const items = strategy.candidates(vars, trigger);
  assert.deepEqual(items.map((it) => it.name), ['appid']);

  const picked = strategy.apply('var app_id = {{app', trigger.start, 18, items[0]);
  assert.equal(picked.text, 'var app_id = {{appid}}');
  assert.equal(picked.caret, 'var app_id = {{appid}}'.length);
});

test('变量候选用的是环境表，内置变量也在；代码补全没被顶掉', () => {
  const strategy = scriptEditorSuggest();
  const items = strategy.candidates({ appid: 'x' }, strategy.detect('var x = {{', 10));
  assert.deepEqual(
    items.map((it) => it.name),
    ['appid', '$timestamp', '$timestampMs', '$datetime', '$utcdatetime', '$orderId']
  );

  const member = strategy.detect('env.', 4);
  assert.equal(member.mode, 'code');
  assert.equal(member.kind, 'member');
  assert.ok(strategy.candidates({}, member).some((it) => it.label === 'get'));

  // env.get(' 里补变量名走的是代码词表那一支，不要和 {{}} 混了
  const inCall = strategy.detect("env.get('", 9);
  assert.equal(inCall.mode, 'code');
  assert.equal(inCall.kind, 'var');
  assert.ok(strategy.candidates({ appid: 'x' }, inCall).some((it) => it.label === 'appid'));
  assert.equal(
    strategy.apply("env.get('", inCall.start, 9, { insert: 'appid', label: 'appid' }).text,
    "env.get('appid"
  );
});

/*
 * 脚本里敲 `{{` 和别处是同一个框：候选原样来自 buildVarCandidates，
 * 不再 map 成代码补全的 label / detail。一 map 就分叉 —— 值变等宽斜体、
 * 「响应后」变成「响应后才有值」、没有匹配时连空态都不画。
 */
test('敲 {{ 的候选和别处同一份：带名字 / 值 / 状态，直接交给同一个下拉画', () => {
  const strategy = scriptEditorSuggest();
  const items = strategy.candidates({ appid: 'a-123' }, strategy.detect('{{', 2), []);

  const appid = items.find((it) => it.name === 'appid');
  assert.ok(appid, '候选得按 name 取 —— VarSuggest 读的就是这个字段');
  assert.equal(appid.value, 'a-123');
  assert.equal(appid.pending, false);
  assert.equal(typeof appid.desc, 'string');
  assert.ok(!('label' in appid), '别再 map 成代码补全那一套，两套长相就是这么来的');
});

test('脚本框按模式选下拉：{{ 用 VarSuggest，只有代码补全用 ScriptSuggest', () => {
  const field = read('../frontend/js/components/VarField.js');
  assert.match(
    field,
    /suggest\.mode === 'code' && props\.suggestComponent \? props\.suggestComponent : VarSuggest/,
    '变量候选必须固定走 VarSuggest'
  );
});

test('前置不补 response，后置补（组合策略把这个开关传下去了）', () => {
  assert.equal(scriptEditorSuggest().candidates({}, { active: true, mode: 'code', kind: 'root', query: 'response' }).length, 0);
  assert.equal(
    scriptEditorSuggest({ afterScript: true }).candidates({}, { active: true, mode: 'code', kind: 'root', query: 'response' }).length,
    1
  );
});

// ---------------- 接线：三条执行链共用的那个入口真的做了替换 ----------------

test('送进沙箱的是替换后的代码；变量取不到时连 Worker 都不建，直接给清楚的错误', async () => {
  const posted = [];
  let created = 0;
  globalThis.Worker = class {
    constructor() {
      created += 1;
      this.onmessage = null;
      this.onerror = null;
    }
    postMessage(msg) {
      posted.push(msg);
      this.onmessage({ data: { ok: true, logs: [], changes: {} } });
    }
    terminate() {}
  };

  try {
    const { runPreScript } = await import('../frontend/js/script.js');

    const ok = await runPreScript('var app_id = {{appid}};', { appid: 'a-123' });
    assert.equal(ok.ok, true);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].code, 'var app_id = "a-123";');
    assert.deepEqual(posted[0].vars, { appid: 'a-123' }, '沙箱里的 env.get 仍拿得到原变量表');

    const bad = await runPreScript('var app_id = {{appid}};', {});
    assert.equal(bad.ok, false);
    assert.match(bad.error, /取不到值：appid/);
    assert.equal(created, 1, '没配好变量时不该白建一个 Worker');
  } finally {
    delete globalThis.Worker;
  }
});

test('界面接线：脚本编辑框有插入按钮与浮层，脚本调度只在一处做插值', () => {
  // 脚本页整块在 ScriptEditor 里，这里把两个文件接起来数
  const editor =
    read('../frontend/js/components/RequestEditor.js') +
    read('../frontend/js/components/ScriptEditor.js');
  // 公共脚本改成插入式片段后，脚本页只有一个编辑框（前后置共用）。
  // 插入按钮不在工具带上 —— 和 URL / Body 一样，点进框里才在光标旁浮现。
  assert.equal((editor.match(/>插入变量<\/button>/g) || []).length, 0, '工具带不再有插入按钮');
  assert.ok(!editor.includes(':show-insert-btn="false"'), '脚本框不关掉框内的插入按钮');
  // 浮层三件套收进 VarField：URL / Body / 前后置脚本各一只
  assert.equal(
    (editor.match(/<VarField\s/g) || []).length,
    3,
    'URL / Body 各一处 + 前后置脚本一处'
  );
  assert.match(editor, /:get-suggest="scriptSuggestStrategy"/);
  assert.match(editor, /:commit="commitScriptText"/);
  assert.match(editor, /pin-panel/);

  const script = read('../frontend/js/script.js');
  assert.match(script, /interpolateScript\(code, vars\)/);
  assert.match(script, /code: prepared\.code/);
  assert.match(script, /prepared\.missing\.length/);
});
