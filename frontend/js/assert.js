// ---------------------------------------------------------------------------
// 断言与提取的「配置与展示」辅助
//
// 断言与提取的执行只在后端跑（backend/engine/assertions.py），前端不再保留
// runAssertions / runExtracts 那份双实现 —— 以前两边各跑一套，改一处忘一处就会
// 出现「编辑器里测着过、真发出去不过」。这里留下的都是界面渲染和下拉配置用的纯函数。
// ---------------------------------------------------------------------------

/** 按路径取值，支持 data.token、items[0].id 两种写法。 */
export function getByPath(source, path) {
  if (path === undefined || path === null || path === '') return undefined;

  /*
   * 认 `$.data.token` 这种 JSONPath 写法。
   *
   * 很多人是从 Postman / JSONPath 过来的，顺手就写 `$.token`；而这里按 `.` 切成
   * ['$', 'token']，取 `source['$']` 永远是 undefined —— 提取静默失败，看着就像
   * 「提取功能不工作」。开头那个 `$`（和紧跟的点）直接丢掉，其余不变。
   */
  // 只有独立的根标记 `$`（或 `$.`）才剥掉；键名本身叫 `$id` 时不能剥成 `id`
  const keys = String(path)
    .replace(/^\$(?:\.|$)/, '')
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .map((s) => s.trim())
    .filter((s) => s !== '');

  let current = source;
  for (const key of keys) {
    if (current === null || current === undefined) return undefined;
    if (typeof current === 'object' || typeof current === 'string') {
      // 只认自有属性，避免取到 toString / constructor 等原型属性（与后端 js_get 一致）
      if (!Object.prototype.hasOwnProperty.call(Object(current), key)) return undefined;
    }
    current = current[key];
  }
  return current;
}

// ---------------------------------------------------------------------------
// 路径的「拼」这一侧。工作台的 JSON 工具拿它给树上每个节点生成路径，
// 拼出来的东西必须能被上面那个 getByPath 认走 —— 两边贴着放，谁改了谁看得见。
// ---------------------------------------------------------------------------

/** 键里出现这三个字符就拼不出路径：getByPath 按 . 切、按 [n] 认下标 */
const BAD_KEY = /[.\[\]]/;

/**
 * 拼出 getByPath 认的路径。拼不出（键带点 / 括号）返回 null。
 *
 * @param {string} parent 上层路径，根是空串
 * @param {string} key 对象键名
 */
export function joinBodyPath(parent, key) {
  if (BAD_KEY.test(key)) return null;
  return parent === '' ? key : `${parent}.${key}`;
}

/** 数组下标那段：list → list[0]。下标永远拼得出来 */
export function joinIndexPath(parent, i) {
  return `${parent}[${i}]`;
}

/**
 * 把 response.body 解析成对象，失败返回 undefined。
 *
 * 按响应对象缓存解析结果（WeakMap 挂在响应对象上，响应被回收缓存跟着走）。
 */
const bodyCache = new WeakMap();

export function parseBody(response) {
  if (!response) return undefined;
  if (bodyCache.has(response)) return bodyCache.get(response);
  let parsed;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    parsed = undefined;
  }
  bodyCache.set(response, parsed);
  return parsed;
}

/**
 * 操作符的显示名。
 *
 * 界面的下拉框直接照这份生成（见 RequestEditor 的 ops）—— 后端执行同名操作符
 * （backend/engine/assertions.py 的 OP_LABELS），加操作符时两边一起加。
 */
export const OP_LABELS = {
  eq: '等于',
  neq: '不等于',
  contains: '包含',
  exists: '存在',
  lt: '小于',
  gt: '大于',
  matches: '正则匹配',
  type: '类型是',
  length: '长度',
  schema: '符合 schema',
};

/**
 * 提取的来源。
 *
 * 加这几个是因为最常见的那个坑：**登录的 token 往往不在 JSON 里**，
 * 而在响应头（`Authorization`）或者表单文本（`token=xxx&...`）里。
 * 只能从 JSON 取的话，「先登录、后面步骤用 token」这条链根本搭不起来。
 */
export const EXTRACT_SOURCES = [
  { value: 'body', label: 'JSON' },
  { value: 'header', label: '响应头' },
  { value: 'text', label: '正文正则' },
  { value: 'status', label: '状态码' },
];

/**
 * 检查提取规则里有没有「填了一半」的行。
 *
 * 发送时这些行在后端会被跳过（缺变量名或路径），所以在表格下面先把问题说清楚，
 * 免得用户配完一发送、看环境还是空，误以为提取功能坏了。
 *
 * @param {Array} extracts 请求上的提取规则
 * @returns {string[]} 人话描述；空数组 = 每条都合格
 */
export function extractRuleIssues(extracts) {
  const issues = [];
  (extracts || []).forEach((x, i) => {
    const from = (x && x.from) || 'body';
    const path = String((x && x.path) || '').trim();
    const name = String((x && x.to) || '').trim();
    if (!path && !name) issues.push(`第 ${i + 1} 条是空行`);
    else if (!name) issues.push(`第 ${i + 1} 条没填变量名`);
    else if (from !== 'status' && !path) issues.push(`第 ${i + 1} 条没填路径`);
  });
  return issues;
}

/**
 * 把任意 JSON 展平成一串节点（每个节点带自己的路径），
 * 响应区做「搜索定位上一条 / 下一条」就是靠它算出命中路径的。
 *
 * @param {number} [limit] 最多走多少个节点。大响应（几万个键）里每次按键都全量遍历
 *   会把界面卡住，调用方给个上限；到了上限就返回，`out.length === limit` 说明被截了。
 */
export function flattenTree(data, path = '', label = '', out = [], limit = Infinity) {
  if (out.length >= limit) return out;
  out.push({ path, label, value: data });
  if (data && typeof data === 'object') {
    for (const [key, value] of Object.entries(data)) {
      if (out.length >= limit) break;
      flattenTree(value, path ? `${path}.${key}` : key, key, out, limit);
    }
  }
  return out;
}

/** 能否直接转成字符串来比对（对象本身不参与文本匹配）。 */
export const isPlainValue = (value) => value === null || typeof value !== 'object';

/** 统一格式化取值结果，用于界面展示。 */
export function formatValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}
