// ---------------------------------------------------------------------------
// 项目包导入落库（frontend/js/store/projectTransfer.js / projectImport.js /
// openapiImport.js）
//
// 这些是「用户点导入之后真正改 state」的那一段：
//   · 导出再导入：所有会互相引用的 id 换新、引用跟着重指（方案步骤 sourceId、
//     步骤里的请求副本、公共脚本引用、目录父子、方案目录）
//   · 并入当前项目：按名字匹配复用 id、只增不删、同一份包导两遍不堆重复、
//     不是当前项目的运行记录 / 历史只进后端文件、本地方案的环境引用不被清掉
//   · 入口：拿错文件报得清楚、导入完弹摘要、覆盖到的标签页跟着刷新
//   · OpenAPI：预览 → 确认落库（自家文档按目录层级还原、外来文档包一层外壳、
//     重复导入不堆重复项、内嵌环境写进环境变量页并选中）
//
// 用假 fetch，不依赖真实后端。跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);
await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
globalThis.document = { documentElement: { dataset: {} } };

// ------------------------------- 假后端 -------------------------------

const calls = [];
let fetchImpl = null;
const mockHistory = [];
const mockRuns = [];
let mockHSeq = 0;

const mergeMockRecords = (body) => {
  let historyAdded = 0;
  let runsAdded = 0;
  for (const row of body.history || []) {
    const pid = row.projectId || body.project?.id || '';
    const rid = row.request?.id || row.requestId || '';
    if (mockHistory.some((h) => h.projectId === pid && h.at === row.at && (h.request?.id || h.requestId || '') === rid)) continue;
    const copy = JSON.parse(JSON.stringify({ ...row, id: `h-mock-${++mockHSeq}`, projectId: pid }));
    mockHistory.unshift(copy);
    historyAdded += 1;
  }
  for (const [pid, list] of Object.entries(body.planRuns || {})) {
    for (const run of list || []) {
      if (!mockRuns.some((r) => r.planId === pid && r.at === run.at)) {
        mockRuns.push({ ...run, planId: pid });
        runsAdded += 1;
      }
    }
  }
  return { historyAdded, runsAdded };
};

const jsonReply = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

globalThis.fetch = async (url, init = {}) => {
  let body;
  try {
    body = init.body ? JSON.parse(init.body) : undefined;
  } catch {
    body = init.body;
  }
  calls.push({ url: String(url), method: (init.method || 'GET').toUpperCase(), body });
  if (fetchImpl) return fetchImpl(url, init);
  const method = (init.method || 'GET').toUpperCase();
  const u = String(url).split('?')[0];
  if (u === '/api/projects/import' && method === 'POST') {
    const imported = mergeMockRecords(body || {});
    return jsonReply({
      project: { ...(body.project || {}), rev: 1 },
      environments: (body.environments || []).map((e) => ({ ...e, rev: 1 })),
      imported,
      warnings: [],
      seq: 1,
    }, 201);
  }
  if (/^\/api\/projects\/[^/]+\/content$/.test(u) && method === 'PUT') {
    const imported = mergeMockRecords(body || {});
    return jsonReply({
      project: { ...(body.project || {}), rev: 1 },
      environments: (body.environments || []).map((e) => ({ ...e, rev: 1 })),
      imported,
      warnings: [],
      seq: 1,
    });
  }
  if (u === '/api/history' && method === 'GET') {
    const seen = new Set();
    const entries = [...mockHistory, ...state.history].filter((h) => {
      if (seen.has(h.id)) return false;
      seen.add(h.id);
      return true;
    });
    return jsonReply({ entries });
  }
  return jsonReply({ added: 1 });
};

const { state } = await import('../frontend/js/store/base.js');
const T = await import('../frontend/js/store/projectTransfer.js');
const { importProjectFile } = await import('../frontend/js/store/projectImport.js');
const O = await import('../frontend/js/store/openapiImport.js');

// ------------------------------- 夹具 -------------------------------

const envOf = (projectId, over = {}) => ({
  id: 'env-1',
  projectId,
  name: '测试',
  groups: [
    { id: 'g-base', name: '基础配置', vars: [{ key: 'baseUrl', value: 'https://a', enabled: true }] },
  ],
  users: [{ id: 'u-1', name: '张三', vars: [{ key: 'token', value: 't1' }] }],
  ...over,
});

/** 项目包里环境按名字、不带 id / runtime */
const envFile = () => ({
  name: '测试',
  groups: [{ name: '基础配置', vars: [{ key: 'baseUrl', value: 'https://a' }] }],
  users: [{ name: '张三', vars: [{ key: 'token', value: 't1' }] }],
});

/** 带全套引用关系的源项目（id 都是旧机器的样子） */
const sourceProject = () => ({
  id: 'prj-old',
  name: '演示项目',
  dirs: [
    { id: 'dir-1', name: '用户', parentId: '', sort: 0 },
    { id: 'dir-2', name: '详情', parentId: 'dir-1', sort: 1 },
  ],
  requests: [
    {
      id: 'req-1',
      name: '登录',
      method: 'POST',
      url: '{{baseUrl}}/login',
      dirId: 'dir-1',
      sort: 0,
      preScriptId: 'ps-1',
      postScriptId: 'ps-missing',
      scriptDrafts: { 'ps-1': "env.set('x', 1)" },
      headers: [],
      params: [],
      pathParams: [],
      bodyType: 'json',
      body: '{"u":"{{user}}"}',
      bodyForm: [],
      assertions: [],
      extracts: [{ from: 'body', path: 'data.token', to: 'token' }],
      script: '',
      afterScript: '',
    },
    {
      id: 'req-2',
      name: '查用户',
      method: 'GET',
      url: '{{baseUrl}}/users/{{token}}',
      dirId: 'dir-2',
      sort: 1,
      preScriptId: '',
      postScriptId: '',
      scriptDrafts: {},
    },
  ],
  plans: [
    {
      id: 'plan-1',
      name: '主流程',
      groupId: 'pg-1',
      envId: 'env-old',
      userId: 'u-old',
      steps: [
        {
          id: 'step-1',
          sourceId: 'req-1',
          request: {
            id: 'req-1',
            name: '登录',
            method: 'POST',
            dirId: 'dir-1',
            preScriptId: 'ps-1',
            postScriptId: 'ps-missing',
          },
        },
        {
          id: 'step-2',
          sourceId: 'req-2',
          request: { id: 'req-2', name: '查用户', method: 'GET', dirId: 'dir-2' },
        },
      ],
    },
  ],
  planGroups: [{ id: 'pg-1', name: '默认', sort: 0 }],
  publicScripts: [{ id: 'ps-1', name: '公共登录', scope: 'pre', script: "env.set('x', 1)" }],
});

