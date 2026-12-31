import { computed, defineComponent } from 'vue';
import { VAR_TOKEN_G, splitVarRefs, varNameOf } from '../vartoken.js';
import { scanJson } from '../jsonScan.js';
import { canResolveVar } from '../api.js';
import { scanJs } from '../jsscan.js';
import { VAR_STATUS, isPendingStatus } from '../varCatalog.js';

/**
 * 输入框的高亮层：铺在 textarea / input 下面，负责「显示」，输入框本身只管编辑。
 *
 * 为什么要有这一层 —— 输入框（input / textarea）没法给局部文字单独上色，
 * 所以做法是两层叠着放：
 *   · 输入框文字设成透明，只留下光标和选区
 *   · 这一层显示真正看得见的文字，想怎么染色就怎么染色
 *
 * 两层的排版必须完全一致，否则会整体错位。所以排版不是各写一遍，而是由主题类
 * （.hl-url / .hl-kv / .hl-body / .hl-script）给出几个 CSS 变量，两层共用 —— 见 style.css。
 *
 * 三件事都在这层做：
 *   · {{变量}} —— 已赋值的和取不到值的用不同底色
 *   · JSON 语法 —— key / 字符串 / 数字 / 字面量 / 注释各一种颜色（json 为真时）
 *   · JS 语法 —— 关键字 / 字符串 / 注释 / 内建对象 / 正则各一档（js 为真时）
 */
export default defineComponent({
  name: 'VarHighlight',
  props: {
    text: { type: String, default: '' },
    vars: { type: Object, default: () => ({}) },
    /** 按 JSON 语法给 key / value 上不同颜色。非 JSON 内容不要开 */
    json: { type: Boolean, default: false },
    /** 按 JS 语法着色。公共脚本 / 前置 / 后置三处都走这个，{{变量}} 也在这里标色 */
    js: { type: Boolean, default: false },
    /**
     * 只标出 {{变量}} 的位置，不判它「有没有值」。
     *
     * 看历史时当前环境根本不是当时那个环境 —— 用现在的值去判断当时能不能替换，
     * 红一片只是把「环境已经变了」画成了「当时就是错的」。这种地方底色要中性。
     */
    neutral: { type: Boolean, default: false },
    /**
     * 变量目录的 byName（Map）。有它才能把「脚本会写、还没跑」和「真没配」分开：
     * 前者用琥珀色（选它是对的，发送时会有值），后者才是红。不传就退回老行为。
     */
    declared: { type: Object, default: null },
    /** 输入框当前的滚动量。内层整体平移，外层负责裁剪，边界不会露出底色。 */
    scrollTop: { type: Number, default: 0 },
    scrollLeft: { type: Number, default: 0 },
    /**
     * 多行输入框的 clientWidth（传了就会用）。
     *
     * 文字区的宽度必须和 textarea 完全一致：一旦内容超长冒出竖向滚动条，
     * textarea 的内容宽度会缩掉一个滚动条的宽度，而这一层还按容器全宽排版 ——
     * 于是长行比输入框里早折 / 晚折，下面的行整体错位，看着像「显示的字和光标不在同一处」。
     * 单行输入框没有这个问题，不传即可。
     */
    width: { type: Number, default: 0 },
  },
  setup(props) {
    const html = computed(() => {
      const raw = String(props.text || '');
      if (!raw) return '';

      const tokens = props.js ? scanJs(raw) : props.json ? scanJson(raw) : scanVars(raw);
      return tokens.map(renderToken).join('');
    });

    const innerStyle = computed(() => ({
      transform: `translate(${-props.scrollLeft}px, ${-props.scrollTop}px)`,
      // +2 是 textarea 左右各 1px 的边框：clientWidth 不含边框，而这里按 border-box 算
      ...(props.width > 0 ? { width: `${props.width + 2}px` } : {}),
    }));

    /** 先转义再拼标签。顺序反了的话，文本里本来写的 < > 会被当成 HTML */
    function escapeHtml(text) {
      return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }

    function renderToken(token) {
      const safe = escapeHtml(token.text);

      /*
       * 绿 / 红由 canResolveVar 说了算，而它就是替换时用的那一个判据 ——
       * 所以「标绿」和「发送时真能替换掉」永远是同一件事。
       *
       * 里面顺带覆盖了内置变量（{{$timestamp}}）和明文（{{'x'|sha256}}）：
       * 前者不在变量表里、后者压根不是变量，拿 hasOwnProperty 直接判都会误标红。
       */
      if (token.cls === 'var') {
        const vars = props.vars || {};
        // 中性模式：不碰「有没有值」，只留一个框，说明这段是个占位符
        if (props.neutral) {
          return `<mark class="plain">${escapeHtml(token.text)}</mark>`;
        }

        /** 目录里说这个变量是什么状态（没有目录 / 没这个名字就返回 null） */
        const entryOf = (name) => {
          const map = props.declared;
          if (!map || typeof map.get !== 'function' || !name) return null;
          return map.get(name) || null;
        };

        /**
         * 算不出值时该用哪一档颜色。
         *
         * pending（本请求前置 / 外部脚本会写）和 placeholder（测试数据 / 上游步骤）
         * 都是「还没轮到它」，不是配错；too-late 和 missing 才是。
         * 把前两种画成红的，等于告诉用户「你把变量名写错了」，方向完全错。
         */
        const gapClass = (name) => {
          const entry = entryOf(name);
          if (!entry) return 'miss';
          return isPendingStatus(entry.status) || entry.status === VAR_STATUS.PLACEHOLDER
            ? 'pending'
            : 'miss';
        };

        const known = canResolveVar(token.expr, vars);
        const outer = known ? 'ok' : gapClass(varNameOf(token.expr));

        /*
         * {{'{{account}}'|sha('sha256')}} 里，内层那个 {{account}} 才是环境变量。
         * 外层 mark 说「这一整段能不能算出值」，内层再单独圈一道：看一眼就知道
         * 哈希的是变量的值，不是 "{{account}}" 这串字。内层自己按变量有没有配
         * 上色 —— 外层红（比如过滤器写错）不该把「变量明明在」这件事盖掉。
         */
        const inner = splitVarRefs(token.text)
          .map((part) => {
            if (!part.name) return escapeHtml(part.text);
            const ok = canResolveVar(part.name, vars);
            const cls = ok ? 'ref' : `ref ${gapClass(part.name)}`;
            return `<mark class="${cls}">${escapeHtml(part.text)}</mark>`;
          })
          .join('');

        return `<mark class="${outer}">${inner}</mark>`;
      }
      return token.cls ? `<span class="tk-${token.cls}">${safe}</span>` : safe;
    }

    return { html, innerStyle };
  },
  template: `
    <div class="hl-layer" :class="{ 'hl-shown': json || js }" aria-hidden="true">
      <div class="hl-inner" :style="innerStyle" v-html="html"></div>
    </div>
  `,
});

/**
 * 把一段普通文本里的 {{变量}} 拆出来，给非 JSON 输入框（URL / params / headers value）用。
 *
 * 不识别 JSON 语法，只认变量占位符；没匹配到的部分保持原样。
 */
function scanVars(src) {
  const re = new RegExp(VAR_TOKEN_G.source, 'gu');
  const out = [];
  let cursor = 0;
  let m;

  while ((m = re.exec(src)) !== null) {
    if (m.index > cursor) out.push({ text: src.slice(cursor, m.index), cls: '' });
    out.push({ text: m[0], cls: 'var', expr: m[1] });
    cursor = m.index + m[0].length;
  }

  if (cursor < src.length) out.push({ text: src.slice(cursor), cls: '' });
  return out;
}
