// ---------------------------------------------------------------------------
// 历史记录的搜索：左栏那 200 条记录得能按接口名 / URL / 方法（运行栏按方案名）
// 找回来 —— 接口树有搜索框，历史这边没有，同一个侧栏就成了两套手感。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

register('./vue-loader.mjs', import.meta.url);

const { reactive, nextTick } = await import('vue');
const HistoryPanel = (await import('../frontend/js/components/HistoryPanel.js')).default;

const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const panel = src('../frontend/js/components/HistoryPanel.js');
const css = src('../frontend/css/style.css');

const now = Date.now();
const entry = (id, name, method, url, sentUrl) => ({
  id, at: now, name, method, url,
  detail: { status: 200, request: { url: sentUrl || url } },
});

function mount(overrides = {}) {
  const props = reactive({
    history: [
      entry('h1', '登录', 'POST', 'https://a.com/login', 'https://a.com/login?from=web'),
      entry('h2', '用户列表', 'GET', 'https://a.com/users', 'https://a.com/users?page=1'),
    ],
    runs: [
      { key: 'r1', at: now, planName: '冒烟测试', run: {} },
      { key: 'r2', at: now, planName: '回归', run: {} },
    ],
    tab: 'req',
    activeId: '',
    activeRunAt: 0,
    ...overrides,
  });
  return { props, s: HistoryPanel.setup(props, { emit: () => {} }) };
}

test('搜索框真的挂在历史栏里：输入、占位、Esc 清空', () => {
  assert.match(panel, /v-model="keyword"/);
  assert.match(panel, /class="side-search hist-search"/);
  assert.match(panel, /搜索接口名或 URL…/);
  assert.match(panel, /搜索方案名…/);
  assert.match(panel, /@keydown\.esc="keyword = ''"/);
  assert.match(css, /\.hist-search\s*\{/);
});

test('接口名 / URL / 方法 / 实际发出的 URL 都能命中', async () => {
  const { s } = mount();
  assert.equal(s.filteredHistory.value.length, 2, '没输关键词就是全部');

  s.keyword.value = '登录';
  await nextTick();
  assert.deepEqual(s.filteredHistory.value.map((h) => h.id), ['h1'], '接口名');

  s.keyword.value = 'users';
  await nextTick();
  assert.deepEqual(s.filteredHistory.value.map((h) => h.id), ['h2'], 'URL');

  s.keyword.value = 'post';
  await nextTick();
  assert.deepEqual(s.filteredHistory.value.map((h) => h.id), ['h1'], '方法不分大小写');

  s.keyword.value = 'page=1';
  await nextTick();
  assert.deepEqual(s.filteredHistory.value.map((h) => h.id), ['h2'], '实际发出的查询串也算');

  s.keyword.value = '没有这条';
  await nextTick();
  assert.equal(s.filteredHistory.value.length, 0);
  assert.match(panel, /没有匹配的调用记录/);
});

test('运行那栏按方案名过滤，两栏各留各的关键词', async () => {
  const { props, s } = mount({ tab: 'run' });
  s.keyword.value = '冒烟';
  await nextTick();
  assert.deepEqual(s.filteredRuns.value.map((r) => r.key), ['r1']);
  assert.match(panel, /没有匹配的运行记录/);

  // 切回接口栏不该被运行那栏的词带空 —— 页签上还写着总数，空列表会像坏了
  props.tab = 'req';
  await nextTick();
  assert.equal(s.keyword.value, '', '接口栏的词还是空的');
  assert.equal(s.filteredHistory.value.length, 2);

  // 两边各自记住自己的词，来回切不互相覆盖
  s.keyword.value = '登录';
  await nextTick();
  props.tab = 'run';
  await nextTick();
  assert.equal(s.keyword.value, '冒烟');
  assert.deepEqual(s.filteredRuns.value.map((r) => r.key), ['r1']);
});

test('清空关键词就回到全部记录', async () => {
  const { s } = mount();
  s.keyword.value = '登录';
  await nextTick();
  assert.equal(s.filteredHistory.value.length, 1);
  s.keyword.value = '';
  await nextTick();
  assert.equal(s.filteredHistory.value.length, 2);
  assert.equal(s.filteredRuns.value.length, 2);
});