/** 项目包里方案用名字记环境 / 账号，不用 id（v2 格式） */
const wireProject = () => {
  const p = sourceProject();
  p.plans = p.plans.map(({ envId: _e, userId: _u, ...rest }) => ({
    ...rest,
    envName: '测试',
    userName: '张三',
  }));
  return p;
};

const makePayload = (over = {}) => ({
  kind: 'posmax-project',
  version: 2,
  project: wireProject(),
  environments: [envFile()],
  activeEnvName: '测试',
  activeUserName: '张三',
  planRuns: { 'plan-1': [{ at: '2026-01-01T00:00:00Z', status: 'passed' }] },
  history: [{ id: 'h-old', projectId: 'prj-old', at: 1, request: { id: 'req-1', name: '登录' } }],
  warnings: [],
  ...over,
});

const fileOf = (content, name = 'demo.posmax.json') => ({
  name,
  text: async () => (typeof content === 'function' ? content() : content),
});

const projectFileText = (payload = makePayload()) => JSON.stringify(payload);

beforeEach(() => {
  calls.length = 0;
  fetchImpl = null;
  mockHistory.length = 0;
  mockRuns.length = 0;
  state.projects = [];
  state.environments = [];
  state.history = [];
  state.planRuns = {};
  state.planRunCache = {};
  state.tabs = [];
  state.planTabs = [];
  state.activeTabId = '';
  state.activeProjectId = '';
  state.activeRequestId = '';
  state.activeEnvId = '';
  state.activeUserId = '';
  state.confirm = {
    ...state.confirm,
    open: false,
    title: '',
    message: '',
    action: null,
    thirdAction: null,
  };
  O.closeImport();
});

// ---------------------------------------------------------------------------
// cloneProjectWithNewIds：复制成新项目时换 id、重指引用
// ---------------------------------------------------------------------------

test('复制项目：所有会被引用的 id 换新，引用跟着重指', () => {
  const src = sourceProject();
  const { project, planIdMap, requestIdMap } = T.cloneProjectWithNewIds(src);

  assert.notEqual(project.id, src.id);
  assert.ok(project.id.startsWith('prj-'));
  assert.ok(project.dirs.every((d) => d.id.startsWith('dir-')));
  assert.ok(project.requests.every((r) => r.id.startsWith('req-')));
  assert.ok(project.plans.every((p) => p.id.startsWith('plan-')));
  assert.ok(project.planGroups.every((g) => g.id.startsWith('pg-')));
  assert.ok(project.publicScripts.every((s) => s.id.startsWith('ps-')));

  // 目录父子关系指向新 id
  assert.equal(project.dirs[1].parentId, project.dirs[0].id);

  // 请求的目录 / 公共脚本引用跟着换；悬空引用清空
  const req = project.requests[0];
  assert.equal(requestIdMap.get('req-1'), req.id);
  assert.equal(req.dirId, project.dirs[0].id);
  assert.equal(req.preScriptId, project.publicScripts[0].id);
  assert.equal(req.postScriptId, '');

  // 方案：id 换新、方案目录重指、步骤源头与步骤内请求副本一起重指
  const plan = project.plans[0];
  assert.equal(planIdMap.get('plan-1'), plan.id);
  assert.equal(plan.groupId, project.planGroups[0].id);
  assert.equal(plan.steps[0].id !== 'step-1', true);
  assert.equal(plan.steps[0].sourceId, project.requests[0].id);
  assert.equal(plan.steps[0].request.id, project.requests[0].id);
  assert.equal(plan.steps[0].request.dirId, project.dirs[0].id);
  assert.equal(plan.steps[0].request.preScriptId, project.publicScripts[0].id);
  assert.equal(plan.steps[0].request.postScriptId, '');
  assert.equal(plan.steps[1].sourceId, project.requests[1].id);
  assert.equal(plan.steps[1].request.dirId, project.dirs[1].id);

  // 源项目原样不动（深拷）
  assert.equal(src.id, 'prj-old');
  assert.equal(src.dirs[0].id, 'dir-1');
  assert.equal(src.requests[0].id, 'req-1');
  assert.equal(src.requests[0].dirId, 'dir-1');
  assert.equal(src.plans[0].groupId, 'pg-1');
  assert.equal(src.plans[0].steps[0].sourceId, 'req-1');
});

test('复制项目：空项目 / 缺数组字段也能兜底', () => {
  const { project, planIdMap, requestIdMap } = T.cloneProjectWithNewIds({ name: '空' });
  assert.ok(project.id.startsWith('prj-'));
  assert.equal(project.name, '空');
  assert.deepEqual(project.dirs, []);
  assert.deepEqual(project.requests, []);
  assert.deepEqual(project.plans, []);
  assert.deepEqual(project.planGroups, []);
  assert.deepEqual(project.publicScripts, []);
  assert.equal(planIdMap.size, 0);
  assert.equal(requestIdMap.size, 0);
});

// ---------------------------------------------------------------------------
// buildProjectBundle：导出拼包
// ---------------------------------------------------------------------------

test('导出拼包：不存在项目返回 null', () => {
  assert.equal(T.buildProjectBundle('nope'), null);
});

