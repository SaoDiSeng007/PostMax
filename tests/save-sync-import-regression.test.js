// ---------------------------------------------------------------------------
// 第 1~3 批修复的前端竞态 / 同步游标 / 历史删除 / 导入回滚回归测试
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);
const { nextTick } = await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = {
  documentElement: { dataset: {} },
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, appendChild() {} }),
};

const { createFakeApi } = await import('./helpers/fake-api.js');
const api = createFakeApi();
globalThis.fetch = api.fetch;

const S = await import('../frontend/js/store.js');
const { pullChanges } = await import('../frontend/js/store/persist.js');
const { importIntoProject } = await import('../frontend/js/store/projectTransfer.js');
const { clearHistory, clearPlanRunHistory } = await import('../frontend/js/store/history.js');

const realFetch = globalThis.fetch;
process.on('exit', () => {
  globalThis.fetch = realFetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonRes = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const makeReq = (id, name, url = '/orig') => ({
  id, name, method: 'GET', url,
  headers: [], params: [], pathParams: [], bodyType: 'none', body: '', bodyForm: [],
  assertions: [], extracts: [], script: '', afterScript: '', scriptDrafts: {},
  dirId: '', sort: 0,
});

beforeEach(async () => {
  api.reset();
  S.state.projects = [
    {
      id: 'p1', name: '项目一', description: '', dirs: [],
      requests: [makeReq('r1', '接口一')], plans: [], planGroups: [], publicScripts: [],
    },
  ];
  S.state.environments = [
    { id: 'e1', projectId: 'p1', name: '默认环境', groups: [{ id: 'g-base', name: '基础配置', vars: [] }], users: [] },
  ];
  S.state.activeProjectId = '';
  S.state.activeEnvId = 'e1';
  S.state.activeUserId = '';
  S.state.tabs = [];
  S.state.planTabs = [];
  S.state.activeTabId = '';
  S.state.history = [];
  S.state.planRuns = {};
  S.syncState.conflict = false;
  S.syncState.conflictReason = '';
  S.syncState.error = '';
  S.syncState.stale = false;
  S.syncState.readOnly = false;
  S.syncState.pending = false;
  api.seedFromState(S.state);
  S.syncState.ready = false;
  await S.loadState();
  await S.openProject('p1');
  await sleep(10);
});

// ------------------------------- 请求保存与乐观锁 -------------------------------

test('PUT 在飞期间又编辑：回来后仍保持脏标记，baseline 只是发出去的快照', async () => {
  S.openRequest('r1');
  const tab = S.state.tabs[0];
  tab.draft.name = '第一次修改';

  let release;
  const gate = new Promise((r) => { release = r; });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    if (String(url).startsWith('/api/requests/r1') && init?.method === 'PUT') {
      return gate.then(() => origFetch(url, init));
    }
    return origFetch(url, init);
  };
  try {
    const saving = S.saveTab(tab.id);
    await sleep(5);
    tab.draft.name = '在飞期间的第二次修改';
    release();
    const ok = await saving;
    assert.equal(ok, true);
    assert.equal(S.tabIsDirty(tab), true, '在飞期间的新输入不能算成已保存');
    assert.equal(tab.baseline.name, '第一次修改', 'baseline 对齐发前快照而不是 live draft');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('远端已把 rev 改到 2 后，本地旧草稿保存发打开时的 baseRev 撞 409，不覆盖远端', async () => {
  S.openRequest('r1');
  const tab = S.state.tabs[0];
  assert.equal(tab.baseRev, 1, '打开时记录 baseRev=1');

  // 远端别的窗口直接把 rev 推到 2
  await fetch('/api/requests/r1', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ request: { ...makeReq('r1', '远端版本') }, baseRev: 1 }),
  });

  tab.draft.name = '本地旧草稿';
  const ok = await S.saveTab(tab.id);
  assert.equal(ok, false, '拿旧 baseRev 保存应失败（409）');
  assert.equal(S.syncState.conflict, true, '撞 409 亮冲突横幅');
  const saved = api.db.projects[0].requests.find((r) => r.id === 'r1');
  assert.equal(saved.name, '远端版本', '远端数据未被旧草稿覆盖');
});

test('保存撞 409 后「保存并关闭」标签页仍保留，草稿不丢', async () => {
  S.openRequest('r1');
  const tab = S.state.tabs[0];
  tab.draft.name = '本地未存草稿';
  api.on('PUT', '/api/requests/r1', () => jsonRes({
    error: '别处改过', code: 'conflict', conflict: true, entity: 'request', current: makeReq('r1', '远端'),
  }, 409));

  S.closeTab(tab.id);
  assert.equal(S.state.confirm.open, true, '脏标签页关闭前弹确认');
  await S.confirmYes();

  assert.equal(S.state.tabs.length, 1, '保存失败标签页不能关');
  assert.equal(S.state.tabs[0].draft.name, '本地未存草稿');
});

// ------------------------------- 环境自动保存 -------------------------------

test('createEnv 新建的环境进入自动保存集合，改值能落盘', async () => {
  const before = S.state.environments.length;
  S.createEnv();
  await S.confirmYes('新建测试环境');
  await sleep(20);
  assert.equal(S.state.environments.length, before + 1, 'createEnv 确认后落库并 push 到本地');
  const env = S.state.environments.find((e) => e.name === '新建测试环境');
  assert.ok(env, '找得到新建的环境');
  if (!env.groups?.length) env.groups = [{ id: 'g-base', name: '基础配置', vars: [] }];
  if (!env.groups[0].vars) env.groups[0].vars = [];
  env.groups[0].vars.push({ key: 'k_new', value: 'hello', enabled: true });
  await nextTick();
  await sleep(20); // 等自动保存 watcher 把这条环境标脏（防抖定时器随后由 flushSave 掐掉立即写）

  const ok = await S.flushSave();
  assert.equal(ok, true);
  const puts = api.calls.filter((c) => c.method === 'PUT' && c.path === `/api/environments/${env.id}`);
  assert.equal(puts.length, 1, `新建环境的编辑应发出一次 PUT 落盘，实际请求：${JSON.stringify(api.calls.map((c) => [c.method, c.path]))}，env.id=${env.id}`);
  const savedBody = puts[0].body.env || puts[0].body;
  assert.equal(savedBody.groups[0].vars.find((v) => v.key === 'k_new')?.value, 'hello');
});

// ------------------------------- 增量拉取游标 -------------------------------

test('本地写返回高 seq 不推进拉取游标 state.sync.seq；applyChanges 过滤自己的回声也不漏别人的变更', async () => {
  // 挂 /api/changes 走 api.db.changes 的真实数据
  api.on('GET', '/api/changes', ({ query }) => {
    const since = Number(query.get('since') || 0);
    const rows = api.db.changes.filter((c) => c.seq > since).slice(0, 500);
    return jsonRes({ changes: rows, latestSeq: api.db.seq, hasMore: false });
  });
  S.state.sync.seq = api.db.seq; // 初始游标对齐（loadState 已设为 boot.seq）

  // 另一个窗口往当前项目加了 3 个目录（直接走后端写，绕过本窗 store 的 syncSeq）
  for (let i = 1; i <= 3; i += 1) {
    await fetch('/api/projects/p1/dirs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `远端目录${i}` }),
    });
  }
  const cursorBefore = S.state.sync.seq;
  assert.equal(cursorBefore, 0, '初始游标还是 0');

  // 本窗口保存接口：拿到全局最新的 seq（>3），旧实现会直接游标跳到该 seq，把 1~3 永远跳过
  S.openRequest('r1');
  const tab = S.state.tabs[0];
  tab.draft.name = '本地改名';
  assert.equal(await S.saveTab(tab.id), true);
  assert.equal(S.state.sync.seq, cursorBefore, '本地写成功不能把拉取游标直接推到写响应 seq');

  // 消费增量：应把别人的 1~3 一并拉到（载入 3 个目录），并跨过自己的回声 seq 4
  api.calls.length = 0;
  await pullChanges();
  assert.deepEqual(
    api.db.projects[0].dirs.map((d) => d.name).sort(),
    S.state.projects[0].dirs.map((d) => d.name).sort()
  );
  assert.equal(S.state.projects[0].dirs.length, 3, '三个远端目录全部同步进本地');
  assert.equal(S.state.sync.seq, api.db.seq, '消费完整批后游标对齐到已消费的最后 seq');

  // 纯自己的回声：不应触发项目重拉（避免刷掉本地环境编辑或误亮 stale）
  S.state.tabs.forEach((t) => { t.savedRev = t.draftRev; });
  // 再产生一笔自己的写并走 syncSeq 记录 ownSeqs
  tab.draft.url = '/second';
  await S.saveTab(tab.id);
  api.calls.length = 0;
  await pullChanges();
  const projGets = api.calls.filter((c) => c.method === 'GET' && c.path === '/api/projects/p1');
  assert.equal(projGets.length, 0, '只含自己写回声的增量批次不应重拉项目整包');
});

