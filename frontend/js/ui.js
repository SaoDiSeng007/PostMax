// ---------------------------------------------------------------------------
// 视图行为：拖拽调整尺寸、全局快捷键
//
// 这些逻辑要碰 window / document，所以和 store.js 分开；数据本身在 store.js。
// ---------------------------------------------------------------------------
import { watch } from 'vue';
import { sendRequest, state, activeRequest } from './store.js';
import { replayCapture } from './store/capture.js';
import { clamp, nextSize, resizeBounds } from './resize.js';

/**
 * 主题：把 `state.settings.theme` 落到 `<html data-theme>` 上，CSS 那边按它覆盖变量。
 *
 * 只认 `dark`，别的值（老存档里没有这一项、手改坏的字符串）一律按浅色处理 ——
 * 一个错值会让整套变量落空，界面直接变成没上色的样子。
 */
function applyTheme(theme) {
  // Node 单测（templates.test.js 编译模板时会导入到这）没有 DOM，跳过即可
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
}

// 进页面先应用一次（此时是默认值），存档读回来之后再跟着设置走
watch(() => state.settings.theme, applyTheme, { immediate: true });

/**
 * 键盘调整尺寸：分隔条聚焦后按方向键（侧栏 ←→，响应区 ↑↓）。
 *
 * 为什么要有：鼠标拖拽对键盘用户等于不存在 —— 左右栏挤了、编辑区被拖成一条缝时，
 * 键盘用户没有任何办法把它调回来。算术在 resize.js（那边不依赖 store，能单测）。
 */
/** 尺寸字段可能是嵌套的（如 'capture.editorHeight'），统一按路径读写 */
function readSize(key) {
  return String(key)
    .split('.')
    .reduce((obj, name) => (obj === null || obj === undefined ? undefined : obj[name]), state);
}

function writeSize(key, value) {
  const parts = String(key).split('.');
  let target = state;
  for (let i = 0; i < parts.length - 1; i++) {
    target = target[parts[i]];
    if (!target) return;
  }
  target[parts[parts.length - 1]] = value;
}

export function resizeByKey(kind, event, field) {
  const host = event.currentTarget.parentElement;
  if (!host) return;

  // 默认就是接口页那一套尺寸；历史详情 / 抓包页传自己的字段，三处互不影响
  const key = field || (kind === 'sidebar' ? 'sidebarWidth' : 'editorHeight');
  const current = Number(readSize(key)) || 0;
  const next = nextSize(kind, current, event.key, host);
  if (next === null) return;

  event.preventDefault();
  writeSize(key, next);
}

function startDrag(kind, event, field) {
  event.preventDefault();
  const startX = event.clientX;
  const startY = event.clientY;
  const key = field || (kind === 'sidebar' ? 'sidebarWidth' : 'editorHeight');
  const start = Number(readSize(key)) || 0;
  const host = event.currentTarget.parentElement;

  const onMove = (e) => {
    const { min, max } = resizeBounds(kind, host);
    if (kind === 'response') {
      writeSize(key, clamp(start + (e.clientY - startY), min, max));
    } else {
      writeSize(key, clamp(start + (e.clientX - startX), min, max));
    }
  };

  const onUp = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
  document.body.style.cursor = kind === 'response' ? 'row-resize' : 'col-resize';
  document.body.style.userSelect = 'none';
}

/** 分隔条按哪个字段存尺寸：不传就是接口页的 editorHeight / sidebarWidth */
export const beginResizeResponse = (e, field) => startDrag('response', e, field);
export const beginResizeSidebar = (e, field) => startDrag('sidebar', e, field);

/** 拖到多远才算「在拖」而不是「点了一下」——标签条上这两件事只差几个像素 */
const PAN_SLOP = 4;

/**
 * 横向拖拽滑动：按住一排装不下的东西（标签条）往左右拖，它跟着走。
 *
 * 滚的是 `currentTarget` 自己，所以挂在哪个元素上就滚哪个。
 *
 * 两道坎：
 *   - 位移超过 4px 才算拖。不然点标签页会被当成拖拽，切不过去；
 *   - 真拖过之后，松手时浏览器还会补一个 click，落在标签上会顺手把它切走 ——
 *     那一个 click 得吃掉。只吃掉紧跟着的那次：松手在窗口外就没有 click，
 *     留到下一次点击才吞会变成「点一下没反应」。
 */
export function beginPanScroll(event) {
  if (event.button !== 0) return;
  const el = event.currentTarget;
  if (el.scrollWidth <= el.clientWidth) return;

  const startX = event.clientX;
  const startLeft = el.scrollLeft;
  let dragging = false;

  const swallow = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };

  const onMove = (e) => {
    const dx = e.clientX - startX;
    if (!dragging) {
      if (Math.abs(dx) < PAN_SLOP) return;
      dragging = true;
      document.body.classList.add('panning');
      window.getSelection()?.removeAllRanges();
    }
    el.scrollLeft = startLeft - dx;
  };

  const onUp = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    document.body.classList.remove('panning');
    if (!dragging) return;
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}

// 窗口缩小后，已设定的编辑区高度可能超出可用空间，这里收敛一次。
// 边界直接复用 resize.js 的 resizeBounds：拖拽、方向键、窗口缩放三处共用同一套
// 口径 —— 以前这里按「窗口高 − 380」另算一份，拖完再把窗口改小，编辑区会自己缩回去。
// 接口页和历史详情各是一个 .workspace 容器，找不到（在别的页面）就跳过：
// 回到那一页时，拖拽的边界一样会管住它。
window.addEventListener('resize', () => {
  const clampTo = (key, host) => {
    if (!host) return;
    const { min, max } = resizeBounds('response', host);
    writeSize(key, clamp(Number(readSize(key)) || 0, min, max));
  };
  clampTo('editorHeight', document.querySelector('.workspace:not(.hist-workspace):not(.cap-workspace)'));
  clampTo('historyEditorHeight', document.querySelector('.hist-workspace'));
  clampTo('capture.editorHeight', document.querySelector('.cap-workspace'));
});

// 全局快捷键：Ctrl / Cmd + Enter 直接发送当前请求
// 只在接口页 / 抓包页生效：view 会在进项目时落成 'workspace' 且不再变，单看它的话
// 停在自动化 / 历史 / 工作台按快捷键，会把接口页最后打开的草稿静默发出去。
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    if (state.view !== 'workspace') return;
    if (state.nav === 'api' && activeRequest.value) sendRequest();
    else if (state.nav === 'capture') replayCapture();
  }
});