test('导出拼包：自包含 + 摘要计数 + 方案环境按名字 + 只带本项目记录', () => {
  state.projects = [sourceProject(), { id: 'prj-other', name: '别的项目' }];
  state.environments = [
    envOf('prj-old', { id: 'env-old', users: [{ id: 'u-old', name: '张三', vars: [] }] }),
    envOf('prj-other', { id: 'env-9', name: '别的' }),
  ];
  state.activeProjectId = 'prj-old';
  state.activeEnvId = 'env-old';
  state.activeUserId = 'u-old';
  state.planRuns = { 'plan-1': [{ at: 1 }], 'plan-x': [{ at: 2 }] };
  state.history = [
    { id: 'h1', projectId: 'prj-old', at: 1 },
    { id: 'h2', projectId: 'prj-other', at: 2 },
    { id: 'h3', projectId: 'prj-old', at: 3 },
  ];

  const bundle = T.buildProjectBundle('prj-old');

  assert.equal(bundle.kind, 'posmax-project');
  assert.equal(bundle.version, 2);
  assert.ok(!Number.isNaN(Date.parse(bundle.exportedAt)), 'exportedAt 应是合法时间');
  assert.equal(bundle.meta.formatVersion, bundle.version);
  assert.deepEqual(bundle.meta.counts, { dirs: 2, requests: 2, plans: 1, environments: 1, history: 2 });

  // 方案里的环境 / 账号换成名字，原对象不被改动
  const wirePlan = bundle.project.plans[0];
  assert.equal(wirePlan.envName, '测试');
  assert.equal(wirePlan.userName, '张三');
  assert.equal('envId' in wirePlan, false);
  assert.equal('userId' in wirePlan, false);
  assert.equal(state.projects[0].plans[0].envId, 'env-old');

  // 环境只带本项目、按名字、无 id / runtime
  assert.equal(bundle.environments.length, 1);
  assert.equal(bundle.environments[0].name, '测试');
  assert.equal('id' in bundle.environments[0], false);
  assert.equal('id' in bundle.environments[0].users[0], false);
  assert.equal('runtime' in bundle.environments[0].users[0], false);
  assert.equal(bundle.activeEnvName, '测试');
  assert.equal(bundle.activeUserName, '张三');

  // 运行记录只带本项目的方案；历史只带本项目
  assert.deepEqual(Object.keys(bundle.planRuns), ['plan-1']);
  assert.deepEqual(bundle.history.map((h) => h.id), ['h1', 'h3']);
  // 是深拷：改包里的不影响会话镜像
  bundle.history[0].id = 'changed';
  assert.equal(state.history[0].id, 'h1');
});

test('导出拼包：extras 传入的远端运行记录 / 历史优先于会话镜像', () => {
  state.projects = [sourceProject()];
  state.environments = [envOf('prj-old')];
  state.planRuns = { 'plan-1': [{ at: 1 }] };
  state.history = [{ id: 'h-state', projectId: 'prj-old' }];

  const bundle = T.buildProjectBundle('prj-old', {
    planRuns: { 'plan-1': [{ at: 99 }] },
    history: [{ id: 'h-extra', projectId: 'prj-old' }],
  });
  assert.equal(bundle.planRuns['plan-1'][0].at, 99);
  assert.deepEqual(bundle.history.map((h) => h.id), ['h-extra']);
});

test('导出拼包：历史最多带 200 条；选中环境不属于本项目时不写名字', () => {
  state.projects = [sourceProject()];
  state.environments = [envOf('prj-old'), envOf('prj-other', { id: 'env-9', name: '别的' })];
  state.activeEnvId = 'env-9';
  state.activeUserId = 'u-1';
  state.history = Array.from({ length: 205 }, (_, i) => ({ id: `h${i}`, projectId: 'prj-old' }));

  const bundle = T.buildProjectBundle('prj-old');
  assert.equal(bundle.history.length, 200);
  assert.equal(bundle.activeEnvName, '');
  assert.equal(bundle.activeUserName, '');
});

test('导出拼包：对不上环境的方案写成空名字而不是漏掉字段', () => {
  const p = sourceProject();
  p.plans[0].envId = 'env-gone';
  p.plans[0].userId = 'u-gone';
  state.projects = [p];
  state.environments = [];
  const bundle = T.buildProjectBundle('prj-old');
  assert.equal(bundle.project.plans[0].envName, '');
  assert.equal(bundle.project.plans[0].userName, '');
  assert.equal('envId' in bundle.project.plans[0], false);
});

// ---------------------------------------------------------------------------
// importAsNewProject：导入成新项目
// ---------------------------------------------------------------------------

