// ---------------------------------------------------------------------------
// JS 语法扫描：只上色，不许改内容
//
// 高亮层是「真正显示文字」的那一层，扫描器少吞 / 多吃一个字符，人看到的代码
// 就和实际存的不一样 —— 这种错在界面上看不出来，只会让人以为是自己写错了。
// 所以这里第一条钉的是「拼回去一字不差」，其余才是各类 token 的识别。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scanJs } from '../frontend/js/jsscan.js';

const tokens = (src) => scanJs(src);
const only = (src, cls) => tokens(src).filter((t) => t.cls === cls).map((t) => t.text);

/** 一段什么都掺了一点的脚本：注释、字符串、正则、模板、数字、除号、内建对象 */
const SAMPLE = [
  '// 发送前执行，算签名',
  'var ts = Math.round(new Date() / 1000)',
  "var text = env.get('APP_ID') + ',' + ts + request.path",
  '/* 多行',
  '   注释 */',
  "var sign = CryptoJS.enc.Base64.stringify(CryptoJS.HmacSHA256(text, env.get('APP_SECRET')))",
  'var re = /^tr-\\d+$/i',
  'var n = 0x1f + 1.5e3 + .5',
  'var t = `sig ${sign}`',
  "if (ts > 0 && !isNaN(n)) env.set('auth', sign)",
  'var q = total / count / 2',
  '',
].join('\n');

test('拼回去和原文一字不差（高亮层显示的文字必须就是存着的那份）', () => {
  assert.equal(tokens(SAMPLE).map((t) => t.text).join(''), SAMPLE);
});

test('关键字认得出，长得像关键字的标识符不误判', () => {
  assert.deepEqual(only('if (returnValue) { var iffy = null }', 'keyword'), ['if', 'var']);
  assert.deepEqual(only('returnValue', 'keyword'), []);
  assert.deepEqual(only('iffy', 'keyword'), []);
  // true / false 是字面量，单独一档
  assert.deepEqual(only('var ok = true, no = false', 'literal'), ['true', 'false']);
});

test('内建对象只在自己当值的位置着色，成员访问不算', () => {
  assert.deepEqual(only("env.set('a', 1)", 'builtin'), ['env']);
  assert.deepEqual(only("pm.environment.set('a', 1)", 'builtin'), ['pm']);
  assert.deepEqual(only('foo.env.bar', 'builtin'), []);
  assert.deepEqual(only('CryptoJS.MD5(x)', 'builtin'), ['CryptoJS']);
});

test('字符串里的关键字 / 注释 / 数字都不上色', () => {
  const src = 'var s = "var x // 1"';
  assert.deepEqual(only(src, 'string'), ['"var x // 1"']);
  assert.deepEqual(only(src, 'comment'), []);
  assert.deepEqual(only(src, 'number'), []);
});

test('转义引号不会提前收尾', () => {
  assert.deepEqual(only("var s = 'it\\'s ok'", 'string'), ["'it\\'s ok'"]);
});

test('行注释吃到行尾，换行本身不被染色', () => {
  const src = '// hi\nvar a = 1';
  assert.deepEqual(only(src, 'comment'), ['// hi']);
  assert.equal(tokens(src).map((t) => t.text).join(''), src);
});

test('没闭合的块注释一直吃到文末，而不是把后面当代码', () => {
  const src = 'var a = 1\n/* 没写完';
  assert.deepEqual(only(src, 'comment'), ['/* 没写完']);
  assert.equal(tokens(src).map((t) => t.text).join(''), src);
});

test('漏写收尾引号时只染到行尾，下一行照常认', () => {
  const src = "var a = 'oops\nvar b = 2";
  assert.deepEqual(only(src, 'string'), ["'oops"]);
  assert.equal(only(src, 'keyword').filter((w) => w === 'var').length, 2);
});

test('除号不会被当成正则开头', () => {
  assert.deepEqual(only('var x = a / b / c', 'regex'), []);
  assert.deepEqual(only('var x = (a + b) / 2', 'regex'), []);
  // 字符串里的 / 更不能当正则
  assert.deepEqual(only("var u = 'a/b'.length / 2", 'regex'), []);
});

test('该出现值的位置才认正则，字符类和标志位都吃进去', () => {
  assert.deepEqual(only('var ok = /^tr-\\d+$/i.test(s)', 'regex'), ['/^tr-\\d+$/i']);
  assert.deepEqual(only('return /a\\/b/.test(s)', 'regex'), ['/a\\/b/']);
});

