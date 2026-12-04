// ---------------------------------------------------------------------------
// 变量补全：在输入框里敲 {{ 时给出候选
//
// 这里只有纯逻辑（判断该不该弹、候选怎么排），不碰 DOM；
// 下拉长什么样、怎么插进输入框，交给用的地方处理。
// ---------------------------------------------------------------------------
import { VAR_NAME_ONLY } from './vartoken.js';
import { sha256Hex } from './sha256.js';
import { VAR_STATUS, isPendingStatus } from './varCatalog.js';

/**
 * 内置变量：不来自环境配置，发送时由 interpolate 现算。
 *
 * 名字以 $ 开头是为了和环境里自己起的变量区分开 —— 万一真有人想建一个
 * 叫 timestamp 的环境变量，也不会跟这里打架。
 */
export const BUILTIN_VARS = [
  { name: '$timestamp', desc: '时间戳 · 秒（10 位）' },
  { name: '$timestampMs', desc: '时间戳 · 毫秒（13 位）' },
  { name: '$datetime', desc: '当前时间 · YYYY-MM-DD HH:mm:ss（可带偏移：$datetime-8h / $datetime+2h30m）' },
  { name: '$utcdatetime', desc: '当前 UTC 时间 · yyyyMMddHHmmss（紧凑、无分隔符）' },
  { name: '$orderId', desc: '订单号 · 前缀(默认 3701) + yyyyMMddHHmmss（前缀可改：$orderId-8848）' },
];

/** 内置变量的求值函数。带偏移的 $datetime 和带前缀的 $orderId 走下面单独一套解析，不在这张表里 */
export const BUILTIN_RESOLVERS = {
  $timestamp: () => String(Math.floor(Date.now() / 1000)),
  $timestampMs: () => String(Date.now()),
  $utcdatetime: () => formatUtcCompact(new Date(Date.now())),
};

/**
 * 变量过滤器：`{{源|sha256}}` 里 `|` 后面那个。
 *
 * 现在只有 SHA-256 一个 —— 先把需求解决掉，别急着铺一套通用的管道机制。
 * 以后要加（md5 / sha512 / base64 …），在这儿补一行就行，**语法那侧不用动**：
 * vartoken.js 只管「长得像不像一个过滤器」，认不认识由这张表说了算。
 * 表里没有的名字，替换时原样保留占位符（和变量漏配一个表现），不会硬塞一个值进去。
 */
export const VAR_FILTERS = {
  sha256: sha256Hex,
};

/**
 * 时间偏移：`$datetime-8h`（减 8 小时）、`$datetime+2h30m`（加 2 小时 30 分）。
 *
 * 单位和数字都可叠着写，单位 m=分钟 h=小时 d=天；`$datetime` 自己就是此刻。
 * 偏移写在**名字**里而不是另开一套语法，是因为变量名那套（{{}} 的识别、
 * 补全、替换、漏配检查）已经铺到十几处了，多一种写法就要多改十几处。
 */
const DATETIME_VAR = /^\$datetime(?:([+-])((?:\d+[mhd])+))?$/;

/**
 * 订单号：`$orderId`（默认前缀 3701）或 `$orderId-<前缀>`（自定义前缀）。
 *
 * 前缀是「前部分」，后缀固定是 UTC 紧凑时间戳 yyyyMMddHHmmss —— 订单号要跨时区、
 * 跨夏令时都稳定，所以后缀取 UTC 而不是本地时间（见 formatUtcCompact）。前缀编码在
 * 名字里，和 $datetime 把偏移编码在名字里是同一个思路：变量名那套识别 / 补全 / 替换
 * / 漏配检查已经铺得到处都是，多一种写法就要多改十几处。
 *
 * 分隔符用 `-`：它已经在名字字符集里，且不会出现在「字母 / 数字 / 下划线 / 点」组成
 * 的前缀里，所以 `(.+)` 能干净地把前缀切出来。前缀里出现 `-` 会被认成「没有这一格」，
 * 退化回默认前缀 —— 这是有意的：让用户去浮层顶上的输入框填前缀，而不是在名字里手敲。
 */
