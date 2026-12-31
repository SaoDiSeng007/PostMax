import { defineComponent, ref } from 'vue';
import VarSuggest from './VarSuggest.js';
import VarPicker from './VarPicker.js';
import VarHighlight from './VarHighlight.js';
import { useVarInsert } from '../useVarInsert.js';

/**
 * 带「插入变量」能力的输入框：锚点容器 + 高亮层 + 输入框 + 插入按钮 + 补全/挑选浮层。
 *
 * URL 栏、Body 编辑器、脚本框、键值表格的值列 —— 这四处本来各自抄一份
 * useVarInsert 的解构（约 20 行）加一段一模一样的浮层模板（约 35 行）：
 * 插入按钮、VarSuggest、VarPicker 的 v-if / 样式 / 事件全部重复，只有
 * 「变量候选来自哪、值写到哪、输入框长什么样」不同。收进这一个组件后：
 *
 *   - 浮层三件套只在这里画一次，样式和行为改一处全项目生效；
 *   - 插入按钮的钥匙图标、浮层定位、撤销友好的插入都在 useVarInsert，
 *     这里只做「把组件状态接到 DOM 事件上」的胶水。
 *
 * 用法（v-model）：
 *   <VarField v-model="request.url" anchor-class="url-anchor hl-url"
 *             input-class="url-input hl-input" insert-title="插入环境变量"
 *             :vars="urlVars" :declared="varDeclared" :declared-status="varDeclaredStatus" />
 *
 * 提交不是简单赋值时（键值表格按行写回），传 `commit` 函数代替 v-model。
 * 补全候选不是变量（脚本框的代码词表）时，传 `getSuggest` 策略 + `suggestComponent`。
 * 插入按钮一律在框内浮现（不放在工具带上），四处长相和位置都一致。
 */
