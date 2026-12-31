// ---------------------------------------------------------------------------
// 词表 == 沙箱实际暴露的 API
//
// scriptApi.js 是补全和页脚提示的来源，它说的东西必须和真正的执行环境
// （backend/engine/sandbox.js + Python quickjs，见 backend/engine/scripts.py）
// 一致。前端已经没有 Web Worker 版的脚本沙箱，所以这里通过 quickjs-bridge
// 直接调用后端同一个沙箱进程（每个脚本一个新 Context，和后端同一条路径），
// 让一段探测脚本从沙箱内部把 env / console / pm / response / request / CryptoJS
// 的成员列出来，再和词表逐项对。
//
// CryptoJS 是真加载进 Context 的，不是假的桩 —— 词表里写 CryptoJS.enc.Utf8，
// 这里就真去问 CryptoJS 有没有。
// ---------------------------------------------------------------------------

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { SCRIPT_API, SCRIPT_HINTS } from '../frontend/js/scriptApi.js';
import { lookupApiPath } from '../frontend/js/scriptsuggest.js';
import { startSandbox } from './helpers/quickjs-bridge.js';

const worker = await startSandbox();
if (!worker) {
  console.error('跳过 script-api 测试：找不到可用的 Python quickjs（需要 packaging/.venv 或 PYTHON）');
}
after(() => worker && worker.close());

/** 跑一段只用来问话的脚本，把 console.log 出来的 JSON 解析回来 */
async function probe(sandbox, code, options) {
  const result = await sandbox.run(`console.log(JSON.stringify(${code}))`, options);
  assert.equal(result.ok, true, `探测脚本执行失败：${result.error}`);
  const first = (result.logs || []).find((l) => l.level === 'log');
  assert.ok(first, '探测脚本没有输出');
  return JSON.parse(first.args[0]);
}

const apiNames = (node) => (node.members || []).map((m) => m.name).sort();

test('沙箱里的 env / console / pm 与词表逐项一致', { skip: !worker }, async () => {
  const got = await probe(
    worker,
    `({
      env: Object.keys(env).sort(),
      console: Object.keys(console).sort(),
      pm: Object.keys(pm).sort()
    })`
  );

  assert.deepEqual(got.env, apiNames(SCRIPT_API.env), 'env 的成员和词表对不上');
  assert.deepEqual(got.console, apiNames(SCRIPT_API.console), 'console 的成员和词表对不上');
  assert.deepEqual(got.pm, apiNames(SCRIPT_API.pm), 'pm 的成员和词表对不上');
});

test('pm.environment / pm.variables 确实就是 env 本身（词表里 ref 的根据）', { skip: !worker }, async () => {
  const got = await probe(worker, `({ a: pm.environment === env, b: pm.variables === env })`);
  assert.equal(got.a, true, 'pm.environment 不是 env，词表里的 ref 就错了');
  assert.equal(got.b, true, 'pm.variables 不是 env');
});

test('request 的字段与词表一致，pm.request 是同一份', { skip: !worker }, async () => {
  const fixture = {
    method: 'POST',
    url: 'http://localhost:8000/api/devstatus?a=1',
    host: 'http://localhost:8000',
    path: '/api/devstatus',
    query: { a: '1' },
  };

  const got = await probe(
    worker,
    `({
      keys: Object.keys(request).sort(),
      same: pm.request === request,
      path: request.path,
      query: request.query.a
    })`,
    { request: fixture }
  );

  assert.deepEqual(got.keys, apiNames(SCRIPT_API.request), 'request 的字段和词表对不上');
  assert.equal(got.same, true, 'pm.request 不是同一份 request');
  assert.equal(got.path, '/api/devstatus');
  assert.equal(got.query, '1');
});

test('没传 request 时给空壳，脚本读字段不会 TypeError', { skip: !worker }, async () => {
  const got = await probe(worker, `({ path: request.path, method: request.method, has: typeof request.query })`);
  assert.equal(got.path, '');
  assert.equal(got.method, '');
  assert.equal(got.has, 'object');
});

test('后置拿到的 response 字段与词表一致', { skip: !worker }, async () => {
  const got = await probe(
    worker,
    'Object.keys(response).sort()',
    { response: { status: 200, statusText: 'OK', time: 12, size: 34, headers: [], body: '{}' } }
  );
  assert.deepEqual(got, apiNames(SCRIPT_API.response), 'response 的字段和词表对不上');
});

test('前置脚本里没有 response —— 和词表上的 afterOnly 一致', { skip: !worker }, async () => {
  const got = await probe(worker, `({ type: typeof response })`);
  assert.equal(got.type, 'undefined', '前置不该拿得到 response');

  const flagged = Object.entries(SCRIPT_API)
    .filter(([, node]) => node.afterOnly)
    .map(([name]) => name);
  assert.deepEqual(flagged, ['response'], '只有 response 是「后置才有」，词表标记变了要同步补全');
});

