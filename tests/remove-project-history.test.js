// ---------------------------------------------------------------------------
// 删除项目 / 切项目：接口历史与方案运行记录
//
// 历史和运行记录由后端按项目存储、按项目查询；前端只留一份会话镜像：
//   · 打开项目时按 projectId 向后端拉回来；
//   · 删项目时只需一个 DELETE /api/projects/<id>，后端事务里级联清掉该项目的
//     请求 / 目录 / 方案 / 环境 / 历史 / 运行记录 / 抓包记录；本地镜像跟着清；
//   · 历史 / 运行记录不参与前端持久化（没有保存接口，也不会被写回）。
//
// 需要 DOM 桩 + vue（见 tests/vue-loader.mjs 的说明）。跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach } from 'node:test';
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

const { createFakeApi } = await import('./helpers/fake-api.js');
const api = createFakeApi();
globalThis.fetch = api.fetch;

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

const seed = () => {
  api.reset();
  api.db.projects.push(
    {
      id: 'prj-a',
      name: '项目 A',
      description: '',
      sort: 0,
      rev: 1,
      dirs: [],
      requests: [],
      plans: [{ id: 'plan-a1', name: '方案 A1', steps: [], rev: 1 }],
      planGroups: [],
      publicScripts: [],
    },
    {
      id: 'prj-b',
      name: '项目 B',
      description: '',
      sort: 1,
      rev: 1,
      dirs: [],
      requests: [],
      plans: [{ id: 'plan-b1', name: '方案 B1', steps: [], rev: 1 }],
      planGroups: [],
      publicScripts: [],
    }
  );
  api.db.environments.push(
    { id: 'env-a', projectId: 'prj-a', name: '环境 A', groups: [], users: [], rev: 1 },
    { id: 'env-b', projectId: 'prj-b', name: '环境 B', groups: [], users: [], rev: 1 }
  );
  api.db.prefs = { activeEnvId: 'env-a', activeUserId: '', settings: {} };
  api.db.seq = 10;
  api.history = [hist('h-a1', 'prj-a'), hist('h-a2', 'prj-a'), hist('h-b1', 'prj-b')];
  api.planRuns = {
    'plan-a1': [{ at: 1, planId: 'plan-a1' }],
    'plan-b1': [{ at: 2, planId: 'plan-b1' }],
  };
  S.state.activeProjectId = '';
  S.state.view = 'projects';
  S.state.history = [];
  S.state.planRuns = {};
  S.state.planRunCache = {};
  S.state.tabs = [];
  S.state.planTabs = [];
  S.state.activeHistoryId = '';
};

const S = await import('../frontend/js/store.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

beforeEach(seed);

test('删除项目：一个 DELETE 级联清掉，本地镜像一起清掉，别的项目不动', async () => {
  await S.loadState();
  await S.openProject('prj-a');
  await sleep(20);
  api.calls.length = 0;

  assert.deepEqual(
    S.state.history.map((h) => h.id),
    ['h-a1', 'h-a2'],
    '打开项目时从后端拉回属于它的历史'
  );
  assert.ok(S.state.planRuns['plan-a1'], '运行记录也按项目拉回来了');

  S.state.activeHistoryId = 'h-a1';
  S.removeProject('prj-a');
  await S.confirmYes();

  assert.deepEqual(S.state.projects.map((p) => p.id), ['prj-b'], '项目本身删掉');
  assert.deepEqual(S.state.environments.map((e) => e.id), ['env-b'], '项目名下的环境删掉');
  assert.deepEqual(S.state.history, [], '本地历史镜像里属于被删项目的记录一起清掉');
  assert.equal(S.state.planRuns['plan-a1'], undefined, '本地运行记录镜像删掉');
  assert.equal(S.state.activeHistoryId, '', '选中的历史被删掉后不留悬空 id');

  // 后端只收到一个级联删除，不再分别去删历史 / 运行记录
  const deletes = api.calls.filter((c) => c.method === 'DELETE');
  assert.deepEqual(
    deletes.map((c) => c.path),
    ['/api/projects/prj-a'],
    '删除项目只调一个实体接口，其余由后端事务级联'
  );
  assert.equal(api.db.projects.some((p) => p.id === 'prj-a'), false, '后端项目行删掉');
  assert.equal(api.db.environments.some((e) => e.id === 'env-a'), false, '后端环境行一起删掉');
  // 别的项目的后端记录还在
  assert.equal(api.history.some((h) => h.projectId === 'prj-b'), true);
  assert.ok(api.planRuns['plan-b1']);
});

test('切换项目 / 重载磁盘：历史与运行记录来自后端接口，不参与前端持久化', async () => {
  await S.reloadFromDisk();

  await S.openProject('prj-b');
  await sleep(20);
  assert.deepEqual(
    S.state.history.map((h) => h.id),
    ['h-b1'],
    '只拉当前项目的历史'
  );
  assert.deepEqual(Object.keys(S.state.planRuns), ['plan-b1'], '只拉当前项目的运行记录');

  // 切项目会顺手把偏好（当前环境）落盘，那是另一回事；从这里开始只盯历史 / 运行记录
  await sleep(400);
  api.calls.length = 0;
  // 手动塞进镜像的脏数据不会被写回后端（没有这类保存接口）
  S.state.history = [hist('h-x', 'prj-b')];
  S.state.planRuns = { 'plan-b1': [{ at: 9 }] };
  await S.flushSave();
  await sleep(400);
  const writes = api.calls.filter((c) => c.method !== 'GET');
  assert.equal(writes.length, 0, '历史 / 运行记录不在前端持久化路径里');
});
