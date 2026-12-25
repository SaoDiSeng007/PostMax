// ---------------------------------------------------------------------------
// 「项目文件」（整份搬走一个项目用的那套 JSON）的格式层
//
// 为什么单独一个模块：这里最值钱的东西，其实是**出错时那几句话**。JSON.parse 原样
// 抛出来的只有 "Unexpected token 'o', "openapi: 3"... is not valid JSON" —— 用户
// 照着这句完全不知道该干什么（实测：有人拿 OpenAPI 文档去点「导入项目」，就卡在
// 这一句上，还以为文件坏了）。剥成纯函数，测试才能把各种「喂错文件」的文本直接
// 喂进来，把提示钉住。
//
// 只判「这是不是一份能用的项目文件」+ 把版本差异抹平，不碰任何状态 ——
// 落库那套在 store/projectTransfer.js。
// ---------------------------------------------------------------------------

/** 项目文件的格式标记 / 版本：导入前先认它，别把随便一个 JSON 当项目读进来 */
export const PROJECT_FILE_KIND = 'posmax-project';

/**
 * 项目文件格式版本 —— **全项目只有这一处定义**：导出写它，导入认它。
 *
 * 别和 base.js 的 SCHEMA_VERSION 混：那个管后端存档（整份 state 落盘），这个管
 * 手上这一个 `.posmax.json`。两份东西各走各的，改一份不用顺手改另一份。
 *
 * 改格式的规矩（照这个走，才不会把别人手里的备份读坏）：
 *   1. **只加字段** → 版本 +1。读端必须兼容旧版：缺字段按默认值兜底，
 *      绝不能因为「老文件没这个字段」就拒读 —— 那等于让用户的老备份作废。
 *   2. **不改字段含义、不删字段、不换类型**。真要这么干，那是另一种格式，
 *      另开一个 kind，而不是把同一个版本号往上顶。
 *   3. 写端永远写当前版本；读端见到**比自己新**的版本直接拒绝。不能"不认识就跳过"——
 *      跳过之后用户会以为导全了，实际少了半份。
 *   4. 每次 +1 都要在下面 CHANGELOG 里记一笔：加了什么、老文件怎么兜底。
 */
export const PROJECT_FILE_VERSION = 2;

/**
 * 版本变更记录。键是版本号，值是「这一版有什么」；更老的版本怎么读，写在
 * PROJECT_FILE_VERSION 上面第 1 条规矩对应的实现里（parseProjectFile 末尾）。
 *
 * v1  project / planRuns / history 三件套，**不含环境变量**（当年环境还是全局一份，
 *     没归属到项目上，导出时干脆没带）。
 * v2  + environments（按名字序列化，不带 id）、activeEnvName / activeUserName、
 *     meta.counts；方案的环境引用改存 envName / userName（不再是 id）。
 *     读 v1：environments 当空数组，并在 warnings 里明说「不含环境变量」。
 */
export const PROJECT_FILE_CHANGELOG = {
  1: '项目本体 + 历次运行 + 历史，不含环境变量',
  2: '加入环境变量（按名字）、环境 / 账号的选中项、导出摘要',
};

/** 嗅前多少个字符够判断「这是不是接口文档」—— 它的第一个键就是标志 */
const SNIFF_LEN = 4000;

const OPENAPI_TIP =
  '这看起来是 OpenAPI 接口文档，不是 PostMax 项目文件 —— 请先进入一个项目，再点侧栏底部的「＋ 导入 OpenAPI」。';

const RUN_REPORT_TIP = '这看起来是「运行报告」，不是项目文件 —— 报告只能导出，没有导入。';

/**
 * 内容像 YAML 版的接口文档吗。
 *
 * `openapi:` / `swagger:` 只认行首：缩进过的那是别的键下面的字段，不算标志。
 */
function looksLikeOpenApiYaml(text) {
  return /^[ \t]*(openapi|swagger)[ \t]*:/m.test(text.slice(0, SNIFF_LEN));
}

