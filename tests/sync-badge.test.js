// ---------------------------------------------------------------------------
// 同步状态：环境变量改完，看得出现在存没存，想立刻存也能点
//
// 环境页没有保存按钮（和设置页一样，改动由 store/persist.js 防抖自动落盘）。
// 但原来只有 saving 一个信号：它要到真正发请求那一刻才置位，改完到发请求中间
// 那 400ms 徽标仍是上一次的「已保存」—— 等于说存了，其实还在内存里。
//
// 这里钉住三件事：pending 的置位与清理口径、flushSave 能立刻写、徽标把四态
// 说清楚且能点。退回旧实现（只认 saving / 加一颗独立保存按钮）就会红。
//
// 跑：npm test
// ---------------------------------------------------------------------------
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../frontend/${p}`, import.meta.url), 'utf8');
const persist = read('js/store/persist.js');
const store = read('js/store.js');
const badge = read('js/components/SyncBadge.js');
const alert = read('js/components/SyncAlert.js');
const envPage = read('js/components/EnvPage.js');
const shell = read('js/components/WorkspaceShell.js');
const css = read('css/style.css');

test('pending 在安排保存时就置位，不等发请求', () => {
  // 光有 saving 不够：防抖等待期间改动静悄悄沉在内存里，界面却挂着「已保存」
  assert.match(persist, /pending:\s*false/);
  assert.match(
    persist,
    /function scheduleEntitySave\(\) \{[\s\S]{0,240}syncState\.pending = true;/
  );
});

test('写往返期间又改过，就不能宣称已保存', () => {
  // 每次落盘回来拿「发出去时的快照」对一遍：还有对不上的就重新标脏，不能宣称已保存
  assert.match(persist, /envSnapshot\(env\) !== sentSnapshot\) dirtyEnvIds\.add\(id\)/);
  // 写失败或冲突时不自动 300ms 重试，保留 pending 等手动重试或下次编辑；无错误时还有脏数据才继续排保存
  assert.match(
    persist,
    /if \(!envSaveHadError && !syncState\.conflict && \(dirtyEnvIds\.size \|\| prefsDirty\)\) \{\s*\n\s*if \(!saveTimer\) scheduleEntitySave\(\);\s*\n\s*\} else \{\s*\n\s*syncState\.pending = dirtyEnvIds\.size > 0 \|\| prefsDirty;/
  );
});

test('「载入磁盘」和启动装载之后不再有待保存的改动', () => {
  assert.match(persist, /syncState\.pending = false;\s*\n\s*applyBootstrap\(boot\);/);
  assert.match(persist, /applyBootstrap\(boot\);\s*\n\s*syncState\.pending = false;/);
});

test('flushSave：掐掉防抖定时器后立刻写，写不了的三种状态返回 false', () => {
  assert.match(persist, /export async function flushSave\(\)/);
  assert.match(
    persist,
    /clearTimeout\(saveTimer\);\s*\n\s*saveTimer = 0;\s*\n\s*if \(dirtyEnvIds\.size \|\| prefsDirty \|\| syncState\.pending\) \{\s*\n\s*await flushEntities\(\);/
  );
  // 只读 / 冲突 / 后端没连上：不能硬写
  assert.match(persist, /if \(!syncState\.ready\) return false;/);
  assert.match(persist, /if \(syncState\.readOnly \|\| syncState\.conflict\) return false;/);
  // 界面从 store 拿，路径和其它状态一致
  assert.match(store, /flushSave,/);
});

test('徽标把状态说全：保存中 / 已保存 / 失败 / 冲突 / 只读 / 连不上', () => {
  assert.match(badge, /return '有冲突'/);
  assert.match(badge, /只读（存档 v\$\{syncState\.newerVersion\}）/);
  assert.match(badge, /return '保存失败'/);
  assert.match(badge, /syncState\.saving \|\| syncState\.pending\) return '保存中…'/);
  assert.match(badge, /return '未连接后端'/);
  assert.match(badge, /return '已保存'/);
});

test('点徽标分三种走法：待保存立刻写、失败重试、冲突跳到处理条', () => {
  assert.match(badge, /if \(waiting\.value\) flushSave\(\);/);
  assert.match(badge, /if \(syncState\.error\) \{\s*\n\s*saveState\(\);/);
  assert.match(badge, /querySelector\('\.sync-alert'\)/);
  // 只有这三种值得点，其余状态光标不该暗示能按
  assert.match(badge, /const actionable = computed\(\s*\n\s*\(\) => syncState\.conflict \|\| !!syncState\.error \|\| waiting\.value/);
  assert.match(css, /\.sync-badge\.act \{ cursor: pointer; \}/);
});

test('环境页：顶栏挂徽标、冲突时挂横幅，不另加保存按钮', () => {
  assert.match(envPage, /<SyncBadge \/>/);
  assert.match(envPage, /<SyncAlert \/>/);
  assert.ok(
    !/保存按钮/.test(envPage.slice(envPage.indexOf('template:'))),
    '页面上不该出现保存按钮'
  );
  // 和冲突横幅是同一个东西，两处不能各写一份
  assert.match(alert, /v-if="syncState\.conflict"/);
  assert.match(alert, /reloadFromDisk/);
  assert.match(alert, /resolveConflictKeepMine/);
});

test('工作区顶栏也换成了同一颗，不再自己算一遍文案', () => {
  assert.match(shell, /<SyncBadge \/>/);
  assert.match(shell, /<SyncAlert \/>/);
  assert.ok(!/const syncText = computed/.test(shell), '文案只留一份实现');
  assert.ok(!/const syncTitle = computed/.test(shell), 'title 只留一份实现');
});
