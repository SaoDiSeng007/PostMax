// ---------------------------------------------------------------------------
// 变量目录：把「有哪些变量」和「此刻有没有值」拆成两层
//
// 原先只有一张 vars（环境 < 账号 < 用户运行时）。它是**值**的表，没跑过的脚本
// 自然不在里面 —— 于是「脚本会写 token」这件事在编辑器里根本不存在：补全没有，
// {{token}} 标红，看上去像配错了。
//
// 这里补的是**声明**那一层：脚本里写死的 env.set('x', …) / extracts[].to 说明
// 「这个名字将来会有值」。声明是静态的、可以随脚本现算，不落盘；值仍然只在
// 运行 / 发送时产生。
//
// 光知道「有声明」还不够，得说清**什么时候**有：
//
//   before  本请求的前置脚本，发送替换之前就会跑     → 发送时一定有（pending-own）
//   before  别的请求 / 公共脚本产出                 → 要看它跑没跑（pending-external）
//   after   本请求的提取 / 后置，响应回来之后才写     → 同一请求发送前「来不及」
//   after   别的请求的提取 / 后置                   → 对后续请求可用，算外部待产出
//
// 把「响应后才有」单独判成 too-late，而不是并进「没配置」：这两种错法完全不同，
// 一个该去改顺序，一个该去补配置。混在一起最容易被误判。
// ---------------------------------------------------------------------------
import { VAR_NAME_ONLY } from './vartoken.js';

/** 变量的状态。界面上按这个上色 / 说人话，别在各处再判一遍 */
export const VAR_STATUS = {
  /** 有值，这次能直接替换 */
  READY: 'ready',
  /** 本请求前置脚本会写，只是还没跑 —— 发送时必然先写 */
  PENDING_OWN: 'pending-own',
  /** 别的请求 / 没插进来的脚本会写，得先跑那一次 */
  PENDING_EXTERNAL: 'pending-external',
  /** 本请求的提取 / 后置才会写 —— 这次发出去时还没有 */
  TOO_LATE: 'too-late',
  /** 测试数据列 / 上游步骤产出：编辑时本来就没有值，不算漏配 */
  PLACEHOLDER: 'placeholder',
  /** 没有值，也没有任何声明 —— 真正的漏配 */
  MISSING: 'missing',
};

/**
 * 脚本里写死变量名的 `env.set('x', …)` / `pm.environment.set` / `pm.variables.set`。
 *
 * 结尾的 `\s*[,)]` 不能省：少了它，`env.set('t' + '-' + i, v)` 会把第一个字面量
 * `t` 当成产出的变量名，凭空多出一个假声明。动态拼出来的名字静态认不出，
 * 这是有意的取舍 —— 宁可少报，也不要报一个错的。
 */
