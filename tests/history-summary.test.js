// ---------------------------------------------------------------------------
// 历史记录：列表只拉摘要，完整内容按需取
//
// 一条完整历史带着响应体（后端每条最多留 256KB），200 条就是几十 MB ——
// 列表页一个字节都用不上，却每次都要整包传一遍。现在列表只取索引列的摘要，
// 点开哪条再按 id 取那条的完整内容。
//
// 这里做源码级断言（和 env-page-ui.test.js 一个路数）：钉住「列表走 summary=1」
// 「详情按 id 单取」「摘要刷新不抹掉本地已有的响应体」。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../frontend/${p}`, import.meta.url), 'utf8');
const store = read('js/store/history.js');
const panel = read('js/components/HistoryPanel.js');
const detail = read('js/components/HistoryDetail.js');
const persist = read('js/store/persist.js');

test('历史列表只拉摘要，不再整包传响应体', () => {
  assert.match(store, /\/api\/history\?summary=1&projectId=/);
  assert.ok(
    !/fetch\(`\/api\/history\?projectId=/.test(store),
    '列表不再拉完整条目（完整条目只留给导出与按 id 取详情）'
  );
});

test('点开一条历史才按 id 取完整内容', () => {
  assert.match(store, /export async function loadHistoryDetail/);
  assert.match(store, /\/api\/history\/\$\{encodeURIComponent\(id\)\}/);
  assert.match(
    store,
    /export function openHistory[\s\S]{0,600}loadHistoryDetail\(entry\.id/,
    'openHistory 要去取那条的完整内容'
  );
});

test('摘要刷新不抹掉本地已有的响应体', () => {
  assert.match(
    store,
    /detail: prev\.detail/,
    '刚发完那条的响应体不能因为一次列表刷新就没了'
  );
});

test('列表的状态点看 status 列，不再只依赖 detail', () => {
  assert.match(
    panel,
    /const hasDetail = \(h\) => !!h\?\.detail \|\| \(h\?\.status !== undefined && h\?\.status !== null\)/,
    '摘要里没有 detail，状态点得看 status 在不在'
  );
});

test('详情页有「载入中」状态', () => {
  assert.match(detail, /detailLoading/);
  assert.match(detail, /v-else-if="loading"/);
});

test('历史与运行记录的变化会触发重拉（多窗口同步）', () => {
  assert.match(persist, /c\.entity === 'history'[\s\S]{0,200}needHistory = true/);
  assert.match(persist, /c\.entity === 'plan_run'[\s\S]{0,200}needRuns = true/);
  assert.match(persist, /await loadHistory\(pid\)/);
  assert.match(persist, /await refreshPlanRuns\(pid\)/);
});
