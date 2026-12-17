// ---------------------------------------------------------------------------
// 历史栏头部的「清空」：两栏都要有，只清当前这一栏。
//
// 以前是两条 v-if / v-else-if，各跟着「这一栏有没有记录」显隐 —— 切到
// 「自动化运行」而这条项目还没跑过方案时，按钮整个消失，看着像这栏不支持清空。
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
const entry = (id) => ({
  id, at: now, name: id, method: 'GET', url: `https://a.com/${id}`, detail: null,
});
const run = (key) => ({ key, at: now, planName: key, run: {} });

function mount(overrides = {}) {
  const props = reactive({
    history: [], runs: [], tab: 'req', activeId: '', activeRunAt: 0, ...overrides,
  });
  const events = [];
  const s = HistoryPanel.setup(props, { emit: (name) => events.push(name) });
  return { props, s, events };
}

test('清空按钮两栏常驻：不再跟着记录数显隐', () => {
  // 老写法（v-if / v-else-if）在运行栏为空时整个消失 —— 钉住它别再回来
  assert.doesNotMatch(panel, /v-if="tab === 'req' && history\.length"/);
  assert.doesNotMatch(panel, /v-else-if="tab === 'run' && runs\.length"/);
  assert.match(panel, /:disabled="!clearCount"/);
  assert.match(panel, /@click="clearCurrent"/);

  const { s } = mount({ history: [entry('a')], runs: [], tab: 'run' });
  assert.equal(s.clearCount.value, 0, '运行栏空着也还在，只是置灰');
  assert.match(s.clearTitle.value, /还没有记录/);
});

test('清空只动当前这一栏：接口栏 clear / 运行栏 clear-runs', async () => {
  const { props, s, events } = mount({
    history: [entry('a'), entry('b')],
    runs: [run('r1')],
  });

  assert.equal(s.clearCount.value, 2);
  assert.match(s.clearTitle.value, /清空全部 2 条调用记录/);
  s.clearCurrent();
  assert.deepEqual(events, ['clear']);

  props.tab = 'run';
  await nextTick();
  assert.equal(s.clearCount.value, 1);
  assert.match(s.clearTitle.value, /清空全部 1 次运行记录/);
  s.clearCurrent();
  assert.deepEqual(events, ['clear', 'clear-runs'], '切栏后清的是运行记录');
});

test('没记录时点了不发事件：置灰就应该真的没反应', () => {
  const { s, events } = mount({ tab: 'run', runs: [] });
  s.clearCurrent();
  assert.deepEqual(events, []);
});

test('置灰样式只落在历史栏头部，别去改全局 .btn:disabled', () => {
  assert.match(css, /\.hist-head \.btn:disabled/);
});
