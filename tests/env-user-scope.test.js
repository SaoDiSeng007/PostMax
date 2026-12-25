// ---------------------------------------------------------------------------
// 「环境 → 用户 → 用户自己的数据」两级作用域的读取侧
//
// 写回规则已搬到后端（backend/var_store.py，见 tests/test_var_store.py），
// 这里保留前端读取 / 选择 / 页面展示的验证：vars 覆盖顺序、切用户 / 切环境、
// 废弃的环境级运行时分组不参与解析、环境页分栏与覆盖标记、导入与读盘。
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
const EnvPage = (await import('../frontend/js/components/EnvPage.js')).default;
const { createFakeApi } = await import('./helpers/fake-api.js');

const api = createFakeApi();
globalThis.fetch = api.fetch;

const clone = (o) => JSON.parse(JSON.stringify(o));

/** 给用户补一份运行时分组（等价于后端写回后的存档形状） */
function setRuntime(user, gid, rows) {
  if (!user.runtime) user.runtime = { groups: [] };
  user.runtime.groups.push({
    id: gid,
    name: gid === 'g-extract' ? '提取的变量' : '脚本变量',
    vars: rows.map(([key, value]) => ({ enabled: true, key, value, at: 1 })),
  });
}

let seq = 0;
function setup({ envs = 1, users = [], groups = [] } = {}) {
  seq += 1;
  const pid = `prj-${seq}`;
  S.state.projects = [{ id: pid, name: '演示项目', dirs: [], requests: [], plans: [] }];
  const list = [];
  for (let i = 0; i < envs; i += 1) {
    list.push({
      id: `env-${seq}-${i}`,
      projectId: pid,
      name: `环境 ${i + 1}`,
      groups: i === 0 ? clone(groups) : [],
      users: i === 0 ? clone(users) : [],
    });
  }
  S.state.environments = list;
  S.state.activeProjectId = pid;
  S.state.activeEnvId = list[0].id;
  S.state.activeUserId = list[0].users[0]?.id || '';
  return list;
}

const TWO_USERS = [
  { id: 'u-a', name: '老王', vars: [] },
  { id: 'u-b', name: '小李', vars: [] },
];

const runtimeKeys = (user, groupId) =>
  (S.userRuntimeGroups(user).find((g) => g.id === groupId)?.vars || []).map((v) => v.key);
const envKeys = (env, groupId) =>
  ((env.groups || []).find((g) => g.id === groupId)?.vars || []).map((v) => v.key);

beforeEach(() => {
  S.state.history = [];
  S.state.planRuns = {};
  S.state.tabs = [];
  S.state.activeTabId = '';
  setup();
});

// ------------------------------- 同环境，不同用户 -------------------------------

test('脚本写出来的变量只属于当前用户，换个人就看不见', () => {
  const [env] = setup({ users: TWO_USERS });
  setRuntime(env.users[0], 'g-script', [['sig', 'A-签名']]);
  setRuntime(env.users[0], 'g-extract', [['token', 'A-token']]);

  S.selectUser('u-a');
  assert.deepEqual(runtimeKeys(env.users[0], 'g-script'), ['sig']);
  assert.equal(S.vars.value.sig, 'A-签名');
  assert.equal(S.vars.value.token, 'A-token');

  S.selectUser('u-b');
  assert.equal(S.vars.value.sig, undefined, 'B 不该看见 A 跑出来的值');
  assert.equal(S.vars.value.token, undefined);
  assert.deepEqual(S.userRuntimeGroups(env.users[1]), [], 'B 的分区还是空的');
});

test('两个人各自的运行时数据互不影响，切回去还在', () => {
  const [env] = setup({ users: TWO_USERS });
  setRuntime(env.users[0], 'g-script', [['token', 'A']]);
  setRuntime(env.users[1], 'g-script', [['token', 'B']]);

  S.selectUser('u-a');
  assert.equal(S.vars.value.token, 'A');
  S.selectUser('u-b');
  assert.equal(S.vars.value.token, 'B');
  S.selectUser('u-a');
  assert.equal(S.vars.value.token, 'A', '切回来要回到 A 自己的那份');
});

// ------------------------------- 不同环境，同一个「人」 -------------------------------

test('同名用户在不同环境里各有一份数据', () => {
  const list = setup({ envs: 2, users: [{ id: 'u-a', name: '老王', vars: [] }] });
  list[1].users = [{ id: 'u-b', name: '老王', vars: [] }];
  setRuntime(list[0].users[0], 'g-script', [['sig', '在环境 1']]);
  setRuntime(list[1].users[0], 'g-script', [['sig', '在环境 2']]);

  S.state.activeUserId = 'u-a';
  assert.equal(S.vars.value.sig, '在环境 1');

  S.selectEnv(list[1].id);
  assert.equal(S.state.activeUserId, 'u-b', '切环境要落在该环境自己的账号上');
  assert.equal(S.vars.value.sig, '在环境 2');

  S.selectEnv(list[0].id);
  assert.equal(S.state.activeUserId, 'u-a');
  assert.equal(S.vars.value.sig, '在环境 1');
});

