// ---------------------------------------------------------------------------
// 公共脚本：自定义脚本和公共脚本各存各的，右栏决定脚本框正在编辑谁
//
// 一条硬线：选公共脚本只写它自己的草稿（scriptDrafts[id]），绝不碰 request.script；
// 切回「自定义」时本接口原来写的那段一个字都没少。改草稿不动库，点
// 「保存到公共脚本」才写回库、并把所有引用的草稿同步过去。
// ---------------------------------------------------------------------------
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

// ---------------- store：两个来源，各存各的 ----------------

register('./vue-loader.mjs', import.meta.url);
await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = { documentElement: { dataset: {} } };

const S = await import('../frontend/js/store.js');
const { createFakeApi } = await import('./helpers/fake-api.js');
const api = createFakeApi();
globalThis.fetch = api.fetch;

beforeEach(() => {
  api.reset();
  S.state.projects = [
    {
      id: 'p1',
      name: 'P',
      dirs: [],
      plans: [],
      publicScripts: [
        { id: 'ps1', name: '签名', scope: 'pre', script: "env.set('sig', 1)" },
      ],
      requests: [
        {
          id: 'r1',
          name: '登录',
          script: "env.set('own', 1)",
          afterScript: "env.set('post', 1)",
          preScriptId: '',
          postScriptId: '',
          scriptDrafts: {},
        },
      ],
    },
  ];
  S.state.activeProjectId = 'p1';
  S.state.tabs = [];
  S.state.confirm = { open: false };
  api.seedFromState(S.state);
});

test('scriptOf：没引用就跑本接口自己的脚本', () => {
  const req = S.state.projects[0].requests[0];
  assert.equal(S.scriptOf(req, 'pre'), "env.set('own', 1)");
  assert.equal(S.scriptOf(req, 'post'), "env.set('post', 1)");
});

test('检出只写草稿：自定义脚本一个字不动', () => {
  const req = S.state.projects[0].requests[0];
  assert.equal(S.checkoutPublicScript(req, 'ps1', 'pre'), true);
  assert.equal(req.preScriptId, 'ps1');
  assert.equal(req.scriptDrafts.ps1, "env.set('sig', 1)");
  assert.equal(req.script, "env.set('own', 1)", '自定义脚本不被公共脚本顶掉');
  assert.equal(S.scriptOf(req, 'pre'), "env.set('sig', 1)", '框里跑的是引用那份');
});

test('切回自定义：自己的脚本原样回来，公共脚本的改动也没丢', () => {
  const req = S.state.projects[0].requests[0];
  S.checkoutPublicScript(req, 'ps1', 'pre');
  req.scriptDrafts.ps1 = "env.set('sig', EDIT)";

  S.checkoutPublicScript(req, '', 'pre');
  assert.equal(req.preScriptId, '', '取消引用只清 id');
  assert.equal(S.scriptOf(req, 'pre'), "env.set('own', 1)", '切回自定义');
  assert.equal(req.scriptDrafts.ps1, "env.set('sig', EDIT)", '公共脚本的草稿原地保留');

  S.checkoutPublicScript(req, 'ps1', 'pre');
  assert.equal(S.scriptOf(req, 'pre'), "env.set('sig', EDIT)", '再切回来还是改过的那份');
});

test('改草稿不动库，库里那一份保持原样', () => {
  const project = S.state.projects[0];
  const req = project.requests[0];
  S.checkoutPublicScript(req, 'ps1', 'pre');
  req.scriptDrafts.ps1 = "env.set('sig', EDIT)";
  assert.equal(project.publicScripts[0].script, "env.set('sig', 1)", '不点保存就不动库');
  assert.equal(S.scriptOf(req, 'pre'), "env.set('sig', EDIT)", '跑的是改过的草稿');
});

