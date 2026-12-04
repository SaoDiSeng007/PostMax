import { computed, defineComponent } from 'vue';
import VarField from './VarField.js';
import Icon from './Icon.js';

/**
 * 可编辑的键值表格，Headers / Params / 环境变量都会复用它。
 * 行结构：{ enabled, key, value }
 *
 * 传了 vars 才启用 value 列的 `{{` 变量补全。不传就是一张普通表格 ——
 * 「环境变量」页那种正在定义变量的地方，显然不该再弹变量候选。
 *
 * autoAdd：环境变量页专用，末尾常驻一条空行，写入即落行，不留「+ 添加一行」按钮。
 * showCheckbox：环境变量页没有停用语义，首列复选框也不显示。
 */
export default defineComponent({
  name: 'KeyValueTable',
  components: { VarField, Icon },
  props: {
    modelValue: { type: Array, required: true },
    keyPlaceholder: { type: String, default: 'Key' },
    valuePlaceholder: { type: String, default: 'Value' },
    vars: { type: Object, default: null },
    /**
     * 变量目录：`declared` 给补全 / 插入浮层（数组），`declaredStatus` 给高亮层（Map）。
     * 不传就是老行为 —— 环境页这种「正在定义变量」的地方本来就不该带目录。
     */
    declared: { type: Array, default: () => [] },
    declaredStatus: { type: Object, default: null },
    /**
     * 给某些行挂个小角标：`{ 变量名: { label, title } }`。
     *
     * 环境页用来说明「这一行被账号里的同名变量盖住了」—— 覆盖是静默的，
     * 不标出来的话，在环境里改了值却不生效会完全摸不着头脑。
     */
    marks: { type: Object, default: null },
    /**
     * 变量只标位置、不判有没有值 —— 看历史时用。
     * 当时的环境和现在不是同一个，按现在的值染色只会把旧记录画成一片红。
     */
    neutral: { type: Boolean, default: false },
    /**
     * 只读：不给增删。历史里这张表是「当时填的样子」，
     * 留着删除按钮和「＋ 添加一行」，点下去改的是快照而不是请求。
     */
    readonly: { type: Boolean, default: false },
    /**
     * 不要「+ 添加一行」按钮，末尾常驻一条空行；往空行里写内容就自动落一行
     * （落下来的行默认 enabled:true，即自动勾选）。空行本身还没有启用语义，
     * 不画复选框；全空的行不进数据源，计数和保存结果里不会有看不见的空行。
     */
    autoAdd: { type: Boolean, default: false },
    /** 首列复选框：环境变量页没有「停用」这个概念，直接不显示。 */
    showCheckbox: { type: Boolean, default: true },
  },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    const hasContent = (row) =>
      !!(String(row?.key ?? '').trim() || String(row?.value ?? '').trim());

    /** 表格里真正画出来的行；末尾那条空行只存在于视图，不在数据里。 */
    const displayRows = computed(() => {
      const rows = props.modelValue
        .map((row, index) => ({ row, index, blank: false }))
        .filter((entry) => !props.autoAdd || hasContent(entry.row));
      if (props.autoAdd && !props.readonly) {
        rows.push({ row: { enabled: true, key: '', value: '' }, index: -1, blank: true });
      }
      return rows;
    });

    const update = (index, field, value) => {
      const next = props.modelValue.map((row, i) =>
        i === index ? { ...row, [field]: value } : row
      );
      emit('update:modelValue', props.autoAdd ? next.filter(hasContent) : next);
    };

    const add = () =>
      emit('update:modelValue', [
        ...props.modelValue,
        { enabled: true, key: '', value: '' },
      ]);

    /** 在常驻空行里写入第一个字：把它变成真实的一行，同时更新正在编辑的引用。 */
    const writeBlank = (field, value) => {
      const rows = props.autoAdd ? props.modelValue.filter(hasContent) : props.modelValue;
      const row = { enabled: true, key: '', value: '', [field]: value };
      emit('update:modelValue', [...rows, row]);
      activeEntry = { row, index: rows.length, blank: false };
      return row;
    };

    const remove = (index) =>
      emit(
        'update:modelValue',
        props.modelValue.filter((_, i) => i !== index)
      );

    // ---------------- value 列的变量补全 + 「插入数据」浮层 ----------------
    // 浮层三件套（插入按钮 / 候选 / 挑选）都在 VarField 里，每行一只实例；
    // 这里只剩「这一行的值写回哪」—— 闭包把 entry 带上，不再需要行号登记。

    /** 把值写回当前正在编辑的行。空行会先变成真实行，补全浮层才能继续往里写。 */
    function writeValue(entry, text) {
      if (entry.blank) return writeBlank('value', text);
      update(entry.index, 'value', text);
    }

    /** 键名列：空行里一写内容，就先落一行数据。 */
    function onKeyInput(entry, event) {
      if (entry.blank) writeBlank('key', event.target.value);
      else update(entry.index, 'key', event.target.value);
    }

    /** 这一行有没有角标（没有就什么都不渲染） */
    const markOf = (row) => (props.marks && row.key ? props.marks[row.key.trim()] || null : null);

    return {
      update, add, remove, markOf, displayRows, onKeyInput, writeValue,
    };
  },
  template: `
    <div>
      <div
        class="kv-row"
        :class="{ 'kv-nocheck': !showCheckbox }"
        v-for="(entry, i) in displayRows"
        :key="i"
      >
        <input
          v-if="showCheckbox && !entry.blank"
          type="checkbox"
          :checked="entry.row.enabled"
          :disabled="readonly"
          title="勾选才生效"
          @change="update(entry.index, 'enabled', $event.target.checked)"
        />
        <!-- 常驻空行还没成为一行，不给勾选框；占住首列，别把后面几列挤歪 -->
        <span v-else-if="showCheckbox"></span>
        <input
          class="kv-input key"
          :placeholder="keyPlaceholder"
          :value="entry.row.key"
          :readonly="readonly"
          @input="onKeyInput(entry, $event)"
        />
        <!--
          值这一格再套一层：角标要贴着值显示，但 .kv-row 是 4 列网格，
          多插一个兄弟节点会把列数搅乱（Headers / Params 也共用这张表）
        -->
        <div class="kv-value">
          <VarField
            :model-value="entry.row.value"
            anchor-class="hl-kv"
            input-class="kv-input"
            :placeholder="valuePlaceholder"
            :readonly="readonly"
            :vars="vars || {}"
            :declared="declared"
            :declared-status="declaredStatus"
            :neutral="neutral"
            :commit="(text) => writeValue(entry, text)"
            :show-insert-btn="!!vars"
            insert-title="插入数据"
          />
          <span
            v-if="markOf(entry.row)"
            class="kv-mark"
            :title="markOf(entry.row).title"
          >{{ markOf(entry.row).label }}</span>
        </div>
        <button
          class="btn-icon"
          v-if="!readonly && !entry.blank"
          title="删除该行"
          @click="remove(entry.index)"
        >
<Icon name="trash" />
        </button>
        <span v-else-if="!readonly"></span>
      </div>
      <button class="kv-add" v-if="!readonly && !autoAdd" @click="add">+ 添加一行</button>
    </div>
  `,
});
