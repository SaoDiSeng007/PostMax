// ---------------------------------------------------------------------------
// 项目包的格式版本 + 环境搬运
//
// 盯两件事：
//   1. **版本号是契约**：只有增量加字段才 +1，读到比自己新的版本要拒绝（而不是
//      忽略不认识的字段，让用户以为导全了）；老文件必须还能读，缺的字段按默认兜底。
//   2. **环境要跟着项目走**：导出的包里得有环境（这是「导出再导入环境变量全没」
//      那次的病根 —— 环境是 state 顶层的兄弟数组，不在 project 里），并且同一个包
//      导两遍不能翻倍、不能把本地跑出来的运行时值清掉、不能串到别的项目。
//
// 环境那部分要 import store/base.js（它顶层读 window），所以先注册 vue 的 loader
// 并打一个 window 桩 —— 和 templates.test.js 一个路数。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import {
  PROJECT_FILE_CHANGELOG,
  PROJECT_FILE_KIND,
  PROJECT_FILE_VERSION,
  parseProjectFile,
} from '../frontend/js/projectFile.js';

register('./vue-loader.mjs', import.meta.url);
globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};

const { applyPlanEnvRefs, bundleEnvironments, mergeBundleEnvironments } = await import(
  '../frontend/js/store/envTransfer.js'
);

// ------------------------------- 版本号 -------------------------------

test('版本号只有一处定义，且变更记录里必须有这一版', () => {
  assert.equal(typeof PROJECT_FILE_VERSION, 'number');
  assert.ok(PROJECT_FILE_VERSION >= 2, 'v2 起才带环境变量');
  assert.ok(
    PROJECT_FILE_CHANGELOG[PROJECT_FILE_VERSION],
    '升了版本却没在 CHANGELOG 里写一笔，下一个人就不知道这一版多了什么'
  );
});

const file = (payload) => JSON.stringify({ kind: PROJECT_FILE_KIND, ...payload });

test('v2 文件：环境原样给回来，不带 warning', () => {
  const payload = parseProjectFile(
    file({
      version: 2,
      project: { name: '演示', requests: [] },
      environments: [{ name: '测试', groups: [], users: [] }],
    })
  );
  assert.equal(payload.version, 2);
  assert.equal(payload.environments.length, 1);
  assert.deepEqual(payload.warnings, []);
});

test('v1 文件（没有 environments）：照样能读，并明说不含环境变量', () => {
  const payload = parseProjectFile(file({ version: 1, project: { name: '老项目', requests: [] } }));
  assert.equal(payload.version, 1);
  assert.deepEqual(payload.environments, []);
  assert.equal(payload.warnings.length, 1);
  assert.match(payload.warnings[0], /不含环境变量/);
});

test('压根没写 version 的老文件：按 v1 兜底，不拒读', () => {
  const payload = parseProjectFile(file({ project: { name: '更老的项目', requests: [] } }));
  assert.equal(payload.version, 1);
  assert.deepEqual(payload.environments, []);
});

test('比自己新的版本：拒绝，并说清「该升级」而不是「文件坏了」', () => {
  assert.throws(
    () =>
      parseProjectFile(
        file({ version: PROJECT_FILE_VERSION + 1, project: { name: '未来的项目', requests: [] } })
      ),
    /更新版本[\s\S]*升级/
  );
});

test('版本号写成字符串也认（手改过的文件里见过 "2"）', () => {
  const payload = parseProjectFile(
    file({ version: '2', project: { name: '手改的', requests: [] } })
  );
  assert.equal(payload.version, 2);
  assert.deepEqual(payload.warnings, []);
});

// ------------------------------- 环境：导出 -------------------------------

const liveEnv = () => ({
  id: 'env-1',
  projectId: 'p1',
  name: '测试',
  groups: [
    { id: 'g-base', name: '基础配置', vars: [{ key: 'baseUrl', value: 'https://a', enabled: true }] },
  ],
  users: [
    {
      id: 'u-1',
      name: '张三',
      vars: [{ key: 'token', value: 't1' }, { key: 'off', value: 'x', enabled: false }],
      // 跑出来的值：属于本机，不该进文件
      runtime: { groups: [{ id: 'g-script', name: '脚本变量', vars: [{ key: 'tk', value: 'x' }] }] },
    },
  ],
});