test('导入成新项目：重名加序号、换了全套 id、环境与方案引用按名字对上', async () => {
  state.projects = [{ id: 'prj-existing', name: '演示项目' }];
  state.activeProjectId = 'prj-existing';
  state.history = [{ id: 'h-keep', projectId: 'prj-existing' }];
  state.planRuns = {};

  const res = await T.importAsNewProject(makePayload());

  assert.equal(res.mode, 'new');
  assert.equal(res.projectName, '演示项目 (2)');
  assert.equal(res.projectId, state.projects[1].id);
  assert.deepEqual(res.dirs, { added: 2, updated: 0 });
  assert.deepEqual(res.requests, { added: 2, updated: 0 });
  assert.deepEqual(res.plans, { added: 1, updated: 0 });
  assert.deepEqual(res.planGroups, { added: 1, updated: 0 });
  assert.deepEqual(res.scripts, { added: 1, updated: 0 });
  assert.deepEqual(res.envs, { added: 1, updated: 0 });
  assert.equal(res.history, 1);
  assert.equal(res.unresolvedPlans, 0);
  assert.deepEqual(res.touchedRequestIds, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(state.projects.length, 2, '只新增，不覆盖已有项目');

  const created = state.projects[1];
  const req = created.requests[0];
  assert.notEqual(req.id, 'req-1');
  assert.notEqual(created.dirs[0].id, 'dir-1');
  assert.equal(created.dirs[0].parentId, '');
  assert.equal(created.dirs[1].parentId, created.dirs[0].id);
  assert.equal(req.dirId, created.dirs[0].id);
  assert.equal(req.preScriptId, created.publicScripts[0].id);
  assert.equal(req.postScriptId, '');
  assert.equal(created.plans[0].steps[0].sourceId, req.id);
  assert.equal(created.plans[0].steps[0].request.id, req.id);
  assert.equal(created.plans[0].steps[0].request.dirId, created.dirs[0].id);
  assert.equal(created.plans[0].steps[1].sourceId, created.requests[1].id);

  // 环境落在新项目下；方案按名字找回了环境与账号
  const env = state.environments.find((e) => e.projectId === created.id);
  assert.equal(env.name, '测试');
  assert.equal(env.groups[0].id, 'g-base', '「基础配置」按名字还原保留 id');
  assert.equal(created.plans[0].envId, env.id);
  assert.equal(created.plans[0].userId, env.users[0].id);
  assert.equal('envName' in created.plans[0], false);
  assert.equal('userName' in created.plans[0], false);

  // 新项目不是当前项目：不切当前项目，不碰会话镜像里的历史 / 运行记录
  assert.equal(state.activeProjectId, 'prj-existing');
  assert.deepEqual(state.history.map((h) => h.id), ['h-keep']);
  assert.deepEqual(state.planRuns, {});

  // 运行记录 / 历史随项目与内容在同一个导入事务里交给后端
  const importCall = calls.find((c) => c.url === '/api/projects/import');
  assert.ok(importCall, '应调用 /api/projects/import');
  assert.equal(calls.some((c) => c.url === '/api/plan-runs/import' || c.url === '/api/history/import'), false, '不再单独发历史/运行记录导入请求');
  const runKeys = Object.keys(importCall.body.planRuns || {});
  assert.deepEqual(runKeys, [created.plans[0].id], '运行记录挂到新方案 id 上');
  const mappedRun = importCall.body.planRuns[runKeys[0]][0];
  assert.equal(mappedRun.planId, created.plans[0].id);
  assert.equal(mappedRun.projectId, created.id);
  assert.ok(mappedRun.jobId.startsWith('run-import-'), 'jobId 换新，避免撞上本机任务表');

  assert.equal((importCall.body.history || []).length, 1);
  const entry = importCall.body.history[0];
  assert.notEqual(entry.id, 'h-old');
  assert.equal(entry.projectId, created.id);
  assert.equal(entry.request.id, req.id, '历史快照里的请求 id 跟着换成新项目里的 id');
});

test('导入成新项目：再导一次继续加序号，不覆盖前一次', async () => {
  await T.importAsNewProject(makePayload());
  const second = await T.importAsNewProject(makePayload());
  assert.equal(state.projects.length, 2);
  assert.equal(second.projectName, '演示项目 (2)');
  assert.notEqual(state.projects[0].id, state.projects[1].id);
});

test('导入成新项目：环境对不上时置空并计入 unresolvedPlans，warning 原样带出来', async () => {
  const payload = makePayload({ environments: [], warnings: ['这份文件不含环境变量'] });
  const res = await T.importAsNewProject(payload);
  assert.equal(res.unresolvedPlans, 1);
  assert.equal(res.envs.added, 0);
  assert.deepEqual(res.warnings, ['这份文件不含环境变量']);
  const plan = state.projects[0].plans[0];
  assert.equal(plan.envId, '');
  assert.equal(plan.userId, '');
});

test('导入成新项目：后端导入接口失败时整体失败，本地不留半截项目', async () => {
  fetchImpl = async () => {
    throw new Error('offline');
  };
  await assert.rejects(() => T.importAsNewProject(makePayload()), /连不上后端服务|offline/);
  assert.equal(state.projects.length, 0, '没落库就不该在列表里多出项目');
  assert.equal(state.environments.length, 0);
});

// ---------------------------------------------------------------------------
// importIntoProject：并入当前项目
// ---------------------------------------------------------------------------

const mergeFixture = () => {
  state.activeProjectId = 'p1';
  state.projects = [
    {
      id: 'p1',
      name: '当前项目',
      dirs: [{ id: 'dir-a', name: '用户', parentId: '', sort: 0 }],
      requests: [
        {
          id: 'req-a',
          name: '登录',
          method: 'POST',
          dirId: 'dir-a',
          sort: 0,
          url: 'old-url',
          preScriptId: 'ps-old',
        },
        { id: 'req-keep', name: '保留', method: 'GET', dirId: '', sort: 1, url: '/keep' },
      ],
      plans: [
        { id: 'plan-a', name: '主流程', groupId: 'pg-old', envId: 'env-keep', userId: 'u-keep', steps: [] },
        { id: 'plan-local', name: '本地方案', envId: 'env-me', userId: 'u-me', steps: [] },
      ],
      planGroups: [{ id: 'pg-old', name: '默认' }],
      publicScripts: [{ id: 'ps-old', name: '公共登录', scope: 'pre', script: 'old' }],
    },
  ];
  state.environments = [
    {
      id: 'env-keep',
      projectId: 'p1',
      name: '测试',
      groups: [],
      users: [{ id: 'u-keep', name: '张三', vars: [], runtime: { groups: [{ id: 'g-script', name: '脚本变量', vars: [{ key: 'tk', value: 'new' }] }] } }],
    },
    { id: 'env-me', projectId: 'p1', name: '本地', groups: [], users: [{ id: 'u-me', name: '我', vars: [] }] },
    { id: 'env-other', projectId: 'p2', name: '测试', groups: [], users: [] },
  ];
};

const mergePayload = () => ({
  kind: 'posmax-project',
  version: 2,
  project: {
    name: '导入包',
    dirs: [
      { id: 'd1', name: '用户', parentId: '', sort: 5 },
      { id: 'd2', name: '子目录', parentId: 'd1', sort: 0 },
    ],
    requests: [
      {
        id: 'r1',
        name: '登录',
        method: 'POST',
        dirId: 'd1',
        sort: 0,
        url: 'new-url',
        preScriptId: 'ps1',
        postScriptId: 'ps2',
      },
      { id: 'r2', name: '新接口', method: 'GET', dirId: 'd2', sort: 1, url: '/new' },
    ],
    publicScripts: [
      { id: 'ps1', name: '公共登录', scope: 'pre', script: 'new script' },
      { id: 'ps2', name: '公共登录', scope: 'post', script: 'post script' },
    ],
    planGroups: [{ id: 'g1', name: '默认' }],
    plans: [
      {
        id: 'pl1',
        name: '主流程',
        groupId: 'g1',
        envName: '测试',
        userName: '张三',
        steps: [
          {
            id: 's1',
            sourceId: 'r1',
            request: { id: 'r1', name: '登录', method: 'POST', dirId: 'd1', preScriptId: 'ps1' },
          },
          { id: 's2', sourceId: 'r2', request: { id: 'r2', name: '新接口', method: 'GET', dirId: 'd2' } },
        ],
      },
    ],
  },
  environments: [
    {
      name: '测试',
      groups: [{ name: '基础配置', vars: [{ key: 'baseUrl', value: 'https://new' }] }],
      users: [{ name: '张三', vars: [{ key: 'token', value: 't-new' }] }],
    },
  ],
  activeEnvName: '测试',
  activeUserName: '张三',
  planRuns: { pl1: [{ at: 100, status: 'passed' }, { at: 101, status: 'passed' }] },
  history: [{ id: 'h1', projectId: 'old', at: 1, request: { id: 'r1', name: '登录' } }],
  warnings: ['包里有两个同名环境「测试」，只导入了第一份'],
});

test('并入当前项目：按名字匹配复用 id、只增不删、引用全部重指', async () => {
  mergeFixture();
  state.planRuns = { 'plan-a': [{ at: 101, old: true }] };
  state.history = [{ id: 'h-old', projectId: 'p1' }];

  const res = await T.importIntoProject(mergePayload(), 'p1');

  assert.equal(res.mode, 'merge');
  assert.equal(res.projectId, 'p1');
  assert.equal(res.projectName, '当前项目');
  assert.deepEqual(res.dirs, { added: 1, updated: 1 });
  assert.deepEqual(res.requests, { added: 1, updated: 1 });
  assert.deepEqual(res.plans, { added: 0, updated: 1 });
  assert.deepEqual(res.planGroups, { added: 0, updated: 1 });
  assert.deepEqual(res.scripts, { added: 1, updated: 1 });
  assert.deepEqual(res.envs, { added: 0, updated: 1 });
  assert.equal(res.history, 1);
  assert.equal(res.unresolvedPlans, 0);
  assert.deepEqual(res.touchedRequestIds, ['req-a']);
  assert.deepEqual(res.warnings, ['包里有两个同名环境「测试」，只导入了第一份']);

  const project = state.projects[0];
  // 目录：同名同父沿用 id，子目录新建并挂到它下面
  const userDir = project.dirs.find((d) => d.id === 'dir-a');
  assert.equal(userDir.sort, 5, '包里带了次序就用它');
  const child = project.dirs.find((d) => d.name === '子目录');
  assert.ok(child);
  assert.notEqual(child.id, 'd2');
  assert.equal(child.parentId, 'dir-a');
  assert.equal(project.dirs.length, 2);

  // 请求：登录按「名字+方法+目录」命中 req-a，原地更新、id 不变；新接口新增
  const login = project.requests.find((r) => r.id === 'req-a');
  assert.equal(login.url, 'new-url');
  assert.equal(login.preScriptId, 'ps-old', '公共脚本引用指向命中的旧脚本 id');
  assert.equal(login.postScriptId, project.publicScripts.find((s) => s.scope === 'post').id);
  const added = project.requests.find((r) => r.name === '新接口');
  assert.ok(added);
  assert.ok(added.id.startsWith('req-'));
  assert.equal(added.dirId, child.id);
  assert.equal(project.requests.length, 3);
  assert.ok(project.requests.find((r) => r.id === 'req-keep'), '包里没提到的东西不动');

  // 公共脚本：名字+适用位置都相同才更新；同名不同位置新增
  assert.equal(project.publicScripts.length, 2);
  assert.equal(project.publicScripts.find((s) => s.id === 'ps-old').script, 'new script');

  // 方案：按名字命中 plan-a，id 不变；步骤重建、源头指回命中的请求 id
  const plan = project.plans.find((p) => p.id === 'plan-a');
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].id.startsWith('step-'), true);
  assert.equal(plan.steps[0].sourceId, 'req-a');
  assert.equal(plan.steps[0].request.id, 'req-a');
  assert.equal(plan.steps[0].request.dirId, 'dir-a');
  assert.equal(plan.steps[0].request.preScriptId, 'ps-old');
  assert.equal(plan.steps[1].sourceId, added.id);
  assert.equal(plan.steps[1].request.dirId, child.id);
  assert.equal(plan.groupId, 'pg-old');
  // 环境按名字对上旧环境，保留旧 id / 账号 id
  assert.equal(plan.envId, 'env-keep');
  assert.equal(plan.userId, 'u-keep');
  assert.equal('envName' in plan, false);
  assert.equal('userName' in plan, false);

  // 本地方案的环境引用不被清空
  const local = project.plans.find((p) => p.id === 'plan-local');
  assert.equal(local.envId, 'env-me');
  assert.equal(local.userId, 'u-me');

  // 环境：同名就地更新，账号运行时值保留，别的项目的同名环境不碰
  const env = state.environments.find((e) => e.id === 'env-keep');
  assert.equal(env.groups[0].id, 'g-base');
  assert.equal(env.groups[0].vars[0].value, 'https://new');
  assert.equal(env.users[0].id, 'u-keep');
  assert.equal(env.users[0].runtime.groups[0].vars[0].value, 'new');
  assert.equal(state.environments.find((e) => e.id === 'env-other').groups.length, 0);
  assert.equal(state.environments.length, 3);

  // 历史：并入会话镜像（新 id、新 projectId、请求 id 重指）并交给后端
  assert.equal(state.history.length, 2);
  assert.equal(state.history[0].projectId, 'p1');
  assert.notEqual(state.history[0].id, 'h1');
  assert.equal(state.history[0].request.id, 'req-a');

  // 运行记录：按方案新 id 挂回，同 at 的去重、旧的留在后面
  assert.equal(state.planRuns['plan-a'].length, 2);
  assert.equal(state.planRuns['plan-a'][0].at, 100);
  assert.equal(state.planRuns['plan-a'][1].old, true);
  assert.equal(state.planRuns['plan-a'][0].jobId.startsWith('run-import-'), true);

  const contentCall = calls.find((c) => c.method === 'PUT' && /^\/api\/projects\/[^/]+\/content$/.test(c.url));
  assert.ok(contentCall, '应通过 /content 一次原子提交');
  assert.deepEqual(Object.keys(contentCall.body.planRuns), ['plan-a']);
  assert.equal(contentCall.body.planRuns['plan-a'].length, 2);
  assert.equal(contentCall.body.history.length, 1);
  assert.equal(contentCall.body.history[0].request.id, 'req-a');
});

