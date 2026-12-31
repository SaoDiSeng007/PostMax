// ---------------------------------------------------------------------------
// 分隔条调尺寸的**纯逻辑**：边界，以及「按一次方向键挪到哪」。
//
// 单独一个文件是为了能测：真正应用尺寸的 ui.js 要碰 state，而 state 在 store.js 里，
// store 依赖 vue（浏览器里走 importmap 指到 vendor），node 的测试进程加载不了它。
// 把算术留在这儿，鼠标拖拽与键盘调整共用同一份边界。
// ---------------------------------------------------------------------------

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/** 键盘一次挪多少像素 */
export const RESIZE_STEP = 16;

/**
 * 某条分隔条能调到的范围。
 *
 * @param {'sidebar'|'response'} kind
 * @param {{clientWidth:number, clientHeight:number}} host 分隔条的父元素 ——
 *   就是要调整的那块区域，用它算边界比用 window 更准
 */
export function resizeBounds(kind, host) {
  if (kind === 'response') {
    /*
     * 编辑区下限 200：URL 栏、发送按钮、页签都在这一块 —— 之前允许拖到 0，
     * 整块编辑区消失、只剩一条分隔带，用户会以为下面的响应区把上面盖住了。
     *
     * 编辑区顶到上限时给响应区留 160：分隔带 10 + 状态行 40 + 页签 42，
     * 正文剩六七行（约 68）—— 响应区要能被压得比较矮，用户拖到哪儿算哪儿。
     * （这个数别再往大调：保底越大，响应区能矮到的下限就越高，
     * 「响应区太高 / 往下拉不动」的反馈就是 330 / 260 那两版留下的。
     * 另外默认编辑区高度必须比这个上限留出余量，否则一打开分隔条就顶死，往下拉不动。）
     * 10px 分隔带也在 host 里，所以这里扣 170。
     * 容器特别矮时兜到下限，别算出一个比下限还小的区间。
     */
    return { min: 200, max: Math.max(200, host.clientHeight - 170) };
  }
  return { min: 220, max: Math.max(300, host.clientWidth - 384) };
}

/**
 * 按一次方向键之后的尺寸。侧栏用 ←/→，响应区用 ↑/↓；其它键返回 null。
 *
 * @returns {number|null} null 表示这次按键不归它管（调用方不要 preventDefault）
 */
export function nextSize(kind, current, key, host) {
  const backKey = kind === 'sidebar' ? 'ArrowLeft' : 'ArrowUp';
  const forwardKey = kind === 'sidebar' ? 'ArrowRight' : 'ArrowDown';
  if (key !== backKey && key !== forwardKey) return null;

  const delta = key === forwardKey ? RESIZE_STEP : -RESIZE_STEP;
  const { min, max } = resizeBounds(kind, host);
  return clamp(current + delta, min, max);
}

export { clamp };
