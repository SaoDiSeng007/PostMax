// ---------------------------------------------------------------------------
// 响应体搜索的文本匹配与高亮映射。
//
// 搜索按 JSON 节点定位，但用户搜的是看到的响应内容：消息里的冒号可能是全角
// `：` 也可能是半角 `:`，两边可能带空格 / 换行（字幕常见），还可能混着零宽字符；
// 从 JSON 文本复制时 key 和 value 之间又隔着 `": "` 这类语法标点。
//
// 这里统一先把文本折成「规范串」再比较：
//   · 全角 / 半角标点等价（：与 :、，与 ,、“与" 等）；
//   · 大小写不敏感；
//   · 空白（空格 / 换行 / 制表 / 全角空格 / 不换行空格）和零宽字符忽略。
// 折规范串时同步记录每个字符对应回原文的区间，高亮时再按这份映射标回可见行。
// 匹配与 JsonNode 高亮共用同一套规则，保证「搜得到就亮得出」。
// ---------------------------------------------------------------------------

const asText = (v) => (v === null || v === undefined ? '' : String(v));

/** 空白与零宽字符：比较时直接忽略 */
const IGNORABLE = /[\s\u200b-\u200d\u2060\ufeff]/;

/** 常见中文标点折到半角（U+FF01..FF5E 的全角字符由 foldUnit 按码位统一处理） */
const EXTRA_FOLD = new Map([
  ['。', '.'], ['、', ','], ['“', '"'], ['”', '"'], ['„', '"'], ['‟', '"'],
  ['‘', "'"], ['’', "'"], ['‚', "'"], ['‛', "'"],
  ['「', '"'], ['」', '"'], ['『', '"'], ['』', '"'],
  ['∶', ':'], ['︰', ':'], ['﹕', ':'],
  ['【', '['], ['】', ']'], ['《', '<'], ['》', '>'], ['〈', '<'], ['〉', '>'],
  ['～', '~'], ['－', '-'], ['—', '-'], ['–', '-'],
]);

/** 单个字符折叠（保持 1 个 UTF-16 码元，方便把命中位置映射回原文） */
function foldUnit(ch) {
  const code = ch.charCodeAt(0);
  if (code >= 0xff01 && code <= 0xff5e) {
    return String.fromCharCode(code - 0xfee0).toLowerCase();
  }
  const extra = EXTRA_FOLD.get(ch);
  if (extra !== undefined) return extra;
  const low = ch.toLowerCase();
  return low.length === ch.length ? low : ch;
}

/** 只折字符串、不记位置映射（匹配阶段用，不分配逐字符区间数组） */
function foldText(text) {
  const src = asText(text);
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (IGNORABLE.test(ch)) continue;
    out += foldUnit(ch);
  }
  return out;
}

/** 取开头 need 个规范字符（匹配阶段的边界窗口用，不记位置映射） */
function textPrefix(text, need) {
  const src = asText(text);
  let out = '';
  for (let i = 0; i < src.length && out.length < need; i += 1) {
    const ch = src[i];
    if (IGNORABLE.test(ch)) continue;
    out += foldUnit(ch);
  }
  return out;
}

/**
 * 把一段文本折成规范串，并记录每个规范字符映射回可见行的区间（高亮阶段用）。
 *
 * @param {string} text 原文
 * @param {(i:number)=>([number,number]|null)} [rangeOf] 原文第 i 个码元映射到可见行的区间；
 *   不传按 [i, i+1) 计
 * @returns {{text: string, ranges: Array<[number, number]|null>}}
 */
function canonicalFromText(text, rangeOf) {
  const src = asText(text);
  let out = '';
  const ranges = [];
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (IGNORABLE.test(ch)) continue;
    out += foldUnit(ch);
    ranges.push(rangeOf ? rangeOf(i) : [i, i + 1]);
  }
  return { text: out, ranges };
}

/** 只取开头 need 个规范字符（跳过前导空白；用于跨 key / 冒号 / value 的边界窗口） */
function canonicalPrefix(text, need, rangeOf) {
  const src = asText(text);
  let out = '';
  const ranges = [];
  for (let i = 0; i < src.length && out.length < need; i += 1) {
    const ch = src[i];
    if (IGNORABLE.test(ch)) continue;
    out += foldUnit(ch);
    ranges.push(rangeOf ? rangeOf(i) : [i, i + 1]);
  }
  return { text: out, ranges };
}

