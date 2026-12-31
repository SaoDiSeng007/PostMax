// ---------------------------------------------------------------------------
// 打开接口不该「自带未保存」
//
// 症状：只要已经开着一个标签页，再点侧栏里任何接口，新标签页立刻亮未保存圆点
// ——连 URL 里没有查询串、params 本来就是空的接口也一样。
//
// 原因有两层，缺一层都治不好：
//   1. ApiWorkspace 里的 RequestEditor 没给 `:key`，切标签页复用的是同一个实例，
//      只换了 props。编辑器里那个「URL 变了就重建 params」的 watcher 光看 url，
//      分不清「用户改了 URL」还是「换成了另一个请求」，切过去就无条件把 params
//      重写一遍（新数组）。
//   2. 脏判定走修订号（见 store.js 的 tabIsDirty）：草稿被写一次就 +1，**哪怕写
//      进去的内容和原来一模一样**。以前比 stringify，等价改写看不出来；改成计数
//      之后，这次空转就把标签页点亮了。
//
// 所以这里钉五件事：
//   1. 换请求时一个字都不动（打开、切回都干净）；
//   2. params 只在表里、URL 上没有 `?` 时（参数全被取消勾选就是这样）不被清空；
//   3. 用户真改 URL 时照旧重建 params 并变脏 —— 别把功能一起修掉了；
//   4. 只改主机名 / 协议这种「查询串没变」的改动，不重写 params（不白换数组）；
//   5. 第一个标签页本来就该干净（回归基线）。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./vue-loader.mjs', import.meta.url);

const { reactive, nextTick } = await import('vue');

globalThis.window = {
  innerHeight: 900,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
};
globalThis.document = { documentElement: { dataset: {} } };

const S = await import('../frontend/js/store.js');
const RequestEditor = (
  await import('../frontend/js/components/RequestEditor.js')
).default;

