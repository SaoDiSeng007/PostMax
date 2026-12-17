// ---------------------------------------------------------------------------
// 自动写入的变量落在哪一组（用户分区版）
//
// 「脚本 env.set() 写的」和「声明式提取变量拿到的」是两回事，分成 g-script /
// g-extract 两组，免得用户提取了个 token 却看到它挂在「脚本写入」底下。
//
// 这两个分组现在只活在**当前用户的 runtime.groups**里：升级前环境级那层
// 共享运行时数据已彻底废弃（不读、不写、不展示），所以这里的断言全落在用户
// 分区上。user-scope 测试负责「换用户互不可见」，本文件负责「同一用户内两组的
// 分工、搬家、落点回报、默认环境」。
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

const env = () => S.state.environments[0];
const user = () => env()?.users[0];
const groupOf = (id) => (S.userRuntimeGroups(user()).find((g) => g.id === id));
const keysIn = (id) => (groupOf(id)?.vars || []).map((v) => v.key);

/** 当前用户运行时分区里某个 key 一共出现了几份 */
const copiesOf = (key) =>
  S.userRuntimeGroups(user()).reduce(
    (n, g) => n + (g.vars || []).filter((v) => v.key === key).length,
    0
  );

beforeEach(() => {
  // 环境挂在项目下：测试里也得先站进一个项目，否则 projectEnvironments 是空的。
  // 预置一个用户：运行时数据只写用户分区，没用户就不写（那条另有用例覆盖）。
  S.state.projects = [{ id: 'prj-1', name: '演示项目', dirs: [], requests: [], plans: [] }];
  S.state.activeProjectId = 'prj-1';
  S.state.environments = [{
    id: 'env-1', projectId: 'prj-1', name: '演示', groups: [],
    users: [{ id: 'u-1', name: '演示账号', vars: [] }],
  }];
  S.state.activeEnvId = 'env-1';
  S.state.activeUserId = 'u-1';
});

test('脚本写的进用户分区的「脚本变量」', () => {
  S.setEnvVar('sig', 'abc');
  assert.equal(groupOf('g-script').name, '脚本变量');
  assert.deepEqual(keysIn('g-script'), ['sig']);
  assert.equal(groupOf('g-extract'), undefined, '没提取过就不该冒出提取那一组');
  assert.deepEqual(env().groups, [], '环境级一个分组都不建');
});

test('提取来的进「提取的变量」，不混进脚本那一组', () => {
  S.setEnvVar('token', '1123', 'extract');
  assert.equal(groupOf('g-extract').name, '提取的变量');
  assert.deepEqual(keysIn('g-extract'), ['token']);
  assert.equal(groupOf('g-script'), undefined);
});

test('普通分组里已有同名变量：就地改值，不新建保留组', () => {
  env().groups = [{ id: 'g-1', name: '业务变量', vars: [{ enabled: true, key: 'token', value: '老值' }] }];
  S.setEnvVar('token', '1123', 'extract');
  assert.equal(env().groups[0].vars[0].value, '1123');
  assert.equal(groupOf('g-extract'), undefined);
});

test('当前账号里已有同名变量：改账号里那份（优先级最高）', () => {
  user().vars = [{ enabled: true, key: 'token', value: '老' }];
  S.setEnvVar('token', '新值', 'extract');
  assert.equal(user().vars[0].value, '新值');
  assert.equal(groupOf('g-extract'), undefined);
});

test('同一 key 被提取写时，从「脚本变量」搬进「提取的变量」', () => {
  S.setEnvVar('token', '旧值');
  assert.deepEqual(keysIn('g-script'), ['token']);

  S.setEnvVar('token', '1123', 'extract');
  assert.deepEqual(keysIn('g-extract'), ['token']);
  assert.deepEqual(keysIn('g-script'), [], '旧那份要搬走 —— 两处各留一份，谁生效就看分组顺序了');
  assert.equal(copiesOf('token'), 1);
});

test('反过来也一样：脚本写同一个 key 时把它搬回「脚本变量」', () => {
  S.setEnvVar('token', 'a', 'extract');
  S.setEnvVar('token', 'b');
  assert.deepEqual(keysIn('g-script'), ['token']);
  assert.deepEqual(keysIn('g-extract'), []);
  assert.equal(copiesOf('token'), 1);
});