const ORDERID_VAR = /^\$orderId(?:-(.+))?$/;

const UNIT_MS = { m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };

/**
 * 能接受的时间范围：年份必须正好 4 位，才撑得住 `YYYY-MM-DD HH:mm:ss` 这个格式。
 *
 * 这个下限不是拍脑袋来的：`formatDatetime` 用的是 `getFullYear()`，它只在
 * 1000–9999 之间才自然给出 4 位。越界之后拼出来的是 `29405-11-07 14:42:12`
 * 或者 `-25353-09-19 14:47:55` —— 看着像时间，其实格式已经塌了；再往大还会
 * 直接越过 `Date` 的表示范围，得到 `NaN-NaN-NaN NaN:NaN:NaN`。
 *
 * 偏移是用户手敲的，敲错一个数量级就会落到这儿，所以必须拦住。
 */
const MIN_YEAR = 1000;
const MAX_YEAR = 9999;

/** 把 `8h30m` 这种偏移段算成毫秒数（符号由调用方给） */
function offsetMs(sign, body) {
  const total = [...String(body).matchAll(/(\d+)([mhd])/g)].reduce(
    (sum, [, n, unit]) => sum + Number(n) * UNIT_MS[unit],
    0
  );
  return sign === '-' ? -total : total;
}

/**
 * 偏移 → 日期；算不出「格式撑得住」的时间就返回 null。
 *
 * 单独抽出来是因为有两个地方要问同一个问题：`resolveBuiltin` 想知道「该替换成什么」，
 * `parseDatetimeOffset` 想知道「这个偏移能不能收」。两边要是各判各的，迟早会出现
 * 「面板放行、替换时却算不出来」的缝。
 */
function datetimeFromOffset(sign, body) {
  const date = new Date(Date.now() + offsetMs(sign, body));
  if (Number.isNaN(date.getTime())) return null;

  const year = date.getFullYear();
  return year < MIN_YEAR || year > MAX_YEAR ? null : date;
}

/** 本地时间按 `YYYY-MM-DD HH:mm:ss` 摆出来（和界面上其它时间显示一个样式） */
export function formatDatetime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/**
 * 当前 UTC 时间按 `yyyyMMddHHmmss` 摆出来（紧凑、无分隔符）。
 *
 * 订单号这类业务字段用 UTC 而不是本地时间：跨时区、跨夏令时都不会让同一毫秒算出
 * 两个不同的串，也不会因为时区差把「日期」算到前一天去。用 `getUTC*` 取分量，
 * 而不对 Date 做整体偏移 —— 偏移法在跨日 / 跨月边界上容易差出一天。
 */
export function formatUtcCompact(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  );
}

/**
 * 算一个内置变量的值；不是内置变量返回 null（调用方据此判断「要不要走变量表」）。
 *
 * 每次调用现算 —— 时间戳、时间这类值缓存住就会和实际发出去的对不上。
 */
export function resolveBuiltin(name) {
  const key = String(name ?? '');
  const fixed = BUILTIN_RESOLVERS[key];
  if (fixed) return fixed();

  const m = DATETIME_VAR.exec(key);
  if (m) {
    const date = datetimeFromOffset(m[1], m[2]);
    /*
     * 偏移大到算不出合法时间（手敲进来的，浮层那边拦不住所有人）：当作「取不到值」
     * 返回 null。调用方据此保留原占位符（见 api.js 的 resolveVar），URL 上直接看得见
     * 是哪个变量没落地 —— 总好过悄悄发一个 `t=NaN-NaN-NaN NaN:NaN:NaN` 出去。
     */
    return date ? formatDatetime(date) : null;
  }

  const om = ORDERID_VAR.exec(key);
  if (om) {
    // 没写前缀（纯 `$orderId`）或前缀敲成了空 → 默认 3701。
    // 前缀直接拼到 UTC 紧凑时间戳前面；前缀本身的合法性由浮层输入框把关，
    // 这里不做字符限制 —— 就算前缀夹了奇怪字符，最多是订单号长得丑，不会算错或崩。
    const prefix = (om[1] ?? '').trim() || '3701';
    return `${prefix}${formatUtcCompact(new Date(Date.now()))}`;
  }

  return null;
}

