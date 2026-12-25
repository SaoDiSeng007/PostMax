// ---------------------------------------------------------------------------
// 响应体的「按节点搜索」：关键词、命中路径、上一条 / 下一条，全套状态。
//
// 接口页（ResponsePanel）和历史详情（HistoryDetail）看的是同一份 BodyView，
// 搜索却只有接口页接过 —— 到了历史里同一个响应区，输入框凭空不见了。
// 逻辑放在这里一份，两处都从这里取，别再各写一遍 flattenTree / matchPaths。
//
// `provide('jt')` 也由这里发出：JsonNode 靠注入的这只对象拿到关键词和当前定位，
// 调用方只要在 setup 里调一次 useJsonSearch，树就跟着动。
// ---------------------------------------------------------------------------

import { computed, onUnmounted, provide, reactive, ref, watch } from 'vue';
import { flattenTree, isPlainValue } from './assert.js';
import { parseJsonText } from './jsonText.js';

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
  /**
   * Body 的三种看法由 BodyView 管，这里留一份是为了「按节点搜索」：
   * 搜索靠 JSON 树定位，默认停在 JSON 文本档，敲关键词时自动切到树（见下面）。
   */
  const bodyView = ref('json');

  // 给 JSON 树用的控制信号（搜索关键词 / 当前定位到哪一项）
  const jt = reactive({ keyword: '', currentPath: '' });
  provide('jt', jt);

  // 搜索框防抖 200ms：大响应（上限 10MB）每敲一个键就是「2 万节点扫两遍
  // + 全树强制展开重渲染」，逐键跑整条链路是自找卡顿。等手停了再搜，
  // 输入体验没差别，重活从 N 次变 1 次
  const searchInput = ref('');
  let searchTimer = 0;
  watch(searchInput, (value) => {
    clearTimeout(searchTimer);
    /*
     * 搜索是按 JSON 节点定位的（见 matchPaths），只有树视图跳得动。
     * 默认档是格式化 JSON 文本，一敲关键词就自动切到「展开折叠」——
     * 不这么做的话，用户得先猜到要手动换个视图才能用搜索框。
     */
    if (String(value).trim() && bodyView.value !== 'tree') bodyView.value = 'tree';
    searchTimer = setTimeout(() => (jt.keyword = value), 200);
  });
  onUnmounted(() => clearTimeout(searchTimer));

  const parsed = computed(() => parseJsonText(text.value));

  /**
   * 能不能搜索：搜索是**按 JSON 节点**定位的（见 matchPaths），响应不是 JSON
   * 就没有节点可跳 —— 这时把搜索框禁用掉，而不是假装搜了但恒显示 0 / 0。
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

  /** 命中的节点路径列表 */
  const matchPaths = computed(() => {
    const kw = jt.keyword.trim().toLowerCase();
    if (!kw) return [];
    return searchedNodes.value
      .filter((node) => {
        const labelHit = node.label && node.label.toLowerCase().includes(kw);
        const valueHit =
          isPlainValue(node.value) &&
          String(node.value ?? '').toLowerCase().includes(kw);
        return labelHit || valueHit;
      })
      .map((node) => node.path);
  });

  // 关键词变了就从头开始
  const currentIndex = ref(0);
  watch(matchPaths, () => {
    currentIndex.value = 0;
  });

  // 把「当前定位」同步给树
  watch(
    [() => jt.keyword, currentIndex],
    () => {
      jt.currentPath = matchPaths.value[currentIndex.value] || '';
    },
    { immediate: true }
  );

  function nextMatch() {
    if (!matchPaths.value.length) return;
    currentIndex.value = (currentIndex.value + 1) % matchPaths.value.length;
  }

  function prevMatch() {
    if (!matchPaths.value.length) return;
    currentIndex.value =
      (currentIndex.value - 1 + matchPaths.value.length) % matchPaths.value.length;
  }

  return {
    bodyView, jt, searchInput, parsed, canSearch,
    matchPaths, searchCapped, searchNodeLimit: SEARCH_NODE_LIMIT,
    currentIndex, nextMatch, prevMatch,
  };
}
