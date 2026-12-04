// ---------------------------------------------------------------------------
// 布局拆分后的接线：模板里提到的每个名字，都得从 setup 里出来
//
// main.js 原来是一整块 500 行模板。拆成四块布局之后，最容易犯的错是
// 「模板搬过去了，setup 里那句 return 没跟上」—— 表现是界面上某一格空白，
// 控制台一行 warn，而模板编译测试照样通过（语法本身没毛病）。
//
// 所以这里把每个布局组件的模板反着扫一遍：
//   1. 表达式里用到的根名字，必须出现在 setup() 返回的对象里；
//   2. 用到的 PascalCase 标签，必须在该组件的 components 里注册过。
//
// 只覆盖这四个布局文件：别的组件大量靠 props 传值，根名字本来就不在 setup 里。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);

// 有的模块在顶层就摸 window（量宽度之类），导入前给个桩
globalThis.window = {
  innerWidth: 1200,
  innerHeight: 900,
  addEventListener() {},
  removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const load = async (name) => (await import(`../frontend/js/components/${name}.js`)).default;

const LAYOUTS = ['ProjectViews', 'WorkspaceShell', 'ApiWorkspace', 'AutomationWorkspace'];

/** 模板里出现过的表达式（插值 + 各种绑定），静态属性不在此列 */
const BINDING = /\s(?::|@|v-if|v-else-if|v-for|v-show|v-model)[\w:.-]*="([^"]*)"/g;

function expressions(template) {
  const out = [...template.matchAll(/\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]);
  for (const m of template.matchAll(BINDING)) out.push(m[1]);
  return out;
}

/** 去掉字符串字面量：里面的词是给人看的文案，不是变量 */
const unquote = (expr) => expr.replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "''");

/** 对象字面量的键不是变量（:class="{ on: x }" / :style="{ width: y }"），先按引号处理掉 */
const unkey = (expr) => expr.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1');

const LITERALS = new Set([
  'true', 'false', 'null', 'undefined', 'typeof', 'instanceof', 'in', 'of', 'new', 'void', 'this',
]);

/** 表达式里的「根名字」：a.b.c 只算 a，a[0] 也算 a */
function roots(expr) {
  return [...unkey(unquote(expr)).matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)/g)]
    .map((m) => m[1])
    .filter((name) => !name.startsWith('$') && !LITERALS.has(name));
}

test('四个布局文件都能导入，且都带着模板', async () => {
  for (const name of LAYOUTS) {
    const mod = await load(name);
    assert.ok(mod, `${name} 没有默认导出`);
    assert.equal(typeof mod.template, 'string', `${name} 没有模板`);
    assert.ok(mod.template.length > 100, `${name} 的模板短得可疑`);
  }
});

test('模板里的名字全都从 setup 里出来（拆文件时漏掉 return 会在这暴露）', async () => {
  const problems = [];
  for (const name of LAYOUTS) {
    const mod = await load(name);
    const keys = new Set(Object.keys(mod.setup ? mod.setup({}, { emit() {} }) : {}));
    const used = new Set();
    expressions(mod.template).forEach((expr) => roots(expr).forEach((r) => used.add(r)));
    used.forEach((r) => {
      if (!keys.has(r)) problems.push(`${name}：模板用了 ${r}，setup 没返回它`);
    });
  }
  assert.deepEqual(problems, []);
});

test('模板里的组件都注册过（漏一个就是那一块不渲染）', async () => {
  const BUILTIN = new Set(['Teleport', 'Transition', 'TransitionGroup', 'KeepAlive', 'Suspense']);
  const problems = [];
  for (const name of LAYOUTS) {
    const mod = await load(name);
    const components = mod.components || {};
    const tags = new Set([...mod.template.matchAll(/<([A-Z][\w]*)/g)].map((m) => m[1]));
    tags.forEach((tag) => {
      if (BUILTIN.has(tag)) return;
      if (!components[tag]) problems.push(`${name}：用了 <${tag}> 但没注册`);
    });
  }
  assert.deepEqual(problems, []);
});

test('main.js 只剩装配：骨架、主区、弹窗都不在它里面', () => {
  const main = read('../frontend/js/main.js');
  // 骨架与主区各自成块
  assert.match(main, /import WorkspaceShell from '\.\/components\/WorkspaceShell\.js'/);
  assert.match(main, /import ProjectViews from '\.\/components\/ProjectViews\.js'/);
  assert.doesNotMatch(main, /class="topbar"/);
  assert.doesNotMatch(main, /class="layout"/);
  assert.doesNotMatch(main, /class="workspace"/);
  assert.doesNotMatch(main, /<PlanView/);
  assert.doesNotMatch(main, /<RequestEditor/);
  // 保存快捷键是应用级的，还在这儿
  assert.match(main, /if \(state\.nav === 'automation'\) savePlanTab\(\);/);
  assert.ok(main.split('\n').length < 200, `main.js 又长回去了：${main.split('\n').length} 行`);
});

test('拆出去的四块各就各位：骨架里调度，接口页与自动化页各自成块', () => {
  const shell = read('../frontend/js/components/WorkspaceShell.js');
  assert.match(shell, /<ApiWorkspace v-if="state\.nav === 'api'" \/>/);
  assert.match(shell, /<AutomationWorkspace v-else \/>/);
  assert.match(shell, /<WorkbenchView v-else-if="state\.nav === 'workbench'"/);
  assert.match(shell, /class="splitter-v"/);

  const api = read('../frontend/js/components/ApiWorkspace.js');
  assert.match(api, /<RequestEditor[\s\S]*?<\/div>/);
  assert.match(api, /class="splitter-h"/);
  assert.match(api, /<PickBar/);

  const automation = read('../frontend/js/components/AutomationWorkspace.js');
  assert.match(automation, /<PlanView/);
  assert.match(automation, /class="empty-title">测试方案/);
});
