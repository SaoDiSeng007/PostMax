// 2026-12-24 代码审查修复的前端回归测试：
// 环境变量 enabled 布尔保留、方案测试数据多标签独立防抖与干净不盲写、reloadFromDisk 草稿对齐、
// 公共脚本同步已开标签草稿、curl 解析参数、cURL $id 路径与原型防护、JSON 解析缓存。
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);
const { nextTick } = await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
// 不挂 document.addEventListener：startPersistence 只注册数据 watcher，不启动轮询 / BroadcastChannel
globalThis.document = {
  documentElement: { dataset: {} },
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {} }),
};

const { createFakeApi } = await import('./helpers/fake-api.js');
const api = createFakeApi();
globalThis.fetch = api.fetch;

const S = await import('../frontend/js/store.js');
const P = await import('../frontend/js/store/persist.js');
const Core = await import('../frontend/js/store/core.js');
const Tabs = await import('../frontend/js/store/tabs.js');
const PlanMod = await import('../frontend/js/store/plan.js');
const PublicScript = await import('../frontend/js/store/publicScript.js');
const { mergeBundleEnvironments } = await import('../frontend/js/store/envTransfer.js');
const { parseCurl } = await import('../frontend/js/curl.js');
const { getByPath } = await import('../frontend/js/assert.js');
const { parseJsonText } = await import('../frontend/js/jsonText.js');

const realFetch = api.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const makeReq = (id, name, extra = {}) => ({
  id, name, method: 'GET', url: '/orig',
  headers: [], params: [], pathParams: [], bodyType: 'none', body: '', bodyForm: [],
  assertions: [], extracts: [], script: '', afterScript: '', scriptDrafts: {},
  dirId: '', sort: 0, rev: 1, ...extra,
});

const makePlan = (id, rows) => ({
  id, name: '方案' + id, groupId: '', envId: '', userId: '', sort: 0, rev: 1,
  steps: [], vars: [], onError: 'stop', dataLimit: 0,
  data: { columns: [{ key: 'c1', name: 'c1' }], rows },
});

beforeEach(async () => {
  api.reset();
  S.state.projects = [
    {
      id: 'p1', name: '项目一', description: '', dirs: [],
      requests: [
        makeReq('r1', '接口一', { preScriptId: 'sc1', scriptDrafts: { sc1: 'var a=1;' } }),
      ],
      plans: [
        {
          ...makePlan('pl1', [['row0']]),
          steps: [{ id: 'st1', request: makeReq('r1', '接口一', { preScriptId: 'sc1', scriptDrafts: { sc1: 'var a=1;' } }) }],
        },
        makePlan('pl2', [['row0-b']]),
      ],
      planGroups: [],
      publicScripts: [{ id: 'sc1', name: '公共S', script: 'var a=1;', rev: 1, sort: 0 }],
    },
  ];
  S.state.environments = [];
  S.state.activeProjectId = '';
  S.state.activeEnvId = '';
  S.state.activeUserId = '';
  S.state.tabs = [];
  S.state.planTabs = [];
  S.state.activeTabId = '';
  S.state.activePlanTabId = '';
  S.state.history = [];
  S.state.planRuns = {};
  S.syncState.conflict = false;
  S.syncState.conflictReason = '';
  S.syncState.error = '';
  S.syncState.stale = false;
  S.syncState.readOnly = false;
  S.syncState.pending = false;
  api.seedFromState(S.state);
  S.syncState.ready = false;
  await S.loadState();
  await S.openProject('p1');
  await nextTick();
  await sleep(15);
  await nextTick();
  api.calls.length = 0;
});

// ------------------------------- 环境变量 enabled -------------------------------

test('导入环境包：保留 enabled:false，未写的 enabled 补为布尔 true', () => {
  const target = [];
  mergeBundleEnvironments({
    list: [{
      name: '环境A',
      groups: [{ name: '基础配置', vars: [{ key: 'off', value: '0', enabled: false }, { key: 'on', value: '1' }] }],
      users: [{ name: '账号1', vars: [{ key: 'uoff', value: 'x', enabled: false }, { key: 'uon', value: 'y' }] }],
    }],
    projectId: 'p1',
    target,
  });
  const env = target[0];
  assert.equal(env.groups[0].vars[0].enabled, false);
  assert.equal(env.groups[0].vars[1].enabled, true);
  assert.equal(typeof env.groups[0].vars[1].enabled, 'boolean');
  assert.equal(env.users[0].vars[0].enabled, false);
  assert.equal(env.users[0].vars[1].enabled, true);
});

