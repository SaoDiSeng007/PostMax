// ---------------------------------------------------------------------------
// 「环境 → 用户 → 用户自己的数据」两级作用域
//
// 以前脚本 env.set() / 声明式提取写出来的变量落在**环境级**的 g-script /
// g-extract 分组里，同一个环境的所有账号共用一份：A 跑出来的 token，切到 B
// 还在，界面上一点都看不出来。现在运行时数据只挂在 env.users[].runtime.groups，
// 天然按 (环境, 用户) 分开；环境级那两个自动分组已彻底废弃——不读、不写、
// 不展示，读盘时剔除，导入时丢弃。只有手配的环境变量（baseUrl 之类）仍是共享的。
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
globalThis.document = { documentElement: { dataset: {} } };

const S = await import('../frontend/js/store.js');
const EnvPage = (await import('../frontend/js/components/EnvPage.js')).default;

const clone = (o) => JSON.parse(JSON.stringify(o));

/**
 * 每个测试用全新的 id，免得模块级的「每个环境上次选的用户」记忆串到下一题。
 * 返回的数组就是 state.environments，改它等于改 store 里的数据。
 */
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

/** 某个用户的运行时分组里，某个保留组的变量名列表 */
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

test('脚本写出来的变量只落在当前用户，换个人就看不见', () => {
  const [env] = setup({ users: TWO_USERS });

  S.selectUser('u-a');
  S.setEnvVar('sig', 'A-签名');
  S.setEnvVar('token', 'A-token', 'extract');

  assert.deepEqual(runtimeKeys(env.users[0], 'g-script'), ['sig']);
  assert.deepEqual(runtimeKeys(env.users[0], 'g-extract'), ['token']);
  assert.deepEqual(envKeys(env, 'g-script'), [], '环境级不该再被写入');
  assert.equal(S.vars.value.sig, 'A-签名');
  assert.equal(S.vars.value.token, 'A-token');

  S.selectUser('u-b');
  assert.equal(S.vars.value.sig, undefined, 'B 不该看见 A 跑出来的值');
  assert.equal(S.vars.value.token, undefined);
  assert.deepEqual(S.userRuntimeGroups(env.users[1]), [], 'B 的分区还是空的');
});

test('两个人写同一个 key，各存各的；切回去还在', () => {
  const [env] = setup({ users: TWO_USERS });

  S.selectUser('u-a');
  S.setEnvVar('token', 'A');
  S.selectUser('u-b');
  S.setEnvVar('token', 'B');
  assert.equal(S.vars.value.token, 'B');

  S.selectUser('u-a');
  assert.equal(S.vars.value.token, 'A', '切回来要回到 A 自己的那份');
  const a = S.userRuntimeGroups(env.users[0]).find((g) => g.id === 'g-script');
  const b = S.userRuntimeGroups(env.users[1]).find((g) => g.id === 'g-script');
  assert.equal(a.vars[0].value, 'A');
  assert.equal(b.vars[0].value, 'B');
});

test('同一个 key 换个来源写，只在自己的分区里搬家，不碰别人', () => {
  const [env] = setup({ users: TWO_USERS });

  S.selectUser('u-a');
  S.setEnvVar('token', '旧', 'script');
  S.selectUser('u-b');
  S.setEnvVar('token', 'B', 'extract');
  S.selectUser('u-a');
  S.setEnvVar('token', '新', 'extract');

  assert.deepEqual(runtimeKeys(env.users[0], 'g-script'), []);
  assert.deepEqual(runtimeKeys(env.users[0], 'g-extract'), ['token']);
  assert.deepEqual(runtimeKeys(env.users[1], 'g-extract'), ['token'], 'B 那份没被搬走');
  assert.equal(S.vars.value.token, '新');
});

