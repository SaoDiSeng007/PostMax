// ---------------------------------------------------------------------------
// 删除项目 / 切项目：接口历史与方案运行记录（后端独立文件）
//
// 历史和运行记录已经搬出 data.json，各存 data/history.json、data/plan-runs.json，
// 由后端按项目查询 / 清理。前端只留一份会话镜像：
//   · 打开项目时按 projectId 向后端拉回来；
//   · 删项目时叫后端把该项目的记录删掉，并清掉本地镜像（别的项目不受影响）；
//   · /api/state 只装 projects / environments / settings 那几项，不再带 history / planRuns。
//
// 需要 DOM 桩 + vue（见 tests/vue-loader.mjs 的说明）。跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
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
// 刻意不给 document.addEventListener：不起 30 秒的 meta 轮询，测试跑完能退
globalThis.document = { documentElement: { dataset: {} } };

const json = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});

const reqSnapshot = (name) => ({
  id: `req-${name}`,
  name,
  method: 'GET',
  url: `https://example.com/${name}`,
  headers: [],
  params: [],
  assertions: [],
  extracts: [],
  scriptDrafts: {},
});

const hist = (id, projectId) => ({
  id,
  projectId,
  at: 1700000000000,
  name: id,
  method: 'GET',
  url: `https://example.com/${id}`,
  detail: { body: 'x'.repeat(1000) },
  request: reqSnapshot(id),
});

const makeDisk = (overrides = {}) => ({
  version: 2,
  revision: 10,
  keyRevisions: {
    projects: 1,
    environments: 1,
    activeEnvId: 1,
    activeUserId: 1,
    settings: 1,
  },
  projects: [
    {
      id: 'prj-a',
      name: '项目 A',
      description: '',
      dirs: [],
      requests: [],
      plans: [{ id: 'plan-a1', name: '方案 A1', steps: [] }],
      publicScripts: [],
    },
    {
      id: 'prj-b',
      name: '项目 B',
      description: '',
      dirs: [],
      requests: [],
      plans: [{ id: 'plan-b1', name: '方案 B1', steps: [] }],
      publicScripts: [],
    },
  ],
  environments: [
    { id: 'env-a', projectId: 'prj-a', name: '环境 A', groups: [], users: [] },
    { id: 'env-b', projectId: 'prj-b', name: '环境 B', groups: [], users: [] },
  ],
  activeEnvId: 'env-a',
  activeUserId: '',
  settings: {},
  ...overrides,
});

const puts = [];
const deletes = [];
let history = [hist('h-a1', 'prj-a'), hist('h-a2', 'prj-a'), hist('h-b1', 'prj-b')];
let planRuns = { 'plan-a1': [{ at: 1, planId: 'plan-a1' }], 'plan-b1': [{ at: 2, planId: 'plan-b1' }] };
let disk = makeDisk();
let mtime = '1000';

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const method = (opts.method || 'GET').toUpperCase();
  if (u === '/api/state/meta') return json({ revision: disk.revision, mtime });
  if (u === '/api/state' && method === 'GET') return json(JSON.parse(JSON.stringify(disk)));
  if (u === '/api/state' && method === 'PUT') {
    const body = JSON.parse(opts.body);
    puts.push(body);
    disk = { ...disk, ...body, revision: disk.revision + 1 };
    mtime = String(Number(mtime) + 1);
    return json({ revision: disk.revision, keyRevisions: disk.keyRevisions, mtime });
  }
  if (u.startsWith('/api/history') && method === 'GET') {
    const pid = new URL(u, 'http://x').searchParams.get('projectId');
    const entries = pid ? history.filter((h) => h.projectId === pid) : history;
    return json({ entries });
  }
  if (u.startsWith('/api/history') && method === 'DELETE') {
    const pid = new URL(u, 'http://x').searchParams.get('projectId');
    deletes.push({ url: u });
    history = pid ? history.filter((h) => h.projectId !== pid) : [];
    return json({ ok: true, removed: 1 });
  }
  if (u.startsWith('/api/plan-runs') && method === 'GET') {
    const pid = new URL(u, 'http://x').searchParams.get('projectId');
    const plans = new Set(
      (pid ? [disk.projects.find((p) => p.id === pid)] : disk.projects).flatMap((p) =>
        (p?.plans || []).map((pl) => pl.id)
      )
    );
    const runs = {};
    Object.entries(planRuns).forEach(([planId, list]) => {
      if (!pid || plans.has(planId)) runs[planId] = list;
    });
    return json({ runs, active: [] });
  }
  if (u.startsWith('/api/plan-runs') && method === 'DELETE') {
    const pid = new URL(u, 'http://x').searchParams.get('projectId');
    deletes.push({ url: u });
    if (pid) {
      const plans = new Set(
        (disk.projects.find((p) => p.id === pid)?.plans || []).map((pl) => pl.id)
      );
      Object.keys(planRuns).forEach((planId) => {
        if (plans.has(planId)) delete planRuns[planId];
      });
    }
    return json({ ok: true, removed: 1 });
  }
  return json({}, 404);
};

