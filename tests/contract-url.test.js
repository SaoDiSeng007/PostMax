// ---------------------------------------------------------------------------
// 前后端契约测试：URL 组装（finalUrl / requestInfo）
//
// 后端 final_url 是「实际发出去的地址」的唯一实现，前端 api.js 的 finalUrl
// 必须与它逐字一致：两边算出两个地址时，同一段签名脚本在「单独运行」和
// 「实际发送」时会签出两个值，一个通一个不通。
//
// 和后端共用 tests/fixtures/contract-url.json：这里用前端 api.js 跑一遍，
// 把结果写成 JSON（由 CONTRACT_JS_URL_OUT 指定路径），
// Python 端 tests/test_contract_url.py 读取同一份结果逐条比对。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { finalUrl, queryRowsFromUrl, requestInfo, splitUrlParts, withUrlQuery } from '../frontend/js/api.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/contract-url.json', import.meta.url), 'utf8')
);

const outputs = fixture.cases.map((c) => ({
  finalUrl: finalUrl(c.request, c.vars),
  requestInfo: requestInfo(c.request, c.vars),
}));

if (process.env.CONTRACT_JS_URL_OUT) {
  writeFileSync(process.env.CONTRACT_JS_URL_OUT, JSON.stringify({ url: outputs }, null, 2));
}

const byName = (name) => outputs[fixture.cases.findIndex((c) => c.name === name)];

test('路径参数先填上，再做变量替换', () => {
  assert.equal(
    byName('路径参数先填上，再做变量替换').finalUrl,
    'https://api.example.com/users/42/detail'
  );
  assert.equal(
    byName('路径参数的值本身可以写变量').finalUrl,
    'https://api.example.com/users/u-9'
  );
});

test('query 里变量的值带 & 或 # 时必须编码', () => {
  assert.equal(
    byName('query 里的变量值带 & ：必须编码，否则会被读成另一个参数').finalUrl,
    'https://api.example.com/p?q=a%26b'
  );
  assert.equal(
    byName('query 里的变量值带 # ：必须编码，否则后面整段变成 fragment').finalUrl,
    'https://api.example.com/p?q=a%23b'
  );
});

test('query 里变量的值本来就有百分号转义：不能变成二次编码', () => {
  assert.equal(
    byName('query 里的变量值本来就有百分号转义：不能变成二次编码').finalUrl,
    'https://api.example.com/p?q=a%2520b'
  );
});

test('漏配 / 空值的变量：占位符原样留着', () => {
  assert.ok(byName('query 里的变量漏配：占位符原样留着').finalUrl.includes('{{v}}'));
  assert.ok(byName('query 里的变量值为空：占位符原样留着').finalUrl.includes('{{v}}'));
});

test('fragment 不进 query、同样插值不编码：有无 ? 同一条规则', () => {
  const withQ = byName('fragment 同样插值：不编码');
  assert.equal(withQ.finalUrl, 'https://api.example.com/p?q=x%26y#frag-x&y');
  assert.deepEqual(withQ.requestInfo.query, { q: 'x&y' });

  const noQ = byName('fragment 在无 ? 时也插值不编码');
  assert.equal(noQ.finalUrl, 'https://h/p#frag-x&y');
  assert.deepEqual(noQ.requestInfo.query, {});
  assert.equal(noQ.requestInfo.path, '/p');

  const hashRoute = byName('hash 路由带 query 时 fragment 里的变量也插值');
  assert.equal(hashRoute.finalUrl, 'https://h/p?x=1#/orders/42');
  assert.deepEqual(hashRoute.requestInfo.query, { x: '1' });
});

test('# 在 ? 前：fragment 里的 ? 不算参数、不进 path（相对与绝对地址同规则）', () => {
  const abs = byName('fragment 里的问号不算 query（# 在 ? 前）');
  assert.equal(abs.finalUrl, 'https://h/p#frag?x=1&y=2');
  assert.deepEqual(abs.requestInfo.query, {});
  assert.equal(abs.requestInfo.path, '/p');

  const rel = byName('相对地址：fragment 里的问号不算参数也不进 path');
  assert.equal(rel.finalUrl, '/p#frag?x=1');
  assert.deepEqual(rel.requestInfo.query, {});
  assert.equal(rel.requestInfo.path, '/p');

  const relQ = byName('相对地址：query 先截 # 且后面的 ? 留在值里');
  assert.deepEqual(relQ.requestInfo.query, { a: '1?b=2' });
  assert.equal(relQ.requestInfo.path, '/p');

  const relMix = byName('相对地址：query 与 fragment 都有时互不串段');
  assert.equal(relMix.finalUrl, '/p?a=a%26b#f-a&b');
  assert.deepEqual(relMix.requestInfo.query, { a: 'a%26b' });
  assert.equal(relMix.requestInfo.path, '/p');
});

test('三段切分与 query 往返：fragment 原样保留，不把 fragment 里的 ? 当参数', () => {
  assert.deepEqual(splitUrlParts('https://h/p#frag?x=1'), {
    base: 'https://h/p', query: '', hasQuery: false, frag: '#frag?x=1',
  });
  assert.deepEqual(splitUrlParts('https://h/p?a=1#frag?x=2'), {
    base: 'https://h/p', query: 'a=1', hasQuery: true, frag: '#frag?x=2',
  });

  assert.deepEqual(queryRowsFromUrl('https://h/p#frag?x=1'), []);
  assert.deepEqual(queryRowsFromUrl('https://h/p?a=1&b=2#frag?x=3'), [
    { key: 'a', value: '1' }, { key: 'b', value: '2' },
  ]);

  assert.equal(withUrlQuery('https://h/p#frag', 'a=1'), 'https://h/p?a=1#frag');
  assert.equal(withUrlQuery('https://h/p?a=1#frag', 'b=2'), 'https://h/p?b=2#frag');
  assert.equal(withUrlQuery('https://h/p?a=1#frag', ''), 'https://h/p#frag');
});

test('RequestEditor 参数表回写 URL 走 withUrlQuery，不再 split(\'?\')[0] 丢掉 fragment', () => {
  const editor = readFileSync(
    new URL('../frontend/js/components/RequestEditor.js', import.meta.url),
    'utf8'
  );
  assert.match(editor, /props\.request\.url = withUrlQuery\(props\.request\.url, query\)/);
  const onParams = editor.slice(
    editor.indexOf('function onParamsChange(rows)'),
    editor.indexOf('function onParamsChange(rows)') + 400
  );
  assert.ok(!onParams.includes("split('?')"), 'onParamsChange 里不应再手写 split(\'?\') 切地址');
});