test('env.unset 只删当前用户那份，别人的还在、废弃的环境级分组不碰', () => {
  const [env] = setup({
    users: TWO_USERS,
    groups: [{ id: 'g-script', name: '脚本变量', vars: [{ enabled: true, key: 'old', value: '共享' }] }],
  });

  S.selectUser('u-a');
  S.setEnvVar('old', 'A');
  S.selectUser('u-b');
  S.setEnvVar('old', 'B');
  S.unsetEnvVar('old');

  // 已废弃的环境级分组不参与变量解析，B 删掉自己的之后就没有 old 了
  assert.equal(S.vars.value.old, undefined);
  assert.deepEqual(runtimeKeys(env.users[1], 'g-script'), []);
  assert.deepEqual(runtimeKeys(env.users[0], 'g-script'), ['old'], 'A 那份还在');
  assert.deepEqual(envKeys(env, 'g-script'), ['old'], '废弃层不碰，但不读');
});

// ------------------------------- 不同环境，同一个「人」 -------------------------------

test('同名用户在不同环境里各有一份数据', () => {
  const list = setup({ envs: 2, users: [{ id: 'u-a', name: '老王', vars: [] }] });
  list[1].users = [{ id: 'u-b', name: '老王', vars: [] }];

  S.state.activeUserId = 'u-a';
  S.setEnvVar('sig', '在环境 1');

  S.selectEnv(list[1].id);
  assert.equal(S.state.activeUserId, 'u-b', '切环境要落在该环境自己的账号上');
  assert.equal(S.vars.value.sig, undefined, '同一个「老王」换个环境不该带来旧数据');
  S.setEnvVar('sig', '在环境 2');

  S.selectEnv(list[0].id);
  assert.equal(S.state.activeUserId, 'u-a');
  assert.equal(S.vars.value.sig, '在环境 1');
  S.selectEnv(list[1].id);
  assert.equal(S.vars.value.sig, '在环境 2');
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

test('activeUserId 悬空（老存档里跨环境复用）：写入前对齐到真实生效的用户', () => {
  const [env] = setup({ envs: 2, users: TWO_USERS });
  S.state.environments[1].users = [{ id: 'foreign', name: '别处的', vars: [] }];
  S.state.activeUserId = 'foreign';

  S.setEnvVar('sig', 'x');

  assert.equal(S.state.activeUserId, 'u-a');
  assert.deepEqual(runtimeKeys(env.users[0], 'g-script'), ['sig']);
  assert.deepEqual(S.userRuntimeGroups(S.state.environments[1].users[0]), [], '别处环境一个字节都没写');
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
  assert.equal(S.vars.value.token, '账号里的');

  // 认证信息里已有同名变量时就地更新，不另起一份
  S.setEnvVar('token', '这次跑出来的');
  const user = S.activeUser.value;
  assert.equal(S.vars.value.token, '这次跑出来的');
  assert.equal(user.vars[0].value, '这次跑出来的');
  assert.deepEqual(runtimeKeys(user, 'g-script'), []);

  // 手工造一份同名的运行时数据（正常写入不会和认证信息撞上），
  // 钉住读取端「用户运行时数据排最后、优先级最高」这条规则
  S.userRuntime(user).groups.push({
    id: 'g-script', name: '脚本变量',
    vars: [{ enabled: true, key: 'token', value: '运行时优先' }],
  });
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

  S.selectUser('u-a');
  S.setEnvVar('token', 'A 的新值');
  assert.equal(S.vars.value.token, 'A 的新值', '写入只落用户分区');
  assert.deepEqual(envKeys(env, 'g-script'), ['token'], '废弃层内容保持不变');
});

test('手配的环境变量仍是环境级共享，脚本写同名 key 就地更新', () => {
  const [env] = setup({
    users: TWO_USERS,
    groups: [{ id: 'g-base', name: '基础配置', vars: [{ enabled: true, key: 'baseUrl', value: '' }] }],
  });

  S.selectUser('u-a');
  const where = S.setEnvVar('baseUrl', 'https://x');
  assert.equal(where.scope, 'group');
  assert.equal(env.groups[0].vars[0].value, 'https://x');
  assert.deepEqual(S.userRuntimeGroups(env.users[0]), [], '共享配置不该被复制进用户分区');
  S.selectUser('u-b');
  assert.equal(S.vars.value.baseUrl, 'https://x', '该环境下所有用户都用这一份');
});

test('环境里没有用户：运行时数据不落盘，也不写回废弃的环境级分组', () => {
  const [env] = setup({ users: [] });
  assert.equal(S.setEnvVar('sig', 'abc'), null);
  assert.equal(S.setEnvVar('token', '1123', 'extract'), null);
  assert.deepEqual(env.groups, [], '环境级一个分组都没被创建');
  assert.equal(S.vars.value.sig, undefined);
  assert.equal(S.vars.value.token, undefined);
});

test('老用户没有 runtime 字段：写入时懒补齐，不炸也不动别的用户', () => {
  const [env] = setup({ users: TWO_USERS });
  assert.deepEqual(S.userRuntimeGroups(env.users[0]), [], '读端吃得住缺字段');
  S.selectUser('u-a');
  S.setEnvVar('sig', 'x');
  assert.deepEqual(S.userRuntimeGroups(env.users[1]), []);
  assert.ok(Array.isArray(env.users[0].runtime.groups));
});

// ------------------------------- 环境页的分栏 -------------------------------

test('环境页只显示「用户自己的」一栏，不再有环境共享老数据', () => {
  const [env] = setup({
    users: TWO_USERS,
    groups: [{ id: 'g-script', name: '脚本变量', vars: [{ enabled: true, key: 'old', value: '共享' }] }],
  });
  S.selectUser('u-a');
  S.setEnvVar('mine', '只属于 A');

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
    groups: [{ id: 'g-base', name: '基础配置', vars: [{ enabled: true, key: 'token', value: '环境里的' }] }],
  });
  S.selectUser('u-a');
  // token 在手配分组里已有同名行 → 就地更新共享配置，不进用户分区
  S.setEnvVar('token', 'A 跑出来的');
  // fresh 是新的 key → 落进用户专属的运行时分区
  S.setEnvVar('fresh', 'A 跑出来的');

  const page = EnvPage.setup(
    { environments: S.projectEnvironments.value, activeEnvId: env.id, activeUserId: 'u-a' },
    { emit: () => {} }
  );
  assert.equal(page.overriddenMarks.value.fresh?.label, '被用户数据覆盖');
  assert.equal(page.overriddenMarks.value.token, undefined, '就地改共享配置不算覆盖');

  // 环境级手配分组里真的有一行 fresh 时，KeyValueTable 就能查到这个角标
  env.groups[0].vars.push({ enabled: true, key: 'fresh', value: '环境里的' });
  assert.match(page.overriddenMarks.value.fresh.title, /环境里这一行不生效/);
});