const S = await import('../frontend/js/store.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('删除项目：后端清掉它的历史 / 运行记录，本地镜像一起清掉，别的项目不动', async () => {
  await S.loadState();
  S.openProject('prj-a');
  await sleep(20);
  puts.length = 0;
  deletes.length = 0;

  assert.deepEqual(
    S.state.history.map((h) => h.id),
    ['h-a1', 'h-a2'],
    '打开项目时从后端拉回属于它的历史'
  );
  assert.ok(S.state.planRuns['plan-a1'], '运行记录也按项目拉回来了');

  S.state.activeHistoryId = 'h-a1';
  S.removeProject('prj-a');
  S.confirmYes();

  assert.deepEqual(S.state.projects.map((p) => p.id), ['prj-b'], '项目本身删掉');
  assert.deepEqual(S.state.environments.map((e) => e.id), ['env-b'], '项目名下的环境删掉');
  assert.deepEqual(S.state.history, [], '本地历史镜像里属于被删项目的记录一起清掉');
  assert.equal(S.state.planRuns['plan-a1'], undefined, '本地运行记录镜像删掉');
  assert.equal(S.state.activeHistoryId, '', '选中的历史被删掉后不留悬空 id');

  await sleep(20);
  const urls = deletes.map((d) => d.url);
  assert.ok(
    urls.some((u) => u.startsWith('/api/history?projectId=prj-a')),
    '后端历史按项目删除'
  );
  assert.ok(
    urls.some((u) => u.startsWith('/api/plan-runs?projectId=prj-a')),
    '后端运行记录按项目删除'
  );
  // 别的项目的后端记录还在
  assert.equal(history.some((h) => h.projectId === 'prj-b'), true);
  assert.ok(planRuns['plan-b1']);

  // 等防抖保存落盘：/api/state 里不该再带 history / planRuns
  await sleep(800);
  assert.equal(puts.length > 0, true, '删除后应自动保存到后端');
  assert.deepEqual(disk.projects.map((p) => p.id), ['prj-b']);
  const last = puts[puts.length - 1];
  assert.equal('history' in last, false, '/api/state 不再携带 history');
  assert.equal('planRuns' in last, false, '/api/state 不再携带 planRuns');
});

test('切换项目 / 重载磁盘：历史与运行记录来自后端接口，不随 /api/state 读盘', async () => {
  disk = makeDisk({ revision: 20 });
  puts.length = 0;
  await S.reloadFromDisk();

  S.openProject('prj-b');
  await sleep(20);
  assert.deepEqual(
    S.state.history.map((h) => h.id),
    ['h-b1'],
    '只拉当前项目的历史'
  );
  assert.deepEqual(Object.keys(S.state.planRuns), ['plan-b1'], '只拉当前项目的运行记录');

  // 手动塞进镜像的脏数据不会写回 /api/state
  S.state.history = [hist('h-x', 'prj-b')];
  S.state.planRuns = { 'plan-b1': [{ at: 9 }] };
  await S.saveState({ force: true });
  const last = puts[puts.length - 1];
  assert.equal('history' in last, false);
  assert.equal('planRuns' in last, false);
});
