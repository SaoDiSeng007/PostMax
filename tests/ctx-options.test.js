// ---------------------------------------------------------------------------
// 环境 / 账号选择器的候选表（frontend/js/ctxOptions.js）
//
// 顶栏和方案右栏共用这一份：小字只拼非零的段（0 变量不写），同一份数据两处显示必须一样。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envChoices, userChoices } from '../frontend/js/ctxOptions.js';

test('envChoices：空输入返回空数组', () => {
  assert.deepEqual(envChoices(undefined), []);
  assert.deepEqual(envChoices(null), []);
  assert.deepEqual(envChoices([]), []);
});

test('envChoices：变量数跨分组累加，账号数按用户条数算', () => {
  const out = envChoices([
    {
      id: 'env-1',
      name: '测试',
      groups: [
        { id: 'g1', name: '基础配置', vars: [{ key: 'a' }, { key: 'b' }] },
        { id: 'g2', name: '其它', vars: [{ key: 'c' }] },
      ],
      users: [{ id: 'u1', name: '张三' }, { id: 'u2', name: '李四' }],
      projectId: 'p1',
    },
  ]);
  assert.deepEqual(out, [{ id: 'env-1', name: '测试', note: '3 变量 · 2 账号' }]);
});

test('envChoices：只拼非零段，零变量账号不写小字', () => {
  assert.deepEqual(
    envChoices([
      { id: 'e1', name: '只有变量', groups: [{ vars: [{}, {}] }], users: [] },
      { id: 'e2', name: '只有账号', groups: [], users: [{}] },
      { id: 'e3', name: '空的', groups: [], users: [] },
    ]),
    [
      { id: 'e1', name: '只有变量', note: '2 变量' },
      { id: 'e2', name: '只有账号', note: '1 账号' },
      { id: 'e3', name: '空的', note: '' },
    ]
  );
});

test('envChoices：缺 groups / users / vars 字段不炸', () => {
  const out = envChoices([
    { id: 'e1', name: '缺字段' },
    { id: 'e2', name: '组里没 vars', groups: [{ id: 'g' }], users: [{}] },
    { id: 'e3', name: '多出字段', groups: [{ vars: [{}] }], users: [], extra: 1 },
  ]);
  assert.deepEqual(out, [
    { id: 'e1', name: '缺字段', note: '' },
    { id: 'e2', name: '组里没 vars', note: '1 账号' },
    { id: 'e3', name: '多出字段', note: '1 变量' },
  ]);
});

test('userChoices：有变量才写小字', () => {
  assert.deepEqual(
    userChoices([
      { id: 'u1', name: '张三', vars: [{ key: 'a' }, { key: 'b' }], runtime: {} },
      { id: 'u2', name: '李四', vars: [] },
      { id: 'u3', name: '王五' },
    ]),
    [
      { id: 'u1', name: '张三', note: '2 变量' },
      { id: 'u2', name: '李四', note: '' },
      { id: 'u3', name: '王五', note: '' },
    ]
  );
});

test('userChoices：空输入返回空数组', () => {
  assert.deepEqual(userChoices(undefined), []);
  assert.deepEqual(userChoices(null), []);
});
