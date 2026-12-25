import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// 前后端契约的「双写常量」只有注释互相提醒，没有代码引用 —— 注释会腐烂，
// 这里用测试把三对值钉住：改了任何一边、忘了另一边，跑测试就知道。
// ---------------------------------------------------------------------------

const read = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const configPy = read('../backend/config.py');
const baseJs = read('../frontend/js/store/base.js');
const persistJs = read('../frontend/js/store/persist.js');
const captureMapJs = read('../frontend/js/captureMap.js');
const captureParsePy = read('../backend/capture_parse.py');
// 设计文档若已随仓库清理移除，退化为只校验前后端代码常量一致（不因此让整个测试文件 ENOENT 崩掉）
const captureDocPath = fileURLToPath(new URL('../docs/抓包功能设计.md', import.meta.url));
const captureDesignMd = existsSync(captureDocPath) ? read('../docs/抓包功能设计.md') : null;

test('SCHEMA_VERSION 两端一致', () => {
  const py = configPy.match(/^SCHEMA_VERSION = (\d+)$/m);
  const js = baseJs.match(/^export const SCHEMA_VERSION = (\d+);$/m);
  assert.ok(py && js, 'SCHEMA_VERSION 两边都得能提取到 —— 改了写法就同步改这个测试');
  assert.equal(js[1], py[1]);
});

test('整份存档读写接口已下线：GET 移除、PUT 返回 410，后端不再保留 PERSISTED_KEYS 白名单', () => {
  // 数据已拆成实体接口（项目 / 目录 / 接口 / 方案 / 环境 / 偏好），前端不走 /api/state 整包覆盖
  const repoJs = read('../frontend/js/store/repo.js');
  const httpJs = read('../frontend/js/store/http.js');
  assert.ok(!/\/api\/state/.test(repoJs + httpJs), '前端实体接口层不再访问 /api/state');

  const appPy = read('../backend/app.py');
  assert.ok(!/@app\.get\('\/api\/state'\)/.test(appPy), 'GET /api/state 已删除，读全量请用 /api/bootstrap 与实体接口');
  assert.match(appPy, /@app\.get\('\/api\/state\/meta'\)/);
  assert.match(appPy, /@app\.put\('\/api\/state'\)[\s\S]{0,400}410/);
  assert.ok(!/^PERSISTED_KEYS = \(/m.test(configPy), 'PERSISTED_KEYS 已随整包写盘一起移除');
});

// ---------------------------------------------------------------------------
// 抓包：自动请求头名单 / 上限常量在 captureMap.js、capture_parse.py、设计文档三处一致
// ---------------------------------------------------------------------------

/** 把 `512 * 1024` 这类简单乘法表达式算成数字（不 eval 任意代码） */
const evalNum = (expr) =>
  String(expr)
    .trim()
    .split('*')
    .reduce((acc, part) => acc * Number(String(part).trim()), 1);

test('抓包：自动请求头名单前后端一致', () => {
  const pyBlock = captureParsePy.match(/^AUTO_HEADERS = \(([\s\S]*?)^\)/m);
  const jsBlock = captureMapJs.match(/^export const AUTO_HEADERS = \[([\s\S]*?)^\];/m);
  assert.ok(pyBlock && jsBlock, 'AUTO_HEADERS 两边都得能提取到');
  const pyList = [...pyBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const jsList = [...jsBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(jsList, pyList);

  const pyPrefix = captureParsePy.match(/^AUTO_PREFIXES = \(([^)]*)\)$/m);
  const jsPrefix = captureMapJs.match(/^export const AUTO_PREFIXES = \[([^\]]*)\];$/m);
  assert.ok(pyPrefix && jsPrefix, 'AUTO_PREFIXES 两边都得能提取到');
  const pyPrefixList = [...pyPrefix[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const jsPrefixList = [...jsPrefix[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(jsPrefixList, pyPrefixList);

  // 设计文档存在时，文档里的自动头清单（``` 代码块里逐行列出）也得是同一份
  if (captureDesignMd !== null) {
    const docBlock = captureDesignMd.match(/自动头\*\*[^\n]*\n\n```\n([\s\S]*?)\n```/);
    assert.ok(docBlock, '设计文档里的自动头清单代码块得能提取到');
    const docList = docBlock[1]
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('任意以'));
    assert.deepEqual(jsList, docList);
  }
});

test('抓包：上限常量前后端一致（500 / 512KB / 64MB / 100 / 128KB）', () => {
  const names = [
    'MAX_CAPTURE_ITEMS',
    'MAX_BODY_BYTES',
    'MAX_ITEMS_MEMORY_BYTES',
    'MAX_SAVED_PER_PROJECT',
    'MAX_SAVED_RESPONSE_BYTES',
  ];
  const expected = {
    MAX_CAPTURE_ITEMS: 500,
    MAX_BODY_BYTES: 512 * 1024,
    MAX_ITEMS_MEMORY_BYTES: 64 * 1024 * 1024,
    MAX_SAVED_PER_PROJECT: 100,
    MAX_SAVED_RESPONSE_BYTES: 128 * 1024,
  };
  for (const name of names) {
    const py = captureParsePy.match(new RegExp(`^${name} = (.+)$`, 'm'));
    const js = captureMapJs.match(new RegExp(`^export const ${name} = (.+);$`, 'm'));
    assert.ok(py && js, `${name} 两边都得能提取到 —— 改了写法就同步改这个测试`);
    assert.equal(evalNum(py[1]), expected[name], `后端 ${name}`);
    assert.equal(evalNum(js[1]), expected[name], `前端 ${name}`);
  }
});
