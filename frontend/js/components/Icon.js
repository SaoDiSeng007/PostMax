import { defineComponent } from 'vue';

/**
 * 图标注册表。每个名字对应一组 <path>，形状统一按 24×24 网格画、
 * stroke 描边（fill=none）—— 和现在散在各文件里的内联 SVG 一致。
 *
 * 只收「同一形状被复制多份」的图标；只出现一次的形状不必搬进来。
 */
const ICONS = {
  trash:
    '<path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />' +
    '<path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />',
  pencil:
    '<path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />',
  copy:
    '<rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" />',
  download:
    '<path d="M12 3v12" /><path d="M7 11l5 5 5-5" /><path d="M4 21h16" />',
};

/**
 * 行内图标。替代原来复制粘贴的 <svg><path .../></svg> 整块 ——
 * 同一个形状改一次就全项目生效，也免得每个调用点抄 5 行样板。
 *
 * 用法：<Icon name="trash" />（默认 13px，行尾小按钮的尺寸）
 *
 * v-html 的内容是注册表里的静态串，不存在注入面。
 */
export default defineComponent({
  name: 'Icon',
  props: {
    name: { type: String, required: true },
    size: { type: Number, default: 13 },
  },
  computed: {
    paths() {
      const icon = ICONS[this.name];
      if (!icon) throw new Error(`Icon：没有叫「${this.name}」的图标`);
      return icon;
    },
  },
  template: `
    <svg :width="size" :height="size" viewBox="0 0 24 24" fill="none" stroke="currentColor"
         stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
         v-html="paths" aria-hidden="true" />
  `,
});