test('切走环境再切回来，还记得上次选的账号', () => {
  const list = setup({ envs: 2, users: TWO_USERS });

  S.selectEnv(list[0].id);
  S.selectUser('u-b');
  S.selectEnv(list[1].id);
  S.selectEnv(list[0].id);
  assert.equal(S.state.activeUserId, 'u-b', '不然看着就像自己那份数据被清了');
});

test('selectUser 不认别的环境的账号 id', () => {
  const list = setup({ envs: 2, users: [{ id: 'u-a', name: '老王', vars: [] }] });
  list[1].users = [{ id: 'u-b', name: '小李', vars: [] }];

  S.selectUser('u-b');
  assert.equal(S.state.activeUserId, 'u-a', '「先选环境，再选用户」不能被绕过');
  S.selectUser('不存在的 id');
  assert.equal(S.state.activeUserId, 'u-a');
});

test('selectEnv 只认当前项目的环境', () => {
  const [env] = setup();
  S.selectEnv('别的项目的环境');
  assert.equal(S.state.activeEnvId, env.id);
});

test('重新进项目也会把悬空的账号 id 修正掉', () => {
  const [env] = setup({ users: TWO_USERS });
  S.state.activeUserId = 'foreign';
  S.openProject(env.projectId);
  assert.equal(S.state.activeUserId, 'u-a');
});

// ------------------------------- 覆盖优先级 / 废弃的环境级运行时层 -------------------------------

test('vars 覆盖顺序：环境配置 < 用户认证 < 用户运行时数据', () => {
  setup({
    users: [{ id: 'u-a', name: '老王', vars: [{ enabled: true, key: 'token', value: '账号里的' }] }],
    groups: [{
      id: 'g-base', name: '基础配置',
      vars: [
        { enabled: true, key: 'baseUrl', value: 'https://env' },
        { enabled: true, key: 'token', value: '环境里的' },
      ],
    }],
  });
  S.state.activeUserId = 'u-a';

  assert.equal(S.vars.value.baseUrl, 'https://env');
  assert.equal(S.vars.value.token, '账号里的', '账号认证盖过环境配置');

  // 运行时数据排最后、优先级最高
  setRuntime(S.activeUser.value, 'g-script', [['token', '运行时优先']]);
  assert.equal(S.vars.value.token, '运行时优先');
});

test('环境级残留的废弃分组不参与变量解析，谁都读不到它', () => {
  const [env] = setup({
    users: TWO_USERS,
    groups: [{ id: 'g-script', name: '脚本变量', vars: [{ enabled: true, key: 'token', value: '旧值' }] }],
  });

  S.selectUser('u-a');
  assert.equal(S.vars.value.token, undefined, 'A 看不到废弃的共享值');
  S.selectUser('u-b');
  assert.equal(S.vars.value.token, undefined, 'B 也看不到');
  assert.equal(env.groups[0].vars[0].value, '旧值', '残留数据不被改写（读盘时另有剔除）');
});

// ------------------------------- 环境页的分栏 -------------------------------

test('环境页只显示「用户自己的」一栏，不再有环境共享老数据', () => {
  const [env] = setup({
    users: TWO_USERS,
    groups: [{ id: 'g-script', name: '脚本变量', vars: [{ enabled: true, key: 'old', value: '共享' }] }],
  });
  setRuntime(env.users[0], 'g-script', [['mine', '只属于 A']]);
  S.selectUser('u-a');

  const page = EnvPage.setup(
    { environments: S.projectEnvironments.value, activeEnvId: env.id, activeUserId: 'u-a' },
    { emit: () => {} }
  );

  assert.equal(page.runtimeSections.value.length, 1, '只剩自己的一栏');
  const mine = page.runtimeSections.value[0];
  assert.match(mine.title, /老王/);
  assert.equal(mine.blocks.find((b) => b.id === 'script').rows[0].key, 'mine');
  assert.equal(page.myScriptVars.value.length, 1);
  assert.equal(page.sharedScriptVars, undefined, 'shared 那套已移除');
});

