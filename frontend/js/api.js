// ---------------------------------------------------------------------------
// 纯前端辅助：变量插值、URL 组装、脚本插值、请求体拼装
//
// 真正发请求走 /api/execute（在 store.js / capture.js 里），变量替换、断言与
// 提取都由后端执行。这里只留界面预览 / 导出 curl / 契约测试共用的纯函数，
// 口径与 backend/engine/vars.py 保持一致（由 tests/run_contract.py 逐条比对）。
// ---------------------------------------------------------------------------

import { VAR_FILTERS, resolveBuiltin } from './varsuggest.js';
import { VAR_TOKEN_G, VAR_TOKEN_SRC, VAR_UNRESOLVED_G, parseVarExpr, varNameOf } from './vartoken.js';
import { scanJs } from './jsscan.js';

/**
 * Body 支持的格式。
 *
 * contentType 用来在用户没手写 Content-Type 时自动补一个。
 * 不含 multipart（表单带文件）和 binary —— 那两个要文件选择控件，
 * 而后端现在是「body 原样透传」，处理不了，得单独做一轮。
 */
export const BODY_TYPES = [
  { id: 'json', label: 'JSON', contentType: 'application/json' },
  { id: 'text', label: 'Text', contentType: 'text/plain' },
  { id: 'xml', label: 'XML', contentType: 'application/xml' },
  { id: 'form', label: 'Form', contentType: 'application/x-www-form-urlencoded' },
];

/** 按 id 取格式；认不出来的一律当 JSON —— 老数据里没有 bodyType 字段。 */
export function bodyTypeOf(id) {
  return BODY_TYPES.find((t) => t.id === id) || BODY_TYPES[0];
}