/**
 * 是不是内置变量（漏配检查要用：内置的不算「没配」）。
 *
 * 这里只看**名字长得对不对**，不看偏移算不算得出来 —— 越界的偏移在浮层那一步
 * 就被挡了，走到这儿的基本都是正常值。真有人手敲一个越界的进来，`resolveBuiltin`
 * 会给 null，占位符原样留在报文里，一眼就能看见。
 */
export function isBuiltinVar(name) {
  const key = String(name ?? '');
  return (
    Object.prototype.hasOwnProperty.call(BUILTIN_RESOLVERS, key) ||
    DATETIME_VAR.test(key) ||
    ORDERID_VAR.test(key)
  );
}

/**
 * 偏移文本 → 变量名。
 *
 * 让人直接在框里敲偏移，而不是拨「符号 + 数字 + 单位」三个控件：语法本来就支持
 * 叠写（`+2h30m`），三个控件反而表达不出来 —— 想写「2 小时 30 分」得拆成两步，
 * 而两步之间根本存不下「既加小时又加分钟」这个状态。
 *
 * 接受的写法：`-8h`、`+2h30m`、`-1d12h`、`90m`；不带符号的 `8h` 当作 `+8h`；
 * 空字符串表示此刻（拼出来就是 `$datetime`）。
 *
 * 除了语法，还要过一遍「算出来是不是个正经时间」—— 见 datetimeFromOffset。
 * 光看语法的话，`999999999d` 是合法的，可它算出来是 `NaN-NaN-NaN NaN:NaN:NaN`。
 *
 * 不合法时**不硬拼一个名字**出来 —— 拼出来的东西会当成普通变量名，替换时找不到值，
 * 界面上表现为「变量标红 / 原样发出去」，排查起来完全看不出是这里写错了。
 *
 * @returns {{ok:boolean, name:string, error:string}}
 */
export function parseDatetimeOffset(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: true, name: '$datetime', error: '' };

  if (/[^0-9mhd+-]/.test(raw)) {
    return { ok: false, name: '', error: '只能用数字和 m / h / d 这三个单位' };
  }
  if (/[+-]/.test(raw.slice(1))) {
    return { ok: false, name: '', error: '正负号只能写在最前面' };
  }

  const m = /^([+-]?)((?:\d+[mhd])+)$/.exec(raw);
  if (!m) {
    return {
      ok: false,
      name: '',
      error: '写法是「数字 + 单位」：m 分钟 / h 小时 / d 天，可以叠着写（如 2h30m）',
    };
  }

  const sign = m[1] || '+';
  if (!datetimeFromOffset(sign, m[2])) {
    return { ok: false, name: '', error: '偏移太大了，算出来超出 1000–9999 年，时间格式会撑不住' };
  }

  return { ok: true, name: `$datetime${sign}${m[2]}`, error: '' };
}

/** 变量名允许的字符。定义在 vartoken.js，和替换用的那一份是同一个 */
const NAME_CHARS = VAR_NAME_ONLY;

/**
 * 光标处是不是正在写一个 {{变量}}。
 *
 * @param {string} text 输入框的完整内容
 * @param {number} caret 光标位置
 * @returns {{active:boolean, query:string, start:number}}
 *   active 该不该弹候选
 *   query  已经敲进去的过滤词
 *   start  `{{` 里第一个 `{` 的位置 —— 选中候选项时要从这里开始替换
 */