test('分页 hasMore 时游标按每批末尾 seq 推进，不直接跳到 latestSeq', async () => {
  S.state.sync.seq = 5;
  const seenAtSecondPage = [];
  api.on('GET', '/api/changes', ({ query }) => {
    const since = Number(query.get('since') || 0);
    if (since === 5) {
      return jsonRes({
        changes: [
          { seq: 6, entity: 'dir', entityId: 'd-x', projectId: 'p-other', op: 'upsert', at: 6 },
          { seq: 10, entity: 'dir', entityId: 'd-y', projectId: 'p-other', op: 'upsert', at: 10 },
        ],
        latestSeq: 25,
        hasMore: true,
      });
    }
    seenAtSecondPage.push(S.state.sync.seq);
    return jsonRes({
      changes: [{ seq: 12, entity: 'prefs', entityId: 'prefs', projectId: '', op: 'upsert', at: 12 }],
      latestSeq: 25,
      hasMore: false,
    });
  });

  await pullChanges();
  assert.deepEqual(seenAtSecondPage, [10], '拉第二页前游标停在第一批末尾 10，而不是跳到 latestSeq=25');
  assert.equal(S.state.sync.seq, 12, '最终游标停在最后消费的变更 12，不盲目跳 latestSeq=25');
});

// ------------------------------- 历史假删除 -------------------------------