test('commitPublicScript：保存才写回库，并同步所有引用的草稿（自定义不碰）', async () => {
  const project = S.state.projects[0];
  const r1 = project.requests[0];
  S.checkoutPublicScript(r1, 'ps1', 'pre');

  const r2 = { id: 'r2', script: "env.set('r2own', 1)", preScriptId: 'ps1', scriptDrafts: {} };
  project.requests.push(r2);
  S.checkoutPublicScript(r2, 'ps1', 'pre');

  r1.scriptDrafts.ps1 = "env.set('sig', 99)";
  assert.equal(await S.commitPublicScript('ps1', r1.scriptDrafts.ps1), true);
  assert.equal(project.publicScripts[0].script, "env.set('sig', 99)");
  assert.equal(r2.scriptDrafts.ps1, "env.set('sig', 99)", '另一处的草稿跟上新版本');
  assert.equal(S.scriptOf(r2, 'pre'), "env.set('sig', 99)");
  assert.equal(r1.script, "env.set('own', 1)", '保存公共脚本不改自定义');
  assert.equal(r2.script, "env.set('r2own', 1)", '别人的自定义也不动');
});

test('commitPublicScript：方案步骤里的请求副本也一起同步草稿', async () => {
  const project = S.state.projects[0];
  const stepReq = { id: 'rs', script: 'mine', preScriptId: 'ps1', scriptDrafts: {} };
  S.checkoutPublicScript(stepReq, 'ps1', 'pre');
  project.plans.push({ id: 'pl1', steps: [{ request: stepReq }] });

  await S.commitPublicScript('ps1', "env.set('sig', 77)");
  assert.equal(stepReq.scriptDrafts.ps1, "env.set('sig', 77)");
  assert.equal(stepReq.script, 'mine', '方案步骤里的自定义脚本也不动');
});

test('commitPublicScript：不存在的 id 返回 false，别的脚本不动', async () => {
  const project = S.state.projects[0];
  const before = project.publicScripts[0].script;
  assert.equal(await S.commitPublicScript('nope', 'x'), false);
  assert.equal(project.publicScripts[0].script, before);
});

test('savePublicScriptEdit：只改库，不冒充「保存到公共脚本」去同步草稿', async () => {
  const project = S.state.projects[0];
  const r1 = project.requests[0];
  S.checkoutPublicScript(r1, 'ps1', 'pre');
  assert.equal(await S.savePublicScriptEdit('ps1', { name: '签名v2', script: "env.set('sig', 88)" }), true);
  assert.equal(project.publicScripts[0].name, '签名v2');
  assert.equal(r1.scriptDrafts.ps1, "env.set('sig', 1)", '请求手里的草稿没被偷偷改掉');
});

test('createPublicScript：新建空脚本进库，不自动挂到请求上', async () => {
  const project = S.state.projects[0];
  const item = await S.createPublicScript({ name: '  新脚本  ', scope: 'post', script: '' });
  assert.ok(item.id && item.id.startsWith('ps-'));
  assert.equal(item.name, '新脚本');
  assert.equal(item.script, '');
  assert.equal(project.publicScripts.at(-1).id, item.id);
  assert.equal(project.requests[0].preScriptId, '', '新增不选中：当前脚本框不变');
});

test('悬空 id：scriptOf 回落到本接口自己的脚本', () => {
  const project = S.state.projects[0];
  project.requests[0].preScriptId = 'gone';
  assert.equal(S.publicScriptOf(project.requests[0], 'pre'), null);
  assert.equal(S.scriptOf(project.requests[0], 'pre'), "env.set('own', 1)");
});

test('删除公共脚本：引用一起断掉，开着的草稿也不留悬空 id', async () => {
  const project = S.state.projects[0];
  S.state.tabs.push({
    id: 't1',
    requestId: 'r1',
    draft: { id: 'r1', preScriptId: 'ps1', postScriptId: '' },
    baseline: { id: 'r1', preScriptId: 'ps1', postScriptId: '' },
  });

  S.removePublicScript('ps1');
  await S.confirmYes();

  assert.equal(project.publicScripts.length, 0);
  assert.equal(project.requests[0].preScriptId, '');
  assert.equal(S.state.tabs[0].draft.preScriptId, '');
  assert.equal(S.state.tabs[0].baseline.preScriptId, '');
});