test('并入当前项目：同一份包导两遍不堆重复、id 也不再变', async () => {
  mergeFixture();
  await T.importIntoProject(mergePayload(), 'p1');
  const afterFirst = {
    dirs: state.projects[0].dirs.length,
    requests: state.projects[0].requests.length,
    plans: state.projects[0].plans.length,
    scripts: state.projects[0].publicScripts.length,
    envs: state.environments.length,
  };
  const ids = {
    dirs: state.projects[0].dirs.map((d) => d.id),
    requests: state.projects[0].requests.map((r) => r.id),
    scripts: state.projects[0].publicScripts.map((s) => s.id),
  };

  const second = await T.importIntoProject(mergePayload(), 'p1');
  assert.equal(second.dirs.added, 0, '目录不再新增');
  assert.equal(second.requests.added, 0, '请求不再新增');
  assert.equal(second.plans.added, 0);
  assert.equal(second.scripts.added, 0);
  assert.equal(second.envs.added, 0);
  assert.deepEqual(second.touchedRequestIds, ['req-a', state.projects[0].requests.find((r) => r.name === '新接口').id]);
  assert.deepEqual(
    {
      dirs: state.projects[0].dirs.length,
      requests: state.projects[0].requests.length,
      plans: state.projects[0].plans.length,
      scripts: state.projects[0].publicScripts.length,
      envs: state.environments.length,
    },
    afterFirst
  );
  assert.equal(second.history, 0, '同一包重复导入历史按内容幂等不重复入库');
  assert.equal(state.history.length, 1, '同一包重复导入历史按内容幂等不翻倍');
  assert.deepEqual(state.projects[0].dirs.map((d) => d.id), ids.dirs);
  assert.deepEqual(state.projects[0].requests.map((r) => r.id), ids.requests);
  assert.deepEqual(state.projects[0].publicScripts.map((s) => s.id), ids.scripts);
});