/** 把表单那几行拼成 x-www-form-urlencoded。变量先替换，再做 URL 编码。 */
export function buildFormBody(rows, vars = {}) {
  return (rows || [])
    .filter((row) => row.enabled && String(row.key || '').trim())
    .map((row) => {
      const key = interpolate(row.key, vars).trim();
      const value = interpolate(row.value, vars);
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');
}

/**
 * query 里会破坏结构的三个字符：&（分隔符）、#（片段起始）、=（键值分隔）。
 *
 * 只编码这三个，别的（空格、加号、%、中文）一律原样：
 *   · `%` 不碰 —— 已经是百分号编码过的文本（%20、%E4%B8%AD）不该变成 %2520；
 *   · 空格 / 中文交给 HTTP 客户端按需编码，界面上的地址仍然读得懂；
 *   · 编码与解码互为逆运算，所以「参数表 → URL → 参数表」来回几轮地址不变形。
 */
const QUERY_ESCAPES = { '&': '%26', '#': '%23', '=': '%3D' };
const QUERY_UNESCAPES = { '%26': '&', '%23': '#', '%3D': '=' };

function escapeQueryChars(text, withEquals) {
  return String(text ?? '').replace(/[&#=]/g, (ch) => {
    if (ch === '=' && !withEquals) return ch;
    return QUERY_ESCAPES[ch];
  });
}

/** 解码：只还原上面编码过的三个字符（%26 / %23 / %3D），其余原样留着。 */
function unescapeQueryChars(text) {
  return String(text ?? '').replace(/%26|%23|%3D/gi, (m) => QUERY_UNESCAPES[m.toUpperCase()]);
}

/** 编码字面量文本，但把 {{变量}} 占位符原样留下（它要在发送时才被替换）。 */
function encodeQueryLiteral(text, withEquals) {
  const src = String(text ?? '');
  let out = '';
  let last = 0;
  for (const m of src.matchAll(VAR_TOKEN_G)) {
    out += escapeQueryChars(src.slice(last, m.index), withEquals);
    out += m[0];
    last = m.index + m[0].length;
  }
  return out + escapeQueryChars(src.slice(last), withEquals);
}

/**
 * 把参数表格的几行拼成 query 串。
 *
 * 和 buildFormBody 不同，这里**不做完整 URL 编码**：值里可以写 {{变量}}，
 * 编码得等替换之后才能做；而且 URL 栏是给人看和改的，编过码就没法读了。
 * 只把会破坏 query 结构的 `&` / `#` 编码掉（见 encodeQueryLiteral）。
 *
 * 编辑器和 OpenAPI 导入共用这一个函数 —— URL 是发送时唯一的真相，
 * 两处拼法必须一模一样，否则导入出来的请求，URL 和参数表格会对不上。
 */
export function buildQuery(rows) {
  return (rows || [])
    .filter((row) => row.enabled && String(row.key || '').trim())
    .map((row) => {
      const key = String(row.key).trim();
      const value = row.value === undefined || row.value === null ? '' : row.value;
      return `${encodeQueryLiteral(key, true)}=${encodeQueryLiteral(value, false)}`;
    })
    .join('&');
}

/**
 * 把 URL 切成基地址 / query / fragment 三段。
 *
 * 先截第一个 `#`（fragment 从它起到末尾），再在 `#` 之前的部分找第一个 `?`：
 * fragment 里再出现的 `?` 不属于查询串，查询串里后面的 `?` 属于值本身。
 *
 * @param {string} url
 * @returns {{base:string, query:string, hasQuery:boolean, frag:string}} frag 带前导 `#`（无 fragment 时为 ''）
 */
export function splitUrlParts(url) {
  const text = String(url ?? '');
  const hAt = text.indexOf('#');
  const noFrag = hAt < 0 ? text : text.slice(0, hAt);
  const frag = hAt < 0 ? '' : text.slice(hAt);
  const qAt = noFrag.indexOf('?');
  if (qAt < 0) return { base: noFrag, query: '', hasQuery: false, frag };
  return { base: noFrag.slice(0, qAt), query: noFrag.slice(qAt + 1), hasQuery: true, frag };
}

/** 只重写 URL 的 query 段并原样接回 fragment：query 为空时去掉 `?`，不丢 `#frag` */
export function withUrlQuery(url, query) {
  const { base, frag } = splitUrlParts(url);
  const q = String(query || '');
  return (q ? `${base}?${q}` : base) + frag;
}

/**
 * URL 的 query 串 → 参数表的行（buildQuery 的逆运算）。
 *
 * 只解开 buildQuery 编码过的那三个字符（%26 / %23 / %3D），
 * 别的百分号转义原样留着 —— 用户手敲进 URL 里的东西不该被我们擅自改写。
 * fragment 不属于参数：`#` 之后的 `?x=1` 不会被当成参数。
 *
 * @param {string} url
 * @returns {{key:string, value:string}[]}
 */
export function queryRowsFromUrl(url) {
  const { hasQuery, query } = splitUrlParts(url);
  if (!hasQuery || !query) return [];
  return query
    .split('&')
    .filter((pair) => pair !== '')
    .map((pair) => {
      const at = pair.indexOf('=');
      return {
        key: unescapeQueryChars(at < 0 ? pair : pair.slice(0, at)),
        value: at < 0 ? '' : unescapeQueryChars(pair.slice(at + 1)),
      };
    });
}

/**
 * 这次请求真正要带上去的 body（变量已替换）。
 *
 * body 有三种形态，各走各的路：表单是那张键值表拼成 urlencoded、JSON 先去掉
 * `//` 注释再按值补引号、其余按纯文本替换。**发送和「复制为 curl」共用这一份** ——
 * 两处各写一遍时，curl 那边漏掉了这一整段：URL 和请求头都换成了真值，body 还是
 * 原样的 `{{token}}`，表单请求更是连 body 都没带上，粘到终端里必然发不出去。
 *
 * JSON 注释只存在于编辑器里：带注释的 body 发出去服务端只会回 400，所以这里就去掉。
 *
 * @param {Object} request 请求（用 body / bodyType / bodyForm）
 * @param {Object} vars 当前变量表
 * @returns {string} 真正写进请求的那段文本；没有 body 时是空串
 */
export function buildBody(request, vars = {}) {
  const type = bodyTypeOf(request.bodyType);
  if (type.id === 'form') return buildFormBody(request.bodyForm, vars);
  if (type.id === 'json') return interpolateJson(stripJsonComments(request.body), vars);
  return interpolate(request.body, vars);
}

/**
 * 把 {{var}} 替换成环境变量里的值；找不到的变量原样保留，方便一眼看出漏配。
 *
 * 这里只做一件事：**变量值末尾的斜杠，如果后面紧跟的也是斜杠，就把它去掉**。
 *
 * 因为 baseUrl 往往是从浏览器地址栏直接复制的（地址栏显示时会带结尾斜杠），
 * 配上 URL 里手写的 "/users"，就会拼成 "//users"。
 *
 * 注意范围 —— 动的只有「变量值」这一侧：
 *   {{baseUrl}}/users   baseUrl=https://a.com/  →  https://a.com/users
 *   {{baseUrl}}/users   baseUrl=https://a.com   →  https://a.com/users
 *   {{baseUrl}}//users  baseUrl=https://a.com   →  https://a.com//users   ← 手写的双斜杠原样保留
 * 预览行、实际发送、导出 curl 走的都是这个函数，三处必然一致。
 */
export function interpolate(text, vars = {}) {
  const source = String(text ?? '');
  return source.replace(VAR_TOKEN_G, (match, key, offset) => {
    const value = resolveVar(key, vars, source, offset, match.length);
    return value === null ? match : value;
  });
}

/*
 * ---------------------------------------------------------------------------
 * 路径参数
 *
 * URL 里两种占位符，写法只差一层括号：
 *
 *   {{变量}}      变量，值来自环境 / 账号 / 脚本 / 测试数据
 *   {路径参数}    路径参数，值填在请求自己的 pathParams 表里
 *
 * 为什么要分两种：OpenAPI 文档里的 path 参数本来就写成 `/users/{id}`，导入之后
 * 原样留在 URL 上。它们不是"环境变量"——同一个接口换个环境还是同一个 id，
 * 而 {{变量}} 恰恰是随环境变的。所以单独一张表。
 * ---------------------------------------------------------------------------
 */

/**
 * 两个分支写在同一个正则里，**双花括号那个必须在前**。
 *
 * 这样 {{baseUrl}} 会在第一个分支被整段吃掉，不会在第二个花括号处被当成
 * 路径参数 {baseUrl}。用一个正则同时认两种，也保证「扫出哪些路径参数」
 * 和「替换掉哪些」永远是同一份判断。
 */
const URL_TOKEN = new RegExp(`(?:${VAR_TOKEN_SRC})|\\{([A-Za-z_$][\\w$.-]*)\\}`, 'gu');

/** URL 里用到了哪些路径参数。去重，保持出现顺序。 */
export function pathParamNames(url) {
  const names = [];
  for (const m of String(url || '').matchAll(URL_TOKEN)) {
    if (m[2] && !names.includes(m[2])) names.push(m[2]);
  }
  return names;
}

/**
 * 把 URL 里的 {路径参数} 换成表里填的值。
 *
 * 没填的**原样留着**，不替换成空字符串。空字符串会发到一个路径少了半截的地址上，
 * 那种错比 404 还难查；留着的话，URL 上是看得见的 {id}，界面上也把它标红。
 */
export function fillPathParams(url, rows) {
  const table = new Map(
    (rows || []).map((r) => [String(r.key || '').trim(), String(r.value ?? '')])
  );
  return String(url || '').replace(URL_TOKEN, (match, varName, pathName) => {
    if (varName) return match;
    const value = table.get(pathName);
    return value === undefined || value === '' ? match : value;
  });
}

/**
 * 一个请求最终发出去的 URL。
 *
 * **先填路径参数、再做变量替换**，顺序不能反：路径参数的值本身可以写 {{变量}}
 * （比如 id 从环境里取），反过来的话它就没机会被解析了。
 *
 * 发送、URL 预览、导出 curl、方案步骤，四处都走这一个函数。以前是四处各写一遍
 * interpolate(request.url)，加一条规则就得记着改四遍。
 *
 * **必须与后端 backend/engine/vars.py:final_url 逐字一致**：
 *   · 查询串里 {{变量}} 替换出来的值按 URL 编码（只保留 A-Za-z0-9_.-~）——
 *     值里带 & 或 # 时不编码会被服务端读成另一个参数 / 变成 fragment；
 *   · 路径部分和 fragment 不编码；路径与 fragment 里的 {{变量}} 都会插值
 *     （有、无 `?` 同一条规则，hash 路由 `?x=1#/orders/{{id}}` 也能替换）。
 * 两边算出两个地址时，同一段签名脚本在「单独运行」和「实际发送」时会签出两个值。
 * 契约测试 tests/contract-url.test.js 会对拍这两份实现。
 */
export function finalUrl(request, vars = {}) {
  const source = String(fillPathParams(request.url, request.pathParams) ?? '');
  const { base, query, hasQuery, frag } = splitUrlParts(source);

  // 查询串里的变量值按 URL 编码；取不到值（或值为空）时占位符原样留着。
  const encodedQuery = hasQuery
    ? query.replace(VAR_TOKEN_G, (match, key, offset) => {
      const value = resolveVar(key, vars, query, offset, match.length);
      if (value === null || value === '') return match;
      return encodeQueryValue(value);
    })
    : '';

  // fragment 同样插值、不编码（原样接回，含前导 #）—— 与后端一致
  return interpolate(base, vars) + (hasQuery ? '?' + encodedQuery : '') + interpolate(frag, vars);
}

/**
 * 查询串里单个值的百分号编码：只保留 A-Za-z0-9_.-~，其余按 UTF-8 字节编码。
 *
 * 与 Python 的 urllib.parse.quote(value, safe='') 同一套规则
 * （后端 backend/engine/vars.py:final_url 用的就是它）。
 */
function encodeQueryValue(value) {
  const text = String(value ?? '');
  let out = '';
  for (const ch of text) {
    if (/[A-Za-z0-9_.\-~]/.test(ch)) {
      out += ch;
      continue;
    }
    out += Array.from(new TextEncoder().encode(ch))
      .map((b) => '%' + b.toString(16).toUpperCase().padStart(2, '0'))
      .join('');
  }
  return out;
}

/**
 * 脚本沙箱里的 `request`：这次要发的那一份请求。
 *
 * 为什么必须有：签名规则几乎都拿「接口路径」当入参（`/api/devstatus` 这种），
 * 而每个接口的路径都不一样 —— 脚本拿不到它，就只能靠每个接口手填一个变量，
 * 那又回到「每个接口写一遍」了。
 *
 * url 取 **finalUrl**（变量已替换、路径参数已填），不是 request.url 原文：
 * 照 `{{baseUrl}}/api/x` 去算签名，签出来必然对不上。
 *
 * path 不含查询串。同一接口换个查询参数就换一份签名，服务端多半只认 path；
 * 真要签 query，从 query 里取（已经解析成对象，省得脚本自己切字符串）。
 */
export function requestInfo(request, vars = {}) {
  const url = finalUrl(request, vars);
  const parts = splitUrlParts(url);
  let parsed = null;
  try {
    parsed = new URL(url);
  } catch (e) {
    // 只写了 `/api/x` 这种相对地址：用三段切分后的 base / query，fragment 不算路径也不算参数
  }

  const query = {};
  // 解析成功时用 searchParams（它认转义和 + 号，且天然不含 fragment）；相对地址按 & 硬切 query 段
  if (parsed) {
    parsed.searchParams.forEach((value, key) => { query[key] = value; });
  } else {
    parts.query.split('&').forEach((pair) => {
      if (!pair) return;
      const at = pair.indexOf('=');
      query[at < 0 ? pair : pair.slice(0, at)] = at < 0 ? '' : pair.slice(at + 1);
    });
  }

  return {
    method: String(request.method || 'GET').toUpperCase(),
    url,
    host: parsed ? parsed.origin : '',
    path: parsed ? parsed.pathname : parts.base,
    query,
  };
}

/**
 * 沙箱里 request 的「空壳」。
 *
 * 脚本读 request.path 时不至于因为 undefined 抛错 —— 真发请求时这个对象一直都有，
 * 空壳只出现在契约测试这种「单独跑一段脚本」的场合。
 */
export const EMPTY_REQUEST_INFO = { method: '', url: '', host: '', path: '', query: {} };

/**
 * 取一个占位符该被替换成什么；取不到返回 null（调用方保留原占位符）。
 *
 * 分两步：**先拿到「源」的值，再套过滤器**。
 *
 *   源    变量名（环境 / 数据列 / 脚本产出 / 内置）、或者单引号包起来的明文
 *   过滤器 `|sha256` 之类，把源的值再加工一道
 *
 * 哪一步取不到就整体返回 null，让占位符原样留着 —— 界面上表现为「变量标红 /
 * 原样发出去」，一眼看得出是哪个没生效。绝不硬塞一个空串或者半截结果。
 *
 * @param {string} expr 占位符里的表达式，如 `appSecret|sha256`、`'Vss_2024'|sha256`
 * @param {Object} vars 变量表
 * @param {string} source 完整原文（判断该不该去斜杠，要看占位符后面那个字符）
 * @param {number} offset 占位符在原文里的起点
 * @param {number} matchLength 占位符本身的长度
 */
function resolveVar(expr, vars, source, offset, matchLength) {
  const parsed = parseVarExpr(expr);
  if (!parsed) return null;

  let value;

  if (parsed.literal !== null) {
    // 明文：写死在报文里，不依赖任何配置，永远取得到
    value = parsed.literal;
  } else {
    value = baseValue(parsed.name, vars, source, offset, matchLength);
    if (value === null) return null;
  }

  if (!parsed.filter) return value;

  const filter = VAR_FILTERS[parsed.filter];
  // 不认识的过滤器：当作取不到，占位符原样留着，别悄悄发一段没哈希的明文出去
  return filter ? filter(value) : null;
}

/** 单个变量名的取值：内置变量现算，其余查变量表 */
function baseValue(name, vars, source, offset, matchLength) {  // 内置变量（$timestamp / $datetime-8h 之类）：现算，不走环境配置
  const builtin = resolveBuiltin(name);
  if (builtin !== null) return builtin;

  const value = vars[name];
  const usable =
    Object.prototype.hasOwnProperty.call(vars, name) &&
    value !== '' &&
    value !== undefined &&
    value !== null;
  if (!usable) return null;

  let out = String(value);
  // 只看变量占位符后面紧跟着的那个字符（基于原字符串，不受替换影响）
  if (out.endsWith('/') && source[offset + matchLength] === '/') {
    out = out.slice(0, -1);
  }
  return out;
}

/**
 * 这个占位符此刻能不能算出值 —— 只回答「能 / 不能」，不返回值本身。
 *
 * 高亮层用它决定标绿还是标红。刻意**复用 resolveVar**：判据只有一份，
 * 就不可能走偏成「看着是绿的，发出去却是个原样保留的占位符」——
 * 那种不一致比不标色还难查。
 *
 * source / offset 那两个参数只服务于「变量值结尾的斜杠要不要去掉」，这里传空
 * 就行：`source[-1]` 是 undefined，不等于 '/'，那段逻辑自然不触发。
 */
export function canResolveVar(expr, vars = {}) {
  return resolveVar(expr, vars, '', -1, 0) !== null;
}

/**
 * 去掉 JSON body 里的 `//` 注释（到行尾为止）。发送和格式校验都先过一遍这里。
 *
 * 逐字符扫描，而不是拿 `/\/\/.*$/` 之类的正则整段替换：`"url": "http://a.com"`
 * 里的双斜杠是字符串内容，正则替换会把后面半截一起吃掉，直接把请求改坏。
 * 只有引号（含 \" 转义）之外的双斜杠才算注释。
 *
 * 注释内容删掉，但换行保留：体量不变，报错时给的行列位置才和编辑器里对得上。
 */
export function stripJsonComments(text) {
  const source = String(text ?? '');
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];

    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      if (i < source.length) out += '\n';
      continue;
    }

    out += ch;
  }

  return out;
}

