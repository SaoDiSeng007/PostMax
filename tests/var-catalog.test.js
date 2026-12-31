// ---------------------------------------------------------------------------
// 变量目录：把「有哪些变量」和「此刻有没有值」拆开
//
// 这里钉的是 P0 的验收点：
//   1. 脚本静态扫描（只认写死的名字，拼出来的不瞎报）
//   2. 五档状态（ready / pending-own / pending-external / too-late / placeholder / missing）
//   3. 目录合并（同一份声明被草稿和项目各算一次时不重复堆）
//   4. 候选与分组（没跑过的脚本变量要出现在补全里，且不跟自定义变量重复列）
//   5. 接线（编辑器 / 环境页 / 高亮真的用上了目录，别哪天又退回「一刀切标红」）
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  VAR_STATUS,
  buildVarCatalog,
  declsOfExtracts,
  declsOfScript,
  hasDynamicScriptWrites,
  isPendingStatus,
  varEntryOf,
  varNamesOfScript,
} from '../frontend/js/varCatalog.js';
import { buildVarCandidates, buildGroupedCandidates } from '../frontend/js/varsuggest.js';

const read = (p) => readFileSync(new URL(`../frontend/${p}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// 静态扫描
// ---------------------------------------------------------------------------

test('脚本写入：三种写法都认（env / variables / pm.environment）', () => {
  const text = `
    env.set('token', res.token);
    variables.set("uid", 1);
    pm.environment.set(\`sid\`, 2);
  `;
  assert.deepEqual(varNamesOfScript(text), ['token', 'uid', 'sid']);
});

test('脚本写入：名字两边有空白、跨行调用也认', () => {
  const text = `env.set(
    ' token ',
    res.json().token
  );`;
  assert.deepEqual(varNamesOfScript(text), ['token']);
});

test('脚本写入：按脚本里的先后顺序，重复的只留一次', () => {
  const text = `
    env.set('b', 1);
    env.set('a', 2);
    env.set('b', 3);
  `;
  // 不按字典序排：环境页 / 候选里按脚本写的次序摆，才像「这段脚本做了什么」
  assert.deepEqual(varNamesOfScript(text), ['b', 'a']);
});

test('脚本写入：名字是拼出来的，宁可不报也不报错一个', () => {
  // 少了结尾的 `[,)]` 就会把第一个字面量 `t` 当成变量名，凭空多一个假声明
  assert.deepEqual(varNamesOfScript(`env.set('t' + '-' + i, v)`), []);
  assert.deepEqual(varNamesOfScript(`for (const k in o) env.set(k, o[k])`), []);
});

test('脚本写入：不是合法变量名的直接丢掉（空格 / 空串 / 只有引号）', () => {
  assert.deepEqual(varNamesOfScript(`env.set('a b', 1)`), []);
  assert.deepEqual(varNamesOfScript(`env.set('', 1)`), []);
});

test('脚本写入：中文列名、点、连字符、$ 都算合法名字', () => {
  const text = `env.set('摄像头.名称-x', 1); env.set('$seq', 2)`;
  assert.deepEqual(varNamesOfScript(text), ['摄像头.名称-x', '$seq']);
});

test('脚本写入：注释里的调用也会被扫到（有意的取舍）', () => {
  // 静态扫描不解析语法。宁可把一句注释当成「会写」，也不要漏掉真正的写入 ——
  // 前者最多让变量从红变琥珀（少报一次错），后者会让用户以为变量根本不存在。
  assert.deepEqual(varNamesOfScript(`// env.set('legacy', 1)`), ['legacy']);
});

test('动态写入：调用数多于认出来的名字时，说明还有没列出来的', () => {
  assert.equal(hasDynamicScriptWrites(`env.set('a', 1)`), false);
  assert.equal(hasDynamicScriptWrites(`env.set('a', 1); env.set('b', 2)`), false);
  assert.equal(hasDynamicScriptWrites(`env.set(name, 1)`), true);
  assert.equal(hasDynamicScriptWrites(`env.set('t' + i, 1)`), true);
  assert.equal(hasDynamicScriptWrites(`env.set('a', 1); env.set(name, 2)`), true);
  assert.equal(hasDynamicScriptWrites(`console.log('nothing')`), false);
  assert.equal(hasDynamicScriptWrites(''), false);
});

// ---------------------------------------------------------------------------
// 声明
// ---------------------------------------------------------------------------

test('declsOfScript：时机 / 产出者 / 归属都带到声明上', () => {
  const [decl] = declsOfScript(`env.set('token', 1)`, {
    phase: 'before',
    label: '登录 · 前置脚本',
    own: true,
  });
  assert.deepEqual(decl, {
    name: 'token',
    phase: 'before',
    kind: 'script',
    own: true,
    label: '登录 · 前置脚本',
    ref: '',
  });
  // 默认不算本请求、类型是脚本
  assert.equal(declsOfScript(`env.set('x', 1)`)[0].own, false);
  assert.equal(declsOfScript(`env.set('x', 1)`)[0].kind, 'script');
});

test('declsOfExtracts：提取永远算「响应后」，空名和不合法名跳过', () => {
  const request = {
    extracts: [
      { from: 'body', path: 'data.token', to: 'token' },
      { from: 'body', path: 'data.id', to: 'uid' },
      { from: 'body', path: 'x', to: 'token' }, // 同名只留一条
      { from: 'body', path: 'x', to: '' },
      { from: 'body', path: 'x' },
      { from: 'body', path: 'x', to: 'a b' },
    ],
  };
  const decls = declsOfExtracts(request, { label: '登录 · 提取', own: true });
  assert.deepEqual(
    decls.map((d) => d.name),
    ['token', 'uid']
  );
  for (const d of decls) {
    assert.equal(d.phase, 'after');
    assert.equal(d.kind, 'extract');
    assert.equal(d.own, true);
    assert.equal(d.label, '登录 · 提取');
  }
});

test('declsOfExtracts：没有提取配置时给空数组，不炸', () => {
  assert.deepEqual(declsOfExtracts(null), []);
  assert.deepEqual(declsOfExtracts({}), []);
  assert.deepEqual(declsOfExtracts({ extracts: null }), []);
});

// ---------------------------------------------------------------------------
// 五档状态
// ---------------------------------------------------------------------------

/** 常用：一段脚本声明 + 当前值表 → 目录 */
const catalogOf = ({ vars = {}, text = '', phase = 'before', own = false } = {}) =>
  buildVarCatalog({
    vars,
    decls: text ? declsOfScript(text, { phase, label: '登录 · 前置脚本', own }) : [],
  });

test('状态 ready：有值就能直接替换', () => {
  const { byName } = catalogOf({ vars: { token: 'abc' }, text: `env.set('token', 1)` });
  assert.equal(byName.get('token').status, VAR_STATUS.READY);
  assert.equal(byName.get('token').value, 'abc');
});

test('状态 ready：空串等于没配（和替换时同一条口径）', () => {
  const { byName } = catalogOf({ vars: { token: '' }, text: `env.set('token', 1)`, own: true });
  assert.equal(byName.get('token').hasValue, false);
  assert.equal(byName.get('token').status, VAR_STATUS.PENDING_OWN);
});

test('状态 pending-own：本请求前置会写，发送替换之前就写好了', () => {
  const { byName } = catalogOf({ text: `env.set('token', 1)`, own: true });
  const entry = byName.get('token');
  assert.equal(entry.status, VAR_STATUS.PENDING_OWN);
  assert.match(entry.desc, /^发送时由「登录 · 前置脚本」写入$/);
});

test('状态 pending-external：别的请求（或没插进来的脚本）会写，得先跑那一次', () => {
  const { byName } = catalogOf({ text: `env.set('token', 1)`, own: false });
  const entry = byName.get('token');
  assert.equal(entry.status, VAR_STATUS.PENDING_EXTERNAL);
  assert.match(entry.desc, /^由「登录 · 前置脚本」产出，还没运行$/);
});

test('状态 too-late：本请求的提取 / 后置，这次发出去时还没有', () => {
  const { byName } = catalogOf({ text: `env.set('token', 1)`, phase: 'after', own: true });
  const entry = byName.get('token');
  assert.equal(entry.status, VAR_STATUS.TOO_LATE);
  assert.match(entry.desc, /响应后写入，本次发送前还没有值$/);
});

test('状态判定顺序：既被前置写过又被后置覆盖，仍算 pending-own', () => {
  // 反过来先判 after 的话，这种最常见的情况（前置拿 token、后置刷新 token）
  // 会被误报成「这次发出去没有值」
  const { byName } = buildVarCatalog({
    decls: [
      ...declsOfScript(`env.set('token', 1)`, { phase: 'before', label: '本请求 · 前置', own: true }),
      ...declsOfScript(`env.set('token', 2)`, { phase: 'after', label: '本请求 · 后置', own: true }),
    ],
  });
  assert.equal(byName.get('token').status, VAR_STATUS.PENDING_OWN);
});

test('状态判定顺序：外部前置优先于本请求后置', () => {
  // 「别的请求会写」比「本请求响应后才写」更接近能拿到值 —— 至少换个顺序就行
  const { byName } = buildVarCatalog({
    decls: [
      ...declsOfScript(`env.set('token', 1)`, { phase: 'before', label: '登录 · 前置脚本' }),
      ...declsOfScript(`env.set('token', 2)`, { phase: 'after', label: '本请求 · 后置', own: true }),
    ],
  });
  assert.equal(byName.get('token').status, VAR_STATUS.PENDING_EXTERNAL);
});

test('状态 placeholder：测试数据列 / 上游步骤，编辑时本来就没值', () => {
  const { byName } = buildVarCatalog({ vars: { 手机号: '' }, placeholders: ['手机号'] });
  const entry = byName.get('手机号');
  assert.equal(entry.status, VAR_STATUS.PLACEHOLDER);
  assert.match(entry.desc, /运行时才有值/);
});

test('状态 placeholder：一旦有值就按 ready 算，不再提示「运行时才有」', () => {
  const { byName } = buildVarCatalog({ vars: { 手机号: '13800000000' }, placeholders: ['手机号'] });
  assert.equal(byName.get('手机号').status, VAR_STATUS.READY);
});

test('状态 missing：没值也没人声明，这才是真的漏配', () => {
  const { byName } = buildVarCatalog({ vars: { other: 'x' }, decls: [] });
  assert.equal(byName.has('token'), false);
  const entry = varEntryOf({ byName }, 'token');
  assert.equal(entry.status, VAR_STATUS.MISSING);
  assert.equal(entry.desc, '');
});

test('目录合并：同一个人、同一时机的同一条声明不重复堆，own 会被提上来', () => {
  // 请求草稿扫一份、项目里那份也扫一份，保存后两边都在 —— 不合并就会长出两行
  const { entries, byName } = buildVarCatalog({
    decls: [
      ...declsOfScript(`env.set('token', 1)`, { phase: 'before', label: '登录 · 前置脚本' }),
      ...declsOfScript(`env.set('token', 1)`, {
        phase: 'before',
        label: '登录 · 前置脚本',
        own: true,
      }),
    ],
  });
  assert.equal(entries.length, 1);
  assert.equal(byName.get('token').decls.length, 1);
  assert.equal(byName.get('token').decls[0].own, true);
  assert.equal(byName.get('token').status, VAR_STATUS.PENDING_OWN);
});

test('目录合并：不同请求写同一个名字，两条声明都留着（执行时按顺序覆盖）', () => {
  const { byName } = buildVarCatalog({
    decls: [
      ...declsOfScript(`env.set('token', 1)`, { phase: 'before', label: '登录 · 前置脚本' }),
      ...declsOfScript(`env.set('token', 2)`, { phase: 'before', label: '刷新 · 前置脚本' }),
    ],
  });
  assert.equal(byName.get('token').decls.length, 2);
  // 界面上只说一个产出者 —— 说一串等于没说
  assert.match(byName.get('token').desc, /^由「.+」产出，还没运行$/);
});

test('目录合并：值表里有、目录里没有的名字照样进目录（不需要声明也能用）', () => {
  const { byName } = buildVarCatalog({ vars: { baseUrl: 'http://x' } });
  assert.equal(byName.get('baseUrl').status, VAR_STATUS.READY);
  assert.equal(byName.get('baseUrl').decls.length, 0);
});

test('varEntryOf：查不到也给一个字段齐全的 missing 条目', () => {
  const entry = varEntryOf(null, 'token');
  assert.deepEqual(entry, {
    name: 'token',
    value: '',
    hasValue: false,
    placeholder: false,
    decls: [],
    status: VAR_STATUS.MISSING,
    desc: '',
  });
});

test('isPendingStatus：只有两种「待产出」算中性色，其余都不算', () => {
  assert.equal(isPendingStatus(VAR_STATUS.PENDING_OWN), true);
  assert.equal(isPendingStatus(VAR_STATUS.PENDING_EXTERNAL), true);
  for (const status of [VAR_STATUS.READY, VAR_STATUS.TOO_LATE, VAR_STATUS.PLACEHOLDER, VAR_STATUS.MISSING]) {
    assert.equal(isPendingStatus(status), false);
  }
});

// ---------------------------------------------------------------------------
// 候选项与分组
// ---------------------------------------------------------------------------

test('候选：还没跑过的脚本变量也要出现，标成待产出而不是「根本不存在」', () => {
  const { entries } = catalogOf({ text: `env.set('token', 1)`, own: true });
  const [item] = buildVarCandidates({}, '', entries);
  assert.equal(item.name, 'token');
  assert.equal(item.status, VAR_STATUS.PENDING_OWN);
  assert.equal(item.pending, true);
  assert.equal(item.tooLate, false);
  assert.equal(item.declared, true);
  assert.match(item.desc, /发送时由/);
});

test('候选：同名以目录为准 —— 空值不再显示成「空值」，而是「还没产出」', () => {
  const { entries } = catalogOf({ vars: { token: '' }, text: `env.set('token', 1)`, own: false });
  const withCatalog = buildVarCandidates({ token: '' }, '', entries)[0];
  assert.equal(withCatalog.status, VAR_STATUS.PENDING_EXTERNAL);
  assert.equal(withCatalog.pending, true);

  // 不传目录时退回老表现（空值 = empty），这正是「看着像配错了」的来源
  const withoutCatalog = buildVarCandidates({ token: '' }, '')[0];
  assert.equal(withoutCatalog.status, 'empty');
  assert.equal(withoutCatalog.pending, false);
});

test('候选排序：有值 → 待产出 → 来不及 → 内置垫底', () => {
  const catalog = buildVarCatalog({
    vars: { ready: 'v', pending: '', late: '' },
    decls: [
      ...declsOfScript(`env.set('pending', 1)`, { phase: 'before', label: 'A · 前置脚本' }),
      ...declsOfScript(`env.set('late', 1)`, { phase: 'after', label: 'A · 后置脚本', own: true }),
    ],
  });
  const items = buildVarCandidates({ ready: 'v', pending: '', late: '' }, '', catalog.entries);
  const head = items.slice(0, 3).map((i) => i.name);
  assert.deepEqual(head, ['ready', 'pending', 'late']);
  // 内置变量排在最后（大多数时候用不到，混在前面会让常用变量每次都要往下找）
  assert.equal(items.at(-1).builtin, true);
  assert.equal(items.filter((i) => i.builtin).length > 0, true);
});

test('候选过滤：按名字逐字符匹配，大小写不敏感', () => {
  const { entries } = catalogOf({ text: `env.set('loginToken', 1)`, own: true });
  assert.deepEqual(
    buildVarCandidates({ baseUrl: 'x' }, 'token', entries).map((i) => i.name),
    ['loginToken']
  );
  assert.deepEqual(
    buildVarCandidates({ baseUrl: 'x' }, 'BASE', entries).map((i) => i.name),
    ['baseUrl']
  );
});

test('分组：多出「脚本产出」一组，只放变量表里还没有的名字', () => {
  const { entries } = catalogOf({ vars: { token: '' }, text: `env.set('token', 1)`, own: true });
  const catalog2 = buildVarCatalog({
    vars: { token: '', baseUrl: 'http://x' },
    decls: [
      ...declsOfScript(`env.set('token', 1)`, { phase: 'before', label: '登录 · 前置脚本' }),
      ...declsOfScript(`env.set('uid', 2)`, { phase: 'before', label: '登录 · 前置脚本', own: true }),
    ],
  });
  assert.ok(entries.length >= 0);
  const groups = buildGroupedCandidates({ token: '', baseUrl: 'http://x' }, '', catalog2.entries);

  assert.deepEqual(
    groups.map((g) => g.title),
    ['自定义变量', '脚本产出', '系统变量']
  );
  const custom = groups[0].items.map((i) => i.name);
  assert.deepEqual(custom, ['token', 'baseUrl']);
  // 同一个名字摆两行，用户会以为那是两个变量
  assert.deepEqual(
    groups[1].items.map((i) => i.name),
    ['uid']
  );
});

test('分组：过滤后空掉的组不出现，不留一个光秃秃的标题', () => {
  const { entries } = catalogOf({ text: `env.set('uid', 1)`, own: true });
  const groups = buildGroupedCandidates({}, 'uid', entries);
  assert.deepEqual(
    groups.map((g) => g.title),
    ['脚本产出']
  );
});

// ---------------------------------------------------------------------------
// 接线：目录真的被用上了
// ---------------------------------------------------------------------------

test('产出判定只有一份规则：planSteps 不再自己抄一遍 env.set 正则', () => {
  const plan = read('js/planSteps.js');
  assert.match(plan, /import \{ varNamesOfScript \} from '\.\/varCatalog\.js'/);
  assert.ok(!/env\\s\*\\\.\\s\*set/.test(plan), '本地那份 SCRIPT_SET 正则应当已经删掉');
});

test('编辑器：三个输入框都把目录交给补全，高亮也拿到状态表', () => {
  const editor =
    read('js/components/RequestEditor.js') + read('js/components/ScriptEditor.js');
  assert.match(editor, /buildVarCatalog\(\{/);
  assert.match(editor, /export default|defineComponent/);
  // 三处 VarField（URL / Body / 前后置脚本）+ 各张键值表都把变量目录递进去
  assert.ok((editor.match(/:declared="varDeclared"/g) || []).length >= 3);
  assert.ok((editor.match(/:declared-status="varDeclaredStatus"/g) || []).length >= 3);
  // 缺变量告示分了三档：本请求前置（淡提示 + 先跑一遍） / 外部待产出（琥珀） / 来不及（红）
  assert.match(editor, /class="var-pending-line"/);
  assert.match(editor, /emit\('run-script', 'pre'\)/);
  assert.match(editor, /class="var-warning pending"/);
});

test('编辑器：脚本面板列出「会写入」的名字，动态名另挂一个角标', () => {
  const editor = read('js/components/ScriptEditor.js');
  assert.match(editor, /const scriptProvides = computed\(\(\) => varNamesOfScript\(scriptBody\.value\)\)/);
  assert.match(editor, /const scriptProvidesDynamic = computed\(\(\) => hasDynamicScriptWrites\(scriptBody\.value\)\)/);
  // 贴在脚本框下方（左边），不在右侧「公共脚本」面板里 —— 它说的是当前这段脚本，
  // 自定义脚本也照样有
  const tpl = editor.slice(editor.indexOf('template:'));
  assert.match(tpl, /class="script-provides"/);
  const aside = tpl.slice(tpl.indexOf('<aside class="script-lib"'));
  assert.ok(!/script-provides/.test(aside.slice(0, aside.indexOf('</aside>'))));
  assert.match(read('css/style.css'), /\.script-provides-name \{/);
});

test('高亮：目录说是待产出就用琥珀，不再一律标红', () => {
  const hl = read('js/components/VarHighlight.js');
  assert.match(hl, /declared: \{ type: Object, default: null \}/);
  assert.match(hl, /const gapClass = \(name\) => \{/);
  assert.match(hl, /\? 'pending'/);
  assert.match(read('css/style.css'), /\.hl-layer mark\.pending \{ background: var\(--amber-soft\)/);
});

test('补全浮层：分组候选带上目录，待产出 / 响应后各有自己的颜色', () => {
  const picker = read('js/components/VarPicker.js');
  assert.match(picker, /declared: \{ type: Array, default: \(\) => \[\] \}/);
  assert.match(picker, /buildGroupedCandidates\(props\.vars, query\.value, props\.declared \|\| \[\]\)/);
  assert.match(read('css/style.css'), /\.vp-value\.vp-pending/);

  const suggest = read('js/components/VarSuggest.js');
  assert.match(suggest, /vs-pending/);
  assert.match(read('css/style.css'), /\.vs-value\.vs-pending/);
});

test('环境页：声明过但还没产出的变量摆成灰行，有值的标出写入时间', () => {
  const page = read('js/components/EnvPage.js');
  assert.match(page, /const pendingDecls = computed\(\(\) => \{/);
  assert.match(page, /const pendingFor = \(kind\) =>/);
  assert.match(page, /class="runtime-pending"/);
  assert.match(page, /sv-value sv-pending/);
  assert.match(page, /const timeOf = \(at\) =>/);

  const css = read('css/style.css');
  assert.match(css, /\.sv-value\.sv-pending/);
  assert.match(css, /\.runtime-pending/);
});

test('项目级声明：扫所有请求的前 / 后置与提取，公共脚本库算「还没插入」', () => {
  const store = read('js/store/publicScript.js');
  assert.match(store, /export const projectVarDecls = computed\(\(\) => \{/);
  assert.match(store, /scriptOf\(request, phase\)/);
  assert.match(store, /publicScriptOf\(request, phase\)/);
  assert.match(store, /phase: 'any', label: `公共脚本「\$\{item\.name\}」`/);
  assert.match(store, /declsOfExtracts\(request, \{ label: `\$\{name\} · 提取`, ref: request\.id \}\)/);
});

// ---------------------------------------------------------------------------
// P1：发送前的缺口盘点 + 产出者跳转
// ---------------------------------------------------------------------------

test('声明带上产出请求的 id（ref），合并时谁有就带上', () => {
  const [decl] = declsOfScript(`env.set('token', 1)`, {
    phase: 'before',
    label: '登录 · 前置脚本',
    ref: 'req-login',
  });
  assert.equal(decl.ref, 'req-login');

  // 草稿那份和项目那份是同一条声明：label 相同、只有一边知道 id
  const { byName } = buildVarCatalog({
    decls: [
      ...declsOfScript(`env.set('token', 1)`, { phase: 'before', label: '登录 · 前置脚本' }),
      ...declsOfScript(`env.set('token', 1)`, {
        phase: 'before',
        label: '登录 · 前置脚本',
        own: true,
        ref: 'req-login',
      }),
    ],
  });
  assert.equal(byName.get('token').decls.length, 1);
  assert.equal(byName.get('token').decls[0].ref, 'req-login');
});

test('declsOfExtracts 同样带 ref', () => {
  const decls = declsOfExtracts(
    { extracts: [{ from: 'body', path: 'x', to: 'uid' }] },
    { label: '登录 · 提取', ref: 'req-login' }
  );
  assert.equal(decls[0].ref, 'req-login');
});

test('P1 接线：发送前缺口盘点由后端算好，响应区照单列出', () => {
  const store = read('js/store/send.js');
  assert.match(store, /export function unresolvedBeforeSend\(request, scope = \{\}\)/);
  assert.match(store, /out\.unresolved = Array\.isArray\(data\.unresolved\) \? data\.unresolved : \[\];/);
  assert.match(store, /unresolvedAtSend: r\.unresolved,/);
  // 历史重发的那次也带上了（run 里随断言 / 提取一起交给响应面板）
  assert.match(store, /unresolved: out\.unresolved,/);

  const panel = read('js/components/ResponsePanel.js');
  assert.match(panel, /unresolved: \{ type: Array, default: \(\) => \[\] \}/);
  assert.match(panel, /class="writes-line unresolved-line"/);
  assert.match(read('js/components/ApiWorkspace.js'), /:unresolved="state\.unresolvedAtSend"/);
  assert.match(read('js/components/HistoryDetail.js'), /:unresolved="sendRun \? sendRun\.unresolved \|\| \[\] : \[\]"/);
  assert.match(read('css/style.css'), /\.unresolved-line \.wl-title/);
});

test('P1 接线：告示里产出请求的名字可点击跳转', () => {
  const editor = read('js/components/RequestEditor.js');
  assert.match(
    editor,
    /emits: \['send', 'save', 'stop', 'run-script', 'open-env', 'open-request'\]/
  );
  assert.match(editor, /const producerOf = \(name\) =>/);
  assert.match(editor, /const jumpToProducer = \(name\) =>/);
  assert.match(editor, /class="var-miss var-jump"/);
  assert.match(read('js/components/ApiWorkspace.js'), /@open-request="openRequest"/);
  assert.match(read('css/style.css'), /\.var-warning \.var-jump:hover/);
});