/** 搜索词折成规范串（空白 / 零宽被忽略，全半角等价，大小写不敏感） */
export function foldKeyword(keyword) {
  return foldText(keyword);
}

/** 原文值本身（不含 JSON 引号 / 转义）是否命中关键词 */
export function rawValueMatches(raw, keyword) {
  const kw = foldKeyword(keyword);
  if (!kw) return false;
  return foldText(raw).includes(kw);
}

/** key 在 JSON 文本里的形态 `"key"`，以及每个候选字符对应到树里 key 原文的下标 */
function jsonKeyForm(label) {
  const text = JSON.stringify(asText(label));
  const map = new Array(text.length).fill(null);
  let raw = 0;
  let i = 1;
  while (i < text.length - 1) {
    const ch = text[i];
    if (ch === '\\') {
      let len = 2;
      if (text[i + 1] === 'u') len = 6;
      // 转义序列在树里显示成对应的原字符；原文那里已经能匹配，这里不重复映射
      raw += 1;
      i += len;
      continue;
    }
    map[i] = [raw, raw + 1];
    raw += 1;
    i += 1;
  }
  return { text, map };
}

/**
 * 原始字符串的每个 UTF-16 码元在 JSON.stringify(raw) 结果里占的区间。
 * 例如原文的 `"` 在转义文本里占 `\"` 两个字符，高亮时两个字符都该亮。
 */
function rawValueSpans(raw) {
  const s = asText(raw);
  const display = JSON.stringify(s);
  const spans = new Array(s.length);
  let di = 1;
  let ri = 0;
  while (di < display.length - 1 && ri < s.length) {
    let len = 1;
    if (display[di] === '\\') {
      len = display[di + 1] === 'u' ? 6 : 2;
    }
    spans[ri] = [di, di + len];
    di += len;
    ri += 1;
  }
  for (; ri < s.length; ri += 1) spans[ri] = [ri + 1, ri + 2];
  return spans;
}

/** 规范关键词里是否需要考虑 JSON 带引号 key / 转义值形态 */
const needsJsonForms = (kw) => kw.includes('"') || kw.includes('\\');

/**
 * key 形态（原文 / 带引号）× 冒号 × value 形态（原文 / JSON 显示）的边界命中判断。
 * 冒号在规范串里统一是 `:`（`: ` 的空白已被忽略），末尾带一个逗号承接从 JSON 文本
 * 里连尾部逗号一起复制的搜索词。
 */
function boundaryMatchCanon(label, valueText, kw, extraValueText) {
  const keyForms = [label];
  if (needsJsonForms(kw)) keyForms.push(JSON.stringify(label));
  const valueForms = [valueText];
  if (extraValueText !== undefined && extraValueText !== valueText) {
    valueForms.push(extraValueText);
  }
  const need = kw.length + 1;
  for (const key of keyForms) {
    const keyCanon = foldText(key);
    if (!keyCanon) continue;
    const keyTail = keyCanon.length > kw.length ? keyCanon.slice(-kw.length) : keyCanon;
    for (const val of valueForms) {
      const valHead = textPrefix(val, need);
      if (`${keyTail}:${valHead},`.includes(kw)) return true;
    }
  }
  return false;
}

/**
 * 判断一个节点是否命中关键词。匹配范围：
 *   · key / value 原文（折叠全半角、忽略空白、大小写不敏感）；
 *   · JSON 显示形态：带引号的 key、带引号并转义的 value；
 *   · key + 冒号 + value 拼起来的可见行（含尾部逗号）。
 */
export function nodeMatchesKeyword(node, keyword) {
  const kw = foldKeyword(keyword);
  if (!kw) return false;

  const label = typeof node?.label === 'string' ? node.label : '';
  const value = node?.value;
  const plain = value === null || typeof value !== 'object';

  if (label && foldText(label).includes(kw)) return true;

  if (!plain) {
    if (!label) return false;
    const brace = Array.isArray(value) ? '[' : '{';
    return boundaryMatchCanon(label, brace, kw);
  }

  let rawValue;
  if (typeof value === 'string') rawValue = value;
  else rawValue = value === null ? 'null' : String(value);

  if (foldText(rawValue).includes(kw)) return true;

  if (typeof value === 'string') {
    const escaped = needsJsonForms(kw) ? JSON.stringify(value) : undefined;
    if (escaped !== undefined && foldText(escaped).includes(kw)) return true;
    if (label && boundaryMatchCanon(label, rawValue, kw, escaped)) return true;
  } else if (label && boundaryMatchCanon(label, rawValue, kw)) {
    return true;
  }
  return false;
}