// ---------------- 老数据迁移：检出式抄进字段的副本搬回草稿 ----------------

test('老数据：引用 id + script 里的副本搬进草稿，执行内容不变', async () => {
  const oldRequest = {
    id: 'r1',
    name: '登录',
    script: "env.set('sig', 1)",
    afterScript: '',
    preScriptId: 'ps1',
    postScriptId: '',
    // 没有 scriptDrafts —— 这就是检出式那个版本存下来的
  };
  const payload = {
    version: 1,
    projects: [
      {
        id: 'p1',
        name: 'P',
        dirs: [],
        requests: [
          oldRequest,
          { id: 'r2', name: '别的', script: "env.set('own', 2)", preScriptId: '', postScriptId: '' },
        ],
        plans: [],
        publicScripts: [{ id: 'ps1', name: '签名', scope: 'both', script: "env.set('sig', 1)" }],
      },
    ],
    environments: [],
    history: [
      {
        id: 'h1',
        projectId: 'p1',
        requestId: 'r1',
        request: { ...oldRequest, script: "env.set('sig', OLD)" },
      },
    ],
    planRuns: {},
    settings: { timeout: 30000, followRedirects: true, skipTlsVerify: false, theme: 'light' },
  };
  api.reset();
  const rawProject = JSON.parse(JSON.stringify(payload.projects[0]));
  rawProject.rev = 1;
  api.db.projects.push(rawProject);
  api.db.seq = 1;
  S.state.activeProjectId = 'p1';
  await S.loadState();

  const req = S.state.projects[0].requests[0];
  assert.equal(req.script, '', '自定义字段让出来，不再装公共脚本的副本');
  assert.equal(req.scriptDrafts.ps1, "env.set('sig', 1)");
  assert.equal(S.scriptOf(req, 'pre'), "env.set('sig', 1)", '执行内容一个字节不变');

  const other = S.state.projects[0].requests[1];
  assert.equal(other.script, "env.set('own', 2)", '没有引用的请求原样不动');
  assert.equal(other.scriptDrafts, undefined, '没有引用就不塞草稿表');

  // 历史快照的脚本迁移在从后端拉历史（/api/history）时做：
  // 历史已移到后端独立文件，不再随 /api/state 一起读盘
  api.history = payload.history;
  await S.loadHistory('p1');
  assert.equal(S.state.history[0]?.request?.scriptDrafts?.ps1, "env.set('sig', OLD)");
  assert.ok(
    S.state.history[0].request.script === '',
    '历史快照按同一套规则迁移，仍然显示当时跑的那段'
  );
});

// ---------------- 接线：三条执行链 ----------------

