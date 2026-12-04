// ---------------------------------------------------------------------------
// 响应区页签右端那只搜索框：输入关键词 + 「第几条 / 共几条」+ 上一条 / 下一条。
//
// 接口页和历史详情共用同一个样子 —— 两处看的是同一份响应体，入口不该一处有
// 一处没有。状态在 useJsonSearch 里，这里只管画和把动作抛上去。
// ---------------------------------------------------------------------------

import { defineComponent } from 'vue';

export default defineComponent({
  name: 'JsonSearchBar',
  props: {
    /** 搜索框里的字（v-model） */
    modelValue: { type: String, default: '' },
    /** 响应不是 JSON 时禁用：没有节点可跳，别假装搜了 */
    canSearch: { type: Boolean, default: false },
    /** 命中总数 */
    total: { type: Number, default: 0 },
    /** 当前停在第几条（0 起） */
    index: { type: Number, default: 0 },
    /** 响应太大只扫了一部分 */
    capped: { type: Boolean, default: false },
    nodeLimit: { type: Number, default: 0 },
    /**
     * 计数与上下条只在树视图里出现：JSON / Raw 档没有节点可定位，
     * 摆一排「0 / 0」只会让人以为搜坏了。
     */
    showNav: { type: Boolean, default: false },
  },
  emits: ['update:modelValue', 'prev', 'next'],
  template: `
    <input
      class="search search-sm"
      :value="modelValue"
      :disabled="!canSearch"
      :title="canSearch ? '搜索按 JSON 节点定位，会自动切到「展开折叠」视图' : '响应不是 JSON，暂不支持搜索'"
      :placeholder="canSearch ? '在响应里搜索…' : '仅 JSON 支持搜索'"
      @input="$emit('update:modelValue', $event.target.value)"
    />
    <template v-if="showNav">
      <span class="hint">{{ total ? index + 1 : 0 }} / {{ total }}</span>
      <!-- 响应大到只扫了一部分：得说清楚，否则「0 / 0」会被当成「真的没有」 -->
      <span
        class="hint"
        v-if="capped"
        :title="'响应太大，搜索只扫了前 ' + nodeLimit + ' 个节点，后面的没搜'"
      >结果可能不全</span>
      <button
        class="btn-ghost btn-sm"
        :disabled="!total"
        title="上一个匹配"
        @click="$emit('prev')"
      >↑</button>
      <button
        class="btn-ghost btn-sm"
        :disabled="!total"
        title="下一个匹配"
        @click="$emit('next')"
      >↓</button>
    </template>
  `,
});
