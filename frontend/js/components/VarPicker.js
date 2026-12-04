import { computed, defineComponent, ref, watch } from 'vue';
import {
  buildGroupedCandidates,
  parseDatetimeOffset,
  resolveBuiltin,
  shaVarToken,
} from '../varsuggest.js';

/**
 * 「插入数据」浮层。
 *
 * 贴在输入框下方（靠 CSS 的 absolute 定位），不是居中的模态框 ——
 * 插变量是高频小动作，每次走一遍「遮罩 → 选 → 关」太打断节奏，
 * 而且模态框会把整个界面推到背景里，反而看不见自己正往哪插。
 *
 * 它和 {{ 补全那个下拉共用 buildVarCandidates / applyVarPick 那一套，
 * 只是这里多一个搜索框、多了分组标题。
 */
export default defineComponent({
  name: 'VarPicker',
  props: {
    vars: { type: Object, default: () => ({}) },
    /**
     * 变量目录里「有名字、可能还没值」的条目（见 varCatalog.js）。
     * 不传就只有当前变量表 —— 老调用方（历史预览等）行为不变。
     */
    declared: { type: Array, default: () => [] },
  },
  emits: ['pick', 'close'],
  setup(props, { emit }) {
    const query = ref('');
    const activeIndex = ref(0);
    /*
     * 生成型工具（时间偏移 / 订单号 / SHA 摘要）默认收起。
     *
     * 浮层打开是为了「挑一个变量插进去」——列表才是主角。以前把三个带输入框的
     * 工具摊在列表上方，一打开先看见三块表单，列表被压到最底只剩一条缝。
     * 它们没被删掉，只是收进「工具」里，要的人点一下就展开。
     */
    const advancedOpen = ref(false);

    /*
     * 勾上之后，点任何变量插进去的都是 shaVarToken(name)，而不是 {{name}}。
     * 登录接口那种「body 里放变量、但发出去得是摘要」的场景一步到位，不用手敲外壳。
     * 这个开关只影响「插入数据」浮层；敲 {{ 弹出的候选仍插普通变量。
     */
    const asSha = ref(false);
    const shaPreview = computed(() => `将插入 ${shaVarToken('account')}`);

    const groups = computed(() =>
      buildGroupedCandidates(props.vars, query.value, props.declared || [])
    );

    /*
     * 值这一格和 {{ 补全那边同一套说法：待产出 / 响应后 / 空值。
     * 两处各写一遍迟早会走偏 —— 一处说「待产出」，另一处说「空值」，
     * 用户就会以为其中一处坏了。
     */
    const valueText = (it) =>
      it.pending ? '待产出' : it.tooLate ? '响应后' : it.value === '' ? '空值' : it.value;

    const valueClass = (it) => ({
      'vp-empty': it.value === '' && !it.pending && !it.tooLate,
      'vp-pending': it.pending,
      'vp-late': it.tooLate,
    });

    /** 拍平成一条线：上下键只需要在一个列表里移动，不用管分组边界 */
    const flat = computed(() => groups.value.flatMap((g) => g.items));

    // 换了关键词就从第一个重新开始
    watch(query, () => {
      activeIndex.value = 0;
    });

    function pick(item) {
      if (item) emit('pick', item.name, asSha.value);
    }

    function onKeydown(event) {
      const total = flat.value.length;

      if (event.key === 'Escape') {
        emit('close');
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (!total) return;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        activeIndex.value = (activeIndex.value + step + total) % total;
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        pick(flat.value[activeIndex.value]);
      }
    }

    /** 某项在扁平列表里的位置，用来决定高亮哪一项 */
    const indexOf = (name) => flat.value.findIndex((it) => it.name === name);

    /*
     * ---------------- 时间偏移：敲偏移，插进去的是对应的时间 ----------------
     *
     * 输入框收的是**偏移本身**（-8h / +2h30m / -1d12h），不是「符号 + 数字 + 单位」
     * 三个控件 —— 那样拼不出 2h30m 这种叠写的偏移，可语法本来就支持。
     *
     * 也不摆一排写死的偏移供点选：能敲的东西没必要再列一遍，多一行就少一行列表。
     * 怎么写由占位提示和 README 说清楚就够了。
     *
     * 下面实时说清两件事：会插入哪个变量名、那个变量此刻算出来是什么时间。
     * 时间格式固定是 YYYY-MM-DD HH:mm:ss，和别处显示时间一个样式。
     */
    const offsetText = ref('');
    const offset = computed(() => parseDatetimeOffset(offsetText.value));

    /** 合法时给「{{名字}} = 算出来的时间」；不合法就把原因顶上来，不留一个说不清的结果 */
    const offsetPreview = computed(() =>
      offset.value.ok
        ? `{{${offset.value.name}}} = ${resolveBuiltin(offset.value.name) ?? ''}`
        : offset.value.error
    );

    const offsetTitle = computed(() => `插入 {{${offset.value.name}}}`);

    const pickOffset = () => {
      if (offset.value.ok) emit('pick', offset.value.name, asSha.value);
    };

    /*
     * ---------------- 订单号：前缀手填（默认 3701），后缀是 UTC 紧凑时间戳 ----------------
     *
     * 和「时间偏移」同一个套路：参数收在浮层顶上的输入框里，敲什么前缀就实时显示
     * 拼出来的订单号；不合法的（含空格、连字符这类会破坏变量名的东西）当场拦下，
     * 不留一个插进去取不到值、或拼出半个变量名的坑。默认 3701 直接预填在框里，
     * 想换就改、不想换就不动。
     *
     * 前缀只允许「字母 / 数字 / 下划线 / 点」—— `-` 是前缀和名字其余部分的分隔符，
     * 不能出现在前缀里；空格更不行，那会把 {{}} 里的内容切断成两个变量。
     */
    const ORDER_PREFIX_DEFAULT = '3701';
    const orderPrefix = ref(ORDER_PREFIX_DEFAULT);
    const orderPrefixClean = computed(() => orderPrefix.value.trim());
    const orderValid = computed(
      () => orderPrefixClean.value === '' || /^[\p{L}\p{N}_.]+$/u.test(orderPrefixClean.value)
    );
    const orderName = computed(() =>
      orderPrefixClean.value ? `$orderId-${orderPrefixClean.value}` : '$orderId'
    );
    const orderPreview = computed(() => {
      const val = resolveBuiltin(orderName.value);
      return val == null ? '取不到值' : `{{${orderName.value}}} = ${val}`;
    });
    const orderTitle = computed(() => `插入 {{${orderName.value}}}`);
    const pickOrder = () => {
      if (orderValid.value) emit('pick', orderName.value, asSha.value);
    };

    /** 偏移框自己拦下了 keydown（见模板），所以 Esc 得在这儿补一次 —— 不然搜索框能关、这里关不掉 */
    const closePanel = () => emit('close');

    return {
      query, activeIndex, advancedOpen, groups, flat, pick, onKeydown, indexOf,
      valueText, valueClass,
      asSha, shaPreview,
      offsetText, offset, offsetPreview, offsetTitle, pickOffset,
      orderPrefix, orderValid, orderPreview, orderTitle, pickOrder, closePanel,
    };
  },
  template: `
    <div class="var-picker" :class="{ 'tools-open': advancedOpen }" @keydown="onKeydown">
      <!--
        顶栏：搜索框是主操作，常驻在最上面。
        右边那颗「工具」收起生成型变量（时间偏移 / 订单号 / SHA）——它们要带参数，
        和「点一下就插」的列表不是一类东西，不该一打开就摊在列表头上。
      -->
      <div class="vp-topbar">
        <input
          v-focus
          class="var-picker-search"
          v-model="query"
          placeholder="搜索变量…"
          spellcheck="false"
        />
        <button
          class="vp-tools-toggle"
          :class="{ on: advancedOpen, 'has-sha': asSha }"
          :title="advancedOpen ? '收起生成工具' : '展开生成工具：时间偏移 / 订单号 / SHA 摘要'"
          :aria-pressed="advancedOpen ? 'true' : 'false'"
          @mousedown.prevent="advancedOpen = !advancedOpen"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2"/>
            <line x1="4" y1="17" x2="20" y2="17"/><circle cx="15" cy="17" r="2"/>
          </svg>
          工具
        </button>
      </div>
      <div class="var-picker-body">
        <template v-for="g in groups" :key="g.title">
          <div class="var-picker-title">{{ g.title }}</div>
          <div
            class="var-picker-item"
            v-for="it in g.items"
            :key="it.name"
            :class="{ active: indexOf(it.name) === activeIndex }"
            @mousedown.prevent="pick(it)"
            @mouseenter="activeIndex = indexOf(it.name)"
          >
            <span class="vp-name">{{ it.name }}</span>
            <span
              class="vp-value"
              :class="valueClass(it)"
              :title="it.desc || ''"
            >{{ valueText(it) }}</span>
          </div>
        </template>
        <div class="var-picker-empty" v-if="!groups.length">没有匹配的变量</div>
      </div>

      <!--
        生成型工具：默认收起，点顶栏「工具」展开。
        整块 @keydown.stop 把这里的输入框和列表的上下键 / 回车隔开；
        外层的 Esc 也在这里补回来。里面的三个子块各自也拦一道，
        这样焦点落在任何一处，Esc 都能关掉整个浮层。
      -->
      <div class="vp-tools" v-if="advancedOpen" @keydown.stop @keydown.esc="closePanel">
        <label class="vp-sha" :title="shaPreview">
          <input type="checkbox" v-model="asSha" />
          <span>插入为 SHA-256 摘要</span>
        </label>
        <!--
          时间偏移：预览不再常驻。它算出来的值是「此刻」，插进去等到发送时早过期了，
          摆在那儿只会让人以为插入的就是这个时间。想知道会插什么，看按钮的 title；
          只有敲错了才在下面红字说清楚哪里不对。
        -->
        <div class="var-picker-offset" @keydown.stop @keydown.esc="closePanel" @keyup.enter="pickOffset">
          <div class="vpo-row">
            <span class="vpo-label">时间偏移</span>
            <input
              class="vpo-input"
              :class="{ 'vpo-bad': !offset.ok }"
              v-model="offsetText"
              placeholder="如 -8h、+2h30m、-1d12h；留空为此刻"
              spellcheck="false"
            />
            <button
              class="vpo-insert"
              :disabled="!offset.ok"
              :title="offsetTitle"
              @mousedown.prevent="pickOffset"
            >插入</button>
          </div>
          <div class="vpo-preview vpo-bad" v-if="!offset.ok">{{ offsetPreview }}</div>
        </div>
        <!-- 订单号：同上，合法时不摆预览，非法时才说原因 -->
        <div class="var-picker-order" @keydown.stop @keydown.esc="closePanel" @keyup.enter="pickOrder">
          <div class="vpo-row">
            <span class="vpo-label">订单号前缀</span>
            <input
              class="vpo-input"
              :class="{ 'vpo-bad': !orderValid }"
              v-model="orderPrefix"
              placeholder="默认 3701；如 8848、ABC123"
              spellcheck="false"
            />
            <button
              class="vpo-insert"
              :disabled="!orderValid"
              :title="orderTitle"
              @mousedown.prevent="pickOrder"
            >插入</button>
          </div>
          <div class="vpo-preview vpo-bad" v-if="!orderValid">前缀只能含字母、数字、下划线、点</div>
        </div>
      </div>
    </div>
  `,
});
