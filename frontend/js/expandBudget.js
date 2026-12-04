// ---------------------------------------------------------------------------
// 「响应 Body 默认全展开」的预算。
//
// 树上的每一层默认都打开，看响应不用一层层点；但响应体上限是 10MB，一个几万
// 元素的数组里再套数组，全铺开就是几十万个 DOM 行，浏览器会僵住。
// 所以按「行」发一份共享预算：铺到上限就让更深的分支折起来（仍可手动点开）。
//
// 预算是纯对象，不是响应式的 —— 它只在组件 setup / 换响应时消费一次，
// 不需要触发渲染，也不该混进存档。
// ---------------------------------------------------------------------------

/** 整棵树默认最多自动铺开多少行。一屏几十行，3000 行足够覆盖常见响应 */
export const AUTO_EXPAND_ROWS = 3000;

/** 单次分批渲染的上限（和 JsonNode 的 CHILD_BATCH 对齐）：一个分支最多先画这么多行 */
export const CHILD_BATCH = 200;

/** 换一份响应体发一只新预算。调用方把它作为 prop 往下传，引用变了就重算默认展开 */
export function newExpandBudget() {
  return { left: AUTO_EXPAND_ROWS };
}

/**
 * 这一层能不能默认展开，能就把行数从共享预算里扣掉。
 *
 * @param {{left:number}|null} budget  null = 不限（控制台里的对象树等小数据）
 * @param {number} children 这一层有多少个子项
 * @returns {boolean}
 */
export function takeExpandBudget(budget, children) {
  if (!budget) return true;
  const rows = Math.max(0, Math.min(children, CHILD_BATCH));
  if (budget.left < rows) {
    budget.left = 0;
    return false;
  }
  budget.left -= rows;
  return true;
}