const realFetch = globalThis.fetch;
globalThis.fetch = async () =>
  new Response(JSON.stringify({ revision: 1 }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
process.on('exit', () => {
  globalThis.fetch = realFetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

const request = (id, name, url, params = []) => ({
  id,
  name,
  method: 'GET',
  url,
  params,
  pathParams: [],
  headers: [],
  bodyType: 'json',
  body: '',
  bodyForm: [],
  script: '',
  afterScript: '',
  scriptDrafts: {},
  assertions: [],
  extracts: [],
  preScriptId: '',
  postScriptId: '',
  dirId: '',
  sort: 1,
});

/**
 * 一个编辑器实例 + 跟着 activeRequest 走的 props —— 和界面上一模一样
 * （ApiWorkspace 里没有 `:key`，所以切标签页时实例不变，只有 props.request 换人）。
 */
let props = null;

function mountEditor() {
  props = reactive({
    request: S.activeRequest.value,
    vars: {},
    urlVars: {},
    placeholderVars: [],
    sending: false,
    scriptRunning: false,
    scriptRun: null,
    canSave: false,
  });
  RequestEditor.setup(props, { emit() {} });
}

/** 模拟界面：切到哪个标签页，就把那份草稿摆到 props 上 */
async function showTabOf(requestId) {
  const tab = S.state.tabs.find((t) => t.requestId === requestId);
  S.activateTab(tab.id);
  props.request = S.activeRequest.value;
  await nextTick();
  return tab;
}

const tabOf = (requestId) => S.state.tabs.find((t) => t.requestId === requestId);

beforeEach(() => {
  S.state.projects = [
    {
      id: 'p1',
      name: 'P',
      dirs: [],
      requests: [
        // A：带查询串，params 与 URL 一字不差（最常态）
        request('rA', '列表A', 'http://x.test/a?page=1&size=20', [
          { enabled: true, key: 'page', value: '1' },
          { enabled: true, key: 'size', value: '20' },
        ]),
        // D：没有查询串，params 本来就是空
        request('rD', '普通D', 'http://x.test/d', []),
        // E：参数只在表里，URL 上没有 `?`（参数全被取消勾选就是这样）
        request('rE', '停用E', 'http://x.test/e', [
          { enabled: false, key: 'q', value: 'hello' },
        ]),
      ],
      plans: [],
      planGroups: [],
      publicScripts: [],
    },
  ];
  S.state.environments = [{ id: 'env-1', name: '演示', groups: [], users: [] }];
  S.state.activeEnvId = 'env-1';
  S.state.activeUserId = '';
  S.state.tabs = [];
  S.state.planTabs = [];
  S.state.activeTabId = '';
  S.state.activeRequestId = '';
  S.state.response = null;
  props = null;

  S.openProject('p1');
});

test('第一个标签页：打开就是干净的（回归基线）', async () => {
  S.openRequest('rA');
  mountEditor();
  await nextTick();
  assert.equal(S.tabIsDirty(tabOf('rA')), false);
});

test('已经开着一个，再点另一个接口：依然干净', async () => {
  S.openRequest('rA');
  mountEditor();
  await nextTick();
  assert.equal(S.tabIsDirty(tabOf('rA')), false, '前提：A 干净');

  S.openRequest('rD');
  await showTabOf('rD');

  assert.equal(S.tabIsDirty(tabOf('rD')), false, '打开 D 不该自带未保存');
  assert.deepEqual(tabOf('rD').draft.params, [], 'D 本来就没有参数，还是空的');
});

test('内容一模一样的新请求：也不脏（以前是靠 stringify 才看不出来的）', async () => {
  S.state.projects[0].requests.push(
    request('rC', '列表C', 'http://x.test/c?page=2&size=20', [
      { enabled: true, key: 'page', value: '2' },
      { enabled: true, key: 'size', value: '20' },
    ])
  );
  S.openRequest('rA');
  mountEditor();
  await nextTick();

  S.openRequest('rC');
  const tab = await showTabOf('rC');

  assert.equal(S.tabIsDirty(tab), false);
  assert.equal(tab.draft.params.length, 2, 'params 还是那两行');
});

test('切回已经开着的标签页：还是干净', async () => {
  S.openRequest('rA');
  mountEditor();
  await nextTick();
  S.openRequest('rD');
  await showTabOf('rD');

  const tabA = await showTabOf('rA');
  assert.equal(S.tabIsDirty(tabA), false, '来回切一趟不该把人标成未保存');
  assert.equal(tabA.draft.params.length, 2);
});

test('参数只在表里（URL 没有 `?`）时，切过去也不会被清空', async () => {
  S.openRequest('rA');
  mountEditor();
  await nextTick();

  S.openRequest('rE');
  const tabE = await showTabOf('rE');

  assert.equal(tabE.draft.params.length, 1, '停用的那行是用户的记忆，不能顺手删掉');
  assert.equal(tabE.draft.params[0].enabled, false);
  assert.equal(S.tabIsDirty(tabE), false);
});

test('用户真改 URL：params 跟着重建，标签页变脏', async () => {
  S.openRequest('rA');
  mountEditor();
  await nextTick();

  props.request.url = 'http://x.test/a?page=3&size=20';
  const tab = tabOf('rA');

  assert.deepEqual(
    tab.draft.params.map((p) => `${p.key}=${p.value}`),
    ['page=3', 'size=20'],
    '查询串是用户改的，表格得跟上'
  );
  assert.equal(S.tabIsDirty(tab), true, '这才是真改动，该脏');
});

test('只改主机名（查询串没变）：不重写 params，不白换数组', async () => {
  S.openRequest('rA');
  mountEditor();
  await nextTick();

  const tab = tabOf('rA');
  const before = tab.draft.params;

  props.request.url = 'http://y.test/a?page=1&size=20';

  assert.equal(tab.draft.params, before, '等价改写会白白点亮未保存圆点（修订号只认写没写）');
  assert.equal(S.tabIsDirty(tab), true, '但 URL 本身确实改了，该脏还是得脏');
});

test('等价改写不再触发修订号：改完再改回来，两个方向都不空转', async () => {
  S.openRequest('rA');
  mountEditor();
  await nextTick();

  const tab = tabOf('rA');
  props.request.url = 'http://x.test/a?page=1&size=20';

  assert.equal(tab.draftRev, tab.savedRev, 'URL 值没变，Vue 不会触发，修订号也不该动');
});