test('搬过去之后值是最新的那份', () => {
  S.setEnvVar('token', '旧值');
  S.setEnvVar('token', '1123', 'extract');
  assert.equal(groupOf('g-extract').vars[0].value, '1123');
  assert.equal(groupOf('g-extract').vars[0].enabled, true);
});

test('选中项悬空（环境已删）：回落到第一个环境、第一个用户，不另建', () => {
  S.state.activeEnvId = '';
  S.state.activeUserId = '';
  S.setEnvVar('x', '1', 'extract');
  assert.equal(S.state.environments.length, 1, '现有的环境还在，不该凭空多一个');
  assert.equal(S.state.activeEnvId, 'env-1', '选中项顺手修好，不然环境页显示的和写入的还是两处');
  assert.deepEqual(keysIn('g-extract'), ['x']);
});

test('一个环境都没有（新装的存档）：建默认环境，但没用户就不写运行时数据', () => {
  S.state.environments = [];
  S.state.activeEnvId = '';
  S.state.activeUserId = '';
  assert.equal(S.setEnvVar('sig', 'abc'), null);
  assert.equal(S.setEnvVar('token', '1123', 'extract'), null);

  // writableEnv 仍会建一个默认环境（脚本执行有落点），但运行时数据不落盘
  assert.equal(S.state.environments.length, 1);
  const created = S.state.environments[0];
  assert.equal(created.name, '默认环境');
  assert.equal(S.state.activeEnvId, created.id, '建完要选中它，环境页才看得到');
  assert.deepEqual(created.users, [], '不自动造账号 —— 隔离模型里账号要用户自己建');
  assert.deepEqual(created.groups[0].vars.map((v) => v.key), ['baseUrl']);
  assert.equal(S.vars.value.sig, undefined);
});

test('删除变量不会凭空建环境', () => {
  S.state.environments = [];
  S.state.activeEnvId = '';
  S.unsetEnvVar('x');
  assert.equal(S.state.environments.length, 0);
});

// ---------------------------------------------------------------------------
// setEnvVar 要回一句「落到哪儿了」
//
// 界面靠这个返回值告诉用户变量写进了账号 / 普通分组 / 用户运行时分组。
// 以前只报数量，写进账号的那条在环境页里不长新行，用户翻一眼就认定「没写入」。
// ---------------------------------------------------------------------------
const baseGroup = () => {
  env().groups.push({ id: 'g-base', name: '基础配置', vars: [{ enabled: true, key: 'baseUrl', value: '' }] });
};

test('新变量落在用户分区的脚本变量组，并报出落点', () => {
  const where = S.setEnvVar('sig', 'abc');
  assert.deepEqual(keysIn('g-script'), ['sig']);
  assert.equal(where.scope, 'script');
  assert.equal(where.envName, '演示');
  assert.equal(where.userName, '演示账号', '报出是谁的数据');
});

test('账号里已有同名变量：就地更新，落点报成账号', () => {
  user().vars = [{ enabled: true, key: 'token', value: '' }];

  const where = S.setEnvVar('token', 'new');
  assert.equal(where.scope, 'user');
  assert.equal(where.groupName, '演示账号');
  assert.equal(user().vars[0].value, 'new');
  assert.deepEqual(keysIn('g-script'), [], '账号里更新了就别再往脚本组塞一份');
  assert.equal(user().vars.filter((v) => v.key === 'token').length, 1, '账号里只有那一份');
});

test('普通分组里已有同名变量：就地更新，落点带分组名', () => {
  baseGroup();
  const where = S.setEnvVar('baseUrl', 'https://x');
  assert.equal(where.scope, 'group');
  assert.equal(where.groupName, '基础配置');
  assert.equal(groupOf('g-base'), undefined, '手配分组不在用户分区里');
  assert.equal(env().groups[0].vars[0].value, 'https://x');
  assert.deepEqual(keysIn('g-script'), []);
});

test('脚本变量组里已有同名变量：落点仍报成脚本变量，不报成普通分组', () => {
  S.setEnvVar('sig', 'a');
  const where = S.setEnvVar('sig', 'b');
  assert.equal(where.scope, 'script');
  assert.deepEqual(keysIn('g-script'), ['sig']);
});
