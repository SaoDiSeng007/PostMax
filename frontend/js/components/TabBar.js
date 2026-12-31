import { computed, defineComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { beginPanScroll } from '../ui.js';
import RowMenu from './RowMenu.js';

/**
 * 标签条：接口页的请求标签页、自动化页的方案标签页共用这一个组件。
 *
 * 以前方案标签条是接口标签条的「缩水版」—— 没有内层滚动、没有拖拽滑动、
 * 没有右端菜单，横向滚动条还被全局 CSS 藏了。方案开到 8 个以上时，
 * 右边的标签既看不到也点不着。合并成一个组件后两条标签条行为一致：
 *
 *   - 标签页多了，右端那颗 ＋ 钉在行末不动，里面一层自己滚；
 *   - 按住往左右拖可以滑（见 ui.js 的 beginPanScroll）；
 *   - 被裁掉的标签页列在右端菜单里，点一下切过去并把它滚进视野。
 */
export default defineComponent({
  name: 'TabBar',
  components: { RowMenu },
  props: {
    /**
     * [{ id, label, menuLabel?, title?, method?, dirty?, capture? }]
     *   label    标签上显示的名字
     *   menuLabel 菜单里的完整名（请求标签是「方法 名字」；缺省用 label）
     *   method   给了就画方法色小块（方案标签没有这个）
     *   dirty    给了就画「有未保存改动」的小圆点
     *   capture  来自抓包的临时标签页：画一个「抓包」小标记
     */
    items: { type: Array, required: true },
    activeId: { type: String, default: '' },
    /**
     * 右端菜单的基础条目（新建 / 关闭所有…）。不给就不画菜单。
     * 被裁掉的标签页会追加在后面（`tab:<id>`），父组件自己解释。
     */
    menuItems: { type: Array, default: null },
    ariaLabel: { type: String, default: '打开的标签页' },
  },
  emits: ['activate', 'close', 'menu'],
  setup(props, { emit }) {
    /**
     * 标签条**右端固定**：标签页多了就滚到最右，于是最右边那一格永远是刚开的
     * 那个，老的被裁到左边去。被裁掉的那些得在菜单里列出来（它们还在，只是看不见）。
     *
     * 滚的是里面那层 `.tabbar-tabs`，不是外面整条：右端那颗 ＋ 得钉在框里不动。
     * 它要是跟着一起滚，滚到别处时它自己就没了。
     */
    const tabbarEl = ref(null);
    /** 标签页 id → 元素。按 id 存不按下标：关掉一个标签页后下标全挪位，按下标存会量错人 */
    const tabEls = {};
    const setTabEl = (el, id) => {
      if (el) tabEls[id] = el;
      else delete tabEls[id];
    };

    /** 被裁掉的标签页 id 列表 */
    const hiddenIds = ref([]);

    /** 量一遍谁没露在框里（只量，不动滚动位置） */
    const measureTabs = () => {
      const el = tabbarEl.value;
      if (!el) {
        hiddenIds.value = [];
        return;
      }
      const box = el.getBoundingClientRect();
      hiddenIds.value = props.items
        .filter((t) => {
          const node = tabEls[t.id];
          if (!node) return false;
          const rect = node.getBoundingClientRect();
          // 露出一丝就算看得见
          return !(rect.right > box.left + 1 && rect.left < box.right - 1);
        })
        .map((t) => t.id);
    };

    /** DOM 换完再量 —— 标签页刚增删的那一瞬，元素和状态还对不上号 */
    const measureSoon = async () => {
      await nextTick();
      measureTabs();
    };

    /** 新开的标签页在最右，跟着滚过去把它露出来 */
    const scrollTabsToEnd = async () => {
      await nextTick();
      const el = tabbarEl.value;
      if (!el) return;
      el.scrollLeft = el.scrollWidth;
      measureTabs();
    };

    /**
     * 把某个标签页滚进可视区（点左栏、从菜单里跳、关掉当前页后接位都走这里）。
     *
     * 只动标签条自己的 scrollLeft，而且只滚到「看得见」为止：
     * scrollIntoView 会连带滚祖先容器，居中还会把右端的 ＋ 顶出去。
     */
    const revealTab = async (tabId) => {
      await nextTick();
      const el = tabbarEl.value;
      const node = tabEls[tabId];
      if (!el || !node) {
        measureTabs();
        return;
      }
      const box = el.getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      if (rect.left < box.left) el.scrollLeft += rect.left - box.left;
      else if (rect.right > box.right) el.scrollLeft += rect.right - box.right;
      measureTabs();
    };

    // 开新标签页 → 滚到最右；切标签页 → 让它自己露出来。
    // 以前两种都滚到最右，于是从菜单里跳到老标签页＝切过去了但看不见
    watch(() => props.items.length, (now, before) => {
      if (now > before) scrollTabsToEnd();
      else measureSoon();
    });
    watch(() => props.activeId, () => revealTab(props.activeId));
    // 标签条是按条件挂载的（切页面就卸了）：回来时 scrollLeft 归零，得重新对一次位置
    onMounted(() => revealTab(props.activeId));

    // 容器变宽变窄（拖侧栏、缩放窗口）都会改变「装得下几个」，量一遍。
    // 以前外层监听 sidebarWidth，现在 TabBar 自己看自己的盒子，口径更准。
    let resizeObserver = null;
    onMounted(() => {
      resizeObserver = new ResizeObserver(() => measureTabs());
      if (tabbarEl.value) resizeObserver.observe(tabbarEl.value);
    });
    onUnmounted(() => resizeObserver?.disconnect());

    const hiddenTabs = computed(() =>
      props.items.filter((t) => hiddenIds.value.includes(t.id))
    );

    /** 菜单：基础条目 + 被裁掉的标签页 */
    const menu = computed(() => {
      if (!props.menuItems) return [];
      const items = [...props.menuItems];
      if (hiddenTabs.value.length) {
        items.push({ id: '__sep', label: '', sep: true });
        hiddenTabs.value.forEach((t) =>
          items.push({ id: 'tab:' + t.id, label: t.menuLabel || t.label })
        );
      }
      return items;
    });

    /** 行级键盘操作：Enter / 空格触发 —— 标签页里嵌着关闭按钮，得挡住冒泡 */
    const keyActivate = (event, action) => {
      if (event.target !== event.currentTarget) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      action();
    };

    /** 菜单点「跳到某标签页」时顺手把它滚进视野 —— 已经是当前页也要露一次 */
    const onMenuPick = (id) => {
      if (id.startsWith('tab:')) revealTab(id.slice(4));
      emit('menu', id);
    };

    return {
      tabbarEl, setTabEl, hiddenTabs, menu, keyActivate, onMenuPick,
      beginPanScroll, measureTabs,
    };
  },
  template: `
    <div class="tabbar">
      <div
        class="tabbar-tabs"
        role="tablist"
        :aria-label="ariaLabel"
        ref="tabbarEl"
        @scroll="measureTabs"
        @mousedown="beginPanScroll"
      >
        <div
          v-for="t in items"
          :key="t.id"
          :ref="(el) => setTabEl(el, t.id)"
          class="tab"
          :class="{ active: t.id === activeId }"
          :title="t.title || ''"
          tabindex="0"
          role="tab"
          :aria-selected="t.id === activeId ? 'true' : 'false'"
          @click="$emit('activate', t.id)"
          @keydown="keyActivate($event, () => $emit('activate', t.id))"
        >
          <span v-if="t.method" class="tab-method" :class="t.method">{{ t.method }}</span>
          <span v-if="t.capture" class="tab-cap" title="来自抓包，尚未保存为接口">抓包</span>
          <span class="tab-name">{{ t.label }}</span>
          <span v-if="t.dirty" class="tab-dot" title="有未保存的改动"></span>
          <button class="tab-close" title="关闭这个标签页" @click.stop="$emit('close', t.id)">
            ✕
          </button>
        </div>
      </div>

      <!-- 钉在行末，不跟着滚：它得一直在，才能随时跳回被裁掉的那些 -->
      <RowMenu
        v-if="menuItems"
        :items="menu"
        :width="200"
        title="标签页操作"
        label="＋"
        @pick="onMenuPick"
      />
    </div>
  `,
});
