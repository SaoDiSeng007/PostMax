// ---------------------------------------------------------------------------
// 多窗口：载入磁盘之后不该再写回去
//
// 两个窗口开着，A 改了环境变量，B 收到「磁盘比这一页新」。B 点「载入磁盘上的」——
// 如果这次载入自己又发一次 PUT（内容一个字节都没变），revision 就会往前推一格，
// A 那边立刻又亮起同一条提示，A 点完再推一格…… 两个窗口互相要求对方重新载入，
// 永远停不下来。
//
// 根因是 applyState 整份替换：每个持久字段都被重新赋值，深度 watcher 一律当成
// 「用户改了」，跟着排一次自动保存。这里钉住两件事 —— 载入之后不写盘、也没有
// 「未保存」；以及对照组（真的改了 state）确实会写，否则前面那个 0 只能说明
// watcher 整条链路根本没通。
//
// 需要 DOM 桩 + vue（见 tests/vue-loader.mjs 的说明）。跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);

await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
// 刻意不给 document.addEventListener：startPersistence 据此判断「是不是真浏览器」，
// 没有它就不起那圈 30 秒的 meta 轮询 —— 测试跑完进程才退得掉
globalThis.document = { documentElement: { dataset: {} } };

const json = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});

/** 假后端：一份「磁盘上的存档」+ 一个 PUT 记录本 */
const puts = [];
let disk = {
  version: 1,
  revision: 5,
  keyRevisions: {
    projects: 1,
    environments: 3,
    activeEnvId: 1,
    activeUserId: 1,
    settings: 1,
    history: 1,
    planRuns: 1,
  },
  projects: [],
  environments: [],
  activeEnvId: '',
  activeUserId: '',
  settings: {},
  history: [],
  planRuns: {},
};
let mtime = '1000';

globalThis.fetch = async (url, opts = {}) => {
  const method = (opts.method || 'GET').toUpperCase();
  if (url === '/api/state/meta') return json({ revision: disk.revision, mtime });
  // 必须给新对象：同一个引用赋回去，Vue 判定「没变」，watcher 根本不触发 ——
  // 那样这个测试就成了永远绿的摆设
  if (url === '/api/state' && method === 'GET') return json(JSON.parse(JSON.stringify(disk)));
  if (url === '/api/state' && method === 'PUT') {
    const body = JSON.parse(opts.body);
    puts.push(body);
    disk = { ...disk, ...body, revision: disk.revision + 1 };
    mtime = String(Number(mtime) + 1);
    return json({ revision: disk.revision, keyRevisions: disk.keyRevisions, mtime });
  }
  return json({}, 404);
};

const S = await import('../frontend/js/store.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('载入磁盘之后不再把同一份数据写回去', async () => {
  await S.loadState();
  // loadState 在空存档时会主动写一次（让数据文件落地），那不算数
  puts.length = 0;

  // 另一个窗口刚改过：盘上已经是第 5 版，这一页停在旧版
  S.syncState.stale = true;
  S.syncState.remoteRevision = 5;

  await S.reloadFromDisk();
  await sleep(800);

  assert.equal(puts.length, 0, '载入磁盘不该产生任何写入 —— 那一笔会让对面窗口又亮起「过期」');
  assert.equal(S.syncState.pending, false, '载入完不该显示「未保存」');
  assert.equal(S.syncState.stale, false, '刚载入的就是盘上那份，不该还标着过期');
  assert.equal(S.syncState.revision, disk.revision, '载入后手里的版本号要和盘上一致');
});

test('对照：真的改了数据仍然会写盘', async () => {
  const before = puts.length;
  S.state.environments = [{ id: 'probe', name: 'probe', groups: [], users: [] }];
  await sleep(800);

  assert.equal(puts.length - before, 1, '用户真改了东西必须写 —— 否则上面那个 0 说明不了任何问题');
  assert.equal(S.syncState.pending, false, '写完了不该还挂着未保存');
});