test('执行链的脚本解析统一在后端，前端只做界面显示与空脚本判断', () => {
  const store =
    read('../frontend/js/store/publicScript.js') + '\n' + read('../frontend/js/store/send.js');
  const api = read('../frontend/js/api.js');
  const app = read('../backend/app.py');
  const planRunner = read('../backend/engine/plan_runner.py');
  const scriptSource = read('../backend/script_source.py');

  assert.ok(!/preScriptOf\(|authHeadersOf\(|authId|project\.auths/.test(store));
  assert.ok(!/mergeAuthHeaders|authHeaders/.test(api));

  // 前端发送 / 单独运行不再自己组装 scripts，改传公共脚本库由后端解析
  assert.ok(store.includes('publicScripts: publicScripts.value'));
  assert.ok(!store.includes("const afterCode = scriptOf(request, 'post')"));
  assert.ok(store.includes("const code = scriptOf(request, isPost ? 'post' : 'pre')"), '只保留空脚本判断');
  assert.equal((store.match(/scriptOf\(/g) || []).length, 3, '声明扫描 + 界面显示 + 空脚本判断');

  // 后端：单次发送、单独运行、方案运行共用 script_source.script_of
  assert.match(app, /script_source\.request_scripts\(/);
  assert.match(app, /script_source\.script_of\(/);
  assert.match(planRunner, /from \.\.script_source import script_of/);
  assert.match(scriptSource, /def script_of\(/);
});

// ---------------- 界面：脚本框 + 右侧公共脚本面板（引用 / 新增 / 改名 / 删除 / 保存） ----------------

test('脚本页：公共脚本操作收在右边独立面板，工具带只留编辑 / 运行', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.ok(src.includes('class="script-bar"'), '顶部编辑工具带仍在');
  assert.ok(src.includes('class="script-body"'), '脚本框仍在');
  assert.ok(src.includes('<aside class="script-lib" v-if="!preview">'), '右边一块独立的公共脚本面板');

  // 引用：列表每项点一下检出，「自定义」清引用
  assert.ok(src.includes('class="sli-pick"'), '每项可点来引用');
  assert.ok(src.includes('@click="selectedRef = s.id"'), '点条目 = 检出这份');
  assert.ok(src.includes('@click="selectedRef = \'\'"'), '自定义 = 取消引用');
  assert.match(src, /自定义（本接口）<\/span>/, '列表第一项是「不引用」');

  // 新增 / 改名 / 删除 / 保存，全在面板里
  assert.ok(src.includes('@click="openNewPublic"'), '新增按钮（弹窗）');
  assert.ok(src.includes('@click="renamePublicScript(s.id)"'), '每项改名');
  assert.ok(src.includes('@click="removePublicScript(s.id)"'), '每项删除');
  assert.ok(src.includes('@click="saveToPublicScript"'), '底部保存到公共脚本');

  // 旧的来源下拉 / 片段栏彻底从界面拿掉
  assert.ok(!src.includes('script-source-select'), '来源下拉删了，改用面板列表');
  assert.ok(!src.includes('SnippetPanel'), '右边不再挂 SnippetPanel 组件');
  assert.ok(!src.includes('snippetPanelOpen'), '片段栏开关删干净');
});

test('工具带只留复制 / 格式化 / 运行，插入按钮在框内浮现（和 URL / Body 同一套）', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  const barStart = src.indexOf('<div class="script-bar" v-if="!preview">');
  const bar = src.slice(barStart, src.indexOf('<div class="script-body">', barStart));
  assert.ok(bar.includes('@click="copyCurrentScript"'), '复制在工具带');
  assert.ok(bar.includes('@click="formatScript"'), '格式化在工具带');
  assert.ok(!bar.includes('插入变量</button>'), '工具带不再放插入按钮');
  assert.ok(!bar.includes('openPicker'), '不再从工具带打开浮层');
  assert.ok(bar.includes("@click=\"emit('run-script'"), '运行在工具带');
  assert.ok(!/openNewPublic|renamePublicScript|removePublicScript|saveToPublicScript/.test(bar), '公共脚本管理操作不在顶部');
  // 插入按钮交给 VarField 默认的框内浮现，脚本框不能再把它关掉
  assert.ok(!src.includes(':show-insert-btn="false"'), '脚本框不关插入按钮');
  const field = src.slice(src.indexOf('<VarField'), src.indexOf('/>', src.indexOf('<VarField')));
  assert.ok(!field.includes('insert-title'), '标题用默认那个，和 URL / Body 同一个');
});

test('选中公共脚本照样可编辑：readonly 只跟历史预览走', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.match(src, /const scriptLocked = computed\(\(\) => !!props\.preview\)/);
  assert.match(src, /:readonly="preview"/, '框的只读只由 preview 决定');
  assert.ok(!src.includes('editingPublic'), '不再有解锁态');
  assert.ok(!src.includes('togglePublicEdit'), '不再有编辑开关');
  // 显示和运行同源：框里就是这一段真正会跑的内容（引用取草稿，没引用取自己的）
  assert.match(src, /scriptBody = computed\(\(\) => scriptOf\(props\.request, scriptPhase\.value\)\)/);
  assert.match(src, /:model-value="scriptBody"/, '框里显示的就是 scriptBody');
});

test('输入落到哪个字段：有引用写草稿，没引用写自己的', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.match(
    src,
    /props\.request\.scriptDrafts\[item\.id\] = text/,
    '引用时写草稿，不动 request.script'
  );
  assert.match(
    src,
    /props\.request\[scriptField\.value\] = text/,
    '没引用时才写本接口自己的字段'
  );
});

test('自定义脚本被公共脚本挡着时给个小点，能一键切回', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.match(src, /class="sli-own-dot"/, '面板里有个提示点');
  assert.match(src, /v-else-if="ownScriptBody\.trim\(\)"/, '只有自己写了脚本才提示');

  const css = read('../frontend/css/style.css');
  assert.match(css, /\.sli-own-dot \{[^}]*border-radius: 50%/, '小圆点');
});

test('保存按钮只在有未提交改动时可点，确认后才写回公共脚本', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.match(
    src,
    /publicDirty = computed\([\s\S]{0,200}activePublic\.value\.script/
  );
  assert.match(src, /:disabled="!publicDirty"/);
  assert.match(
    src,
    /askConfirm\([\s\S]{0,400}commitPublicScript\(item\.id, text\)/,
    '点保存先弹确认，确认才调 commitPublicScript'
  );
  assert.match(src, /import \{[\s\S]*?askConfirm[\s\S]*?\} from '\.\.\/store\.js'/, '从 store 引入 askConfirm');
});

test('新增公共脚本用独立弹窗：空白起步，创建后不自动选中', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.match(src, /<Teleport to="body" v-if="newPublicOpen">/, '独立弹窗挂到 body');
  assert.match(src, /class="dialog public-script-dialog"/);
  assert.match(src, /newPublicForm\.script = ''/, '弹窗脚本框每次都清空，不预填当前内容');
  assert.match(src, /createPublicScript\(\{ name, script: newPublicForm\.script \}\)/);
  assert.ok(
    !/createPublicScript\([\s\S]{0,200}selectedRef\.value\s*=/.test(src),
    '创建后不自动选中：当前脚本框一点不动'
  );
});

test('公共脚本不区分前置 / 后置：卡片无类型标签、弹窗无适用范围与啰嗦提示', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.ok(!src.includes('class="sli-scope"'), '右边卡片不再显示前置 / 后置 / 通用标签');
  assert.ok(!src.includes('>适用范围<'), '新增弹窗删掉「适用范围」下拉');
  assert.ok(!src.includes('从空白开始，不会覆盖当前正在写的内容'), '新增弹窗删掉那句提示');

  const css = read('../frontend/css/style.css');
  // 选择器带上 .dialog：.dialog 的 380px 写在后面，单类选择器会被它盖掉
  assert.match(
    css,
    /\.dialog\.public-script-dialog \{[^}]*width: 760px;/,
    '弹窗宽度压过 .dialog 的 380px'
  );
  assert.match(
    css,
    /\.public-script-input \{[^}]*min-height: 360px;/,
    '脚本框高度翻倍'
  );
});

test('右边公共脚本栏高度固定 300：底边钉死，条数多列表自己滚', () => {
  const css = read('../frontend/css/style.css');
  const block = css.slice(css.indexOf('.script-lib {'), css.indexOf('}', css.indexOf('.script-lib {')));
  // 之前跟条数伸缩（一条 143px、八条顶到 420），和左边脚本框的底边永远对不齐；
  // 现在固定 300，整列读起来是连贯的
  assert.match(block, /height: 300px/, '底边钉死，不随条数伸缩');
  assert.match(block, /max-height: min\(100%, 300px\)/, '矮窗口下不超过脚本框本身');
  assert.match(
    css,
    /\.script-lib-list \{[^}]*overflow-y: auto/,
    '条数多之后中间那截列表滚，头和脚不跟着滚'
  );
});

test('历史预览只读时，脚本框仍照常语法高亮（不压成中性灰框）', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  const start = src.indexOf('<div class="script-body">');
  // 高亮层收进 VarField 了：看脚本框那一只 VarField 的属性
  const field = src.slice(src.indexOf('<VarField', start), src.indexOf('/>', start) + 2);
  assert.match(field, /\bjs\b/, '脚本框走 JS 高亮');
  assert.ok(!/neutral/.test(field), '脚本框不传 neutral —— 只读态变量照旧按 ok/miss 着色');
  assert.match(field, /input-class="json-editor script-editor hl-input hl-code"/, '高亮层继续供字');
});

