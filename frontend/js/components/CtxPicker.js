import { computed, defineComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue';

/**
 * 顶栏那颗「环境 / 账号」选择器。
 *
 * 为什么不用原生 <select>：它展开的**那一层**是浏览器自己画的，CSS 碰不到。
 * 胶囊外壳做得再干净，点开还是弹出一张系统菜单（Windows 上是灰底直角、
 * 高亮是一条蓝带，字号还不跟界面走），整个顶栏的观感就是被这一下毁掉的。
 * 所以这里把触发器换成普通 <button>，弹层自己画。
 *
 * 弹层用 position: fixed 而不是贴着胶囊绝对定位：顶栏本身不滚动，但
 * fixed 的包含块是视口，不受任何 overflow 祖先的裁剪，坐标自己算一遍就好。
 *
 * 键盘：↑↓ 换项、Enter 选中、Esc 收起并把焦点还给胶囊 ——
 * 原生 select 有的走法这里都得有，不然换掉原生控件就是拿可用性换好看。
 */
export default defineComponent({
  name: 'CtxPicker',
  props: {
    /** 当前选中项的 id（空串表示一个都没选中） */
    value: { type: String, default: '' },
    /**
     * [{ id, name, note }]。
     * note 是名字后面那句小字（"2 个变量"这类）—— 原生下拉只给一行名字，
     * 多这一句，选之前就能看出两套环境差在哪儿。
     */
    options: { type: Array, default: () => [] },
    /** 胶囊前面那颗点的色调：'' 走绿（环境），'user' 走蓝（账号） */
    tone: { type: String, default: '' },
    /** 胶囊的 tooltip */
    title: { type: String, default: '' },
    /** 弹层顶部那行小标题（"环境" / "账号"） */
    label: { type: String, default: '' },
    /** 一个可选项都没有时，胶囊和弹层里都显示这句 */
    emptyText: { type: String, default: '还没有' },
    /**
     * 值不为空、但这一项已经不在列表里时显示这句。
     *
     * 方案里存的是环境 id，环境被删掉再建一个就是新的 id —— 老方案还指着旧的那个。
     * 这时候不能退回 emptyText：那会让「指向一个已经不存在的环境」看起来像
     * 「还没选，跟随当前」，是两件完全不同的事。
     */
    missingText: { type: String, default: '已失效' },
    /**
     * 撑满父容器（方案右栏那种"标签 + 控件"的行里用）。
     * 顶栏是两颗并排的胶囊，撑满就挤成一长条；右栏是上下两行，撑满才和
     * 旁边的输入框、按钮对得齐。同一个组件，两种摆法。
     */
    block: { type: Boolean, default: false },
  },
  emits: ['pick'],
  setup(props, { emit }) {
    const open = ref(false);
    const pos = ref({ top: 0, left: 0, maxH: 0 });
    const triggerEl = ref(null);
    const popEl = ref(null);
    const optEls = ref([]);

    /** 弹层宽度：够放下「名字 + 一句小字」，又不至于把顶栏下面那片盖住一半 */
    const POP_W = 252;

    const hit = computed(() => props.options.find((o) => o.id === props.value) || null);

    const currentName = computed(() => {
      if (hit.value) return hit.value.name;
      return props.value ? props.missingText : props.emptyText;
    });

    /** 选中的那一项已经不在列表里了（环境被删了、方案还指着旧 id） */
    const missing = computed(() => !!props.value && !hit.value);

    /**
     * 算位置：默认挂在胶囊**左对齐**的下方。
     *
     * 左对齐而不是右对齐 —— 这两颗胶囊在顶栏偏左的位置，往右展开才顺着视线；
     * 右对齐会让弹层向左压到项目名和返回按钮上。
     *
     * 下面放不下时翻到上面（顶栏在屏幕最顶上，实际不会发生，但窗口很矮时会）。
     * 高度上限按那一侧的剩余空间给，条目多了自己滚。
     */
    function place() {
      const a = triggerEl.value;
      if (!a) return;
      const box = a.getBoundingClientRect();
      const GAP = 6;
      const EDGE = 10;

      // 撑满形态下弹层跟着胶囊一起变宽（右栏那两颗就是这么宽的）
      const w = props.block ? Math.max(200, Math.round(box.width)) : POP_W;

      const below = window.innerHeight - EDGE - (box.bottom + GAP);
      const above = box.top - GAP - EDGE;
      const flip = below < 160 && above > below;

      // 每条 36 高 + 顶部标题 30 + 上下 padding 10
      const want = props.options.length * 36 + 40;
      const maxH = Math.min(want, Math.max(flip ? above : below, 120));

      // 横向别顶出屏幕右边（顶栏窄、窗口也窄的时候）
      const left = Math.min(
        Math.max(EDGE, box.left),
        Math.max(EDGE, window.innerWidth - EDGE - w)
      );

      pos.value = {
        top: flip ? Math.max(EDGE, box.top - GAP - maxH) : box.bottom + GAP,
        left,
        maxH,
        width: w,
      };
    }

    /** 收起，并把焦点还给胶囊 —— 弹层一关，里面的按钮就从 DOM 上没了 */
    function close(restore = true) {
      open.value = false;
      const el = triggerEl.value;
      if (restore && el && typeof el.focus === 'function') el.focus();
    }

    function toggle() {
      if (open.value) {
        close();
        return;
      }
      place();
      open.value = true;
    }

    function pick(id) {
      emit('pick', id);
      close();
    }

    const setOptEl = (el, i) => {
      if (el) optEls.value[i] = el;
    };

    /*
     * 打开时**不**把焦点交给列表项。
     *
     * 交给它的话，那一项会同时挂上"选中"和"焦点"两套高亮（一圈描边套着一块淡底），
     * 看着像被框住了两次 —— 用鼠标点开时尤其多余，鼠标又不靠焦点走位。
     * 现在只在键盘往下走的时候才进列表：Tab / ↑↓ 才有焦点环，鼠标点开就是干净的列表。
     *
     * 同时挂一个 focusin 兜底：弹层是 Teleport 到 body 末尾的，Tab 顺序里它排在
     * 整页最后 —— 焦点从胶囊往下一跳就跑到别的控件上了，弹层还开着、遮罩还盖着，
     * 整个界面点不动。焦点一离开"胶囊 + 弹层"这一对，就收起来。
     */
    let onFocusIn = null;

    watch(open, (isOpen) => {
      if (isOpen) {
        optEls.value = [];
        onFocusIn = (event) => {
          const t = event.target;
          if (popEl.value && popEl.value.contains(t)) return;
          if (triggerEl.value && triggerEl.value.contains(t)) return;
          close(false);
        };
        document.addEventListener('focusin', onFocusIn, true);
        return;
      }
      if (onFocusIn) {
        document.removeEventListener('focusin', onFocusIn, true);
        onFocusIn = null;
      }
    });

    onBeforeUnmount(() => {
      if (onFocusIn) document.removeEventListener('focusin', onFocusIn, true);
    });

    /** 从胶囊按 ↓ / ↑ 进列表：落在**当前项**上（多半就是想换到旁边那个） */
    async function enterList(step) {
      if (!open.value) {
        place();
        open.value = true;
        await nextTick();
      }
      const i = props.options.findIndex((o) => o.id === props.value);
      const target = step > 0 ? (i >= 0 ? i : 0) : (i >= 0 ? i : props.options.length - 1);
      optEls.value[target]?.focus();
    }

    function onKeydown(event) {
      if (event.key === 'Escape') {
        // 别让 Esc 继续冒泡，把更外层的弹窗一起关了
        event.stopPropagation();
        close();
        return;
      }
      if (event.key === 'Tab') {
        close(false);
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;

      const n = optEls.value.length;
      if (!n) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const cur = optEls.value.indexOf(document.activeElement);
      const base = cur < 0 ? (step > 0 ? -1 : 0) : cur;
      optEls.value[(base + step + n) % n]?.focus();
    }

    return {
      open, pos, triggerEl, popEl, currentName, missing, toggle, close, pick, setOptEl, onKeydown, enterList,
      popStyle: computed(() => ({
        top: pos.value.top + 'px',
        left: pos.value.left + 'px',
        width: (pos.value.width || POP_W) + 'px',
        maxHeight: pos.value.maxH + 'px',
      })),
    };
  },
  template: `
    <button
      class="ctx-chip"
      :class="[{ on: open, block, missing }, tone]"
      ref="triggerEl"
      type="button"
      :title="title"
      aria-haspopup="listbox"
      :aria-expanded="open ? 'true' : 'false'"
      @click.stop="toggle"
      @keydown.down.prevent="enterList(1)"
      @keydown.up.prevent="enterList(-1)"
      @keydown.esc.stop="close()"
    >
      <span class="ctx-dot" :class="tone"></span>
      <span class="ctx-name">{{ currentName }}</span>
      <svg class="ctx-caret" width="12" height="12" viewBox="0 0 24 24" fill="none"
           stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>

    <Teleport to="body" v-if="open">
      <!-- 点别处就收起来：铺满整屏的透明层，比挂 document 监听干净 -->
      <div class="menu-mask" @click.stop="close()"></div>
      <div class="ctx-pop" ref="popEl" role="listbox" :style="popStyle" @keydown="onKeydown">
        <div class="ctx-pop-head">{{ label }}</div>
        <div class="ctx-pop-body">
          <!-- 一个都没有时：给一句话，别给一个空白框 -->
          <div v-if="!options.length" class="ctx-pop-empty">{{ emptyText }}</div>
          <button
            v-for="(o, i) in options"
            :key="o.id"
            class="ctx-opt"
            :class="{ on: o.id === value }"
            :ref="(el) => setOptEl(el, i)"
            type="button"
            role="option"
            :aria-selected="o.id === value ? 'true' : 'false'"
            @click.stop="pick(o.id)"
          >
            <span class="ctx-opt-name">{{ o.name }}</span>
            <span class="ctx-opt-note" v-if="o.note">{{ o.note }}</span>
            <!-- 勾只给选中那一项；没选中的用等宽的占位撑住，名字才对得齐 -->
            <span class="ctx-check">
              <svg v-if="o.id === value" width="14" height="14" viewBox="0 0 24 24" fill="none"
                   stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
                <path d="m5 12.5 4.5 4.5L19 7" />
              </svg>
            </span>
          </button>
        </div>
      </div>
    </Teleport>
  `,
});