test('loadState 载入存量缺 enabled 的环境变量：补 true 且保留原有 false', async () => {
  const legacy = {
    id: 'e-legacy', projectId: 'p1', name: '旧环境', rev: 1,
    groups: [{ id: 'g1', name: '基础配置', vars: [{ key: 'a', value: '1' }, { key: 'b', value: '2', enabled: false }] }],
    users: [],
  };
  api.seedFromState({ ...S.state, environments: [legacy] });
  await P.loadState();
  await nextTick();
  const env = S.state.environments.find((e) => e.id === 'e-legacy');
  assert.ok(env, '环境应被载入');
  assert.equal(env.groups[0].vars[0].enabled, true);
  assert.equal(env.groups[0].vars[1].enabled, false);
});

// ------------------------------- 方案测试数据同步 -------------------------------

test('A/B 方案在 250ms 防抖内先后编辑切 tab：flushSave 两边都落盘', async () => {
  PlanMod.openPlanTab('pl1');
  await nextTick();
  PlanMod.setPlanData({ columns: [{ key: 'c1', name: 'c1' }], rows: [['A-edited']] });
  await nextTick();

  // 250ms 防抖窗口内立刻切到方案 B
  PlanMod.openPlanTab('pl2');
  await nextTick();
  PlanMod.setPlanData({ columns: [{ key: 'c1', name: 'c1' }], rows: [['B-edited']] });
  await nextTick();

  api.calls.length = 0;
  const ok = await P.flushSave();
  assert.equal(ok, true);
  const dataPatches = api.calls.filter((c) => c.method === 'PATCH' && c.path.endsWith('/data'));
  const byPlan = new Map(dataPatches.map((c) => [c.path, c.body.data?.rows?.[0]?.[0]]));
  assert.equal(byPlan.get('/api/plans/pl1/data'), 'A-edited', '切走后 A 的测试数据不能被丢弃');
  assert.equal(byPlan.get('/api/plans/pl2/data'), 'B-edited', 'B 的测试数据也要落盘');
});

test('干净方案调用 flushSave 不盲写 /data', async () => {
  PlanMod.openPlanTab('pl1');
  await nextTick();
  api.calls.length = 0;
  const ok = await P.flushSave();
  assert.equal(ok, true);
  assert.equal(api.calls.filter((c) => c.path.endsWith('/data')).length, 0);
});

// ------------------------------- reloadFromDisk 草稿对齐 -------------------------------

test('reloadFromDisk：存活请求/方案 tab 草稿对齐后端新 rev，再次保存不 409', async () => {
  Core.openRequest('r1');
  PlanMod.openPlanTab('pl1');
  await nextTick();

  const rtab = S.state.tabs.find((t) => t.requestId === 'r1');
  const ptab = S.state.planTabs.find((t) => t.planId === 'pl1');
  assert.ok(rtab && ptab);

  // 本地制造未保存修改
  rtab.draft.name = '本地脏名字';
  ptab.draft.name = '本地脏方案名';
  await nextTick();

  // 远端（另一窗口）把请求和方案都改了并 bump rev
  const freshReq = makeReq('r1', '远端接口名', { preScriptId: 'sc1', scriptDrafts: { sc1: 'var a=1;' }, rev: 7 });
  const freshPlan = { ...makePlan('pl1', [['row0']]), name: '远端方案名', rev: 9, steps: ptab.draft.steps };
  api.seedFromState({
    ...S.state,
    projects: [{ ...S.state.projects[0], requests: [freshReq], plans: [freshPlan, S.state.projects[0].plans[1]] }],
  });
  await P.reloadFromDisk();
  await nextTick();
  await sleep(10);
  await nextTick();

  assert.equal(rtab.draft.name, '远端接口名');
  assert.equal(rtab.baseRev, 7);
  assert.equal(ptab.draft.name, '远端方案名');
  assert.equal(ptab.planRev, 9);
  assert.equal(PlanMod.planTabIsDirty ? PlanMod.planTabIsDirty(ptab) : (ptab.draftRev !== ptab.savedRev), false);

  rtab.draft.name = '重载后再改';
  ptab.draft.name = '重载后方案再改';
  assert.equal(await Tabs.saveTabNow(rtab.id), true, '请求重载后再保存不应 409');
  assert.equal(await PlanMod.savePlanTab(ptab.id), true, '方案重载后再保存不应 409');
});