test('环境页：「被用户数据覆盖」会把环境里那一行标出来', () => {
  const [env] = setup({
    users: TWO_USERS,
    groups: [{ id: 'g-base', name: '基础配置', vars: [{ enabled: true, key: 'token', value: '环境里的' }, { enabled: true, key: 'fresh', value: '环境里的' }] }],
  });
  setRuntime(env.users[0], 'g-script', [['fresh', 'A 跑出来的']]);
  S.selectUser('u-a');

  const page = EnvPage.setup(
    { environments: S.projectEnvironments.value, activeEnvId: env.id, activeUserId: 'u-a' },
    { emit: () => {} }
  );
  assert.equal(page.overriddenMarks.value.fresh?.label, '被用户数据覆盖');
  assert.equal(page.overriddenMarks.value.token, undefined, '就地改共享配置不算覆盖');
  assert.match(page.overriddenMarks.value.fresh.title, /环境里这一行不生效/);
});

// ------------------------------- 导入覆盖 -------------------------------

test('重新导入同名环境的文档：用户自己的运行时数据不会被清掉', () => {
  const [env] = setup({ users: TWO_USERS });
  setRuntime(env.users[0], 'g-script', [['sig', 'A 跑出来的']]);
  S.selectUser('u-a');

  S.importPreview.bundles = [{ name: '导入', dirs: [], requests: [] }];
  S.importPreview.native = true;
  S.importPreview.environments = [{
    name: env.name,
    groups: [{ name: '基础配置', vars: [{ key: 'baseUrl', value: 'https://new' }] }],
    users: [{ name: '老王', vars: [] }, { name: '小李', vars: [] }],
  }];
  S.importPreview.activeEnvName = env.name;
  S.importPreview.activeUserName = '老王';
  S.confirmImport();

  const after = S.state.environments.find((e) => e.name === env.name);
  assert.equal(after.groups[0].vars[0].value, 'https://new', '配置确实按文档更新了');
  const wang = after.users.find((u) => u.name === '老王');
  const li = after.users.find((u) => u.name === '小李');
  assert.deepEqual(
    (S.userRuntimeGroups(wang).find((g) => g.id === 'g-script')?.vars || []).map((v) => v.value),
    ['A 跑出来的'],
    '导出文档里没有这份数据，但同名用户还在就该带着走'
  );
  assert.equal(li.runtime, undefined, '本来就没有的不凭空造');
  assert.equal(S.state.activeUserId, wang.id, '文档里记的选中账号按名字还原');
  assert.equal(S.vars.value.sig, 'A 跑出来的');
});

test('导入老文档时丢掉废弃的环境级「脚本变量 / 提取的变量」', () => {
  setup();
  S.importPreview.bundles = [{ name: '导入', dirs: [], requests: [] }];
  S.importPreview.native = true;
  S.importPreview.environments = [{
    name: '老环境',
    groups: [
      { name: '基础配置', vars: [{ key: 'baseUrl', value: 'https://x' }] },
      { name: '脚本变量', vars: [{ key: 'sig', value: '旧' }] },
      { name: '提取的变量', vars: [{ key: 'token', value: '旧' }] },
    ],
    users: [],
  }];
  S.confirmImport();

  const env = S.state.environments.find((e) => e.name === '老环境');
  assert.deepEqual(env.groups.map((g) => g.name), ['基础配置'], '只留下手配分组');
  assert.equal(S.vars.value.sig, undefined);
  assert.equal(S.vars.value.token, undefined);
});

// ------------------------------- 读盘 -------------------------------

test('读盘：老存档无损、已有分区被修齐、跨环境的 activeUserId 被校正', async () => {
  const env = {
    id: 'env-x', projectId: 'prj-x', name: 'X 的环境',
    groups: [{ id: 'g-script', name: '脚本变量', vars: [{ enabled: true, key: 'old', value: '共享' }] }],
    users: [
      { id: 'u-x', name: '老王', vars: [], runtime: { groups: '坏掉的旧字段' } },
      { id: 'u-y', name: '小李', vars: [] },
    ],
    rev: 1,
  };
  api.reset();
  api.db.projects.push({ id: 'prj-x', name: 'X', description: '', sort: 0, rev: 1, dirs: [], requests: [], plans: [], planGroups: [], publicScripts: [] });
  api.db.environments.push(JSON.parse(JSON.stringify(env)));
  api.db.prefs = { activeEnvId: 'env-x', activeUserId: '不属于这个环境的 id', settings: {} };
  api.db.seq = 1;
  S.state.activeProjectId = 'prj-x';
  await S.loadState();

  const loaded = S.state.environments.find((e) => e.id === 'env-x');
  assert.deepEqual(loaded.groups, [], '废弃的环境级 g-script 在读盘时就被剔除');
  assert.deepEqual(loaded.users[0].runtime.groups, [], '坏掉的分区被修成空数组');
  assert.equal(loaded.users[1].runtime, undefined, '老用户不凭空多出字段');
  assert.equal(S.state.activeUserId, 'u-x', '悬空 / 跨环境的 id 被对齐到真正生效的账号');
  assert.equal(S.vars.value.old, undefined, '废弃层的老值读不到');
});