/**
 * JSON body 专用的变量替换。
 *
 * 和 interpolate 只差一点：占位符**两侧没有引号**、而变量值又不是合法 JSON 字面量时，
 * 自动补上引号并转义。
 *
 *   "pass": {{pass}}     pass=abc      →  "pass": "abc"
 *   "pass": {{pass}}     pass=123      →  "pass": 123
 *   "pass": {{pass}}     pass=[1,2]    →  "pass": [1,2]
 *   "pass": "{{pass}}"   pass=abc      →  "pass": "abc"     ← 两侧已有引号，作为字符串内容转义后放入
 *   "pass": "{{pass}}"   pass=a"b       →  "pass": "a\"b"   ← 值里的引号/反斜杠/换行会被转义，不破坏外层 JSON
 *
 * 为什么要替用户补：{{x}} 是纯文本替换。写 `"pass": {{pass}}` 的时候，
 * 变量是数字就合法、是字符串就不合法 —— 用户没法同时满足，因为变量值本身不带引号。
 * 比起让每个人去记「字符串必须写成 "{{pass}}"」，不如这里按值的实际形态判断。
 */
export function interpolateJson(text, vars = {}) {
  const source = String(text ?? '');
  return source.replace(VAR_TOKEN_G, (match, key, offset) => {
    const value = resolveVar(key, vars, source, offset, match.length);
    if (value === null) return match;

    // 两侧已经被引号包住：值作为字符串内容嵌入，内部特殊字符按 JSON 规则转义
    const before = source.slice(0, offset);
    const after = source.slice(offset + match.length);
    if (/"\s*$/.test(before) && /^\s*"/.test(after)) {
      return JSON.stringify(String(value)).slice(1, -1);
    }

    // 值本身就是合法 JSON 字面量（数字、布尔、null、数组、对象、带引号的字符串）：直接用
    try {
      JSON.parse(value);
      return value;
    } catch {
      // 落到这里说明是普通字符串 —— JSON 里必须带引号，顺手转义
      return JSON.stringify(value);
    }
  });
}

