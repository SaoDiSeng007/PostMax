// ---------------------------------------------------------------------------
// JS 语法扫描（只负责上色，不改内容）
//
// 和 scanJson 一样是「够用就行」的扫描器：不校验语法，也不要求 token 能拼成
// 合法 JS。敲到一半、引号还没闭合的时候照样能扫，最坏的结果只是某几个字符
// 颜色不对 —— 不会报错，也不会卡住。
//
// 一条硬约束：所有 token 的 text 依次拼起来必须和输入一字不差。
// 高亮层是铺在输入框下面**显示文字**的那一层，少一个字符，人看到的内容就和
// 实际存的不一样了 —— 这比颜色不准严重得多。tests/js-scan.test.js 钉着这条。
//
// {{变量}} 在脚本里**会在执行前被替换成值**（见 api.js 的 interpolateScript），
// 所以要认出来交给高亮层标绿 / 标红 —— 和 URL、Body 是同一套颜色语义。
// 注释里的不算：注释不会被替换，标了反而是骗人（注释分支排在前面）。
// ---------------------------------------------------------------------------

import { VAR_TOKEN_G, VAR_TOKEN_HEAD } from './vartoken.js';

/**
 * 关键字。`true / false / null` 不在这里 —— 它们是字面量，另给一档颜色。
 */
const KEYWORDS = new Set(
  (
    'var let const function return if else for while do switch case default break continue ' +
    'new delete typeof instanceof in of void try catch finally throw class extends super this ' +
    'import export from as async await yield static debugger'
  ).split(' ')
);

/** 字面量：和关键字同色（多数编辑器也这么处理），但语义上分开，改词表时不会混 */
const LITERALS = new Set(['true', 'false']);

/** 空值那一档：比正文淡，一眼看出「这里没有值」 */
const NULLISH = new Set(['null', 'undefined', 'NaN', 'Infinity']);

/**
 * 沙箱里预置的对象，加上写脚本时常用的内建。
 *
 * 单独一档颜色是有用的：写脚本最常问的是「这里能用什么」，名字被认出来
 * 本身就是答案；而 env / pm / response / request / CryptoJS 这几个到底存不存在，
 * 由 tests/script-api.test.js 对着真沙箱核对，不靠这份表保证。
 */
const BUILTINS = new Set([
  'env', 'pm', 'response', 'request', 'console', 'CryptoJS',
  'JSON', 'Math', 'Date', 'String', 'Number', 'Boolean', 'Array', 'Object',
  'RegExp', 'Promise', 'Error', 'parseInt', 'parseFloat', 'isNaN',
  'encodeURIComponent', 'decodeURIComponent', 'setTimeout',
]);

/** 这些关键字后面可以跟一个正则字面量（`return /x/.test(s)`） */
const REGEX_AFTER = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'case', 'do', 'else', 'yield', 'await', 'throw',
]);

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[\w$]/;
const DIGIT = /[0-9]/;

/** 数字：十进制（可带小数点 / 指数）、十六 / 八 / 二进制。前面已经确认首字符是数字或 `.` */
const NUMBER = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/;

/**
 * 把一段 JS 扫成一串 `{ text, cls }`。
 *
 * cls 为空表示「普通文本」；有值的是 comment / string / number / keyword /
 * literal / null / builtin / regex 之一，对应样式表里的 .tk-* 类。
 *
 * @param {string} src
 * @returns {Array<{text: string, cls: string}>}
 */
