// ---------------------------------------------------------------------------
// curl 双向：粘贴解析成请求 / 把请求生成 curl
// ---------------------------------------------------------------------------

/**
 * 去掉换行续行（bash 的 \ 和 Windows cmd 的 ^）。
 * 只在引号外处理续行：单引号 / 双引号包起来的多行 body 里的换行是正文内容，不能压成空格。
 */
function normalize(text) {
  const src = String(text || '');
  let out = '';
  let quote = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      // 双引号内反斜杠续行在 shell 里会被吃掉，这里同样接续
      if (ch === '\\' && quote === '"' && src[i + 1] === '\r' && src[i + 2] === '\n') {
        i += 2;
        continue;
      }
      if (ch === '\\' && quote === '"' && src[i + 1] === '\n') {
        i += 1;
        continue;
      }
      out += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if ((ch === '\\' || ch === '^') && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
      i += src[i + 1] === '\r' ? 2 : 1;
      out += ' ';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out.trim();
}

/** 按 shell 规则切分参数，支持单引号 / 双引号 / 反斜杠转义。 */
function tokenize(input) {
  const tokens = [];
  let current = '';
  let quote = '';
  let started = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        // bash 双引号里反斜杠只转义 $ ` " \ 和换行；其它字符（如 Windows 路径 \t）保留反斜杠
        const next = input[i + 1];
        if (next === '$' || next === '`' || next === '"' || next === '\\' || next === '\n') {
          if (next !== '\n') current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else if (ch === quote) {
        quote = '';
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < input.length) {
      current += input[++i];
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }

  if (started) tokens.push(current);
  return tokens;
}

const METHOD_FLAGS = new Set(['-X', '--request']);
const HEADER_FLAGS = new Set(['-H', '--header']);
const DATA_FLAGS = new Set([
  '-d',
  '--data',
  '--data-raw',
  '--data-binary',
  '--data-urlencode',
]);
// 这些选项带一个值参数：必须把它消费掉，否则值（如 admin:secret）会被当成 URL
const SKIP_VALUE_FLAGS = new Set([
  '-A', '--user-agent', '-e', '--referer',
  '-o', '--output', '-w', '--write-out', '--connect-timeout', '--max-time',
  '-x', '--proxy', '--cacert', '--cert', '--key', '-T', '--upload-file',
]);
const USER_FLAGS = new Set(['-u', '--user']);
const COOKIE_FLAGS = new Set(['-b', '--cookie']);
const URL_FLAGS = new Set(['--url']);
const FORM_FLAGS = new Set(['-F', '--form']);

/** Basic Auth 的 base64（兼容非 ASCII 口令；浏览器与 Node 都有 btoa） */
function base64Utf8(text) {
  const bytes = new TextEncoder().encode(String(text));
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

/**
 * 解析一段 curl，返回 { method, url, headers, body }。
 * 解析不了就抛错，由调用方展示给用户。
 */
export function parseCurl(text) {
  const tokens = tokenize(normalize(text));
  if (!tokens.length) throw new Error('内容为空');

  let i = 0;
  if (tokens[0].toLowerCase() === 'curl') i = 1;

  const result = { method: '', url: '', headers: [], body: '' };
  const dataParts = [];
  let userPass = '';
  let cookieValue = '';

  const pushHeader = (value) => {
    const sep = value.indexOf(':');
    if (sep > 0) {
      result.headers.push({
        enabled: true,
        key: value.slice(0, sep).trim(),
        value: value.slice(sep + 1).trim(),
      });
    }
  };

  for (; i < tokens.length; i++) {
    const rawToken = tokens[i];
    // --opt=val 拆成 --opt 与 val；短选项粘连（-XPOST / -HKey:val / -dfoo）一并展开
    let token = rawToken;
    let inlineValue;
    if (rawToken.startsWith('--') && rawToken.includes('=')) {
      const eq = rawToken.indexOf('=');
      token = rawToken.slice(0, eq);
      inlineValue = rawToken.slice(eq + 1);
    } else if (/^-[XHd]/.test(rawToken) && rawToken.length > 2) {
      token = rawToken.slice(0, 2);
      inlineValue = rawToken.slice(2);
    }
    const takeValue = () => (inlineValue !== undefined ? inlineValue : tokens[++i] || '');

    if (METHOD_FLAGS.has(token)) {
      result.method = takeValue().toUpperCase();
      continue;
    }
    if (HEADER_FLAGS.has(token)) {
      pushHeader(takeValue());
      continue;
    }
    if (DATA_FLAGS.has(token)) {
      dataParts.push(takeValue());
      continue;
    }
    if (URL_FLAGS.has(token)) {
      result.url = takeValue();
      continue;
    }
    if (USER_FLAGS.has(token)) {
      userPass = takeValue();
      continue;
    }
    if (COOKIE_FLAGS.has(token)) {
      const v = takeValue();
      if (v && !v.startsWith('@')) cookieValue = cookieValue ? `${cookieValue}; ${v}` : v;
      continue;
    }
    if (FORM_FLAGS.has(token)) {
      takeValue(); // 表单文件/字段不混进 urlencoded body，只消费参数避免错位
      continue;
    }
    if (SKIP_VALUE_FLAGS.has(token)) {
      takeValue();
      continue;
    }
    if (token.startsWith('-')) continue; // 其它无值开关（-k/-L/-s 等）忽略
    if (!result.url) result.url = token;
  }

  if (userPass && !result.headers.some((h) => h.key.toLowerCase() === 'authorization')) {
    result.headers.unshift({
      enabled: true,
      key: 'Authorization',
      value: `Basic ${base64Utf8(userPass)}`,
    });
  }
  if (cookieValue && !result.headers.some((h) => h.key.toLowerCase() === 'cookie')) {
    result.headers.push({ enabled: true, key: 'Cookie', value: cookieValue });
  }

  if (dataParts.length) {
    result.body = dataParts.join('&');
    if (!result.method) result.method = 'POST';
  }
  if (!result.method) result.method = 'GET';
  if (!result.url) throw new Error('没有解析到 URL');

  return result;
}

/**
 * 用单引号包住一段文本，内部的单引号按 bash 的写法转义。
 *
 * 不能只写 `'${value}'`：值里只要有一个单引号（`?q=it's` 这种很常见），
 * 引号就提前闭合了，命令行会被截断成语法错误。
 */
function quote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * 把当前请求生成 curl 命令。
 *
 * header 判断用 `enabled !== false` 而不是 `enabled`：项目里的请求每个 header 都带
 * `enabled`，但「实际发出的请求」是后端回来的（proxy.py 里那份 prepared.headers），
 * 里面根本没有这个字段 —— 写成 `h.enabled` 会把它们全过滤掉，导出一个没有头部的 curl。
 */
export function toCurl({ method, url, headers = [], body = '' }) {
  const lines = [`curl -X ${method} ${quote(url)}`];

  headers
    .filter((h) => h.enabled !== false && String(h.key || '').trim())
    .forEach((h) => lines.push(`-H ${quote(`${h.key}: ${h.value}`)}`));

  if (body && body.trim()) {
    lines.push(`-d ${quote(body)}`);
  }

  // 单行输出：复制到终端 / 脚本 / 工单里不用处理续行符（多行 \ 续行在 Windows cmd 等环境不兼容）
  return lines.join(' ');
}