/**
 * 把变量值当成**字符串内容**放进 JS 字面量：反斜杠、引号、换行都得转义。
 *
 * 变量值本身是纯文本，不是源码。有人配了 `a"b` 或 `C:\tmp`，直接拼进
 * `var x = "{{v}}"` 会把字符串提前闭合 / 把 `\t` 变成制表符 —— 更糟的是
 * 值里带 `'; fetch(...)` 时等于把环境配置当成代码执行。
 */
function escapeJsStringBody(value, quote) {
  let out = String(value)
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  if (quote === '"') out = out.replace(/"/g, '\\"');
  else if (quote === "'") out = out.replace(/'/g, "\\'");
  else {
    // 模板字符串：反引号和 ${ 都得挡住，${ 会被当成插值表达式
    out = out.replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
  }
  return out;
}

/**
 * 脚本专用的变量替换：`{{变量}}` → 能直接写进 JS 的字面量。
 *
 * 目标是让 `var app_id = {{appid}};` 这种写法真能跑 —— 所以和 interpolate
 * 不同，值要带类型：
 *
 *   var app_id = {{appid}}     appid=abc   →  var app_id = "abc"
 *   var n = {{count}}          count=42    →  var n = 42
 *   var s = "前缀{{appid}}"     appid=abc   →  var s = "前缀abc"
 *
 * 判断口径和 interpolateJson 一致（值本身是合法 JSON 字面量就原样用），
 * 但多一层上下文：变量写在字符串**里面**时，值是那段字符串的内容，只能转义、
 * 不能再补一层引号；独立成表达式时才补字面量。
 *
 * 上下文不是靠正则猜的，而是走 scanJs 的 token：它已经把带 {{}} 的字面量
 * 切成「开头 / 变量 / 结尾」几段，也认得注释和字符串里的 `//`。跟着这几段
 * 走一遍，注释里的占位符天然不会被替换、也不会算漏配 —— 顺手写一句
 * `// {{token}} 从环境取` 不该让整个请求跑不起来。
 *
 * @returns {{code:string, missing:string[]}}
 *   code 替换后的源码；missing 是取不到值的变量名，调用方据此在跑脚本前报错 ——
 *   把 `{{missing}}` 原样送进脚本沙箱只会得到一句看不懂的 SyntaxError
 */
export function interpolateScript(code, vars = {}) {
  const source = String(code ?? '');
  const tokens = scanJs(source);
  const missing = [];
  let out = '';
  let offset = 0;

  for (const token of tokens) {
    // quote 由词法扫描器直接给出：字符串/模板文本内的变量为对应分隔符，代码位置的变量为 null
    const quote = token.cls === 'var' ? token.quote || null : null;

    if (token.cls !== 'var') {
      out += token.text;
      offset += token.text.length;
      continue;
    }

    const match = token.text;
    const value = resolveVar(token.expr, vars, source, offset, match.length);
    if (value === null) {
      const name = varNameOf(token.expr) || String(token.expr).trim();
      if (!missing.includes(name)) missing.push(name);
      out += match;
    } else if (quote) {
      out += escapeJsStringBody(value, quote);
    } else {
      // 独立成表达式：数字 / 布尔 / 数组 / 对象保持原类型，其余当字符串
      try {
        JSON.parse(value);
        out += value;
      } catch {
        out += JSON.stringify(value);
      }
    }
    offset += match.length;
  }

  return { code: out, missing };
}

/** 只保留启用且填了 key 的 header，并做变量替换。 */
export function activeHeaders(request, vars = {}) {
  return (request.headers || [])
    .filter((h) => h.enabled && String(h.key || '').trim())
    .map((h) => ({ key: interpolate(h.key, vars), value: interpolate(h.value, vars) }));
}

/** 找出文本里引用到的所有变量名（去重，保持出现顺序）。纯明文不算引用。 */
export function collectVarNames(text) {
  const names = new Set();
  // 用 matchAll：它按规范复制一份正则，不动共享正则的 lastIndex
  for (const m of String(text ?? '').matchAll(VAR_TOKEN_G)) {
    /*
     * 捕获组给的是**整个表达式**（可能是 `'明文'|sha256`）。这里要的是里面的变量名：
     * 拿整串去找变量必然找不到，后果是漏配检查把一步好好的请求拦下来，
     * 数据依赖判断也会把 {{列名|sha256}} 这种当成「不依赖数据」而只跑一次。
     */
    const name = varNameOf(m[1]);
    if (name) names.add(name);
  }
  return [...names];
}

/**
 * 把字符串按「没解析出来的 {{变量}}」切段，便于界面上把它们标红。
 * 传入的应该是已经 interpolate 过的文本 —— 剩下的 {{xxx}} 就是没配上的。
 * @returns {{text:string, miss:boolean}[]}
 */
export function splitUnresolved(text) {
  const str = String(text ?? '');
  // 本地一份：带 g 的正则 exec 会改 lastIndex，共享实例在循环里用容易互相干扰
  const re = new RegExp(VAR_UNRESOLVED_G.source, 'gu');
  const parts = [];
  let last = 0;
  let m;

  while ((m = re.exec(str)) !== null) {
    if (m.index > last) parts.push({ text: str.slice(last, m.index), miss: false });
    parts.push({ text: m[0], miss: true });
    last = m.index + m[0].length;
  }
  if (last < str.length) parts.push({ text: str.slice(last), miss: false });
  return parts;
}
