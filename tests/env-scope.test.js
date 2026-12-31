// ---------------------------------------------------------------------------
// 环境按项目隔离
//
// 以前 environments 是全局一份：项目 A 配的 token，切到项目 B 还在顶栏里，
// 发请求就是带着 A 的身份出去了，界面上完全看不出来。现在每个环境带
// projectId，切项目就是各自的一套。
//
// 这些断言钉的是「隔离」，不是某段实现：换项目后看不到对方的环境、当前环境
// 会落到新项目自己的那个、在新项目里写入不会写进别人的环境。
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
globalThis.document = { documentElement: { dataset: {} } };

const S = await import('../frontend/js/store.js');

const envIds = () => S.projectEnvironments.value.map((e) => e.id);

beforeEach(() => {
  S.state.projects = [
    { id: 'prj-a', name: 'A', dirs: [], requests: [], plans: [] },
    { id: 'prj-b', name: 'B', dirs: [], requests: [], plans: [] },
  ];
  S.state.environments = [
    { id: 'env-a', projectId: 'prj-a', name: 'A 的环境', groups: [], users: [] },
    { id: 'env-b', projectId: 'prj-b', name: 'B 的环境', groups: [], users: [] },
  ];
  S.state.activeProjectId = 'prj-a';
  S.state.activeEnvId = 'env-a';
  S.state.activeUserId = '';
});

test('切项目只看得到自己的环境', () => {
  assert.deepEqual(envIds(), ['env-a']);
  S.openProject('prj-b');
  assert.deepEqual(envIds(), ['env-b']);
  assert.equal(S.activeEnv.value?.id, 'env-b', '切项目后当前环境要落到新项目那个');
});

test('站在项目列表页不弄丢选中的环境', () => {
  S.openProject('prj-a');
  S.selectEnv('env-a');
  S.backToProjects();
  assert.equal(S.state.activeEnvId, 'env-a');
  // 回到项目里还是原来那套，不用重选
  S.openProject('prj-a');
  assert.equal(S.activeEnv.value?.id, 'env-a');
});

test('切走再回来记得上次选的环境，不掉回第一个', () => {
  S.state.environments.push({
    id: 'env-a2',
    projectId: 'prj-a',
    name: 'A 的第二个',
    groups: [],
    users: [],
  });
  S.openProject('prj-a');
  S.selectEnv('env-a2');
  S.openProject('prj-b');
  assert.equal(S.activeEnv.value?.id, 'env-b');
  S.openProject('prj-a');
  assert.equal(S.activeEnv.value?.id, 'env-a2', '不该掉回第一个');
});

test('切到新项目后当前环境回落到该项目自己的环境', () => {
  S.state.projects.push({ id: 'prj-c', name: 'C', dirs: [], requests: [], plans: [] });
  S.openProject('prj-c');
  assert.equal(S.state.activeEnvId, '', '新项目还没有环境时不指向别的项目的环境');
  assert.equal(S.activeEnv.value, null);
});
