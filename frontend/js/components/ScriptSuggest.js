import { defineComponent } from 'vue';

/**
 * 代码补全的候选下拉（env. / console. / response. / CryptoJS.enc. 那一套）。
 *
 * 只管代码补全。变量候选不走这里 —— 脚本框里敲 `{{` 用的是 VarSuggest，
 * 和 URL / Body / 键值表格是同一个组件：一行「名字 + 当前值」，待产出 /
 * 响应后 / 空值三档配色也在那一份里。曾经这里也兼画变量，结果同一个 `{{`
 * 在脚本里和别处长两样（值变等宽斜体、文案和空态都不一样）。
 *
 * 一行放「名字 + 签名」，所以比变量那个更宽、更矮。
 * 定位、键盘上下选、插入方式都由 useVarInsert 管（两端共用），这里只管画。
 * 用 mousedown 而不是 click：click 要等鼠标抬起，那会儿输入框已经失焦、下拉没了。
 */
export default defineComponent({
  name: 'ScriptSuggest',
  props: {
    items: { type: Array, required: true },
    activeIndex: { type: Number, default: 0 },
  },
  emits: ['pick', 'hover'],
  template: `
    <div class="sc-suggest" v-if="items.length">
      <div
        class="sc-item"
        v-for="(it, i) in items"
        :key="it.label + '-' + i"
        :class="{ active: i === activeIndex, 'sc-var': it.kind === 'var' }"
        @mousedown.prevent="$emit('pick', it)"
        @mouseenter="$emit('hover', i)"
      >
        <span class="sc-name">{{ it.label }}</span>
        <span class="sc-detail" :title="it.doc || it.detail">{{ it.detail }}</span>
      </div>
    </div>
  `,
});