export function detectVarTrigger(text, caret) {
  const before = String(text ?? '').slice(0, Math.max(0, caret ?? 0));

  // 从光标往前找最近的一个 {{
  const open = before.lastIndexOf('{{');
  if (open < 0) return { active: false, query: '', start: -1 };

  const segment = before.slice(open + 2);

  // 中间夹着 } 说明这个变量早就写完了，现在不是在写变量
  if (segment.includes('}')) return { active: false, query: '', start: -1 };

  // 允许的字符集之外的内容（空格、换行、引号…）说明已经不在变量里了。
  // 这条很关键：「{ "a": {{ }}」这种 JSON 里的花括号不会被误判
  if (!NAME_CHARS.test(segment)) return { active: false, query: '', start: -1 };

  return { active: true, query: segment, start: open };
}

/**
 * 候选里的一个条目。值 / 状态 / 产出者都摆在一处 —— 下拉和插入浮层共用这一份，
 * 「有值但还没产出」「响应后才有」这些差别就不会两处各说各话。
 */
function candidateOf(name, value, entry) {
  const status = entry?.status || (String(value ?? '') === '' ? 'empty' : VAR_STATUS.READY);
  return {
    name,
    value: String(value ?? ''),
    builtin: false,
    status,
    desc: entry?.desc || '',
    pending: isPendingStatus(status),
    tooLate: status === VAR_STATUS.TOO_LATE,
    placeholder: status === VAR_STATUS.PLACEHOLDER,
    declared: !!entry,
  };
}

/**
 * 把当前环境变量、脚本声明和内置变量合成候选列表。
 *
 * @param {Object} vars 当前生效的变量表（环境 + 账号 + 用户运行时已合并）
 * @param {string} query 过滤词，逐字符匹配
 * @param {Array} [declared] 变量目录的条目（见 varCatalog.buildVarCatalog）。
 *   传了它，还没跑过的脚本变量也会出现在候选里，标成「待产出」而不是根本不存在。
 */
export function buildVarCandidates(vars = {}, query = '', declared = []) {
  const items = [];
  const byName = new Map();

  const add = (item) => {
    if (byName.has(item.name)) return byName.get(item.name);
    byName.set(item.name, item);
    items.push(item);
    return item;
  };

  Object.keys(vars || {}).forEach((name) => {
    add(candidateOf(name, vars[name], null));
  });

  (declared || []).forEach((entry) => {
    if (!entry || !entry.name) return;
    const exists = byName.get(entry.name);
    if (exists) {
      // 同一个名字两边都有：以目录为准。目录知道它是「待产出」还是「来不及」，
      // 而 vars 只回答「现在有没有值」——只看后者会把它重新画成漏配
      const next = candidateOf(entry.name, exists.value, entry);
      Object.assign(exists, next);
      return;
    }
    add(candidateOf(entry.name, entry.value, entry));
  });

  BUILTIN_VARS.forEach((item) => {
    add({
      name: item.name,
      value: resolveBuiltin(item.name) ?? '',
      desc: item.desc,
      builtin: true,
      status: VAR_STATUS.READY,
      pending: false,
      tooLate: false,
      placeholder: false,
      declared: false,
    });
  });

  const keyword = String(query || '').toLowerCase();
  const matched = keyword
    ? items.filter((item) => item.name.toLowerCase().includes(keyword))
    : items;

  /*
   * 有值的排前面，其次是「待产出」，再是「响应后才有」，内置变量垫底。
   * 内置变量大多数时候用不到，混在前面会让常用变量每次都要往下找。
   */
  const rank = (item) => (item.builtin ? 3 : item.pending ? 1 : item.tooLate ? 2 : 0);
  return matched.sort((a, b) => rank(a) - rank(b));
}

/**
 * 按「自定义变量 / 系统变量」分好组的候选，给带搜索框的插入浮层用。
 *
 * 和 buildVarCandidates 的分工：那个给 {{ 补全用 —— 一个扁平列表，
 * 越简单越好；这个要分组，因为浮层里有搜索框，分组标题能帮人定位。
 */