/** 运行报告导出物的形状：有 rows，并且带着 plan / status 这类报告字段 */
function looksLikeRunReport(value) {
  return Array.isArray(value.rows) && (value.plan !== undefined || value.status !== undefined);
}

/**
 * 文件自报的版本号。
 *
 * 缺失 / 不是数字的按 v1 算：v1 那会儿还没把 version 当契约，手写的文件里
 * `"version": "1.0"`、`1`、干脆没有这三样都见过。认成 1 是最保守的解释 ——
 * v1 的兜底就是「当它没有环境变量」，不会凭空多出东西。
 */
function versionOf(payload) {
  const n = Math.floor(Number(payload && payload.version));
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/**
 * 轻量嗅探：内容是不是一份 PostMax 项目文件。
 *
 * 「项目页的导入」和「接口树的导入 OpenAPI」两个入口长得像，拿错文件是常事 ——
 * store 拿它把拿错入口的文件转交到正确的那条路上，不用人自己分辨该去哪导。
 * 只认 kind 标记，不做完整校验（完整校验在 parseProjectFile）。
 */
export function isProjectFileText(text) {
  try {
    const payload = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
    return !!(payload && typeof payload === 'object' && payload.kind === PROJECT_FILE_KIND);
  } catch {
    return false;
  }
}

/**
 * 读一份项目文件的内容。
 *
 * @param {string} text 文件内容
 * @returns {Object} 认过的 payload；`payload.project` 是老格式（collections）也算过。
 *   返回前把版本差异抹平：`version` 一定有值、`environments` 一定是数组、
 *   `warnings` 是「这份文件缺什么」——给摘要弹窗用
 * @throws {Error} 消息是**给用户看的**，不是给控制台看的
 */
export function parseProjectFile(text) {
  // 记事本一类「另存为 UTF-8」会塞个 BOM，而 JSON 不认它 —— 去掉再解析，
  // 同样的事 csv.js 那边也做过
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  let payload;
  try {
    payload = JSON.parse(src);
  } catch (e) {
    // 内容像接口文档时先说这件事：对着一份 YAML 说「不是合法 JSON」等于没说
    throw new Error(
      looksLikeOpenApiYaml(src)
        ? OPENAPI_TIP
        : `这个文件不是合法 JSON，读不出来：${(e && e.message) || e}`
    );
  }

  // 合法 JSON 但不是项目文件：接口文档（JSON 版）和运行报告都落在这一档
  if (payload && typeof payload === 'object' && !payload.kind) {
    if (payload.openapi || payload.swagger) throw new Error(OPENAPI_TIP);
    if (looksLikeRunReport(payload)) throw new Error(RUN_REPORT_TIP);
  }

  if (!payload || payload.kind !== PROJECT_FILE_KIND || !payload.project) {
    throw new Error('这不是 PostMax 项目文件（缺 kind / project）');
  }

  // 版本比本程序新：直接拒绝。硬着头皮读会把不认识的新字段丢掉，而用户
  // 以为导全了 —— 那种「悄悄少一半」比读不进去更糟
  const version = versionOf(payload);
  if (version > PROJECT_FILE_VERSION) {
    throw new Error(
      `这个项目文件是更新版本的 PostMax 导出的（格式 v${version}，本程序只认到 v${PROJECT_FILE_VERSION}）—— 请先把 PostMax 升级到新版再导入。`
    );
  }

  const raw = payload.project;
  // 老的导出文件里是 collections，新的是 dirs + requests —— 两种都得认
  const hasTree = Array.isArray(raw.requests) || Array.isArray(raw.collections);
  if (!String(raw.name || '').trim() || !hasTree) {
    throw new Error('项目文件不完整：缺项目名或请求列表');
  }

  // 版本差异在这里一次抹平，下游（projectTransfer）不用再判版本：
  // 老文件没有 environments 就是「没有环境」，不是「读失败」
  payload.version = version;
  if (!Array.isArray(payload.environments)) payload.environments = [];
  payload.warnings =
    version < PROJECT_FILE_VERSION
      ? [`这份文件由旧版本（v${version}）导出，不含环境变量；导入后请到环境变量页补上`]
      : [];

  return payload;
}
