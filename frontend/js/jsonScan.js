/**
 * 把 JSON 文本扫成一串 token。
 *
 * 以前住在 VarHighlight 组件里，响应体的只读 JSON 展示也要用，就成了「纯逻辑
 * 反向 import 组件」。单独放一份，编辑器高亮层和响应展示都从这儿取。
 *
 * 这是个「够用就行」的扫描器：只为上色，不校验语法，也不要求 token 能拼成
 * 合法的 JSON。用户敲到一半、引号还没闭合的时候照样能扫，最坏的结果只是
 * 某几个字符的颜色不对 —— 而不会报错或者卡住。
 *
 * 它不改变任何内容：输出拼起来和输入完全一样，只是多套了几层标签。
 */

import { VAR_TOKEN_HEAD, VAR_UNRESOLVED_G } from './vartoken.js';

const VAR_TOKEN = VAR_TOKEN_HEAD;
const NUMBER_TOKEN = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/;
const LITERAL_TOKEN = /^(?:true|false|null)\b/;

export function scanJson(src) {
  const out = [];
  let plain = '';
  let i = 0;

  const flush = () => {
    if (plain) {
      out.push({ text: plain, cls: '' });
      plain = '';
    }
  };

  while (i < src.length) {
    const rest = src.slice(i);

    /*
     * 注释：`//` 吃到行尾（换行本身不算注释，行号才不会跟着变色）。
     *
     * 必须排在变量判断**前面**：注释里的 {{变量}} 发送时会被整段丢掉，
     * 高亮成变量会让人以为它还会被替换。
     * 也不用担心误伤 `"url": "http://a.com"` —— 能走到这里就说明不在字符串里，
     * 上面那个引号分支会把整个字符串连内容一起吃掉。
     */
    if (src[i] === '/' && src[i + 1] === '/') {
      let j = i;
      while (j < src.length && src[j] !== '\n') j += 1;
      flush();
      out.push({ text: src.slice(i, j), cls: 'comment' });
      i = j;
      continue;
    }

    // 变量占位符先认：不然它在字符串里会被当成普通文本，颜色少一层
    const varMatch = rest.match(VAR_TOKEN);
    if (varMatch) {
      flush();
      out.push({ text: varMatch[0], cls: 'var', expr: varMatch[1] });
      i += varMatch[0].length;
      continue;
    }

    // 字符串：从 " 开始吃到收尾的 "，中途的 \" 要跳过
    if (src[i] === '"') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }

      // 后面（跳过空白）紧跟冒号的，是 key；否则是字符串 value
      let k = j;
      while (k < src.length && /\s/.test(src[k])) k += 1;

      flush();
      pushString(out, src.slice(i, j), src[k] === ':' ? 'key' : 'string');
      i = j;
      continue;
    }

    const numMatch = rest.match(NUMBER_TOKEN);
    if (numMatch) {
      flush();
      out.push({ text: numMatch[0], cls: 'number' });
      i += numMatch[0].length;
      continue;
    }

    const litMatch = rest.match(LITERAL_TOKEN);
    if (litMatch) {
      flush();
      out.push({ text: litMatch[0], cls: litMatch[0] === 'null' ? 'null' : 'literal' });
      i += litMatch[0].length;
      continue;
    }

    plain += src[i];
    i += 1;
  }

  flush();
  return out;
}

/**
 * 把一段字符串切开，让嵌在里面的 {{变量}} 能单独上色。
 *
 * `"url": "{{base}}/users"` 这种写法在接口文档里到处都是 ——
 * 整段当一个字符串的话，变量就没有底色了，和别处的表现对不上。
 */
function pushString(out, text, cls) {
  const re = new RegExp(VAR_UNRESOLVED_G.source, 'gu');
  let cursor = 0;
  let m;

  while ((m = re.exec(text)) !== null) {
    if (m.index > cursor) out.push({ text: text.slice(cursor, m.index), cls });
    out.push({ text: m[0], cls: 'var', expr: m[0].slice(2, -2).trim() });
    cursor = m.index + m[0].length;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), cls });
}