test('clearHistory：DELETE 失败时本地历史保留，成功后才清本地', async () => {
  S.state.history = [{ id: 'h1', projectId: 'p1', at: 1, url: '/a' }];
  S.state.activeHistoryId = 'h1';
  api.on('DELETE', '/api/history', () => jsonRes({ error: '磁盘写入失败' }, 500));

  clearHistory();
  await S.confirmYes();
  await sleep(10);
  assert.equal(S.state.history.length, 1, '后端删除失败不能假删本地历史');
  assert.equal(S.syncState.error, '磁盘写入失败');

  api.on('DELETE', '/api/history', () => jsonRes({ ok: true, removed: 1 }));
  clearHistory();
  await S.confirmYes();
  await sleep(10);
  assert.equal(S.state.history.length, 0, '后端成功后本地才清掉');
  assert.equal(S.state.activeHistoryId, '');
});

test('clearPlanRunHistory：DELETE 失败保留本地运行记录', async () => {
  const proj = S.state.projects[0];
  proj.plans = [{ id: 'pl1', name: '方案1', steps: [], groupId: '', sort: 0 }];
  S.state.planRuns = { pl1: [{ at: 12345, status: 'passed' }] };
  api.on('DELETE', '/api/plan-runs', () => jsonRes({ error: '任务繁忙' }, 500));

  clearPlanRunHistory();
  await S.confirmYes();
  await sleep(10);
  assert.ok(S.state.planRuns.pl1, '后端拒绝时本地运行记录保留');
});

