// ---------------------------------------------------------------------------
// 请求 body 的变量替换：发送 / 「复制为 curl」必须是同一份
//
// 起因是一句「历史记录里，body 无法获取环境变量」。顺着查下来是两处：
//   1. 历史预览给 body 跑 JSON 校验，拿现在的环境判当时的 {{变量}}，Body 页签
//      挂着一句红字「变量未赋值」—— 预览本来就说好不判变量（URL / 漏配告示 / 脚本
//      三处都放行了，只有这里漏了）。见 history-detail.test.js。
//   2. 「复制为 curl」把 request.body 原文塞进去：URL 和请求头都换成了真值，
//      body 还是 {{token}}；表单请求的 body 根本不在 request.body 里，导出来连
//      数据都不带。这里钉住「发送和 curl 用的是同一个 buildBody」。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildBody, send } from '../frontend/js/api.js';

const VARS = { token: 'T0K', n: '42', baseUrl: 'https://a.test/' };

/** 一份最小的请求 */
const req = (patch = {}) => ({
  id: 'r1',
  name: 'n',
  method: 'POST',
  url: '{{baseUrl}}/x',
  headers: [],
  params: [],
  pathParams: [],
  bodyType: 'json',
  body: '',
  bodyForm: [],
  script: '',
  afterScript: '',
  assertions: [],
  extracts: [],
  ...patch,
});

// ---------------------------------------------------------------------------
// 一、buildBody 自己
// ---------------------------------------------------------------------------

test('JSON：变量替换、字符串自动补引号、// 注释去掉', () => {
  const body = buildBody(
    req({
      body: [
        '// 登录',
        '{',
        '  "account": {{token}},', // 裸占位符 → 字符串要补引号
        '  "n": {{n}},', // 合法数字 → 原样
        '  "quoted": "{{token}}"', // 两侧已有引号 → 只换值
        '}',
      ].join('\n'),
    }),
    VARS
  );

  assert.deepEqual(JSON.parse(body), { account: 'T0K', n: 42, quoted: 'T0K' });
  assert.ok(!body.includes('//'), '注释不能发给服务端');
});

test('纯文本 / XML：按原样替换，取不到的占位符留着', () => {
  assert.equal(buildBody(req({ bodyType: 'text', body: 'token={{token}}' }), VARS), 'token=T0K');
  assert.equal(
    buildBody(req({ bodyType: 'xml', body: '<a>{{token}}</a><b>{{missing}}</b>' }), VARS),
    '<a>T0K</a><b>{{missing}}</b>'
  );
});

test('表单：以键值表为准，拼成 urlencoded，停用行不算', () => {
  const body = buildBody(
    req({
      bodyType: 'form',
      // 表单的真相是这张表：request.body 是空的，curl 以前就是在这儿丢的 body
      body: '',
      bodyForm: [
        { enabled: true, key: 'token', value: '{{token}}' },
        { enabled: true, key: '名字', value: '张 三' },
        { enabled: false, key: 'debug', value: '1' },
      ],
    }),
    VARS
  );

  assert.equal(body, `token=T0K&${encodeURIComponent('名字')}=${encodeURIComponent('张 三')}`);
});

// ---------------------------------------------------------------------------
// 二、发送走的就是它
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

test('send 提交的 body 与 buildBody 一致（以后加规则只改一处）', async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({
        status: 200,
        statusText: 'OK',
        headers: [],
        body: '{}',
        time: 1,
        size: 2,
        request: { url: 'https://a.test/x', method: 'POST', headers: [], body: '' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  const request = req({ body: '{ "token": {{token}} }' });
  await send(request, VARS, {});

  assert.equal(sent.length, 1);
  assert.equal(sent[0].body, buildBody(request, VARS));
  assert.equal(sent[0].url, 'https://a.test/x');
});

// ---------------------------------------------------------------------------
// 三、接线：复制为 curl 也得用它
// ---------------------------------------------------------------------------

test('复制为 curl 用 buildBody，不再递 body 原文', () => {
  const editor = readFileSync(
    new URL('../frontend/js/components/RequestEditor.js', import.meta.url),
    'utf8'
  );

  assert.match(editor, /import \{[\s\S]*?\bbuildBody\b[\s\S]*?\} from '\.\.\/api\.js';/);
  assert.match(editor, /body: buildBody\(props\.request, props\.vars\)/);
  // 原文那条路必须断掉，否则表单请求仍然导不出 body
  assert.ok(!/body: props\.request\.body,/.test(editor));
});
