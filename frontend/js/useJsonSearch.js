// ---------------------------------------------------------------------------
// 响应体的搜索：关键词、命中列表、上一条 / 下一条，全套状态。
//
// 接口页（ResponsePanel）和历史详情共用这一份。搜索按当前正在看的视图走：
//   · JSON / Raw：直接在可见文本里找命中（全半角等价、忽略空白换行零宽），
//     在原文里高亮，不再把视图自动切走；
//   · 展开折叠（树）：按 JSON 节点匹配、定位到节点行（provide('jt')）。
// 输入关键词只做防抖，不改用户选中的视图。
// ---------------------------------------------------------------------------

import { computed, onUnmounted, provide, reactive, ref, watch } from 'vue';
import { flattenTree } from './assert.js';
import { parseJsonText } from './jsonText.js';
import { prettyJson } from './jsonView.js';
import { findTextMatches, nodeMatchesKeyword } from './searchText.js';

/**
 * 搜索最多扫多少个节点。
 *
 * 响应体本身可以有 10MB（见后端 MAX_BODY_BYTES），几万个键的 JSON 不罕见。
 * 每敲一个字母就把整棵树走一遍、再建一份路径数组，输入框会明显卡手。
 * 到上限就停，并在界面上说明「只扫了一部分」—— 宁可少报几条，也不能假装扫全了。
 */
export const SEARCH_NODE_LIMIT = 20000;

/**
 * @param {import('vue').Ref<string>|import('vue').ComputedRef<string>} text 响应体原文
 */
export function useJsonSearch(text) {
  /** Body 的三种看法（json / tree / raw）由 BodyView 管，这里跟着它决定搜索口径 */
  const bodyView = ref('json');

  // 给 JSON 树用的控制信号（搜索关键词 / 当前定位到哪一项）
  const jt = reactive({ keyword: '', currentPath: '' });
  provide('jt', jt);

  // 搜索框防抖 200ms：大响应（上限 10MB）逐键扫全文 / 全树会卡，等手停了再搜
  const searchInput = ref('');
  let searchTimer = 0;
  watch(searchInput, (value) => {
    clearTimeout(searchTimer);
    // 只更新关键词，不再自动切到「展开折叠」：用户停在哪个视图就在哪个视图里搜
    searchTimer = setTimeout(() => (jt.keyword = value), 200);
  });
  onUnmounted(() => clearTimeout(searchTimer));

  const parsed = computed(() => parseJsonText(text.value));

  /**
   * 能不能搜索：目前仅 JSON 响应支持（树按节点定位，文本档按格式化文本定位）。
   * 响应不是 JSON 就把搜索框禁用掉，而不是假装搜了但恒显示 0 / 0。
   */
  const canSearch = computed(() => parsed.value !== undefined);

  /** 这次搜索扫过的节点（带上限）。命中列表与「是否被截」都从这一份出发 */
  const searchedNodes = computed(() => {
    if (!jt.keyword.trim() || parsed.value === undefined) return [];
    return flattenTree(parsed.value, '', '', [], SEARCH_NODE_LIMIT);
  });

  /** 响应大到只扫了一部分：界面上得说一句，别让人以为「就这几条」 */
  const searchCapped = computed(
    () => !!jt.keyword.trim() && searchedNodes.value.length >= SEARCH_NODE_LIMIT
  );

  /** 树视图命中的节点路径列表 */
  const matchPaths = computed(() => {
    const kw = jt.keyword.trim().toLowerCase();
    if (!kw) return [];
    return searchedNodes.value
      .filter((node) => nodeMatchesKeyword(node, kw))
      .map((node) => node.path);
  });

  /** JSON 档实际显示的文本（能和 BodyView 一致：能格式化用格式化文本，否则原文） */
  const prettyText = computed(() => {
    const raw = String(text.value || '');
    if (parsed.value === undefined) return raw;
    return prettyJson(raw) ?? raw;
  });

  /** 文本视图（JSON / Raw）正在显示的文本 */
  const displayText = computed(() => (
    bodyView.value === 'raw' ? String(text.value || '') : prettyText.value
  ));

  /** 文本视图（JSON / Raw）的命中列表；树视图不在这里算，返回空 */
  const textMatches = computed(() => {
    if (!jt.keyword.trim() || bodyView.value === 'tree') return [];
    if (parsed.value === undefined) return [];
    return findTextMatches(displayText.value, jt.keyword, { decodeEscapes: true });
  });

  /** 当前视图下的命中总数（给搜索框「第几条 / 共几条」用） */
  const matchTotal = computed(() => (
    bodyView.value === 'tree' ? matchPaths.value.length : textMatches.value.length
  ));

  // 关键词变了、或者切了视图，都从头开始
  const currentIndex = ref(0);
  watch([matchPaths, textMatches, bodyView], () => {
    currentIndex.value = 0;
  });

  // 把「当前定位」同步给树（文本视图不需要树上的当前行）
  watch(
    [bodyView, () => jt.keyword, currentIndex, matchPaths],
    () => {
      jt.currentPath = bodyView.value === 'tree'
        ? (matchPaths.value[currentIndex.value] || '')
        : '';
    },
    { immediate: true }
  );

  function nextMatch() {
    const total = matchTotal.value;
    if (!total) return;
    currentIndex.value = (currentIndex.value + 1) % total;
  }

  function prevMatch() {
    const total = matchTotal.value;
    if (!total) return;
    currentIndex.value = (currentIndex.value - 1 + total) % total;
  }

  return {
    bodyView, jt, searchInput, parsed, canSearch,
    matchPaths, textMatches, matchTotal, searchCapped, searchNodeLimit: SEARCH_NODE_LIMIT,
    currentIndex, nextMatch, prevMatch,
  };
}
