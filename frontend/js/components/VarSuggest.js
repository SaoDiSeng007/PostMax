import { defineComponent } from 'vue';

/**
 * 变量候选下拉。
 *
 * 相对「锚点容器」绝对定位，具体坐标由 placeNearCaret 跟着光标算出来：
 * 单行输入框贴在它下方，多行的 Body 则摆到光标上方（见 caret.js 里的说明）。
 *
 * 用 mousedown 而不是 click 来选中：click 要等鼠标抬起，那时输入框已经失焦，
 * 下拉被关掉了，根本选不中。
 */
export default defineComponent({
  name: 'VarSuggest',
  props: {
    items: { type: Array, required: true },
    activeIndex: { type: Number, default: 0 },
  },
  emits: ['pick', 'hover'],
  setup() {
    /*
     * 值这一格不只回答「值是什么」，还要回答「为什么没有值」：
     *   · 待产出 —— 脚本会写，还没跑（不标红，选它是对的）
     *   · 响应后 —— 提取 / 后置才会写，这次发送前还没有
     *   · 空值   —— 配了但值是空串
     * 三种都显示成「空值」的话，用户根本分不出是没配还是没跑。
     */
    const valueText = (it) =>
      it.pending ? '待产出' : it.tooLate ? '响应后' : it.value === '' ? '空值' : it.value;

    const valueClass = (it) => ({
      'vs-empty': it.value === '' && !it.pending && !it.tooLate,
      'vs-pending': it.pending,
      'vs-late': it.tooLate,
    });

    return { valueText, valueClass };
  },
  template: `
    <div class="var-suggest" v-if="items.length">
      <div
        class="var-suggest-item"
        v-for="(it, i) in items"
        :key="it.name"
        :class="{ active: i === activeIndex }"
        @mousedown.prevent="$emit('pick', it.name)"
        @mouseenter="$emit('hover', i)"
      >
        <span class="vs-name">{{ it.name }}</span>
        <span
          class="vs-value"
          :class="valueClass(it)"
          :title="it.desc || ''"
        >{{ valueText(it) }}</span>
      </div>
    </div>
    <div class="var-suggest no-match" v-else>没有匹配的变量</div>
  `,
});
