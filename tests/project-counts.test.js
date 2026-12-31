// 项目卡片计数：启动/刷新只拉摘要时也不能显示 0，点进项目后保持一致
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = {
  documentElement: { dataset: {} },
  addEventListener() {},
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
};

const { createFakeApi } = await import('./helpers/fake-api.js');
const api = createFakeApi();
globalThis.fetch = api.fetch;
after(() => { globalThis.fetch = undefined; });

const { state } = await import('../frontend/js/store/base.js');
const { loadState } = await import('../frontend/js/store/persist.js');
const { openProject, backToProjects } = await import('../frontend/js/store/nav.js');
const ProjectPage = (await import('../frontend/js/components/ProjectPage.js')).default;

function cardCounts() {
  const apiObj = ProjectPage.setup({ projects: state.projects }, { emit() {} });
  return state.projects.map((p) => ({
    id: p.id,
    dirs: apiObj.countDirs(p),
    requests: apiObj.countRequests(p),
    plans: apiObj.countPlans(p),
  }));
}

test('启动摘要、点进项目、刷新重拉三种情况下卡片计数都与真实数量一致', async () => {
  api.reset();
  api.seedFromState({
    projects: [
      {
        id: 'p1', name: '项目A',
        dirs: [{ id: 'd1' }, { id: 'd2' }],
        requests: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
        plans: [{ id: 'pl1' }], planGroups: [], publicScripts: [],
      },
      {
        id: 'p2', name: '项目B',
        dirs: [{ id: 'd3' }],
        requests: [{ id: 'r4' }, { id: 'r5' }],
        plans: [], planGroups: [], publicScripts: [],
      },
    ],
    environments: [],
  });

  state.activeProjectId = '';
  state.view = 'projects';
  await loadState();
  assert.deepEqual(cardCounts(), [
    { id: 'p1', dirs: 2, requests: 3, plans: 1 },
    { id: 'p2', dirs: 1, requests: 2, plans: 0 },
  ]);

  await openProject('p1');
  backToProjects();
  assert.deepEqual(cardCounts(), [
    { id: 'p1', dirs: 2, requests: 3, plans: 1 },
    { id: 'p2', dirs: 1, requests: 2, plans: 0 },
  ]);

  // 模拟 F5：activeProjectId 不持久化，回到 '' 后重新 loadState
  state.activeProjectId = '';
  state.view = 'projects';
  await loadState();
  assert.deepEqual(cardCounts(), [
    { id: 'p1', dirs: 2, requests: 3, plans: 1 },
    { id: 'p2', dirs: 1, requests: 2, plans: 0 },
  ]);

  // 没有 counts 字段的完整项目对象仍按数组长度兜底
  const fn = ProjectPage.setup({ projects: [] }, { emit() {} });
  assert.equal(fn.countRequests({ requests: [{}, {}] }), 2);
  assert.equal(fn.countDirs({ dirs: [{}] }), 1);
  assert.equal(fn.countPlans({ plans: [{}, {}, {}] }), 3);

  process.exitCode = 0;
});