test('并入当前项目：目标项目不在时返回 null，不改进任何状态', async () => {
  const before = JSON.stringify(state.projects);
  const res = await T.importIntoProject(mergePayload(), 'missing');
  assert.equal(res, null);
  assert.equal(JSON.stringify(state.projects), before);
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// describeImport：摘要文案
// ---------------------------------------------------------------------------

test('describeImport：新项目只报新增，合并报新增 / 更新，警告与未解决环境各占一行', () => {
  const newSummary = {
    mode: 'new',
    projectName: '演示项目',
    dirs: { added: 2, updated: 0 },
    requests: { added: 3, updated: 0 },
    plans: { added: 0, updated: 0 },
    planGroups: { added: 0, updated: 0 },
    scripts: { added: 0, updated: 0 },
    envs: { added: 1, updated: 0 },
    history: 0,
    unresolvedPlans: 0,
    warnings: [],
  };
  assert.equal(
    T.describeImport(newSummary),
    ['已作为新项目「演示项目」导入', '', '目录 · 新增 2', '请求 · 新增 3', '环境 · 新增 1'].join('\n')
  );

  const mergeSummary = {
    mode: 'merge',
    projectName: '当前',
    dirs: { added: 1, updated: 2 },
    requests: { added: 0, updated: 3 },
    plans: { added: 0, updated: 0 },
    planGroups: { added: 0, updated: 0 },
    scripts: { added: 0, updated: 0 },
    envs: { added: 0, updated: 0 },
    history: 2,
    unresolvedPlans: 1,
    warnings: ['包里有两个同名环境「测试」，只导入了第一份'],
  };
  assert.equal(
    T.describeImport(mergeSummary),
    [
      '已并入当前项目「当前」',
      '',
      '目录 · 新增 1 / 更新 2',
      '请求 · 更新 3',
      '历史 · 2 条',
      '',
      '⚠ 1 个方案的环境在本地找不到同名环境，已置空 —— 请到方案页重新选一下',
      '⚠ 包里有两个同名环境「测试」，只导入了第一份',
    ].join('\n')
  );

  assert.equal(T.describeImport(null), '');
});

// ---------------------------------------------------------------------------
// importProjectFile：文件导入入口
// ---------------------------------------------------------------------------

test('导入项目文件：不是合法 JSON 时弹窗说清楚，不产生项目', async () => {
  await importProjectFile(fileOf('{not json'));
  assert.equal(state.confirm.open, true);
  assert.equal(state.confirm.alertOnly, true);
  assert.equal(state.confirm.title, '导入项目失败');
  assert.match(state.confirm.message, /不是合法 JSON/);
  assert.equal(state.projects.length, 0);
});

test('导入项目文件：合法 JSON 但不是项目文件时给出对应提示', async () => {
  await importProjectFile(fileOf(JSON.stringify({ openapi: '3.0.0', paths: {} })));
  assert.equal(state.confirm.title, '导入项目失败');
  assert.match(state.confirm.message, /OpenAPI 接口文档/);

  await importProjectFile(fileOf(JSON.stringify({ hello: 1 })));
  assert.equal(state.confirm.title, '导入项目失败');
  assert.match(state.confirm.message, /缺 kind \/ project/);
});

test('导入项目文件：默认导入成新项目并弹摘要', async () => {
  await importProjectFile(fileOf(projectFileText()));
  assert.equal(state.projects.length, 1);
  assert.equal(state.projects[0].name, '演示项目');
  assert.equal(state.confirm.title, '导入完成');
  assert.equal(state.confirm.alertOnly, true);
  assert.match(state.confirm.message, /^已作为新项目「演示项目」导入/);
  assert.match(state.confirm.message, /请求 · 新增 2/);
  assert.match(state.confirm.message, /环境 · 新增 1/);
});

test('导入项目文件：into=current 并入当前项目，覆盖到的标签页跟着刷新', async () => {
  mergeFixture();
  const project = state.projects[0];
  state.tabs = [
    {
      id: 'tab-1',
      requestId: 'req-a',
      isNew: true,
      draft: { id: 'req-a', url: 'old-draft' },
      baseline: { id: 'req-a', url: 'old-draft' },
      draftRev: 7,
      savedRev: 7,
    },
    {
      id: 'tab-2',
      requestId: 'req-keep',
      isNew: false,
      draft: { id: 'req-keep', url: '/keep' },
      baseline: { id: 'req-keep', url: '/keep' },
      draftRev: 0,
      savedRev: 0,
    },
  ];

  await importProjectFile(fileOf(JSON.stringify(mergePayload())), { into: 'current' });

  const liveLogin = state.projects[0].requests.find((r) => r.id === 'req-a');
  assert.equal(state.confirm.title, '导入完成');
  assert.match(state.confirm.message, /^已并入当前项目「当前项目」/);
  // 标签页草稿换成导入后的请求，修订号对齐（不会被标成未保存）
  const tab1 = state.tabs.find((t) => t.id === 'tab-1');
  assert.equal(tab1.draft.url, 'new-url');
  assert.deepEqual(tab1.draft, JSON.parse(JSON.stringify(liveLogin)));
  assert.deepEqual(tab1.baseline, JSON.parse(JSON.stringify(liveLogin)));
  assert.equal(tab1.isNew, false);
  assert.equal(tab1.savedRev, tab1.draftRev, '换草稿后不该显示未保存');
  // 没被覆盖的标签页不动
  const tab2 = state.tabs.find((t) => t.id === 'tab-2');
  assert.deepEqual(tab2.draft, { id: 'req-keep', url: '/keep' });
  assert.equal(tab2.savedRev, 0);
});

test('导入项目文件：有未保存改动的标签页草稿不被导入静默覆盖', async () => {
  mergeFixture();
  state.tabs = [
    {
      id: 'tab-dirty',
      requestId: 'req-a',
      isNew: false,
      draft: { id: 'req-a', url: 'my-unsaved-draft' },
      baseline: { id: 'req-a', url: 'old-url' },
      draftRev: 9,
      savedRev: 8,
    },
  ];

  await importProjectFile(fileOf(JSON.stringify(mergePayload())), { into: 'current' });

  const tab = state.tabs.find((t) => t.id === 'tab-dirty');
  assert.ok(tab, '标签页保留');
  assert.equal(tab.draft.url, 'my-unsaved-draft', '脏草稿不被导入覆盖');
  assert.equal(tab.draftRev, 9);
  assert.equal(tab.savedRev, 8, '仍为未保存状态');
});

test('导入项目文件：into=current 但当前没有项目时退回新建', async () => {
  await importProjectFile(fileOf(projectFileText()), { into: 'current' });
  assert.equal(state.activeProjectId, '');
  assert.equal(state.projects.length, 1);
  assert.match(state.confirm.message, /^已作为新项目「演示项目」导入/);
});

test('导入项目文件：并入时当前项目刚好不在了，提示重新导入', async () => {
  mergeFixture();
  const vanishing = fileOf(() => {
    state.projects = [];
    return JSON.stringify(mergePayload());
  });
  await importProjectFile(vanishing, { into: 'current' });
  assert.equal(state.confirm.title, '导入项目失败');
  assert.match(state.confirm.message, /当前项目不在了/);
  assert.equal(state.projects.length, 0);
});

test('导入项目文件：导入后把悬空的环境 / 账号选中项兜回有效的那个', async () => {
  mergeFixture();
  state.activeEnvId = '';
  state.activeUserId = '';
  await importProjectFile(fileOf(JSON.stringify(mergePayload())), { into: 'current' });
  assert.ok(state.activeEnvId, '应兜底选中一个环境');
  assert.equal(state.activeEnvId, 'env-keep');
  assert.ok(state.activeUserId, '应兜底选中一个账号');
  assert.equal(state.activeUserId, 'u-keep');
});

// ---------------------------------------------------------------------------
// openapiImport：OpenAPI 预览 + 确认落库
// ---------------------------------------------------------------------------

const openApiDoc = (over = {}) => ({
  openapi: '3.0.0',
  info: { title: '宠物接口' },
  servers: [{ url: 'https://api.pets.test' }],
  paths: {
    '/pets': {
      get: {
        summary: '查宠物',
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer', default: 10 } }],
        responses: { 200: { description: 'ok' } },
      },
    },
    '/pets/{id}': {
      post: {
        summary: '改宠物',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' }, example: 'p-1' },
        ],
        requestBody: {
          content: {
            'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } },
          },
        },
        responses: { 200: { description: 'ok' } },
      },
    },
  },
  ...over,
});

const openApiText = (over) => JSON.stringify(openApiDoc(over));

test('OpenAPI 导入：读文件只做预览，确认后才落进当前项目', async () => {
  state.activeProjectId = 'p1';
  state.projects = [{ id: 'p1', name: '当前', dirs: [], requests: [], plans: [], planGroups: [], publicScripts: [] }];

  await O.readOpenApiFile(fileOf(openApiText(), 'pets.json'));

  assert.equal(O.importPreview.open, true);
  assert.equal(O.importPreview.error, '');
  assert.equal(O.importPreview.name, '宠物接口');
  assert.equal(O.importPreview.native, false);
  assert.equal(O.importPreview.requests.length, 2);
  assert.equal(O.importPreview.bundles.length, 1);
  assert.deepEqual(O.importPreview.bundles[0].requests.map((r) => r.method), ['GET', 'POST']);
  assert.equal(state.projects[0].requests.length, 0, '预览阶段不改项目');
  assert.equal(state.tabs.length, 0);

  await O.confirmImport();

  const project = state.projects[0];
  assert.equal(project.requests.length, 2);
  assert.equal(project.requests[0].name, '查宠物');
  assert.match(project.requests[0].url, /^https:\/\/api\.pets\.test\/pets/);
  assert.equal(project.requests[1].name, '改宠物');
  assert.equal(project.requests[1].method, 'POST');
  // 外来文档：整捆包成一个同名顶层目录
  assert.equal(project.dirs.length, 1);
  assert.equal(project.dirs[0].name, '宠物接口');
  assert.equal(project.dirs[0].parentId, '');
  assert.ok(project.requests.every((r) => r.dirId === project.dirs[0].id));
  // 直接打开第一个导入的请求
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].requestId, project.requests[0].id);
  assert.equal(state.activeRequestId, project.requests[0].id);
  assert.equal(O.importPreview.open, false);
});

