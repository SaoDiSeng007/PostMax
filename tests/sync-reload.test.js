// ---------------------------------------------------------------------------
// 多窗口 / 重载：载入后端数据之后不该再写回去
//
// 两个窗口开着，A 改了环境变量，B 收到「后端比这一页新」。B 点「载入磁盘上的」——
// 如果这次载入自己又把同一份环境 / 偏好 PUT 回去，revision 就会往前推一格，
// A 那边立刻又亮起同一条提示，A 点完再推一格…… 两个窗口互相要求对方重新载入，
// 永远停不下来。
//
// 现在环境 / 偏好由 watcher 防抖写回，所以这里钉住两件事 —— 从后端载入（整包 /
// 环境 / 偏好）之后不产生任何写请求、也没有「未保存」；以及对照组（真的改了
// state）确实会写，否则前面那个 0 只能说明 watcher 整条链路根本没通。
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
// 刻意不给 document.addEventListener：startPersistence 据此判断「是不是真浏览器」，
// 没有它就不起那圈 30 秒的 meta 轮询 —— 测试跑完进程才退得掉
globalThis.document = { documentElement: { dataset: {} } };

const { createFakeApi } = await import('./helpers/fake-api.js');
const api = createFakeApi();
globalThis.fetch = api.fetch;

const S = await import('../frontend/js/store.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 所有写请求（非 GET）：载入后端数据之后这里应该是空的 */
const writes = () => api.calls.filter((c) => c.method !== 'GET');

const seed = () => {
  api.reset();
  api.db.projects.push({
    id: 'prj-x',
    name: 'X',
    description: '',
    sort: 0,
    rev: 1,
    dirs: [],
    requests: [],
    plans: [],
    planGroups: [],
    publicScripts: [],
  });
  api.db.environments.push({
    id: 'env-x',
    projectId: 'prj-x',
    name: '环境 X',
    groups: [{ id: 'g-base', name: '基础配置', vars: [{ enabled: true, key: 'baseUrl', value: 'https://x' }] }],
    users: [],
    rev: 1,
  });
  api.db.prefs = { activeEnvId: 'env-x', activeUserId: '', settings: {} };
  api.db.seq = 5;
  S.state.activeProjectId = 'prj-x';
  S.state.tabs = [];
  S.state.planTabs = [];
};

beforeEach(seed);

test('载入磁盘之后不再把同一份数据写回去', async () => {
  await S.loadState();
  await sleep(20);
  // loadState 自己也会读项目 / 环境，这些读不算写
  api.calls.length = 0;

  // 另一个窗口刚改过：后端已经是第 5 版，这一页还挂着「过期」
  S.syncState.stale = true;
  S.syncState.remoteRevision = 5;

  await S.reloadFromDisk();
  await sleep(800);

  assert.equal(writes().length, 0, '载入后端数据不该产生任何写入 —— 那一笔会让对面窗口又亮起「过期」');
  assert.equal(S.syncState.pending, false, '载入完不该显示「未保存」');
  assert.equal(S.syncState.stale, false, '刚载入的就是后端那份，不该还标着过期');
  assert.equal(S.syncState.revision, api.db.seq, '载入后手里的版本号要和后端一致');
});

test('对照：真的改了数据仍然会写盘', async () => {
  await S.loadState();
  await sleep(20);
  api.calls.length = 0;
  const before = writes().length;

  const env = S.state.environments.find((e) => e.id === 'env-x');
  env.name = '环境 X（改过）';
  await sleep(800);

  const after = writes();
  assert.equal(after.length - before, 1, '用户真改了东西必须写 —— 否则上面那个 0 说明不了任何问题');
  assert.match(after[0].url, /^\/api\/environments\/env-x/);
  assert.equal(S.syncState.pending, false, '写完了不该还挂着未保存');
});