// ------------------------------- 公共脚本提交同步开着的 tab -------------------------------

test('提交公共脚本：已开请求/方案 tab 的草稿与基准 rev 一起更新，保存不冲突', async () => {
  Core.openRequest('r1');
  PlanMod.openPlanTab('pl1');
  await nextTick();
  const rtab = S.state.tabs.find((t) => t.requestId === 'r1');
  const ptab = S.state.planTabs.find((t) => t.planId === 'pl1');

  const ok = await PublicScript.commitPublicScript('sc1', 'var a=2;');
  assert.equal(ok, true);
  assert.equal(rtab.draft.scriptDrafts.sc1, 'var a=2;');
  assert.equal(ptab.draft.steps[0].request.scriptDrafts.sc1, 'var a=2;');
  assert.equal(rtab.draftRev, rtab.savedRev, '脚本同步不算用户未保存编辑');
  assert.equal(ptab.draftRev, ptab.savedRev);

  rtab.draft.name = '顺带改接口名';
  ptab.draft.name = '顺带改方案名';
  assert.equal(await Tabs.saveTabNow(rtab.id), true);
  assert.equal(await PlanMod.savePlanTab(ptab.id), true);
});

// ------------------------------- curl / 路径 / JSON 工具 -------------------------------

test('parseCurl：支持 -u 认证、-XPOST 粘连、--url=、Cookie -b 与引号内多行 body', () => {
  const cmd = [
    'curl -XPOST --url=https://api.example.com/v1',
    '-u alice:secret -b "sid=abc" -H "Content-Type: application/json"',
    "--data-binary '{",
    '  "k": "v"',
    "}'",
  ].join('\n');
  const out = parseCurl(cmd);
  assert.equal(out.method, 'POST');
  assert.equal(out.url, 'https://api.example.com/v1');
  const hmap = Object.fromEntries(out.headers.map((h) => [h.key.toLowerCase(), h.value]));
  assert.equal(hmap.authorization, 'Basic ' + btoa('alice:secret'));
  assert.equal(hmap.cookie, 'sid=abc');
  assert.equal(out.body, '{\n  "k": "v"\n}');
});

test('parseCurl：引号外反斜杠续行与转义空格，显式 Authorization 不被 -u 覆盖', () => {
  const out = parseCurl('curl -u a:b -H "Authorization: Bearer tok" https://x.com/a\\ b \\\n -d "k=v"');
  assert.equal(out.method, 'POST');
  const auth = out.headers.filter((h) => h.key.toLowerCase() === 'authorization');
  assert.equal(auth.length, 1);
  assert.equal(auth[0].value, 'Bearer tok');
});

test('getByPath：保留键名 $id，且不读 Object 原型属性', () => {
  assert.equal(getByPath({ $id: 42 }, '$.$id'), 42);
  assert.equal(getByPath({ $id: 7 }, '$id'), 7);
  assert.equal(getByPath({}, 'constructor'), undefined);
  assert.equal(getByPath({ a: { toString: 'own' } }, 'a.toString'), 'own');
});

test('parseJsonText：同一文本命中缓存返回同一引用，非法 JSON 返回 undefined', () => {
  const s = '{"a":1,"b":[2]}';
  const first = parseJsonText(s);
  const second = parseJsonText(s);
  assert.equal(first, second);
  assert.equal(parseJsonText('{bad'), undefined);
  assert.equal(parseJsonText('{bad'), undefined);
});
