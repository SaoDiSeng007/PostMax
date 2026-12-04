// ---------------------------------------------------------------------------
// 环境变量页的「清爽度」：说明收进悬停气泡、分区各自成卡
//
// 这一页以前把四五条规则说明整段摊在页面上（引用语法、覆盖优先级、归属
// 隔离、每次覆盖…），右区又是一张大白卡把所有分组糊在一起，只有横线可辨。
// 这里做源码级断言（和 history-detail.test.js 一个路数）：钉住「说明是
// 悬停气泡而不是常驻文字」「每个分区有独立卡片边界」，改回去就红。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { activeHeaders, buildQuery } from '../frontend/js/api.js';

const read = (p) => readFileSync(new URL(`../frontend/${p}`, import.meta.url), 'utf8');
const page = read('js/components/EnvPage.js');
const table = read('js/components/KeyValueTable.js');
const editor = read('js/components/RequestEditor.js');
const css = read('css/style.css');

test('规则说明走 InfoTip 悬停气泡，不再用常驻的 .hint 铺在页面上', () => {
  // 组件接进来了，三处说明（页面 / 运行时归属 / 只读块）都挂了气泡
  assert.match(page, /import InfoTip from '\.\/InfoTip\.js'/);
  // 后面还挂着 SyncAlert / SyncBadge（同步状态，见 sync-badge.test.js），这里只钉前三个
  assert.match(page, /components:\s*\{\s*InfoTip,\s*Icon,\s*KeyValueTable\b[^}]*\}/);
  assert.match(page, /<InfoTip :text="hint" \/>/);
  assert.match(page, /<InfoTip :text="sec\.tip" \/>/);
  assert.match(page, /<InfoTip :text="block\.tip" \/>/);

  // 旧的长句不能回潮成常驻文字：原先这几条是 <span class="hint">
  assert.ok(!/class="hint"[^>]*>\{\{ hint \}\}/.test(page));
  assert.ok(!/class="hint"[^>]*>\{\{ sec\.note \}\}/.test(page));
  assert.ok(!/class="hint"[^>]*>\{\{ block\.note \}\}/.test(page));
  // 顶栏那两条重复的脚本 / 提取计数也收掉了
  assert.ok(!/myScriptVars\.length/.test(page.slice(page.indexOf('template:'))));
  assert.ok(!/sharedScriptVars\.length/.test(page.slice(page.indexOf('template:'))));
});

test('环境页不再有「环境共享 · 老数据」那一栏', () => {
  assert.ok(!/环境共享/.test(page), '源码里不再出现这个标题');
  assert.ok(!/sharedScriptVars|sharedExtractVars/.test(page), 'shared 那套 computed 已移除');
  assert.ok(!/is-shared/.test(page), '模板里不再有 shared 样式绑定');
  assert.ok(!/is-shared/.test(css), '样式表里的 shared 分支也删了');
});

test('说明文字简短：一条规则一句，不再是一整段', () => {
  const tpl = page.slice(0, page.indexOf('template:'));
  // 每条 tip 控制在一行以内（悬停气泡不做长篇说明书）
  for (const name of ['hint', 'tip']) {
    const re = new RegExp(`${name}:\\s*['\\"]([^'\\"]+)['\\"]`, 'g');
    let m;
    while ((m = re.exec(tpl))) {
      assert.ok(m[1].length <= 48, `${name} 太长（${m[1].length} 字）：${m[1]}`);
    }
  }
});

test('右区改成卡片列：分区各自成卡、卡间有 gap，容器不再套整块边框', () => {
  // 容器是透明纵向列，靠 gap 分隔
  assert.match(css, /\.env-detail\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*gap:\s*12px/);
  // 每张分区卡自带边框 / 圆角 / 内边距
  assert.match(css, /\.env-group\s*\{[^}]*background:\s*var\(--panel\)[^}]*border:\s*1px solid var\(--border\)[^}]*border-radius:\s*var\(--radius\)/);
  // 旧的「分区之间再加一条 top 边线」不能回来 —— 卡片自带边界，重复
  assert.ok(!/\.env-group\s*\+\s*\.env-group/.test(css));
  assert.ok(!/\.env-detail\s*\{ border-radius:[^}]*box-shadow/.test(css));
});

test('运行时数据的两个小块各自成卡，空态是一行短句', () => {
  assert.match(css, /\.runtime-block\s*\{[^}]*background:\s*var\(--panel-2\)[^}]*border:\s*1px solid var\(--border\)[^}]*border-radius/);
  assert.match(css, /\.runtime-empty\s*\{[^}]*color:\s*var\(--text-mute\)/);
  // 模板里空态用的是短句 class，不是旧的 .hint 长段
  assert.match(page, /class="runtime-empty"\s+v-else/);
  assert.ok(!/class="hint"\s+v-else/.test(page));
});