test('导出：按名字序列化，id 和运行时值都不进文件', () => {
  const out = bundleEnvironments([liveEnv()]);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, '测试');
  assert.equal('id' in out[0], false);
  assert.equal('projectId' in out[0], false);
  assert.equal('id' in out[0].groups[0], false);
  assert.equal(out[0].groups[0].name, '基础配置');
  assert.equal('id' in out[0].users[0], false);
  assert.equal('runtime' in out[0].users[0], false, '运行时值是跑出来的产物，不跨机器搬');

  // 停用的行写 enabled: false；启用的行不写这个字段（手写文件里没它，按启用算）
  assert.equal(out[0].users[0].vars[1].enabled, false);
  assert.equal('enabled' in out[0].users[0].vars[0], false);
});

// ------------------------------- 环境：导入 -------------------------------

test('导入：按名字落进本项目，保留分组的保留 id', () => {
  const target = [];
  const out = mergeBundleEnvironments({
    list: bundleEnvironments([liveEnv()]),
    projectId: 'p1',
    target,
  });
  assert.equal(out.created, 1);
  assert.equal(out.updated, 0);
  assert.equal(target.length, 1);
  assert.equal(target[0].projectId, 'p1');
  assert.equal(target[0].groups[0].id, 'g-base', '「基础配置」按名字还原 id，别变成 g-a1b2c3');
  assert.equal(out.envByName.get('测试').id, target[0].id);
});

test('导入两遍：不翻倍（同名就地更新）', () => {
  const target = [];
  const list = bundleEnvironments([liveEnv()]);
  mergeBundleEnvironments({ list, projectId: 'p1', target });
  const second = mergeBundleEnvironments({ list, projectId: 'p1', target });

  assert.equal(second.created, 0);
  assert.equal(second.updated, 1);
  assert.equal(target.length, 1, '环境不该多出一份');
  assert.equal(target[0].groups.length, 1, '分组不该多出一份');
  assert.equal(target[0].users.length, 1, '账号不该多出一份');
});

test('重复导入不清本地运行时值（那份数据不在包里）', () => {
  const target = [];
  const list = bundleEnvironments([liveEnv()]);
  mergeBundleEnvironments({ list, projectId: 'p1', target });
  // 跑一次脚本，写入运行时分区
  target[0].users[0].runtime = {
    groups: [{ id: 'g-script', name: '脚本变量', vars: [{ key: 'tk', value: 'new' }] }],
  };

  mergeBundleEnvironments({ list, projectId: 'p1', target });
  const runtime = target[0].users[0].runtime;
  assert.ok(runtime, '同名账号的运行时值必须带着走');
  assert.equal(runtime.groups[0].vars[0].value, 'new');
});

test('只在本项目内按名字匹配：不碰别的项目的同名环境', () => {
  const other = { id: 'env-9', projectId: 'p2', name: '测试', groups: [], users: [] };
  const target = [other];
  const out = mergeBundleEnvironments({
    list: bundleEnvironments([liveEnv()]),
    projectId: 'p1',
    target,
  });

  assert.equal(out.created, 1, '匹配范围是项目，不是全局');
  assert.equal(other.groups.length, 0, '别的项目的「测试」一个字段都不该被动');
  assert.equal(target.length, 2);
});

test('包里有两份同名环境：只导第一份，并说明为什么少了一个', () => {
  const target = [];
  const one = { name: '测试', groups: [], users: [] };
  const out = mergeBundleEnvironments({ list: [one, { ...one }], projectId: 'p1', target });
  assert.equal(target.length, 1);
  assert.equal(out.warnings.length, 1);
  assert.match(out.warnings[0], /同名环境/);
});

// ------------------------------- 方案的环境引用 -------------------------------

test('方案的环境引用按名字换回 id；对不上的置空而不是留死 id', () => {
  const target = [];
  const out = mergeBundleEnvironments({
    list: bundleEnvironments([liveEnv()]),
    projectId: 'p1',
    target,
  });
  const env = out.envByName.get('测试');

  const plans = [
    { name: '对得上', envName: '测试', userName: '张三', envId: 'env-old', userId: 'u-old' },
    { name: '环境没了', envName: '线上', userName: '', envId: 'env-gone', userId: 'u-gone' },
  ];
  const unresolved = applyPlanEnvRefs(plans, out.envByName);

  assert.equal(plans[0].envId, env.id);
  assert.equal(plans[0].userId, env.users[0].id);
  assert.equal('envName' in plans[0], false, '名字只是文件里的中间态');
  assert.equal('userName' in plans[0], false);

  assert.equal(plans[1].envId, '');
  assert.equal(plans[1].userId, '');
  assert.equal(unresolved, 1);
});
