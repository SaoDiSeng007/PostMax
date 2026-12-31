// ---------------------------------------------------------------------------
// 一份响应体的三种看法：
//   · JSON        —— 默认。缩进对齐、带语法着色的 JSON 文本，可整段选中复制；
//   · 展开折叠    —— JSON 树，默认全展开，节点可收起，能按节点搜索定位；
//   · Raw         —— 服务端原样返回的文本，空格、换行、字段顺序一个字都不动。
//
// 以前是「能解析成 JSON 就只给树」，后来加了 Raw；现在把格式化 JSON 作为默认，
// 另外两档按需切换。接口页响应、历史详情、方案报告三处共用这一份。
//
// `v-model:view` 是可选的：父组件据此关掉只适用于树的配套控件（按节点搜索）。
// 不接也照样能切 —— 内部留了一份状态，不是非得有人管着才动得了。
// ---------------------------------------------------------------------------

import { computed, defineComponent, nextTick, ref, watch } from 'vue';
import JsonNode from './JsonNode.js';
import { parseJsonText } from '../jsonText.js';
import { caretOnly } from '../caretOnly.js';
import { newExpandBudget } from '../expandBudget.js';
import { prettyJson, tooLargeForJson, highlightJson, highlightText } from '../jsonView.js';

const VIEWS = ['json', 'tree', 'raw'];
const normalizeView = (v) => (VIEWS.includes(v) ? v : 'json');

export default defineComponent({
  name: 'BodyView',
  components: { JsonNode },
  props: {
    /** 响应体原文。特意不收解析后的对象：Raw 要的就是一个字都没动过的文本 */
    text: { type: String, default: '' },
    /** 'json' | 'tree' | 'raw'，配合 v-model:view */
    view: { type: String, default: 'json' },
    /** 当前搜索词（来自响应面板的搜索框）；为空的旧调用方不受影响 */
    keyword: { type: String, default: '' },
    /** 当前定位到第几条命中（0 起），文本视图据此高亮当前条并滚动过去 */
    currentIndex: { type: Number, default: -1 },
  },
  emits: ['update:view'],
  setup(props, { emit }) {
    /** 父组件没接 v-model 时，这一份自己也能切 */
    const view = ref(normalizeView(props.view));
    watch(
      () => props.view,
      (v) => { view.value = normalizeView(v); }
    );

    const parsed = computed(() => parseJsonText(props.text));
    const canTree = computed(() => parsed.value !== undefined);

    /** 格式化后的 JSON；不是 JSON 或太大时为 null */
    const pretty = computed(() => prettyJson(props.text));
    /** 是 JSON，但大到不重新序列化：这一档改显示原文并说明原因 */
    const tooLarge = computed(() => tooLargeForJson(props.text));
    const canJson = computed(() => pretty.value !== null || tooLarge.value);
    const jsonText = computed(() => pretty.value ?? props.text);
    /** 太大时连扫描都跳过，直接走下面的原文分支 */
    const jsonHtml = computed(() => (
      tooLarge.value
        ? ''
        : highlightJson(jsonText.value, {
          keyword: props.keyword,
          currentIndex: props.currentIndex,
          decodeEscapes: true,
        })
    ));
    /** 原文档（Raw / 过大 JSON 的降级显示）带搜索高亮的 HTML */
    const rawHtml = computed(() => highlightText(props.text, {
      keyword: props.keyword,
      currentIndex: props.currentIndex,
      decodeEscapes: canTree.value,
    }));

    /**
     * 「默认全展开」的预算。每换一份响应体就换一只新的：
     *   · 初次渲染：树上每一层按默认铺开，预算按行数摊着扣（大响应到上限就折起来）；
     *   · 再发一次：引用变了，JsonNode 会重新按默认展开，不会留着上一次手动收起的状态。
     * props.text / view 参与计算是有意的 —— 否则 computed 缓存住，永远不出第二只预算；
     * 切到别的视图再切回树时树是重新挂的，也该拿一只没花过的预算。
     */
    const expandBudget = computed(() => ({
      forText: props.text,
      forView: view.value,
      ...newExpandBudget(),
    }));

    /**
     * 实际在显示的那个视图。
     *
     * 不是 JSON 时 JSON / 树两格都禁用、只能看原文；即便外部还把 view 记成
     * 'json'（上一发是 JSON、这一发是 HTML），这里也必须落回原文，
     * 否则用户看到的是一片空白却以为还在 JSON 档。
     */
    const active = computed(() => {
      if (view.value === 'tree' && canTree.value) return 'tree';
      if (view.value === 'json' && canJson.value) return 'json';
      return 'raw';
    });

    const setView = (v) => {
      if (!VIEWS.includes(v)) return;
      if (v !== 'raw' && !canTree.value) return;
      view.value = v;
      emit('update:view', v);
    };

    /** 文本视图下把当前命中的那一处滚到可视区（树视图由 JsonNode 自己滚） */
    const rootEl = ref(null);
    watch(
      [() => props.keyword, () => props.currentIndex, active],
      async () => {
        if (active.value === 'tree') return;
        await nextTick();
        const el = rootEl.value && rootEl.value.querySelector('.jt-current');
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      }
    );

    return {
      rootEl, view, active, parsed, canTree, canJson, tooLarge, jsonHtml, rawHtml,
      expandBudget, setView, caretOnly,
    };
  },
  template: `
    <div class="body-view" ref="rootEl">
      <div class="body-view-bar">
        <div class="seg" role="group" aria-label="响应体显示方式">
          <button
            type="button"
            :class="{ on: active === 'json' }"
            :disabled="!canTree"
            :title="canTree ? '格式化后的 JSON：缩进对齐、语法着色，可整段选中复制' : '响应不是 JSON，没有可格式化的内容'"
            @click="setView('json')"
          >JSON</button>
          <button
            type="button"
            :class="{ on: active === 'tree' }"
            :disabled="!canTree"
            :title="canTree ? '按 JSON 层级逐层展开 / 折叠，可按节点搜索' : '响应不是 JSON，没有可折叠的结构'"
            @click="setView('tree')"
          >展开折叠</button>
          <button
            type="button"
            :class="{ on: active === 'raw' }"
            title="原样显示服务端返回的文本，不改动空格与换行"
            @click="setView('raw')"
          >Raw</button>
        </div>
        <span class="hint" v-if="!canTree">响应不是 JSON，只能看原文</span>
        <span class="hint" v-else-if="active === 'json' && tooLarge">
          响应较大，格式化已跳过（避免卡住页面），这里显示原文；可切「展开折叠」或 Raw
        </span>
      </div>

      <div class="selectable" v-bind="caretOnly" v-if="active === 'tree'">
        <JsonNode :data="parsed" :budget="expandBudget" />
      </div>
      <pre
        class="jt jt-json selectable"
        v-bind="caretOnly"
        v-else-if="active === 'json' && !tooLarge"
        v-html="jsonHtml"
      ></pre>
      <template v-else>
        <pre
          class="jt selectable"
          v-bind="caretOnly"
          v-if="text && keyword"
          v-html="rawHtml"
        ></pre>
        <pre class="jt selectable" v-bind="caretOnly" v-else-if="text">{{ text }}</pre>
        <span class="hint" v-else>（响应体是空的）</span>
      </template>
    </div>
  `,
});
