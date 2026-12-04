import { defineComponent } from 'vue';

/**
 * 页签条：一排 <button class="tab">，当前项高亮，可选的计数角标，右端可塞额外内容。
 *
 * 以前 RequestEditor / PlanView / ResponsePanel 各手写一份几乎一样的结构 ——
 * 改一个样式要改三处，还不一定记得全。结构上的差异只有两点：
 *   - 有没有计数角标（t.count，0 / 缺省不显示，三处本来就该一个口径）；
 *   - ResponsePanel 右端塞搜索框 / 状态徽章 / 复制按钮 —— 用 #end 插槽。
 */
export default defineComponent({
  name: 'PanelTabs',
  props: {
    /** [{ id, label, count? }]；count 缺省或为 0 时不画角标 */
    items: { type: Array, required: true },
    /** 当前选中的 id（v-model） */
    modelValue: { type: String, default: '' },
  },
  emits: ['update:modelValue'],
  template: `
    <div class="tabs">
      <button
        class="tab"
        v-for="t in items"
        :key="t.id"
        :class="{ active: modelValue === t.id }"
        @click="$emit('update:modelValue', t.id)"
      >
        {{ t.label }}<span class="tab-badge" v-if="t.count">{{ t.count }}</span>
      </button>
      <div class="tabs-end" v-if="$slots.end"><slot name="end" /></div>
    </div>
  `,
});
