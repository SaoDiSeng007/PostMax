// ---------------------------------------------------------------------------
// JSON 文本扫描上色（frontend/js/jsonScan.js）
//
// 这个扫描器只为上色：不校验语法、不要求 token 拼成合法 JSON，但必须做到
// 「输出拼起来和输入一字不差」，且敲到一半（引号没闭合、注释没写完）不能抛错或卡住。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanJson } from '../frontend/js/jsonScan.js';

const join = (tokens) => tokens.map((t) => t.text).join('');
const pick = (tokens, cls) => tokens.filter((t) => t.cls === cls).map((t) => t.text);

test('基本 JSON：key / string / number / 标点分得清', () => {
  const src = '{"a":1,"b":"x"}';
  const tokens = scanJson(src);
  assert.equal(join(tokens), src);
  assert.deepEqual(pick(tokens, 'key'), ['"a"', '"b"']);
  assert.deepEqual(pick(tokens, 'string'), ['"x"']);
  assert.deepEqual(pick(tokens, 'number'), ['1']);
});

test('字面量：true / false 与 null 分开上色', () => {
  const tokens = scanJson('[true, false, null]');
  assert.deepEqual(pick(tokens, 'literal'), ['true', 'false']);
  assert.deepEqual(pick(tokens, 'null'), ['null']);
  assert.equal(join(tokens), '[true, false, null]');
});

test('数字支持负数、小数与指数', () => {
  const src = '[-12.5e+3, 0, 7]';
  const tokens = scanJson(src);
  assert.deepEqual(pick(tokens, 'number'), ['-12.5e+3', '0', '7']);
  assert.equal(join(tokens), src);
});

test('字符串里的转义引号不提前收尾', () => {
  const src = '{"s":"a\\"b","k":1}';
  const tokens = scanJson(src);
  assert.equal(join(tokens), src);
  assert.deepEqual(pick(tokens, 'key'), ['"s"', '"k"']);
  assert.deepEqual(pick(tokens, 'string'), ['"a\\"b"']);
});

test('字符串后面隔着空白跟冒号，也认成 key', () => {
  const tokens = scanJson('{"a" : 1, "b"\n: 2}');
  assert.deepEqual(pick(tokens, 'key'), ['"a"', '"b"']);
});

test('字符串里的 {{变量}} 拆出来单独上色，拼回去不变', () => {
  const src = '{"u":"{{base}}/x"}';
  const tokens = scanJson(src);
  assert.equal(join(tokens), src);
  const vars = tokens.filter((t) => t.cls === 'var');
  assert.deepEqual(vars, [{ text: '{{base}}', cls: 'var', expr: 'base' }]);
  assert.deepEqual(pick(tokens, 'key'), ['"u"']);
  // 开头的引号先单独成一段，变量之后剩余的 /x" 仍是普通的 string 片段
  assert.ok(tokens.some((t) => t.cls === 'string' && t.text === '"'));
  assert.ok(tokens.some((t) => t.cls === 'string' && t.text === '/x"'));
});

test('字符串外裸露的 {{变量}} 也是 var', () => {
  const tokens = scanJson('{{ token }}');
  assert.equal(join(tokens), '{{ token }}');
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].cls, 'var');
  assert.equal(tokens[0].expr, 'token');
});

test('// 注释吃到行尾，换行本身留在注释外面', () => {
  const src = '// 说明\n{"a":1}';
  const tokens = scanJson(src);
  assert.equal(join(tokens), src);
  assert.deepEqual(pick(tokens, 'comment'), ['// 说明']);
  assert.deepEqual(pick(tokens, 'key'), ['"a"']);
});

test('注释里的 {{变量}} 不被当成变量（发送时整段会被丢掉）', () => {
  const tokens = scanJson('// {{ghost}}\n1');
  assert.equal(pick(tokens, 'var').length, 0);
  assert.deepEqual(pick(tokens, 'comment'), ['// {{ghost}}']);
});

test('字符串里的 http:// 不触发注释', () => {
  const src = '{"url":"http://a.com/x"}';
  const tokens = scanJson(src);
  assert.equal(pick(tokens, 'comment').length, 0);
  assert.equal(join(tokens), src);
});

test('行尾的 // 注释没有换行也能收尾', () => {
  const tokens = scanJson('1 // tail');
  assert.equal(join(tokens), '1 // tail');
  assert.deepEqual(pick(tokens, 'comment'), ['// tail']);
  assert.deepEqual(pick(tokens, 'number'), ['1']);
});

test('敲到一半的输入不抛错、不丢字', () => {
  for (const src of ['{"a":"abc', '"unterminated', '{"a":{{part', '// 没写完', '{"a":1', 'truex', '']) {
    const tokens = scanJson(src);
    assert.equal(join(tokens), src, `拼接结果应与输入一致：${JSON.stringify(src)}`);
  }
});

test('不认识的裸文本原样留在普通片段里', () => {
  const tokens = scanJson('hello world');
  assert.deepEqual(tokens, [{ text: 'hello world', cls: '' }]);
});

test('truex 这种不是字面量，不会被拆成 true + x', () => {
  const tokens = scanJson('truex');
  assert.equal(pick(tokens, 'literal').length, 0);
  assert.equal(join(tokens), 'truex');
});
