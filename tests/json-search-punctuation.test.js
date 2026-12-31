// ---------------------------------------------------------------------------
// 响应体搜索的标点场景回归：
//   1. 搜索词带标点（逗号 / 括号 / 引号 / 反斜杠 / 中文标点）都要能命中对应节点；
//   2. 字符串叶子节点的高亮必须和命中口径一致 —— 搜索按解码后的原值匹配，
//      显示却是 JSON.stringify 转义后的文本，含引号 / 反斜杠时以前会「定位到了但不亮」；
//   3. 原有不带标点的搜索、多命中上下条切换、非 JSON 不能搜索都不变。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);

const { reactive, nextTick } = await import('vue');
const ResponsePanel = (await import('../frontend/js/components/ResponsePanel.js')).default;
const { splitHighlight, stringValueParts } = await import('../frontend/js/components/JsonNode.js');

const jsonReply = (data) =>
  new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const realFetch = globalThis.fetch;
const body = JSON.stringify({
  code: 0,
  data: {
    subtitles: [
      { text: '你好，世界！这是第一句字幕。' },
      { text: 'Hello, world! This is a "quoted" subtitle (2024).' },
      { text: '第二句：带“引号”和（括号）、分号；问号？' },
      { text: '路径 C:\\Users\\demo\\sub.srt，继续字幕内容。' },
    ],
  },
});

function panelSetup() {
  const props = reactive({
    response: { status: 200, statusText: 'OK', time: 1, size: body.length, headers: [], body },
    sending: false, error: '', cancelled: false, assertions: [], extracts: [], writes: [],
    scriptRan: false, consoleEntries: [], consoleDropped: 0, consoleReveal: 0,
  });
  return { props, s: ResponsePanel.setup(props, { emit: () => {} }) };
}

async function search(s, keyword) {
  s.jt.keyword = keyword;
  await nextTick();
  return s.matchPaths.value;
}

test.after(() => { globalThis.fetch = realFetch; });

test('纯高亮切片：带标点/引号/反斜杠的关键词命中片段与输入一致', () => {
  const hitText = (text, kw) => splitHighlight(text, kw).filter((p) => p.hit).map((p) => p.text).join('');
  assert.equal(hitText('你好，世界！这是第一句字幕。', '你好，世界！'), '你好，世界！');
  assert.equal(hitText('Hello, world! (2024)', 'world! (2024)'), 'world! (2024)');
  assert.equal(hitText('他说"你好"', '他说"你好"'), '他说"你好"');
  assert.equal(hitText('C:\\Users\\demo', '\\Users\\'), '\\Users\\');
  assert.equal(hitText('Hello, World!', 'hello, world!'), 'Hello, World!', '大小写不敏感，返回原文片段');

  // 字符串节点：没有关键词时保持原来的 JSON 转义显示
  const plain = stringValueParts('He said "hi"\nnext', '');
  assert.deepEqual(plain, [{ text: '"He said \\"hi\\"\\nnext"', hit: false }]);

  // 命中带引号的字幕：按原值切，高亮片段就是搜索词本身（不再拿转义后的 \" 去匹配）
  const quoted = stringValueParts('Hello, world! This is a "quoted" subtitle', 'This is a "quoted"');
  assert.equal(
    quoted.filter((p) => p.hit).map((p) => p.text).join(''),
    'This is a "quoted"'
  );
  assert.equal(quoted[0].text, '"');
  assert.equal(quoted[quoted.length - 1].text, '"');

  const slash = stringValueParts('C:\\Users\\demo', 'C:\\Users\\');
  assert.equal(slash.filter((p) => p.hit).map((p) => p.text).join(''), 'C:\\Users\\');

  // 没命中的字符串照样按 JSON 转义显示，原显示行为不变
  const miss = stringValueParts('He said "hi"', '没有');
  assert.deepEqual(miss, [{ text: '"He said \\"hi\\""', hit: false }]);
});

test('useJsonSearch：带标点的搜索词命中正确节点，不带标点的搜索行为不变', async () => {
  const { s } = panelSetup();
  s.bodyView.value = 'tree';
  assert.equal(s.canSearch.value, true);

  // 不带标点：命中两个节点（第一条和第四条都有「字幕」）
  assert.deepEqual(await search(s, '字幕'), ['data.subtitles.0.text', 'data.subtitles.3.text']);
  assert.equal(s.currentIndex.value, 0);
  s.nextMatch();
  await nextTick();
  assert.equal(s.currentIndex.value, 1);
  assert.equal(s.jt.currentPath, 'data.subtitles.3.text');
  s.nextMatch();
  await nextTick();
  assert.equal(s.currentIndex.value, 0, '上下条循环行为不变');
  s.prevMatch();
  await nextTick();
  assert.equal(s.currentIndex.value, 1);

  // 带中文标点
  assert.deepEqual(await search(s, '你好，世界！'), ['data.subtitles.0.text']);
  assert.deepEqual(await search(s, '；问号？'), ['data.subtitles.2.text']);
  assert.deepEqual(await search(s, '“引号”和（括号）、分号'), ['data.subtitles.2.text']);

  // 带英文标点
  assert.deepEqual(await search(s, 'Hello, world!'), ['data.subtitles.1.text']);
  assert.deepEqual(await search(s, 'subtitle (2024).'), ['data.subtitles.1.text']);

  // 带引号：原先只因显示转义而高亮不到，命中本身和路径定位不能丢
  const quotedPaths = await search(s, 'This is a "quoted" subtitle');
  assert.deepEqual(quotedPaths, ['data.subtitles.1.text']);
  assert.equal(s.jt.currentPath, 'data.subtitles.1.text');

  // 带反斜杠
  assert.deepEqual(await search(s, 'C:\\Users\\demo'), ['data.subtitles.3.text']);

  // 大小写不敏感仍成立
  assert.deepEqual(await search(s, 'HELLO, WORLD!'), ['data.subtitles.1.text']);

  // 纯符号也能按字面搜，不再当成空关键词
  assert.deepEqual(await search(s, '（括号）'), ['data.subtitles.2.text']);
  assert.deepEqual(await search(s, '   '), [], '空白关键词仍不命中');
});

test('非 JSON 响应仍不可搜索，原有提示不变', () => {
  const props = reactive({
    response: { status: 200, statusText: 'OK', time: 1, size: 4, headers: [], body: 'not json' },
    sending: false, error: '', cancelled: false, assertions: [], extracts: [], writes: [],
    scriptRan: false, consoleEntries: [], consoleDropped: 0, consoleReveal: 0,
  });
  const s = ResponsePanel.setup(props, { emit: () => {} });
  assert.equal(s.canSearch.value, false);
});