test('数字：十进制、指数、十六进制、省略整数部分', () => {
  assert.deepEqual(only('var n = 0x1F + 1.5e3 + .5', 'number'), ['0x1F', '1.5e3', '.5']);
});

test('模板字符串整段算字符串（插值不拆，颜色少一档但不会吃错）', () => {
  assert.deepEqual(only('var t = `a ${b} c`', 'string'), ['`a ${b} c`']);
});

// ---------------------------------------------------------------------------
// {{变量}} 在脚本里**会在执行前被替换**（api.js 的 interpolateScript），
// 所以要标出来给高亮层判断「这个值取不取得到」。注释里的不标：注释不替换。
// ---------------------------------------------------------------------------
test('脚本里的 {{变量}} 标成变量，独立写法和字符串里的都认', () => {
  assert.deepEqual(only('var app_id = {{appid}};', 'var'), ['{{appid}}']);
  assert.deepEqual(only("env.set('x', '{{token}}')", 'var'), ['{{token}}']);
  assert.deepEqual(only('var u = "https://a.com/{{userId}}"', 'var'), ['{{userId}}']);
  assert.deepEqual(only('var h = {{secret|sha256}}', 'var'), ['{{secret|sha256}}']);
});

test('注释里的 {{变量}} 不标，字符串里的 // 也不会被误当注释', () => {
  assert.deepEqual(only('// 用 {{token}} 取认证', 'var'), []);
  assert.deepEqual(only('// 用 {{token}} 取认证', 'comment'), ['// 用 {{token}} 取认证']);
  const strTokens = tokens('var u = "https://a.com/{{userId}}"');
  assert.equal(strTokens.filter((t) => t.cls === 'comment').length, 0);
  assert.ok(strTokens.some((t) => t.cls === 'string' && t.text.includes('https://')));
  assert.equal(strTokens.map((t) => t.text).join(''), 'var u = "https://a.com/{{userId}}"');
});

test('含 {{变量}} 的脚本拼回去一字不差', () => {
  const src = [
    '// 注释里的 {{nope}} 不动',
    'var app_id = {{appid}}',
    'var u = "https://a.com/{{userId}}?t={{ts}}"',
    'var sign = {{appSecret|sha256}}',
    'env.set("auth", "{{token}}")',
  ].join('\n');
  assert.equal(tokens(src).map((t) => t.text).join(''), src);
});

// ---------------------------------------------------------------------------
// 接线：三处写脚本的地方都得走上 JS 高亮
//
// 前置 / 后置共用同一块编辑区（靠 scriptField 切字段），所以模板里是两处：
// 公共脚本管理面板一处、前后置一处。少接一处，表现就是「有的脚本有色、有的没有」，
// 而那种事不写测试基本不会有人发现。
// ---------------------------------------------------------------------------
test('前置 / 后置脚本接上了高亮层', () => {
  // 请求编辑器（URL / Body）+ 脚本编辑器（前后置共用一个框）
  const src =
    readFileSync(new URL('../frontend/js/components/RequestEditor.js', import.meta.url), 'utf8') +
    readFileSync(new URL('../frontend/js/components/ScriptEditor.js', import.meta.url), 'utf8');
  // 高亮层搬进 VarField 里了；编辑器这边三处 VarField（URL / Body / 前后置脚本）
  const fields = src.match(/<VarField\s[\s\S]*?\/>/g) || [];
  assert.equal(fields.length, 3, 'URL / Body / 前后置脚本各一处');
  assert.equal(fields.filter((t) => /\sjs\b/.test(t)).length, 1, '前后置脚本共用一处编辑框');

  const scopes = src.match(/script-anchor hl-script/g) || [];
  assert.equal(scopes.length, 1, '前后置共用的那个编辑框要带排版参数，文字和高亮层才不会错位');

  // VarField 内部确实渲染了高亮层
  const field = readFileSync(
    new URL('../frontend/js/components/VarField.js', import.meta.url),
    'utf8'
  );
  assert.match(field, /<VarHighlight/);

  const highlight = readFileSync(
    new URL('../frontend/js/components/VarHighlight.js', import.meta.url),
    'utf8'
  );
  assert.match(highlight, /import \{ scanJs \} from '\.\.\/jsscan\.js'/);
  assert.match(highlight, /props\.js \? scanJs/);
});