// ------------------------------- 导入覆盖 -------------------------------

test('重新导入同名环境的文档：用户自己的运行时数据不会被清掉', () => {
  const [env] = setup({ users: TWO_USERS });
  S.selectUser('u-a');
  S.setEnvVar('sig', 'A 跑出来的');
  assert.equal(S.userRuntimeGroups(env.users[0]).length, 1);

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
  const payload = {
    projects: [{ id: 'prj-x', name: 'X', dirs: [], requests: [], plans: [] }],
    environments: [{
      id: 'env-x', projectId: 'prj-x', name: 'X 的环境',
      groups: [{ id: 'g-script', name: '脚本变量', vars: [{ enabled: true, key: 'old', value: '共享' }] }],
      users: [
        { id: 'u-x', name: '老王', vars: [], runtime: { groups: '坏掉的旧字段' } },
        { id: 'u-y', name: '小李', vars: [] },
      ],
    }],
    activeEnvId: 'env-x',
    activeUserId: '不属于这个环境的 id',
    history: [],
    planRuns: {},
    settings: {},
    version: 1,
  };
  // activeProjectId 是会话态、不落盘：模拟「已经站在 prj-x 里重载」的情形
  S.state.activeProjectId = 'prj-x';
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => payload });
  await S.loadState();

  const env = S.state.environments.find((e) => e.id === 'env-x');
  assert.deepEqual(env.groups, [], '废弃的环境级 g-script 在读盘时就被剔除');
  assert.deepEqual(env.users[0].runtime.groups, [], '坏掉的分区被修成空数组');
  assert.equal(env.users[1].runtime, undefined, '老用户不凭空多出字段');
  assert.equal(S.state.activeUserId, 'u-x', '悬空 / 跨环境的 id 被对齐到真正生效的账号');
  assert.equal(S.vars.value.old, undefined, '废弃层的老值读不到');
});
