// ---------------------------------------------------------------------------
// 历史列表行的参数摘要：把实际发出 URL 上的 Query 参数切出来。
//
// 专治几种「悄悄不对」：空值参数被丢掉、同名 key 被合并、编码值解不开。
// 详情里不再单摊参数表 —— 它就是接口页（请求编辑器 + 响应面板），
// 原文在 Params 页签，实际地址在 URL 下面那行。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { queryParamsOf, querySummary } from '../frontend/js/historyParams.js';

const src = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const detail = src('../frontend/js/components/HistoryDetail.js');
const list = src('../frontend/js/components/HistoryPanel.js');
const css = src('../frontend/css/style.css');
const store = src('../frontend/js/store/history.js');
const format = src('../frontend/js/format.js');

test('Query 参数：空值、重复 key、编码值、hash 都要如实列出来', () => {
  assert.deepEqual(queryParamsOf('https://a.com/p'), []);
  assert.deepEqual(queryParamsOf('https://a.com/p?'), []);
  assert.deepEqual(queryParamsOf('https://a.com/p?flag'), [{ key: 'flag', value: '' }]);
  assert.deepEqual(queryParamsOf('https://a.com/p?a=1&a=2&b=#frag'), [
    { key: 'a', value: '1' }, { key: 'a', value: '2' }, { key: 'b', value: '' },
  ]);
  assert.deepEqual(queryParamsOf('https://a.com/p?x=%E4%B8%AD&y=%ZZ'), [
    { key: 'x', value: '中' }, { key: 'y', value: '%ZZ' },
  ]);
});

test('列表行摘要：短的原样，长的截断，完整 URL 仍在 title 里', () => {
  assert.equal(querySummary('https://a.com/p'), '');
  assert.equal(querySummary('https://a.com/p?page_size=&page='), '?page_size=&page=');
  const long = querySummary('https://a.com/p?' + Array.from({ length: 40 }, (_, i) => `k${i}=v${i}`).join('&'));
  assert.ok(long.endsWith('…'));
  assert.equal(long.length, 48);
});

test('历史详情就是接口页：请求编辑器 + 响应面板，列表行也带一截摘要', () => {
  // 上下两半都用接口页那两个组件，不再另做一套页签 —— 同一个东西两套长相，
  // 回看历史时还得重新学一遍在哪儿找
  assert.match(detail, /import RequestEditor from '.\/RequestEditor.js'/);
  assert.match(detail, /<RequestEditor[^>]*:request="viewRequest"[^>]*preview/);
  assert.match(detail, /import ResponsePanel from '.\/ResponsePanel.js'/);
  assert.match(detail, /<ResponsePanel[^>]*:response="detail"/);
  // 实际地址：URL 框摆的是当时填的模板，下面那行取后端 PreparedRequest 的完整 URL
  // （变量真值、路径参数都在里面），别只给一串 {{变量}}
  assert.match(detail, /:sent-url="sentUrl"/);
  assert.match(detail, /detail\.value\?\.request\?\.url/);
  assert.match(list, /queryText\(h\)/);
  assert.match(list, /:title="sentUrlOf\(h\)"/);
  assert.match(css, /\.hist-query\s*\{/);
  assert.match(css, /\.hist-workspace\s*\{/);
  // 老记录被截断时得说清楚是「存的时候只留了开头」，不是服务端就返回了这么点
  assert.match(format, /bodyClipped/);
  assert.match(format, /历史文件不能无限长/);
});

test('历史落盘别再把常见的大 JSON 截成半截（默认 JSON 视图的前提）', () => {
  assert.match(store, /const HISTORY_BODY_LIMIT = 256 \* 1024/);
  assert.match(store, /bodyClipped: true/);
});
