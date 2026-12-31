// ---------------------------------------------------------------------------
// 响应体搜索的冒号 / JSON 语法场景回归：
//   1. 搜索词带冒号（`"text":`、`text: "你好`、裸 `:` 等跨 key / 冒号 / value 的写法）
//      必须能命中对应节点，而不是只在 value 内部找；
//   2. 值里自带的冒号（时间码 00:00:04、全角「：」）原有命中行为不变；
//   3. 高亮覆盖 key、冒号、value 三段，带引号的 key / JSON 转义后的值也能映射回去；
//   4. 普通不带标点的搜索、上下条切换、非 JSON 不可搜索都不变。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);

const { reactive, nextTick } = await import('vue');
const ResponsePanel = (await import('../frontend/js/components/ResponsePanel.js')).default;
const { lineHighlightParts } = await import('../frontend/js/searchText.js');

const body = JSON.stringify({
  code: 0,
  data: {
    subtitles: [
      { text: '00:00:01,000 --> 00:00:03,000', content: '你好，世界！这是第一句字幕。' },
      { text: '00:00:04,000 --> 00:00:06,000', content: '第二句：带“引号”和（括号）。' },
      { text: 'He said "hi"', content: '引号与反斜杠 C:\\tmp\\sub.srt' },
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

const joinedHits = (parts) => parts.filter((p) => p.hit).map((p) => p.text).join('');

test('useJsonSearch：带冒号的搜索词能跨 key / 冒号 / value 命中', async () => {
  const { s } = panelSetup();
  s.bodyView.value = 'tree';
  assert.equal(s.canSearch.value, true);

  const textPaths = ['data.subtitles.0.text', 'data.subtitles.1.text', 'data.subtitles.2.text'];

  // 从默认 JSON 文本视图复制的写法：带引号 key + 冒号
  assert.deepEqual(await search(s, '"text":'), textPaths);
  assert.deepEqual(await search(s, '"text": "'), textPaths);
  assert.equal(s.currentIndex.value, 0);
  assert.equal(s.jt.currentPath, textPaths[0]);

  // 树里显示的写法：不带引号 key + 冒号
  assert.deepEqual(await search(s, 'text:'), textPaths);
  assert.deepEqual(await search(s, 'text: "'), textPaths);

  // key + 冒号 + 一部分 value
  assert.deepEqual(await search(s, '"content": "你好，世界'), ['data.subtitles.0.content']);
  assert.deepEqual(await search(s, 'content: "第二句'), ['data.subtitles.1.content']);
  assert.deepEqual(await search(s, '"text": "00:00:01'), ['data.subtitles.0.text']);
  assert.deepEqual(await search(s, 'text: "00:00:01'), ['data.subtitles.0.text']);

  // 紧凑 JSON（冒号后没空格）也能搜
  assert.deepEqual(await search(s, '"text":"00:00:01'), ['data.subtitles.0.text']);

  // 从 JSON 文本里连尾部逗号一起复制也能命中
  assert.deepEqual(
    await search(s, '"text": "00:00:01,000 --> 00:00:03,000",'),
    ['data.subtitles.0.text']
  );

  // 裸冒号：所有带 key 的节点行都可见冒号，不再只有值里带冒号的才能搜到
  const colonPaths = await search(s, ':');
  assert.ok(colonPaths.includes('data.subtitles.0.text'), '裸冒号应命中 text 节点');
  assert.ok(colonPaths.includes('data'), '裸冒号应命中带 key 的容器节点');
  assert.ok(colonPaths.includes('data.subtitles.2.content'));

  // 值里自带的冒号（时间码 / 全角冒号）原样命中
  assert.deepEqual(await search(s, '00:00:04'), ['data.subtitles.1.text']);
  assert.deepEqual(await search(s, '第二句：'), ['data.subtitles.1.content']);

  // 容器行的 `data: {` 也属于可见文本
  assert.ok((await search(s, 'data: {')).includes('data'));

  // 不存在的带冒号搜索词仍是 0 条
  assert.deepEqual(await search(s, '不存在: "无"'), []);

  // 原有不带标点的搜索与多命中切换不变
  assert.deepEqual(await search(s, '字幕'), ['data.subtitles.0.content']);
  s.nextMatch();
  await nextTick();
  assert.equal(s.jt.currentPath, 'data.subtitles.0.content');
});

test('lineHighlightParts：跨 key / 冒号 / value 的命中三段都高亮', () => {
  const rawTime = '00:00:01,000 --> 00:00:03,000';
  const hl = lineHighlightParts({
    label: 'text',
    valueText: JSON.stringify(rawTime),
    rawValue: rawTime,
    keyword: 'text: "00:00:01',
  });
  assert.ok(hl && hl.hit);
  assert.equal(joinedHits(hl.labelParts), 'text');
  assert.equal(joinedHits(hl.colonParts), ': ');
  assert.equal(joinedHits(hl.valueParts), '"00:00:01');

  // 从 JSON 文本复制的带引号 key：引号本身不显示，但 key、冒号、值都要亮
  const quoted = lineHighlightParts({
    label: 'text',
    valueText: JSON.stringify(rawTime),
    rawValue: rawTime,
    keyword: '"text": "00:00:01',
  });
  assert.ok(quoted && quoted.hit);
  assert.equal(joinedHits(quoted.labelParts), 'text');
  assert.equal(joinedHits(quoted.colonParts), ': ');
  assert.equal(joinedHits(quoted.valueParts), '"00:00:01');

  // 裸冒号只亮冒号，不误亮 key / value
  const colonOnly = lineHighlightParts({
    label: 'text',
    valueText: '"abc"',
    rawValue: 'abc',
    keyword: ':',
  });
  assert.equal(joinedHits(colonOnly.labelParts), '');
  assert.equal(joinedHits(colonOnly.colonParts), ':');
  assert.equal(joinedHits(colonOnly.valueParts), '');

  // JSON 转义后的值：从 JSON 文本复制带反斜杠引号的串，高亮片段就是搜索词本身
  const rawQuoted = 'He said "hi"';
  const escaped = lineHighlightParts({
    label: 'text',
    valueText: JSON.stringify(rawQuoted),
    rawValue: rawQuoted,
    keyword: 'He said \\"hi\\"',
  });
  assert.ok(escaped && escaped.hit);
  assert.equal(joinedHits(escaped.valueParts), 'He said \\"hi\\"');

  // 原文带引号的搜索仍按原值切片高亮（原有行为不变）
  const rawHit = lineHighlightParts({
    label: 'text',
    valueText: `"${rawQuoted}"`,
    rawValue: rawQuoted,
    keyword: 'He said "hi"',
  });
  assert.equal(joinedHits(rawHit.valueParts), 'He said "hi"');
});

test('消息内容的冒号：全半角等价、忽略空白与换行、零宽字符不挡匹配', async () => {
  const msgBody = JSON.stringify({
    code: 0,
    data: {
      messages: [
        { content: '时间：12:34，开始播放。' },
        { content: '字幕: 你好，世界！' },
        { content: '第一行\n时间: 12:34\n第三行' },
        { content: '零宽\u200b冒号:测试' },
      ],
    },
  });
  const props = reactive({
    response: { status: 200, statusText: 'OK', time: 1, size: msgBody.length, headers: [], body: msgBody },
    sending: false, error: '', cancelled: false, assertions: [], extracts: [], writes: [],
    scriptRan: false, consoleEntries: [], consoleDropped: 0, consoleReveal: 0,
  });
  const s = ResponsePanel.setup(props, { emit: () => {} });
  const paths = async (kw) => search(s, kw);

  // 全角冒号的消息：用半角冒号、不带空格也能搜到
  assert.deepEqual(await paths('时间:12:34'), ['data.messages.0.content', 'data.messages.2.content']);
  // 反过来用全角冒号搜也命中（含带空格写法）
  assert.deepEqual(await paths('时间：12:34'), ['data.messages.0.content', 'data.messages.2.content']);
  assert.deepEqual(await paths('时间 ： 12:34'), ['data.messages.0.content', 'data.messages.2.content']);

  // 冒号后带空格的消息：搜索词带不带空格都命中
  assert.deepEqual(await paths('字幕:你好'), ['data.messages.1.content']);
  assert.deepEqual(await paths('字幕： 你好'), ['data.messages.1.content']);

  // 消息里有换行：跨行搜索时忽略换行
  assert.deepEqual(await paths('第一行时间:12:34第三行'), ['data.messages.2.content']);
  assert.deepEqual(await paths('对白'), []);

  // 消息里夹着零宽字符也能命中
  assert.deepEqual(await paths('零宽冒号:测试'), ['data.messages.3.content']);

  // 高亮映射回原文：用半角/无空格搜索全角冒号的消息，亮出来的仍是原文里的那段
  const hl = lineHighlightParts({
    label: 'content',
    valueText: '"时间：12:34，开始播放。"',
    rawValue: '时间：12:34，开始播放。',
    keyword: '时间:12:34',
  });
  assert.ok(hl && hl.hit);
  assert.equal(joinedHits(hl.valueParts), '时间：12:34');

  // 跨换行命中时，高亮覆盖原文里的换行
  const multi = lineHighlightParts({
    label: 'content',
    valueText: '"第一行\n时间: 12:34\n第三行"',
    rawValue: '第一行\n时间: 12:34\n第三行',
    keyword: '第一行时间:12:34',
  });
  assert.ok(multi && multi.hit);
  assert.equal(joinedHits(multi.valueParts), '第一行\n时间: 12:34');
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