/**
 * 把文本折成带原文位置映射的规范串，供非树视图（JSON 文本 / Raw）做文本级搜索。
 * decodeEscapes 时把 JSON 字符串里的 `\"` / `\\` / `\n` / `\uXXXX` 等还原成原字符再比较，
 * 这样在格式化 JSON 里搜消息原文（带引号 / 反斜杠）也能命中，且高亮能覆盖整个转义序列。
 */
function canonicalForMatch(text, decodeEscapes) {
  const src = asText(text);
  let out = '';
  const starts = [];
  const ends = [];
  for (let i = 0; i < src.length;) {
    const ch = src[i];
    if (decodeEscapes && ch === '\\' && i + 1 < src.length) {
      const next = src[i + 1];
      let consumed = 0;
      let decoded = null;
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        decoded = String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
        consumed = 6;
      } else if ('"\\/nrtbf'.includes(next)) {
        decoded = next === 'n' ? '\n'
          : next === 'r' ? '\r'
            : next === 't' ? '\t'
              : next === 'b' ? '\b'
                : next === 'f' ? '\f'
                  : next;
        consumed = 2;
      }
      if (consumed) {
        if (!IGNORABLE.test(decoded)) {
          out += foldUnit(decoded);
          starts.push(i);
          ends.push(i + consumed);
        }
        i += consumed;
        continue;
      }
      // 不是合法 JSON 转义：反斜杠按普通字符继续处理
    }
    if (!IGNORABLE.test(ch)) {
      out += foldUnit(ch);
      starts.push(i);
      ends.push(i + 1);
    }
    i += 1;
  }
  return { text: out, starts, ends };
}

/**
 * 在一段文本里找关键词的所有命中（不重叠），返回原文区间 [{start, end}]。
 * 与树搜索共用全半角等价 / 忽略空白换行零宽 / 大小写不敏感的规则。
 */
export function findTextMatches(text, keyword, { decodeEscapes = false } = {}) {
  const key = canonicalForMatch(keyword, decodeEscapes).text;
  if (!key) return [];
  const hay = canonicalForMatch(text, decodeEscapes);
  if (hay.text.length < key.length) return [];
  const out = [];
  let from = 0;
  while (from <= hay.text.length - key.length) {
    const at = hay.text.indexOf(key, from);
    if (at < 0) break;
    out.push({ start: hay.starts[at], end: hay.ends[at + key.length - 1] });
    from = at + key.length;
  }
  return out;
}

/**
 * 把关键词在节点可见行里的命中位置切出来，给 JsonNode 上高亮。
 *
 * @param {{label?: string, valueText?: string, rawValue?: string, keyword?: string}} args
 *   valueText 是当前树里实际显示的 value 文本（字符串为 `"..."`，已按当前显示模式
 *   决定是否转义）；rawValue 只在字符串节点传，用于把原文命中映射回转义后的显示。
 * @returns {null | {hit: true, labelParts: Array, colonParts: Array, valueParts: Array}}
 */