// ------------------------------- 导入失败回滚 -------------------------------

test('importIntoProject 后端失败时回滚项目树和环境，不留下半截合并结果', async () => {
  const proj = S.state.projects[0];
  const dirsBefore = JSON.stringify(proj.dirs);
  const envsBefore = JSON.stringify(S.state.environments);
  api.on('PUT', '/api/projects/p1/content', () => jsonRes({ error: '服务忙' }, 503));

  await assert.rejects(importIntoProject({
    project: {
      name: '项目一',
      dirs: [{ id: 'dx', name: '导入目录', parentId: '', sort: 0 }],
      requests: [makeReq('rx', '导入请求')],
      plans: [], planGroups: [], publicScripts: [],
    },
    environments: [{ id: 'ex', name: '导入环境', groups: [], users: [] }],
  }, 'p1'));

  assert.equal(JSON.stringify(proj.dirs), dirsBefore);
  assert.equal(JSON.stringify(S.state.environments), envsBefore);
});

test('exportProject 导出非激活项目：从后端拉完整树和完整环境，不导出空壳摘要', async () => {
  const fullP2 = {
    id: 'p2', name: '非激活项目', description: '',
    dirs: [{ id: 'd-p2', name: '目录A', parentId: '', sort: 0 }],
    requests: [], // 0 个请求但有目录和方案：旧逻辑不会触发 loadProjectData
    plans: [{ id: 'pl-p2', name: '方案P2', envId: 'e-p2', groupId: '', steps: [], sort: 0 }],
    planGroups: [], publicScripts: [{ id: 'ps-p2', name: '公共脚本', script: 'pm.test("x", ()=>{})' }],
  };
  const fullEnvP2 = {
    id: 'e-p2', projectId: 'p2', name: 'p2环境', rev: 1,
    groups: [{ id: 'g1', name: '基础配置', vars: [{ key: 'token', value: 'secret-123', enabled: true }] }],
    users: [{ id: 'u1', name: '默认', vars: [{ key: 'u', value: '1', enabled: true }] }],
  };
  // 先把完整数据灌进假后端，再把前端会话改成列表页摘要缓存
  api.seedFromState({
    projects: [...S.state.projects, fullP2],
    environments: [...S.state.environments, fullEnvP2],
    activeProjectId: 'p1', activeEnvId: 'e1', activeUserId: '', prefs: {},
  });
  S.state.activeProjectId = 'p1';
  S.state.projects.push({
    id: 'p2', name: '非激活项目', description: '', counts: { requests: 0, plans: 1 },
    dirs: [], requests: [], plans: [], planGroups: [], publicScripts: [], rev: 1,
  });
  S.state.environments.push({ id: 'e-p2', projectId: 'p2', name: 'p2环境', rev: 1 });

  const blobs = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origBody = globalThis.document.body;
  globalThis.document.body = { appendChild() {}, removeChild() {} };
  document.createElement = () => ({ click() {}, style: {} });
  URL.createObjectURL = (b) => { blobs.push(b); return 'blob:test'; };
  URL.revokeObjectURL = () => {};
  try {
    await S.exportProject('p2');
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    globalThis.document.body = origBody;
  }

  assert.equal(blobs.length, 1, '导出应触发一次下载');
  const payload = JSON.parse(await blobs[0].text());
  assert.equal(payload.project.dirs.length, 1, '目录完整导出');
  assert.equal(payload.project.plans.length, 1, '方案完整导出');
  assert.equal(payload.project.publicScripts.length, 1);
  assert.equal(payload.environments.length, 1);
  assert.equal(payload.environments[0].groups[0].vars.find((v) => v.key === 'token')?.value, 'secret-123', '环境变量不能丢成空数组');
  assert.equal(payload.environments[0].users[0].vars[0].value, '1');
  // 顺带确认没有为了导出而切走当前激活项目
  assert.equal(S.state.activeProjectId, 'p1');
});