export function buildGroupedCandidates(vars = {}, query = '', declared = []) {
  const keyword = String(query || '').trim().toLowerCase();
  const hit = (name) => !keyword || name.toLowerCase().includes(keyword);

  const declByName = new Map(
    (declared || []).filter((entry) => entry && entry.name).map((entry) => [entry.name, entry])
  );

  // 自定义变量 = 配置里加的（环境分组的变量 + 当前账号的认证信息）。
  // 同名变量在目录里也有声明时，把状态 / 产出者一起带过来 —— 否则一行明明
  // 「还没产出」，这里仍会显示「空值」，两处说的不是一件事
  const custom = Object.keys(vars || {})
    .filter(hit)
    .map((name) => candidateOf(name, vars[name], declByName.get(name)));

  /*
   * 脚本产出：目录里声明过、但当前变量表里还没有的名字。
   *
   * 已经出现在自定义变量里的不再列一遍 —— 同一个名字摆两行，用户会以为
   * 是两个变量。它们的状态已经由 candidateOf 带过去了。
   */
  const declaredOnly = (declared || [])
    .filter((entry) => entry && entry.name)
    .filter((entry) => !Object.prototype.hasOwnProperty.call(vars || {}, entry.name))
    .filter((entry) => hit(entry.name))
    .map((entry) => candidateOf(entry.name, '', entry));

  // 系统变量 = 前端内置的那几个，名字带 $ 前缀。
  // 时间偏移不往这儿塞预设：浮层顶部那个偏移输入框能直接敲任意偏移（包括 -8h 这种），
  // 同一个东西给两个入口，只会让人不知道该点哪个
  const system = BUILTIN_VARS.map((item) => item.name)
    .filter(hit)
    .map((name) => ({
      name,
      value: resolveBuiltin(name) ?? '',
      desc: BUILTIN_VARS.find((b) => b.name === name)?.desc || '',
      builtin: true,
    }));

  // 过滤后空掉的组直接不出现，免得留下一个光秃秃的标题
  return [
    { title: '自定义变量', items: custom },
    { title: '脚本产出', items: declaredOnly },
    { title: '系统变量', items: system },
  ].filter((group) => group.items.length);
}

/**
 * 「插入为 SHA-256」用的固定写法，唯一一份定义。
 *
 *   shaVarToken('account')  →  {{'{{account}}'|sha('sha256')}}
 *
 * 单引号只是把内层的 {{account}} 和外层的 {{ }} / 过滤器隔开，不参与运算。
 * 界面上的示例、插入浮层、测试都从这儿拿，免得哪天语法改了只改了一处。
 */
export function shaVarToken(name) {
  return `{{'{{${name}}}'|sha('sha256')}}`;
}

/**
 * 把选中的候选写回输入框内容。
 *
 * @param {string} text 原内容
 * @param {number} start `{{` 的位置
 * @param {number} caret 当前光标位置
 * @param {string} name 选中的变量名
 * @param {boolean} [asSha] 插成「变量值再 SHA-256」的写法（插入浮层里的开关）
 * @returns {{text:string, caret:number, inserted:string, start:number, end:number}}
 *   新内容和新的光标位置；`inserted` / `start` / `end` 是给「原生插入」用的——
 *   只把这一段交给输入框，撤销栈里才有这一步（见 useVarInsert.js 的 writeText）。
 */
export function applyVarPick(text, start, caret, name, asSha = false) {
  const source = String(text ?? '');
  const before = source.slice(0, start);
  const end = Math.max(start, caret ?? start);
  const after = source.slice(end);
  const inserted = asSha ? shaVarToken(name) : `{{${name}}}`;

  return {
    text: before + inserted + after,
    caret: before.length + inserted.length,
    inserted,
    start: before.length,
    end,
  };
}