test('CryptoJS 的成员在沙箱里真存在（含 enc.X / lib.X 这种两节的）', { skip: !worker }, async () => {
  const entries = [];
  SCRIPT_API.CryptoJS.members.forEach((m) => {
    if (m.members) {
      m.members.forEach((sub) => {
        entries.push(`[${JSON.stringify(`${m.name}.${sub.name}`)}, typeof CryptoJS.${m.name}.${sub.name}]`);
      });
    } else {
      entries.push(`[${JSON.stringify(m.name)}, typeof CryptoJS.${m.name}]`);
    }
  });

  const got = await probe(worker, `Object.fromEntries([${entries.join(',')}])`);
  const missing = Object.entries(got)
    .filter(([, type]) => type === 'undefined')
    .map(([name]) => name);

  assert.deepEqual(missing, [], '词表里承诺了沙箱里没有的 CryptoJS 成员');
});

test('词表里的根对象在沙箱里都拿得到', { skip: !worker }, async () => {
  const roots = Object.keys(SCRIPT_API);
  const got = await probe(worker, `Object.fromEntries(${JSON.stringify(roots)}.map(function (n) { return [n, eval('typeof ' + n)]; }))`);
  Object.entries(got).forEach(([name, type]) => {
    // response 只在后置存在，单独有测试管，这里跳过
    if (SCRIPT_API[name].afterOnly) return;
    assert.notEqual(type, 'undefined', `词表里写了根对象 ${name}，沙箱里却没有`);
  });
});

test('页脚提示里的每个写法都查得到（根和成员都在词表里）', { skip: !worker }, () => {
  const all = [...SCRIPT_HINTS.pre, ...SCRIPT_HINTS.post];
  all.forEach((hint) => {
    const path = hint.split('(')[0].trim();
    assert.ok(lookupApiPath(path), `页脚教人写 ${hint}，但词表里查不到 ${path}`);
  });
});

// ---------------------------------------------------------------------------
// 取响应里的值：四种写法都得能用
//
// 用户是从 Postman / Apifox 搬脚本过来的，手底下默认就是 response.json().token。
// 早先 response.json 只是个 getter，这种写法当场抛 TypeError，整段后置脚本中断，
// 后面所有 env.set 一条都不执行 —— 界面上只有一行不显眼的红字，现象就是
// 「变量一个都没写进去」。所以这四种写法各钉一条，少一种就会有人踩。
// ---------------------------------------------------------------------------
const fixtureResponse = { status: 200, statusText: 'OK', time: 12, size: 34, headers: [], body: '{"token":"abc","n":42}' };

test('response.json() 可调用（Postman 写法）', { skip: !worker }, async () => {
  const out = await worker.run(`env.set('t', response.json().token)`, { response: fixtureResponse });
  assert.equal(out.ok, true, `调用失败：${out.error}`);
  assert.equal(out.changes.t, 'abc');
});

test('response.json.token 属性访问仍然可用（老脚本不能废）', { skip: !worker }, async () => {
  const out = await worker.run(`env.set('t', response.json.token)`, { response: fixtureResponse });
  assert.equal(out.ok, true);
  assert.equal(out.changes.t, 'abc');
});

test('response.data.token 和 response.text() 可用', { skip: !worker }, async () => {
  const out = await worker.run(
    `env.set('a', response.data.token); env.set('b', response.text().slice(0, 8));`,
    { response: fixtureResponse }
  );
  assert.equal(out.ok, true);
  assert.equal(out.changes.a, 'abc');
  assert.equal(out.changes.b, '{"token"');
});

test('body 不是 JSON 时 json() 给 null、不抛错，脚本能继续跑', { skip: !worker }, async () => {
  const out = await worker.run(
    `env.set('a', response.json() === null ? 'null' : 'obj'); env.set('b', 'still-here');`,
    { response: { ...fixtureResponse, body: 'not json' } }
  );
  assert.equal(out.ok, true, `不该抛错：${out.error}`);
  assert.equal(out.changes.a, 'null');
  assert.equal(out.changes.b, 'still-here');
});

// pm.response：Postman 后置脚本的标准写法，搬过来的脚本十有八九是这么写的
test('pm.response 在后置脚本里指向同一份响应', { skip: !worker }, async () => {
  const out = await worker.run(`env.set('t', pm.response.json().token)`, { response: fixtureResponse });
  assert.equal(out.ok, true, `pm.response 用不了：${out.error}`);
  assert.equal(out.changes.t, 'abc');
});

test('前置脚本读 pm.response 报的是人话，不是 undefined 崩', { skip: !worker }, async () => {
  const out = await worker.run(`env.set('t', pm.response.status)`, {});
  assert.equal(out.ok, false);
  assert.match(out.error, /后置脚本/);
});