test('环境变量表：没有添加按钮和复选框，末尾常驻一条空行', () => {
  // 页面里两张可编辑表（分组变量 / 账号认证）都换了交互
  const tpl = page.slice(page.indexOf('template:'));
  assert.equal((tpl.match(/:auto-add="true"/g) || []).length, 2);
  assert.equal((tpl.match(/:show-checkbox="false"/g) || []).length, 2);

  // 表格组件：空行只在视图里，写入时才落数据；空行不渲染删除按钮
  assert.match(table, /autoAdd:\s*\{\s*type:\s*Boolean,\s*default:\s*false\s*\}/);
  assert.match(table, /showCheckbox:\s*\{\s*type:\s*Boolean,\s*default:\s*true\s*\}/);
  assert.match(table, /rows\.push\(\{\s*row:.*?blank:\s*true\s*\}\)/);
  assert.match(table, /const writeBlank = \(field, value\)/);
  assert.match(table, /class="kv-add"\s+v-if="!readonly && !autoAdd"/);
  assert.match(table, /v-if="showCheckbox && !entry\.blank"/);
  assert.match(table, /v-if="!readonly && !entry\.blank"/);
  assert.match(css, /\.kv-row\.kv-nocheck\s*\{\s*grid-template-columns:\s*1fr 1\.5fr 26px/);
  // 环境变量页所有占位符都压暗（更淡）一档，包括空行和「只填了键名、值还空着」的行
  assert.ok(!/kv-blank/.test(table));
  assert.match(css, /\.env-detail \.kv-input::placeholder,\s*\.kv-hint-strong \.kv-input::placeholder\s*\{\s*color:\s*var\(--text-mute\);\s*opacity:\s*\.5/);
});

test('去掉复选框后，表里的行不再可能被静默停用', () => {
  assert.match(page, /if \(v\.enabled === false\) v\.enabled = true/);
});

test('接口 Params 表：同样常驻空行、占位符压深，但保留复选框', () => {
  const params = editor.slice(
    editor.indexOf('<KeyValueTable\n            class="kv-hint-strong"'),
    editor.indexOf('/>', editor.indexOf('class="kv-hint-strong"'))
  );
  assert.ok(params.length > 0, '找到 Params 表');
  assert.match(params, /:model-value="paramRows"/);
  assert.match(params, /:auto-add="true"/);
  // 复选框要留着：Params 的 enabled 会真的决定哪几行拼进 URL
  assert.ok(!/show-checkbox/.test(params));
  assert.match(params, /class="kv-hint-strong"/);

  // 空行本身不是一行，不画复选框；往里写入后新建的行默认启用（自动勾选）
  assert.match(table, /v-if="showCheckbox && !entry\.blank"/);
  assert.match(table, /const row = \{ enabled: true, key: '', value: '', \[field\]: value \}/);
  // 勾选要往外发 update，父组件才能重建 URL；只改本地对象不会触发
  assert.match(table, /@change="update\(entry\.index, 'enabled', \$event\.target\.checked\)"/);
  assert.ok(!/v-model="entry\.row\.enabled"/.test(table));
});

test('Params 复选框决定发送：未勾选的行不进 URL', () => {
  assert.equal(
    buildQuery([
      { enabled: true, key: 'a', value: '1' },
      { enabled: false, key: 'b', value: '2' },
      { enabled: true, key: '', value: '还没写名字' },
    ]),
    'a=1'
  );
});

test('Headers 表同 Params：常驻空行、压暗提示、保留复选框', () => {
  const headers = editor.slice(
    editor.indexOf('<KeyValueTable\n            class="kv-hint-strong"\n            v-model="request.headers"'),
    editor.indexOf('/>', editor.indexOf('v-model="request.headers"'))
  );
  assert.ok(headers.length > 0, '找到 Headers 表');
  assert.match(headers, /:auto-add="true"/);
  assert.ok(!/show-checkbox/.test(headers));
  assert.match(headers, /class="kv-hint-strong"/);

  // 勾选决定这个头发不发：false 的被 activeHeaders 丢掉
  assert.deepEqual(
    activeHeaders(
      {
        headers: [
          { enabled: true, key: 'X-A', value: '1' },
          { enabled: false, key: 'X-B', value: '2' },
          { enabled: true, key: '', value: '还没写名字' },
        ],
      },
      {}
    ),
    [{ key: 'X-A', value: '1' }]
  );
});
