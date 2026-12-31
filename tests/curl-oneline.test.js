// ---------------------------------------------------------------------------
// 复制 curl 必须是单行：复制到终端 / 脚本 / Windows cmd 里不应带续行符换行。
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCurl, toCurl } from '../frontend/js/curl.js';

test('toCurl 输出单行，方法 / URL / 请求头 / body 齐全且可再解析', () => {
  const req = {
    method: 'POST',
    url: 'https://example.test/api?q=it\'s',
    headers: [
      { key: 'Content-Type', value: 'application/json', enabled: true },
      { key: 'X-Note', value: "it's ok", enabled: true },
      { key: 'X-Disabled', value: 'no', enabled: false },
    ],
    body: '{"a":1,"msg":"你好"}',
  };
  const out = toCurl(req);
  assert.ok(!out.includes('\n'), `不能带换行：${JSON.stringify(out)}`);
  assert.ok(!out.includes('\r'), '不能带回车');
  assert.ok(!out.includes('\\\n'), '不能带续行符');
  assert.ok(out.startsWith("curl -X POST 'https://example.test/api?q=it'\\''s' "), out);
  assert.ok(out.includes("-H 'Content-Type: application/json'"), out);
  assert.ok(out.includes("-H 'X-Note: it'\\''s ok'"), out);
  assert.ok(out.includes(`-d '{"a":1,"msg":"你好"}'`), out);
  assert.ok(!out.includes('X-Disabled'), '停用的请求头不导出');

  const back = parseCurl(out);
  assert.equal(back.method, 'POST');
  assert.equal(back.url, req.url);
  assert.deepEqual(back.headers.map((h) => [h.key, h.value]), [
    ['Content-Type', 'application/json'],
    ['X-Note', "it's ok"],
  ]);
  assert.equal(back.body, req.body);
});

test('toCurl 无请求头 / 无 body 时也是单行', () => {
  const out = toCurl({ method: 'GET', url: 'https://example.test/x' });
  assert.equal(out, "curl -X GET 'https://example.test/x'");
  assert.ok(!out.includes('\n'));
});