export default defineComponent({
  name: 'VarField',
  components: { VarSuggest, VarPicker, VarHighlight },
  props: {
    modelValue: { type: String, default: '' },
    /** 变量表：补全候选 + 插入浮层 + 高亮层共用 */
    vars: { type: Object, default: () => ({}) },
    /**
     * 高亮层单独用哪份变量表。缺省跟 vars 一致；URL 栏这样「候选收窄、
     * 解析不收窄」的地方传完整的 —— 手写的认证变量照样能解析，只是不进候选。
     */
    highlightVars: { type: Object, default: null },
    /** 变量目录：数组给插入浮层，Map 给高亮层 */
    declared: { type: Array, default: () => [] },
    declaredStatus: { type: Object, default: null },
    /** 高亮只标位置不判值（历史预览用） */
    neutral: { type: Boolean, default: false },
    /** 高亮按 JSON / JS 语法染色 */
    json: { type: Boolean, default: false },
    js: { type: Boolean, default: false },
    /** 多行 = 渲染 textarea */
    multiline: { type: Boolean, default: false },
    /** 插入浮层钉在框左上角而不是跟着光标跑（大编辑框用） */
    pinPanel: { type: Boolean, default: false },
    /** 锚点容器 / 输入框的额外类名（各处的定位与皮肤差异都在这） */
    anchorClass: { type: String, default: '' },
    inputClass: { type: String, default: '' },
    placeholder: { type: String, default: '' },
    inputTitle: { type: String, default: '' },
    readonly: { type: Boolean, default: false },
    spellcheck: { type: Boolean, default: false },
    /** 不给 commit 就走 v-model；键值表格按行写回时传函数 */
    commit: { type: Function, default: null },
    /** 补全候选策略：不给 = 变量候选（敲 {{ 弹）；脚本框传代码词表策略 */
    getSuggest: { type: Function, default: null },
    /** 补全下拉的组件：只在**代码补全**那一支生效（脚本框传 ScriptSuggest）。
     *  `{{` 的变量候选永远走 VarSuggest，不跟着换 —— 换过一次，脚本和别处就不一样了 */
    suggestComponent: { type: [Object, Function], default: null },
    panelSize: { type: Object, default: null },
    /** 有没有框内浮现的「插入数据」钥匙按钮（键值表格按有没有变量表决定） */
    showInsertBtn: { type: Boolean, default: true },
    insertTitle: { type: String, default: '插入数据' },
  },
  emits: ['update:modelValue', 'enter'],
  setup(props, { emit, expose }) {
    const hostEl = ref(null);

    const {
      suggest, caretPos, anchorSize, pickerOpen, focused, insertBtnStyle, suggestStyle,
      pickerStyle, measure, close, onInput: scanInput, pick, openPanel, insert, onKeydown,
      onFocus, onBlur,
    } = useVarInsert({
      getVars: () => props.vars,
      getHost: () => hostEl.value,
      commit: (text) => {
        if (props.commit) props.commit(text);
        else emit('update:modelValue', text);
      },
      multiline: props.multiline,
      pinPanel: props.pinPanel,
      getDeclared: () => props.declared,
      getSuggest: props.getSuggest || undefined,
      panelSize: props.panelSize || undefined,
    });

    /** 输入：先落值（v-model 或 commit），再喂给补全扫描 */
    function onInput(event) {
      const text = event.target.value;
      if (props.commit) props.commit(text);
      else emit('update:modelValue', text);
      scanInput(event);
    }

    /** 候选列表开着时，回车属于「选中候选」，不再当普通回车往上报 */
    function onEnter(event) {
      if (!suggest.open) emit('enter', event);
    }

    /*
     * 变量候选和代码补全共用一个 suggest 状态，但画法不一样：
     *   敲 `{{`（mode = 'var'）→ 永远 VarSuggest，URL / Params / Headers / Body /
     *     脚本框是同一个组件、同一份长相，值怎么显示、空态说什么都只有一处；
     *   代码补全（mode = 'code'）→ 才用传进来的 ScriptSuggest，一行要放下名字和签名。
     * 以前脚本框把整个下拉都换成 ScriptSuggest，于是同一个 `{{` 在两个地方长两样。
     */
    const suggestComp = () =>
      suggest.mode === 'code' && props.suggestComponent ? props.suggestComponent : VarSuggest;

    // 脚本框切页签 / 检出 / 格式化之后要重量一次光标：那是内容变了，不是用户敲的。
    // 走 setup 上下文里的 expose：defineExpose 只在 <script setup> 里存在，
    // 这里是运行时编译的 Options 写法，写了它只会得到一个 ReferenceError。
    expose({ measure });

    return {
      hostEl, suggest, caretPos, anchorSize, pickerOpen, focused, insertBtnStyle,
      suggestStyle, pickerStyle, measure, close, onInput, onEnter, pick, insert,
      onKeydown, onFocus, onBlur, suggestComp, openPanel,
    };
  },
  template: `
    <div class="var-anchor" :class="anchorClass" @focusout="onBlur">
      <VarHighlight
        :text="modelValue"
        :vars="highlightVars || vars || {}"
        :declared="declaredStatus"
        :json="json"
        :js="js"
        :neutral="neutral"
        :scroll-top="caretPos.scrollTop"
        :scroll-left="caretPos.scrollLeft"
        :width="js ? anchorSize.width : 0"
      />
      <textarea
        v-if="multiline"
        ref="hostEl"
        class="hl-input"
        :class="inputClass"
        :value="modelValue"
        :placeholder="placeholder"
        :readonly="readonly"
        :spellcheck="spellcheck"
        @input="onInput"
        @keydown="onKeydown"
        @keyup="measure"
        @keyup.enter="onEnter"
        @click="measure"
        @mouseup="measure"
        @scroll="measure"
        @focus="onFocus"
        @mousedown="close"
      ></textarea>
      <input
        v-else
        ref="hostEl"
        class="hl-input"
        :class="inputClass"
        :value="modelValue"
        :placeholder="placeholder"
        :readonly="readonly"
        :spellcheck="spellcheck"
        :title="inputTitle"
        @input="onInput"
        @keydown="onKeydown"
        @keyup="measure"
        @keyup.enter="onEnter"
        @click="measure"
        @mouseup="measure"
        @scroll="measure"
        @focus="onFocus"
        @mousedown="close"
      />
      <button
        class="insert-btn"
        v-if="showInsertBtn && focused && !readonly"
        :style="insertBtnStyle"
        :title="insertTitle"
        @mousedown.prevent="openPanel()"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="m3 21 9-9" />
          <path d="M15 4V2" /><path d="M15 16v-2" />
          <path d="M8 9h2" /><path d="M20 9h2" />
          <path d="M17.8 11.8 19 13" /><path d="M17.8 6.2 19 5" /><path d="M12.2 6.2 11 5" />
        </svg>
      </button>
      <component
        :is="suggestComp()"
        v-if="suggest.open"
        :style="suggestStyle"
        :items="suggest.items"
        :active-index="suggest.index"
        @pick="pick"
        @hover="suggest.index = $event"
      />
      <VarPicker
        v-if="pickerOpen"
        :style="pickerStyle"
        :vars="vars || {}"
        :declared="declared"
        @pick="insert"
        @close="close()"
      />
    </div>
  `,
});
