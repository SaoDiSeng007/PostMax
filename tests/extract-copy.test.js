// ---------------------------------------------------------------------------
// 提取结果要能一键复制
//
// 以前响应区的提取页只把值摆出来，想拿去用只能拖鼠标选中再 Ctrl+C ——
// 长 token 一拖就多选/少选。现在一行一个「复制」，点哪个复制哪个，
// 不做勾选、不批量（用户要的就是「哪一个」）。
//
// 盯住三件事：
//   1. 复制的是这一行的**值**，不是变量名、也不是别的行；
//   2. 对象值按 JSON 给（和界面上看到的一致）；
//   3. 复制失败要有提示，不能点了没反应。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// node 不认 index.html 的 importmap，'vue' 要走同一个 loader 指到 vendor
register('./vue-loader.mjs', import.meta.url);

/** 剪贴板写成功的记录；组件调 copyText 时往里落一条 */
const clips = [];
Object.defineProperty(globalThis, 'navigator', {
  value: { clipboard: { writeText: async (text) => clips.push(text) } },
  configurable: true,
});
globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  isSecureContext: true,
  addEventListener() {},
  removeEventListener() {},
};

const { reactive } = await import('vue');
const ResponsePanel = (await import('../frontend/js/components/ResponsePanel.js')).default;

const src = readFileSync(
  fileURLToPath(new URL('../frontend/js/components/ResponsePanel.js', import.meta.url)),
  'utf8'
);

const panel = () => {
  const extractPane = src.slice(
    src.indexOf('<template v-else-if="tab === \'extract\'">'),
    src.indexOf('<template v-else>', src.indexOf('<template v-else-if="tab === \'extract\'">'))
  );
  return extractPane;
};

function setup(extracts) {
  const props = reactive({
    response: { status: 200, statusText: 'OK', time: 1, size: 2, headers: [], body: '{"a":1}' },
    sending: false, error: '', cancelled: false, assertions: [], extracts, writes: [],
    scriptRan: false, consoleEntries: [], consoleDropped: 0, consoleReveal: 0,
  });
  return ResponsePanel.setup(props, { emit: () => {} });
}

test('一行一个复制按钮，点哪行复制哪行的值', async () => {
  const extracts = [
    { key: 'token', ok: true, value: 'abc123', from: 'body', path: 'data.token' },
    { key: 'uid', ok: true, value: 42, from: 'body', path: 'data.uid' },
  ];
  const s = setup(extracts);

  clips.length = 0;
  await s.copyExtractValue(extracts[1], 1);
  assert.deepEqual(clips, ['42'], '只复制点中的那一条，数字按文本给');
  assert.equal(s.copiedExtract.value, 'x1', '闪的是刚点的那一行');

  await s.copyExtractValue(extracts[0], 0);
  assert.deepEqual(clips, ['42', 'abc123']);
  assert.equal(s.copiedExtract.value, 'x0', '同时只有一行亮着');
});

test('对象值按 JSON 复制，拿到别处能直接用', async () => {
  const extracts = [{ key: 'user', ok: true, value: { id: 7, name: 'n' }, from: 'body', path: 'data' }];
  const s = setup(extracts);

  clips.length = 0;
  await s.copyExtractValue(extracts[0], 0);
  assert.deepEqual(clips, ['{"id":7,"name":"n"}']);
});

test('复制失败要有提示，不能点了没反应', async () => {
  const prev = globalThis.navigator.clipboard.writeText;
  globalThis.navigator.clipboard.writeText = async () => {
    throw new Error('没权限');
  };
  globalThis.document = {
    createElement: () => ({ style: {}, setAttribute() {}, select() {} }),
    body: { appendChild() {}, removeChild() {} },
    execCommand: () => false,
  };

  const extracts = [{ key: 'token', ok: true, value: 'abc', from: 'body', path: 'data.token' }];
  const s = setup(extracts);
  await s.copyExtractValue(extracts[0], 0);

  assert.match(s.copyError.value, /自动复制失败/);
  assert.match(s.copyError.value, /token/, '提示里点名是哪个变量，多个变量时能对上号');

  delete globalThis.document;
  globalThis.navigator.clipboard.writeText = prev;
});

test('提取页只做「单选式」复制：没有勾选框，也没有批量复制', () => {
  const pane = panel();
  assert.ok(pane.length > 0, '提取页的模板要抠得出来');
  assert.doesNotMatch(pane, /type="checkbox"/, '不需要多选');
  assert.doesNotMatch(pane, /复制全部|复制所有/, '要哪个复制哪个，不做批量');
  assert.match(pane, /v-for="\(x, i\) in extracts"[\s\S]*copyExtractValue\(x, i\)/, '复制按钮在每一行里');
  assert.match(pane, /copiedExtract === 'x' \+ i/, '每行各自闪「已复制」');
});