const SET_CALL =
  /\b(?:env|variables|environment)\s*\.\s*set\s*\(\s*(['"`])([^'"`]+)\1\s*[,)]/g;

/** 只要出现调用就算一次写入（用来判断「还有动态名没认出来」） */
const SET_ANY = /\b(?:env|variables|environment)\s*\.\s*set\s*\(/g;

/** 这个名字能不能当变量名。和 {{}} 的识别共用 vartoken 那一份字符集 */
function validName(name) {
  return !!name && VAR_NAME_ONLY.test(name);
}

/**
 * 一段脚本会写哪些变量名（只认写死的字面量）。
 *
 * 去重、保持出现顺序；顺序不动是有用的：环境页 / 候选列表里按脚本里写的次序摆，
 * 比按字典序更像「这段脚本做了什么」。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function varNamesOfScript(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text ?? '').matchAll(SET_CALL)) {
    const name = m[2].trim();
    if (!validName(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * 这段脚本里有没有静态认不出的写入（`env.set(name, …)` / `env.set('t-' + i, …)`）。
 *
 * 不参与状态判定，只用来在界面上补一句「还有动态变量名没列出来」——
 * 不说的话，用户会以为列表是完整的，然后疑惑「明明写了怎么没有」。
 */
export function hasDynamicScriptWrites(text) {
  const source = String(text ?? '');
  const calls = [...source.matchAll(SET_ANY)].length;
  return calls > varNamesOfScript(source).length;
}

/**
 * 脚本产出 → 声明。
 *
 * @param {string} text 真正会跑的那段（公共脚本草稿 / 自定义脚本）
 * @param {Object} options
 * @param {'before'|'after'|'any'} options.phase 发送前 / 响应后 / 还没插入请求（公共脚本库）
 * @param {string} options.label 给用户看的产出者，如「登录 · 前置脚本」
 * @param {boolean} [options.own] 是不是当前这个请求自己的脚本
 * @param {'script'|'extract'} [options.kind]
 * @param {string} [options.ref] 产出者是个请求时它的 id —— 告示里的变量名点了能跳过去
 * @returns {Array<Object>}
 */
export function declsOfScript(text, { phase, label, own = false, kind = 'script', ref = '' } = {}) {
  return varNamesOfScript(text).map((name) => ({
    name,
    phase,
    kind,
    own: !!own,
    label: String(label || ''),
    ref: String(ref || ''),
  }));
}

/**
 * 提取配置 → 声明。提取永远发生在响应回来之后，所以 phase 固定 after。
 *
 * @param {Object} request
 * @param {{label?:string, own?:boolean, ref?:string}} [options]
 */
export function declsOfExtracts(request, { label = '', own = false, ref = '' } = {}) {
  const seen = new Set();
  const out = [];
  (request?.extracts || []).forEach((item) => {
    const name = String(item?.to || '').trim();
    if (!validName(name) || seen.has(name)) return;
    seen.add(name);
    out.push({ name, phase: 'after', kind: 'extract', own: !!own, label: String(label || ''), ref: String(ref || '') });
  });
  return out;
}

/**
 * 一个变量名最该被提起的产出者：本请求前置 > 外部前置 > 本请求后置 > 其它。
 *
 * 多个脚本写同一个名字是允许的（值按写入顺序覆盖），但界面上只说一个 ——
 * 说一串等于没说。真正执行时不替用户挑，见设计里的冲突规则。
 */
function bestDecl(entry) {
  const list = entry.decls || [];
  return (
    list.find((d) => d.own && d.phase === 'before') ||
    list.find((d) => d.phase === 'before') ||
    list.find((d) => d.own && d.phase === 'after') ||
    list.find((d) => d.phase === 'after') ||
    list[0] ||
    null
  );
}

/** 值算不算「真的有」——和 api.js 的 baseValue 同一条口径：空串等于没配 */
function usable(value) {
  return value !== '' && value !== undefined && value !== null;
}

/**
 * 定一个变量的状态。
 *
 * 顺序是有讲究的：先看有没有值；再看本请求前置（最可靠）；再看外部前置；
 * 最后才把「本请求后置 / 提取」判成来不及。反过来先判 after 的话，
 * 一个既被前置写过、又被后置覆盖的名字会被误报成「这次没有」。
 */
function statusOfEntry(entry) {
  if (entry.hasValue) return VAR_STATUS.READY;
  if (entry.placeholder) return VAR_STATUS.PLACEHOLDER;

  const ownBefore = entry.decls.some((d) => d.own && d.phase === 'before');
  if (ownBefore) return VAR_STATUS.PENDING_OWN;

  if (entry.decls.some((d) => d.phase === 'before')) return VAR_STATUS.PENDING_EXTERNAL;

  if (entry.decls.some((d) => d.own && d.phase === 'after')) return VAR_STATUS.TOO_LATE;

  if (entry.decls.length) return VAR_STATUS.PENDING_EXTERNAL;
  return VAR_STATUS.MISSING;
}

/** 界面上那句解释。状态不同，说法必须不同 —— 否则用户不知道该改哪儿 */
function describeEntry(entry) {
  const d = bestDecl(entry);
  const who = d && d.label ? `「${d.label}」` : '';
  switch (entry.status) {
    case VAR_STATUS.PENDING_OWN:
      return who ? `发送时由${who}写入` : '发送时由本请求的前置脚本写入';
    case VAR_STATUS.PENDING_EXTERNAL:
      return who ? `由${who}产出，还没运行` : '由别的脚本产出，还没运行';
    case VAR_STATUS.TOO_LATE:
      return who
        ? `由${who}在响应后写入，本次发送前还没有值`
        : '响应后才会写入，本次发送前还没有值';
    case VAR_STATUS.PLACEHOLDER:
      return '运行时才有值（测试数据 / 上游步骤）';
    case VAR_STATUS.READY:
      return who ? `由${who}写入` : '';
    default:
      return '';
  }
}

/**
 * 建目录。
 *
 * @param {Object} options
 * @param {Object} [options.vars] 当前生效的变量值表（环境 < 账号 < 用户运行时）
 * @param {Array<Object>} [options.decls] 所有声明（见 declsOfScript / declsOfExtracts）
 * @param {string[]} [options.placeholders] 编辑时本来就没有值的名字（测试数据列等）
 * @returns {{entries:Array<Object>, byName:Map<string,Object>}}
 */
export function buildVarCatalog({ vars = {}, decls = [], placeholders = [] } = {}) {
  const byName = new Map();

  const ensure = (name) => {
    let entry = byName.get(name);
    if (!entry) {
      entry = {
        name,
        value: '',
        hasValue: false,
        placeholder: false,
        decls: [],
        status: VAR_STATUS.MISSING,
        desc: '',
      };
      byName.set(name, entry);
    }
    return entry;
  };

  Object.keys(vars || {}).forEach((name) => {
    const entry = ensure(name);
    entry.value = String(vars[name] ?? '');
    entry.hasValue = usable(vars[name]);
  });

  (decls || []).forEach((decl) => {
    if (!decl || !validName(decl.name)) return;
    const entry = ensure(decl.name);
    // 本请求的草稿和项目里那份是同一条声明（保存后两边都有）：按「谁 + 时机 + 类型」
    // 去重，碰到本请求这一份就把 own 提上来 —— 状态判定要靠它
    const same = entry.decls.find(
      (d) => d.phase === decl.phase && d.kind === decl.kind && d.label === decl.label
    );
    if (same) {
      if (decl.own) same.own = true;
      // ref 谁有就带上：草稿那份和项目那份是同一条声明，只有一边知道产出请求的 id
      if (!same.ref && decl.ref) same.ref = decl.ref;
      return;
    }
    entry.decls.push({
      name: decl.name,
      phase: decl.phase,
      kind: decl.kind || 'script',
      own: !!decl.own,
      label: String(decl.label || ''),
      ref: String(decl.ref || ''),
    });
  });

  (placeholders || []).forEach((name) => {
    if (!validName(name)) return;
    ensure(name).placeholder = true;
  });

  byName.forEach((entry) => {
    entry.status = statusOfEntry(entry);
    entry.desc = describeEntry(entry);
  });

  return { entries: [...byName.values()], byName };
}

/**
 * 按名字查一个条目；没有就当场给一个「没声明」的。补全 / 漏配检查都走这里，
 * 免得各处自己写 `catalog.get(name) || { status:'missing' }` 而漏掉字段。
 */
export function varEntryOf(catalog, name) {
  const key = String(name ?? '');
  return (
    (catalog && catalog.byName && catalog.byName.get(key)) || {
      name: key,
      value: '',
      hasValue: false,
      placeholder: false,
      decls: [],
      status: VAR_STATUS.MISSING,
      desc: '',
    }
  );
}

/** 这个状态算不算「等一会儿会有」—— 界面上用中性色，不标红 */
export function isPendingStatus(status) {
  return status === VAR_STATUS.PENDING_OWN || status === VAR_STATUS.PENDING_EXTERNAL;
}