test('一键复制：复制脚本框里显示的内容（自定义 / 公共脚本都行）', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.match(
    src,
    /copyCurrentScript[\s\S]{0,120}copyScriptText\(scriptBody\.value\)/,
    '复制的是 scriptBody —— 框里显示哪段就复制哪段'
  );
  assert.match(src, /useCopyFlag\(\)/, '复用「已复制闪一下」那套');
});

test('加载时不按 id 覆盖草稿，只做老数据迁移并清悬空 id', () => {
  // 读档迁移整块在 store/persist.js（store.js 只留入口）
  const store = read('../frontend/js/store/persist.js');
  const main = read('../frontend/js/store/history.js');
  assert.ok(!/materialize/.test(store), '物化逻辑删了，否则没保存的编辑一刷新就被覆盖');
  assert.match(store, /migrateCheckout\(r\)/, '老数据的副本搬进草稿');
  assert.ok(
    !/normalizeHistory\(/.test(store),
    '历史已移到后端独立文件，不再随 /api/state 读盘迁移'
  );
  assert.match(
    main,
    /loadHistory[\s\S]*?migrateCheckout\(entry\.request\)/,
    '历史快照在 /api/history 载入时走同一套迁移'
  );
  assert.match(store, /dropDanglingRef/, '只清掉指向已删脚本的悬空 id');
});

test('引用时草稿是空白、库里却有内容：按库里的内容检出，不再显示空白 + 未保存改动', () => {
  const project = S.state.projects[0];
  const req = project.requests[0];
  req.scriptDrafts = { ps1: '' };
  assert.equal(S.checkoutPublicScript(req, 'ps1', 'pre'), true);
  assert.equal(req.scriptDrafts.ps1, "env.set('sig', 1)");
  assert.equal(S.scriptOf(req, 'pre'), "env.set('sig', 1)", '编辑框显示和实际执行的同一段');
  assert.equal(
    S.scriptOf(req, 'pre') !== S.publicScriptOf(req, 'pre').script,
    false,
    '与库内容一致，不再算未保存改动'
  );

  // 只有空白字符的草稿同样按空白处理
  req.scriptDrafts.ps1 = '  \n\t';
  S.checkoutPublicScript(req, 'ps1', 'pre');
  assert.equal(req.scriptDrafts.ps1, "env.set('sig', 1)");

  // 非空草稿是没保存的编辑，引用时原样保留
  req.scriptDrafts.ps1 = "env.set('sig', EDIT)";
  S.checkoutPublicScript(req, 'ps1', 'pre');
  assert.equal(req.scriptDrafts.ps1, "env.set('sig', EDIT)");

  // 库里也是空的时候维持空白，不凭空造内容
  project.publicScripts[0].script = '';
  req.scriptDrafts.ps1 = '';
  S.checkoutPublicScript(req, 'ps1', 'pre');
  assert.equal(req.scriptDrafts.ps1, '');
});

test('候选不按前置 / 后置过滤：公共脚本一律全部列出', () => {
  const src = read('../frontend/js/components/ScriptEditor.js');
  assert.match(src, /const refOptions = computed\(\(\) => publicScripts\.value \|\| \[\]\)/);
  assert.ok(!/refOptions[\s\S]{0,200}s\.scope === phase/.test(src), '不再按阶段过滤');
});