export function lineHighlightParts({ label = '', valueText = '', rawValue, keyword = '' }) {
  const kw = foldKeyword(keyword);
  if (!kw) return null;

  const labelText = asText(label);
  const valText = asText(valueText);
  const hasLabel = labelText !== '';
  const colonText = hasLabel ? ': ' : '';
  const L = labelText.length;
  const C = colonText.length;
  const V0 = L + C;
  const V = valText.length;
  const total = L + C + V;
  const hits = new Array(total).fill(false);

  const markRange = (start, end) => {
    const a = Math.max(0, start);
    const b = Math.min(total, end);
    for (let i = a; i < b; i += 1) hits[i] = true;
  };

  /** 在一个规范串里找关键词，并把命中区间映射回可见行（中间被忽略的空白一起亮） */
  const markCanonical = (canon) => {
    if (!canon || canon.text.length < kw.length) return;
    let from = 0;
    while (from <= canon.text.length - kw.length) {
      const at = canon.text.indexOf(kw, from);
      if (at < 0) break;
      let start = Infinity;
      let end = -Infinity;
      for (let i = at; i < at + kw.length; i += 1) {
        const r = canon.ranges[i];
        if (!r) continue;
        if (r[0] < start) start = r[0];
        if (r[1] > end) end = r[1];
      }
      if (start < end) markRange(start, end);
      from = at + 1;
    }
  };

  const concatCanon = (...parts) => {
    const text = parts.map((p) => (p ? p.text : '')).join('');
    const ranges = [];
    parts.forEach((p) => {
      if (p) p.ranges.forEach((r) => ranges.push(r));
    });
    return { text, ranges };
  };

  // 1. key 原文 / value 当前显示文本
  markCanonical(canonicalFromText(labelText, (i) => [i, i + 1]));
  markCanonical(canonicalFromText(valText, (i) => [V0 + i, V0 + i + 1]));

  // 2. 带引号的 key（从 JSON 文本视图复制出来的 `"key":`）
  let keyForm = null;
  if (hasLabel) {
    keyForm = jsonKeyForm(labelText);
    markCanonical(canonicalFromText(keyForm.text, (i) => keyForm.map[i]));
  }

  // 3. 字符串原文：按转义映射回显示（原文 `"` 对应显示里的 `\"`）
  if (typeof rawValue === 'string') {
    const rawStr = rawValue;
    const spans = rawValueSpans(rawStr);
    const escapedDisplay = valText === JSON.stringify(rawStr);
    const rawRange = (i) => {
      if (escapedDisplay) return [V0 + spans[i][0], V0 + spans[i][1]];
      // 原文显示形态：valText = `"` + raw + `"`
      return [V0 + i + 1, V0 + i + 2];
    };
    markCanonical(canonicalFromText(rawStr, rawRange));
  }

  // 4. 跨 key / 冒号 / value 边界的命中：按规范串拼边界窗口
  if (hasLabel) {
    const colonCanon = { text: ':', ranges: [[L, L + 1]] };
    const commaCanon = { text: ',', ranges: [null] };
    const valueForms = [canonicalPrefix(valText, kw.length + 1, (i) => [V0 + i, V0 + i + 1])];
    if (rawValue !== undefined && rawValue !== null) {
      const rawStr = asText(rawValue);
      if (rawStr !== valText) {
        const spans = rawValueSpans(rawStr);
        const escapedDisplay = valText === JSON.stringify(rawStr);
        const rawRange = (i) => (
          escapedDisplay ? [V0 + spans[i][0], V0 + spans[i][1]] : [V0 + i + 1, V0 + i + 2]
        );
        valueForms.push(canonicalPrefix(rawStr, kw.length + 1, rawRange));
      }
    }

    const keyCanons = [canonicalFromText(labelText, (i) => [i, i + 1])];
    if (needsJsonForms(kw)) {
      const qk = keyForm || jsonKeyForm(labelText);
      keyCanons.push(canonicalFromText(qk.text, (i) => qk.map[i]));
    }
    for (const kc of keyCanons) {
      if (!kc.text) continue;
      const keyTail = kc.text.length > kw.length
        ? { text: kc.text.slice(-kw.length), ranges: kc.ranges.slice(-kw.length) }
        : kc;
      for (const vf of valueForms) {
        markCanonical(concatCanon(keyTail, colonCanon, vf, commaCanon));
      }
    }
  }

  if (!hits.some(Boolean)) return null;

  const toParts = (text, start) => {
    const parts = [];
    for (let i = 0; i < text.length; i += 1) {
      const hit = !!hits[start + i];
      const last = parts[parts.length - 1];
      if (last && last.hit === hit) last.text += text[i];
      else parts.push({ text: text[i], hit });
    }
    return parts.length ? parts : [{ text, hit: false }];
  };

  return {
    hit: true,
    labelParts: toParts(labelText, 0),
    colonParts: C ? toParts(colonText, L) : [],
    valueParts: toParts(valText, V0),
  };
}