test('OpenAPI 导入：同一份文档导两遍不堆重复的目录 / 请求', async () => {
  state.activeProjectId = 'p1';
  state.projects = [{ id: 'p1', name: '当前', dirs: [], requests: [], plans: [], planGroups: [], publicScripts: [] }];

  await O.readOpenApiFile(fileOf(openApiText(), 'pets.json'));
  await O.confirmImport();
  const firstIds = state.projects[0].requests.map((r) => r.id);
  const firstDir = state.projects[0].dirs[0].id;

  await O.readOpenApiFile(fileOf(openApiText(), 'pets.json'));
  await O.confirmImport();

  assert.equal(state.projects[0].requests.length, 2);
  assert.equal(state.projects[0].dirs.length, 1);
  assert.deepEqual(state.projects[0].requests.map((r) => r.id), firstIds, '同名同方法同目录沿用旧 id');
  assert.equal(state.projects[0].dirs[0].id, firstDir);
  assert.equal(state.tabs.length, 1, '已开着的请求不会重复开标签页');
});

test('OpenAPI 导入：内嵌环境与账号写进环境变量页并选中，废弃分组合并时跳过', async () => {
  state.activeProjectId = 'p1';
  state.projects = [{ id: 'p1', name: '当前', dirs: [], requests: [], plans: [], planGroups: [], publicScripts: [] }];

  await O.readOpenApiFile(fileOf(openApiText({
    'x-posmax-environments': [
      {
        name: '测试',
        groups: [
          { name: '基础配置', vars: [{ key: 'baseUrl', value: 'https://api.pets.test' }] },
          { name: '脚本变量', vars: [{ key: 'ghost', value: '1' }] },
          { name: '提取的变量', vars: [{ key: 'ghost2', value: '2' }] },
        ],
        users: [{ name: '张三', vars: [{ key: 'token', value: 't1' }] }],
      },
    ],
    'x-posmax-active-env': '测试',
    'x-posmax-active-user': '张三',
  }), 'pets.json'));

  assert.equal(O.importPreview.environments.length, 1);
  assert.equal(O.importPreview.activeEnvName, '测试');
  assert.equal(O.importPreview.activeUserName, '张三');

  await O.confirmImport();

  const env = state.environments.find((e) => e.projectId === 'p1');
  assert.ok(env, '环境应落在当前项目下');
  assert.equal(env.name, '测试');
  assert.deepEqual(env.groups.map((g) => g.name), ['基础配置'], '废弃的运行时分组不再导入');
  assert.equal(env.groups[0].id, 'g-base');
  assert.equal(env.users.length, 1);
  assert.equal(env.users[0].name, '张三');
  assert.equal(state.activeEnvId, env.id, '导出时选中的环境导入后顺手选上');
  assert.equal(state.activeUserId, env.users[0].id);
});

