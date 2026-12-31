// ---------------------------------------------------------------------------
// 草稿修订号：脏判定不再整份 stringify
//
// 以前「有没有未保存的改动」是拿 draft 和 baseline 各 stringify 一遍再比字符串。
// 方案草稿里挂着整张测试数据表，方案页每敲一个字就要连表序列化两遍 —— 比打字
// 本身还贵，于是又叠了一层 200ms 防抖版本号来遮。现在改成计数：草稿变一次 +1，
// 保存时把「已存到哪一版」对齐，脏就是两个整数不相等。
//
// 这里钉四件事：
//   1. 基本语义没变：改了就脏、存了就干净、再改又脏；
//   2. 「整理」不算改动：侧栏改名 / 挪目录时，干净的还干净，脏的还脏
//      （不能顺手把人真没保存的改动一起标成已存）；
//   3. 方案的测试数据不算改动 —— 它走的是自动落盘那条路；
//   4. 没有修订号的标签页（手工构造的）退回现场比较，别让测试和旧代码失配。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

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

const realFetch = globalThis.fetch;
const api = createFakeApi();
globalThis.fetch = api.fetch;
process.on('exit', () => {
  globalThis.fetch = realFetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

const request = () => ({
  id: 'r1',
  name: '登录',
  method: 'get',
  url: 'http://example.test/x',
  headers: [],
  params: [],
  pathParams: [],
  bodyType: 'json',
  body: '',
  bodyForm: [],
  assertions: [],
  extracts: [],
  script: '',
  afterScript: '',
  dirId: '',
  sort: 1,
});

const plan = () => ({
  id: 'pl-1',
  name: '冒烟方案',
  groupId: '',
  envId: '',
  userId: '',
  onError: 'continue',
  concurrency: 1,
  intervalMs: 0,
  retry: 0,
  timeoutMs: 0,
  steps: [],
  vars: [],
  data: { columns: ['a'], rows: [{ a: '1' }] },
  dataLimit: 0,
});

beforeEach(async () => {
  api.reset();
  S.state.projects = [
    { id: 'p1', name: 'P', dirs: [], requests: [request()], plans: [plan()], planGroups: [], auths: [] },
  ];
  S.state.activeProjectId = '';
  S.state.tabs = [];
  S.state.planTabs = [];
  S.state.activeTabId = '';
  S.state.activePlanTabId = '';
  S.state.activeRequestId = '';
  S.state.environments = [{ id: 'env-1', name: '演示', groups: [], users: [] }];
  S.state.activeEnvId = 'env-1';
  S.state.activeUserId = '';
  api.seedFromState(S.state);
  await S.openProject('p1');
  S.openRequest('r1');
  S.openPlanTab('pl-1');
});

test('新建标签页带修订号，且一开始是干净的', () => {
  const tab = S.state.tabs[0];
  assert.equal(typeof tab.draftRev, 'number');
  assert.equal(tab.draftRev, tab.savedRev);
  assert.equal(S.tabIsDirty(tab), false);
});

test('改一下变脏，保存后变干净，再改又脏', async () => {
  const tab = S.state.tabs[0];

  tab.draft.body = '{"a":1}';
  assert.equal(S.tabIsDirty(tab), true, '改了就得脏');

  await S.saveTab();
  assert.equal(S.tabIsDirty(tab), false, '存完就该干净');
  assert.equal(S.state.projects[0].requests[0].body, '{"a":1}');

  tab.draft.body = '{"a":2}';
  assert.equal(S.tabIsDirty(tab), true, '再改还得脏（已存版本没被顺手改掉）');
});

test('侧栏改名不算改动：干净的还干净', async () => {
  const tab = S.state.tabs[0];
  await S.renameRequest({ requestId: 'r1', name: '登录（改名）' });

  assert.equal(tab.draft.name, '登录（改名）', '草稿得跟上，否则下次保存把旧名字写回去');
  assert.equal(S.tabIsDirty(tab), false, '改名是整理，不该把标签页标成未保存');
});

test('侧栏改名不会顺手抹掉真正没保存的改动', async () => {
  const tab = S.state.tabs[0];
  tab.draft.body = '{"dirty":true}';
  assert.equal(S.tabIsDirty(tab), true, '前提：现在是脏的');

  await S.renameRequest({ requestId: 'r1', name: '登录（改名）' });

  assert.equal(S.tabIsDirty(tab), true, '别的改动还欠着，改名不能把它一起标成已存');
});

test('方案：改步骤变脏，保存后干净', async () => {
  const tab = S.state.planTabs[0];
  assert.equal(S.planTabIsDirty(tab), false);

  tab.draft.steps = [{ id: 'step-1', enabled: true, request: request() }];
  assert.equal(S.planTabIsDirty(tab), true);

  await S.savePlanTab();
  assert.equal(S.planTabIsDirty(tab), false);
});

test('方案的测试数据不算改动（它有自动落盘那条路）', () => {
  const tab = S.state.planTabs[0];

  tab.draft.data = { columns: ['a'], rows: [{ a: '2' }, { a: '3' }] };
  tab.draft.dataLimit = 1;

  assert.equal(S.planTabIsDirty(tab), false, '录数据不改「方案有没有保存」这件事');
});

test('方案步骤循环次数：合法写入并标脏，非法值拦下不改草稿，同步接口保留 repeat', async () => {
  const tab = S.state.planTabs[0];
  // 从接口树加进来的新步骤默认 repeat = 1
  S.addStepsToPlan(['r1']);
  assert.equal(tab.draft.steps.length, 1);
  assert.equal(tab.draft.steps[0].repeat, 1, '新步骤默认循环 1 次');
  const stepId = tab.draft.steps[0].id;

  await S.savePlanTab();
  assert.equal(S.planTabIsDirty(tab), false);

  assert.equal(S.setStepRepeat(stepId, '10'), '');
  assert.equal(tab.draft.steps[0].repeat, 10);
  assert.equal(S.planTabIsDirty(tab), true, '改循环次数是方案改动，要标未保存');

  // 非法值：返回错误文案、草稿保持原值
  for (const bad of ['0', '-1', '1.5', 'abc', '1000']) {
    const msg = S.setStepRepeat(stepId, bad);
    assert.ok(msg, `应拦下 ${bad}`);
    assert.equal(tab.draft.steps[0].repeat, 10, `非法值 ${bad} 不能写进草稿`);
  }

  // 留空按 1；999 允许；两边空格能容忍
  assert.equal(S.setStepRepeat(stepId, ''), '');
  assert.equal(tab.draft.steps[0].repeat, 1);
  assert.equal(S.setStepRepeat(stepId, '999'), '');
  assert.equal(tab.draft.steps[0].repeat, 999);
  assert.equal(S.setStepRepeat(stepId, ' 7 '), '');
  assert.equal(tab.draft.steps[0].repeat, 7);

  // 同步接口只替换 request，repeat 不能丢
  S.syncStep(stepId);
  assert.equal(tab.draft.steps[0].repeat, 7, '同步关联接口后循环次数要保留');

  // 不存在的步骤不炸
  assert.equal(S.setStepRepeat('nope', '3'), '');
});

test('方案的挪目录不算改动：干净的还干净', async () => {
  const tab = S.state.planTabs[0];
  S.state.projects[0].planGroups = [{ id: 'pg-1', name: '冒烟组' }];

  await S.setPlanGroup('pl-1', 'pg-1');

  assert.equal(tab.draft.groupId, 'pg-1', '草稿得跟上，否则下次保存把位置写回去');
  assert.equal(S.planTabIsDirty(tab), false, '挪目录是整理，不该把方案标成未保存');
});

test('方案的挪目录也不会抹掉真正没保存的改动', async () => {
  const tab = S.state.planTabs[0];
  S.state.projects[0].planGroups = [{ id: 'pg-1', name: '冒烟组' }];
  tab.draft.steps = [{ id: 'step-1', enabled: true, request: request() }];
  assert.equal(S.planTabIsDirty(tab), true, '前提：现在是脏的');

  await S.setPlanGroup('pl-1', 'pg-1');

  assert.equal(S.planTabIsDirty(tab), true, '步骤那笔还欠着，挪目录不能把它一起标成已存');
});

test('手工构造的标签页没有修订号：退回现场比较，语义不变', () => {
  const draft = request();
  const tab = { id: 'tab-x', requestId: 'r1', draft, baseline: JSON.parse(JSON.stringify(draft)) };
  assert.equal(S.tabIsDirty(tab), false);

  tab.draft.name = '改了';
  assert.equal(S.tabIsDirty(tab), true);
});

test('脏判定本身不再 stringify（这是这轮改动的全部意义）', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../frontend/js/store/tabState.js', import.meta.url), 'utf8');
  const start = src.indexOf('export function tabIsDirty');
  const body = src.slice(start, src.indexOf('\n}', start));
  assert.match(body, /tab\.draftRev !== tab\.savedRev/);
  // 兜底那一行可以有，但不能是主路径；顺手钉住 planTabIsDirty 里那层防抖已经撤了
  assert.doesNotMatch(src, /planDirtyTick/);
});