export function scanJs(src) {
  const text = String(src || '');
  const out = [];
  let plain = '';
  let i = 0;

  /*
   * 上一个有效字符 / 上一个 token 的类别，用来做两件靠上下文才能判断的事：
   *   · `env` 是内建对象，`foo.env` 里的 `env` 只是普通属性名 —— 不该同色
   *   · `/` 是除号还是正则开头 —— 只在「值还没出现」的位置当正则
   */
  let lastSig = '';
  let regexAllowed = true;

  /** 普通文本先攒着，遇到有色 token 再一次性吐出去，空 token 能少很多 */
  const flush = () => {
    if (plain) {
      out.push({ text: plain, cls: '' });
      plain = '';
    }
  };

  const push = (cls, value) => {
    flush();
    out.push({ text: value, cls });
  };

  /** 变量单独成一类；quote 标明它在哪种字符串字面量里（代码位置不带 quote），供插值安全转义 */
  const pushVar = (token, expr, quote) => {
    flush();
    const item = { text: token, cls: 'var', expr };
    if (quote !== undefined && quote !== null) item.quote = quote;
    out.push(item);
  };

  const pushLiteral = (literal, quote) => {
    let cursor = 0;
    for (const m of literal.matchAll(VAR_TOKEN_G)) {
      if (m.index > cursor) push('string', literal.slice(cursor, m.index));
      pushVar(m[0], m[1], quote);
      cursor = m.index + m[0].length;
    }
    if (cursor < literal.length) push('string', literal.slice(cursor));
  };

  const mergeLocalStr = (local, s) => {
    if (!s) return;
    const last = local[local.length - 1];
    if (last && last.cls === 'string') last.text += s;
    else local.push({ text: s, cls: 'string' });
  };

  const emitLocalStrVars = (local, s, quote) => {
    let cursor = 0;
    for (const m of s.matchAll(VAR_TOKEN_G)) {
      if (m.index > cursor) mergeLocalStr(local, s.slice(cursor, m.index));
      const item = { text: m[0], cls: 'var', expr: m[1] };
      if (quote !== undefined && quote !== null) item.quote = quote;
      local.push(item);
      cursor = m.index + m[0].length;
    }
    if (cursor < s.length) mergeLocalStr(local, s.slice(cursor));
  };

  /**
   * 扫描完整模板字面量（含嵌套 ${...}、内层引号字符串与内层模板），返回结束后的下标。
   * 非变量片段按 string 合并，保持普通模板仍是单个 string token；变量 token 附带精确 quote。
   */
  const scanTemplateInto = (pos, local) => {
    let seg = pos;
    let i = pos + 1; // 跳过开场反引号，从模板文本内容开始扫
    const n = text.length;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        emitLocalStrVars(local, text.slice(seg, i + 1), '`');
        return i + 1;
      }
      if (ch === '$' && text[i + 1] === '{') {
        emitLocalStrVars(local, text.slice(seg, i + 2), '`');
        let p = i + 2;
        let brace = 1;
        let codeSeg = p;
        while (p < n && brace > 0) {
          const c2 = text[p];
          const n2 = text[p + 1];
          if (c2 === '/' && n2 === '/') {
            const endC = text.indexOf('\n', p + 2);
            p = endC < 0 ? n : endC;
            continue;
          }
          if (c2 === '/' && n2 === '*') {
            const endC = text.indexOf('*/', p + 2);
            p = endC < 0 ? n : endC + 2;
            continue;
          }
          if (c2 === '"' || c2 === "'") {
            let qEnd = p + 1;
            while (qEnd < n) {
              const qc = text[qEnd];
              if (qc === '\\') {
                qEnd += 2;
                continue;
              }
              if (qc === c2) {
                qEnd += 1;
                break;
              }
              if (qc === '\n') break;
              qEnd += 1;
            }
            mergeLocalStr(local, text.slice(codeSeg, p));
            emitLocalStrVars(local, text.slice(p, qEnd), c2);
            p = qEnd;
            codeSeg = p;
            continue;
          }
          if (c2 === '`') {
            mergeLocalStr(local, text.slice(codeSeg, p));
            p = scanTemplateInto(p, local);
            codeSeg = p;
            continue;
          }
          if (c2 === '{' && n2 === '{') {
            const m = VAR_TOKEN_HEAD.exec(text.slice(p));
            if (m) {
              mergeLocalStr(local, text.slice(codeSeg, p));
              local.push({ text: m[0], cls: 'var', expr: m[1] });
              p += m[0].length;
              codeSeg = p;
              continue;
            }
          }
          if (c2 === '{') brace += 1;
          else if (c2 === '}') brace -= 1;
          p += 1;
        }
        mergeLocalStr(local, text.slice(codeSeg, p));
        i = p;
        seg = p;
        continue;
      }
      i += 1;
    }
    emitLocalStrVars(local, text.slice(seg), '`');
    return n;
  };

  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];

    // ---- 注释 ----
    // 行注释吃到行尾，换行本身留在外面：下一次循环它进 plain，行号该有的换行不会丢
    if (c === '/' && next === '/') {
      let j = i + 2;
      while (j < text.length && text[j] !== '\n') j += 1;
      push('comment', text.slice(i, j));
      i = j;
      // 下一行是新的语句，正则可以开头
      lastSig = '';
      regexAllowed = true;
      continue;
    }

    // 块注释：不闭合就一直吃到文末（写到一半的 `/*` 不该把整段后面的字都染成代码）
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const j = end < 0 ? text.length : end + 2;
      push('comment', text.slice(i, j));
      // 块注释可以夹在表达式中间（`a /* x */ / b`），这里不动 regexAllowed
      i = j;
      continue;
    }

    // ---- 字符串 ----
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length) {
        const ch = text[j];
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === c) {
          j += 1;
          break;
        }
        // 单双引号字符串不能跨行。不闭合时到行尾为止 ——
        // 否则一个漏写的引号会把后面整段脚本都染成字符串
        if (ch === '\n') break;
        j += 1;
      }
      pushLiteral(text.slice(i, j), c);
      i = j;
      lastSig = c;
      regexAllowed = false;
      continue;
    }

    /*
     * 模板字符串：非变量文本整段算字符串，`${}` 里的代码也按字符串上色。
     * 扫描本身用栈式递归正确处理嵌套 `${...}` 和内层反引号：既不吞掉后半屏，
     * 也不会被内层反引号提前截断而把插值变量误判成代码位置。
     */
    if (c === '`') {
      const local = [];
      i = scanTemplateInto(i, local);
      flush();
      out.push(...local);
      lastSig = '`';
      regexAllowed = false;
      continue;
    }

    /*
     * ---- {{变量}}（独立成表达式）----
     *
     * 排在字符串后面：带引号的那种上面已经整段切好了。这里认的是
     * `var app_id = {{appid}};` 这种光秃秃的写法 —— 执行前它会被换成字面量。
     */
    if (c === '{' && next === '{') {
      const m = VAR_TOKEN_HEAD.exec(text.slice(i));
      if (m) {
        pushVar(m[0], m[1]);
        i += m[0].length;
        // 它是一个值，不是运算符；后面不能接正则
        lastSig = 'a';
        regexAllowed = false;
        continue;
      }
    }

    // ---- 数字 ----
    if (DIGIT.test(c) || (c === '.' && DIGIT.test(next || ''))) {
      const m = NUMBER.exec(text.slice(i));
      if (m) {
        push('number', m[0]);
        i += m[0].length;
        lastSig = '0';
        regexAllowed = false;
        continue;
      }
    }

    // ---- 标识符 / 关键字 / 内建 ----
    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < text.length && IDENT_PART.test(text[j])) j += 1;
      const word = text.slice(i, j);
      const member = lastSig === '.';

      let cls = '';
      if (!member) {
        if (KEYWORDS.has(word)) cls = 'keyword';
        else if (LITERALS.has(word)) cls = 'literal';
        else if (NULLISH.has(word)) cls = 'null';
        else if (BUILTINS.has(word)) cls = 'builtin';
      }

      if (cls) push(cls, word);
      else plain += word;

      i = j;
      // 标识符本身就是「一个值」；成员访问的那个点由下一轮的主循环记，不在这儿替它记
      lastSig = 'a';
      // 值后面不能直接跟正则；`return` / `typeof` 这类关键字后面才是「值还没出现」
      regexAllowed = cls === 'keyword' && REGEX_AFTER.has(word);
      continue;
    }

    // ---- 正则字面量 ----
    // 只有「这时该出现一个值」的位置才把 / 当正则开头，否则它就是除号。
    // 认错过一次就会把后面半行当正则吃掉，所以找不到成对的 / 时宁可退回除号。
    if (c === '/' && regexAllowed) {
      let j = i + 1;
      let inClass = false;
      let closed = false;

      while (j < text.length) {
        const ch = text[j];
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === '\n') break;
        if (ch === '[') {
          inClass = true;
          j += 1;
          continue;
        }
        if (ch === ']') {
          inClass = false;
          j += 1;
          continue;
        }
        if (ch === '/' && !inClass) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }

      if (closed) {
        while (j < text.length && /[a-z]/i.test(text[j])) j += 1;
        push('regex', text.slice(i, j));
        i = j;
        lastSig = '/';
        regexAllowed = false;
        continue;
      }
      // 没闭合：落到下面按普通字符处理
    }

    // ---- 其余字符 ----
    plain += c;
    i += 1;

    if (/\s/.test(c)) continue; // 空白不改变上下文

    if (c === ')') {
      lastSig = c;
      regexAllowed = false;
    } else if (c === ']') {
      lastSig = c;
      regexAllowed = false;
    } else if (c === '}') {
      // 语句块收尾后面可以接正则（`if (x) {} /re/.test(s)`）；
      // 对象字面量收尾后面其实是除号 —— 后者极少见，按块处理更划算
      lastSig = c;
      regexAllowed = true;
    } else if (c === '.') {
      lastSig = c; // 成员访问：下一个标识符是属性名，不是内建对象
    } else {
      lastSig = c;
      regexAllowed = true;
    }
  }

  flush();
  return out;
}