test('OpenAPI 导入：同名环境再次导入就地替换，不堆重名环境并保留账号运行时值', async () => {
  state.activeProjectId = 'p1';
  state.projects = [{ id: 'p1', name: '当前', dirs: [], requests: [], plans: [], planGroups: [], publicScripts: [] }];

  const withEnv = () => openApiText({
    'x-posmax-environments': [
      {
        name: '测试',
        groups: [{ name: '基础配置', vars: [{ key: 'baseUrl', value: 'https://a' }] }],
        users: [{ name: '张三', vars: [{ key: 'token', value: 't1' }] }],
      },
    ],
  });

  await O.readOpenApiFile(fileOf(withEnv(), 'pets.json'));
  await O.confirmImport();
  const env = state.environments.find((e) => e.projectId === 'p1');
  env.users[0].runtime = { groups: [{ id: 'g-script', name: '脚本变量', vars: [{ key: 'tk', value: 'kept' }] }] };

  await O.readOpenApiFile(fileOf(withEnv(), 'pets.json'));
  await O.confirmImport();

  assert.equal(state.environments.filter((e) => e.projectId === 'p1').length, 1, '同名环境不该多出一份');
  assert.equal(env.users[0].runtime.groups[0].vars[0].value, 'kept', '本地跑出来的运行时值不能被导入清掉');
});

test('OpenAPI 导入：拿错项目文件会自动转交到「并入当前项目」', async () => {
  mergeFixture();
  await O.readOpenApiFile(fileOf(projectFileText(mergePayload()), 'backup.posmax.json'));

  assert.equal(O.importPreview.open, false, '项目文件不进 OpenAPI 预览');
  assert.equal(state.confirm.title, '导入完成');
  assert.match(state.confirm.message, /^已并入当前项目「当前项目」/);
  assert.ok(state.projects[0].requests.some((r) => r.name === '新接口'));
});

test('OpenAPI 导入：解析失败也打开预览说明原因，不改项目', async () => {
  state.activeProjectId = 'p1';
  state.projects = [{ id: 'p1', name: '当前', dirs: [], requests: [], plans: [], planGroups: [], publicScripts: [] }];

  await O.readOpenApiFile(fileOf('just some text', 'notes.txt'));
  assert.equal(O.importPreview.open, true);
  assert.match(O.importPreview.error, /解析失败|不是 OpenAPI/);
  assert.equal(O.importPreview.bundles.length, 0);

  await O.readOpenApiFile(fileOf(JSON.stringify({ swagger: '2.0', paths: {} }), 'old.json'));
  assert.equal(O.importPreview.open, true);
  assert.match(O.importPreview.error, /Swagger 2\.0/);

  await O.confirmImport();
  assert.equal(state.projects[0].requests.length, 0, '没有可导入内容时确认也不改项目');
  assert.equal(O.importPreview.open, false);
});

test('openapiImport：没有项目时确认导入只关预览，不报错', async () => {
  O.importPreview.open = true;
  O.importPreview.bundles = [{ name: 'x', dirs: [], requests: [{ id: 'r', name: 'a', method: 'GET' }] }];
  await O.confirmImport();
  assert.equal(O.importPreview.open, false);
  assert.equal(state.projects.length, 0);
});
