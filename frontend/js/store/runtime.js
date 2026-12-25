// ---------------------------------------------------------------------------
// 运行态开关（不是数据）
//
// 发送能不能中止、落盘在不在途 —— 这些不进 state：
// 没有界面直接读它们，也不参与响应式。拆成单独模块，store / persist
// 两处共用同一份，避免循环引用里再传对象。
//
// 方案运行的暂停 / 取消不再由前端管：任务在后端，控制走 /api/plan-runs/<id>/...
// ---------------------------------------------------------------------------

export const runtime = {
  /** 单个请求发送的中止器（见 stopSend） */
  sendAbort: null,
  /** 历史详情里「再发一次」的中止器（见 stopHistorySend）。和上一个是两回事，别互相踩 */
  historyAbort: null,
  /** 抓包页「重发」的中止器（见 store/capture.js 的 replayCapture / stopCaptureReplay） */
  captureAbort: null,
  /** 落盘：在途的那次、它在途期间又攒下的改动、以及防抖定时器 */
  saving: null,
  saveAgain: false,
  saveTimer: null,
};
