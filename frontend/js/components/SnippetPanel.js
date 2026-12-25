import { computed, defineComponent, nextTick, reactive, ref, watch } from 'vue';
import { createPublicScript, publicScripts, removePublicScript, savePublicScriptEdit } from '../store.js';

/**
 * 脚本片段面板：脚本编辑框右边那一栏。
 *
 * 这里存的是「一段能直接插进脚本框的代码」，不是引用 —— 插进去就是接口自己的代码，
 * 改它删它都随接口，和库里那份再没关系。所以这个面板只做三件事：
 *   1. 列出来（名字 + 第一行代码，扫一眼就知道是哪一段）
 *   2. 点一下插到光标处（这是主操作，整行都能点）
 *   3. 新建 / 改 / 删（原地展开，不弹窗）
 *
 * 为什么不放在弹窗里：弹窗一开，正在写的脚本就看不见了；插完还得关窗，
 * 而插进来的东西恰恰要在编辑框里看。放在右边，选和看是同一眼。
 *
 * 为什么不做「适用范围（前置 / 后置）」：插入是复制文本，插到哪一页都只是文本，
 * 这个字段只对「引用式」有意义 —— 那套已经删了。
 */
export default defineComponent({
  name: 'SnippetPanel',
  props: {
    /** 切接口 / 切前置后置时用它清掉草稿，别把上一处的编辑状态带过来 */
    resetKey: { type: String, default: '' },
    /** 当前脚本框里的内容：「存为片段」用它，空的时候那个入口置灰 */
    currentScript: { type: String, default: '' },
    /** 库是空的时候给一段能直接跑的示例（前后置不同，由外面给） */
    sample: { type: String, default: '' },
    /** 沙箱常用写法 + 这一页的说明，折在面板最底下 */
    hints: { type: Array, default: () => [] },
    note: { type: String, default: '' },
  },
  emits: ['insert'],
  setup(props, { emit }) {
    const editingId = ref('');
    /*
     * 编辑框里的名字输入框。
     *
     * 不用模板 ref="nameEl"：那个编辑框是写在 v-for 里的，Vue 会把同名 ref
     * 收成数组，`nameEl.value.focus()` 当场就抛。这里用一个函数 ref 直接拿到元素。
     */
    const nameEl = ref(null);
    const setNameEl = (el) => {
      if (el) nameEl.value = el;
    };
    const draft = reactive({ name: '', code: '' });

    /** 名字 + 第一行代码。内容不摊开：一屏全是代码就没法挑了 */
    const list = computed(() =>
      (publicScripts.value || []).map((item) => ({
        id: item.id,
        name: item.name || '未命名片段',
        preview: firstLine(item.script),
        code: item.script || '',
      }))
    );

    const hasScript = computed(() => String(props.currentScript || '').trim().length > 0);

    /**
     * 预览用哪一行：**第一行真正的代码**。
     *
     * 片段常以一行注释开头（「// 签名：HMAC-SHA256」），而那行说的正是名字 ——
     * 摆出来等于把名字抄一遍。跳过注释行，看到的就是「这一段在算什么」。
     * 整段只有注释（或干脆是空的）时才退回第一行 / 一句实话。
     */
    function firstLine(code) {
      const lines = String(code || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const codeLine = lines.find(
        (l) => !l.startsWith('//') && !l.startsWith('/*') && !l.startsWith('*')
      );
      return codeLine || lines[0] || '（空）';
    }

    function focusName() {
      nextTick(() => {
        const el = nameEl.value;
        if (!el) return;
        el.focus();
        el.select();
        if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
      });
    }

    function beginEdit(item) {
      if (editingId.value === item.id) return;
      draft.name = item.name;
      draft.code = item.code;
      editingId.value = item.id;
      focusName();
    }

    function beginNew(code = '') {
      draft.name = '';
      draft.code = code;
      editingId.value = '__new__';
      focusName();
    }

    function cancel() {
      editingId.value = '';
    }

    function save() {
      const patch = {
        name: (draft.name || '').trim() || '未命名片段',
        code: draft.code || '',
      };
      if (editingId.value === '__new__') {
        // scope 是插入式之前留下的字段：这里统一存「通用」，老数据照样读得出来
        if (!createPublicScript({ name: patch.name, scope: 'both', script: patch.code })) return;
      } else if (editingId.value) {
        if (!savePublicScriptEdit(editingId.value, { name: patch.name, script: patch.code })) return;
      }
      editingId.value = '';
    }

    function remove(id) {
      editingId.value = '';
      removePublicScript(id);
    }

    function insert(code) {
      if (!String(code || '').trim()) return;
      emit('insert', code);
    }

    function onRowKey(event, code) {
      // 焦点在行里那颗「编辑」上时，Enter 归那颗按钮，不要再顺带插入一次
      if (event.target !== event.currentTarget) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      insert(code);
    }

    // 切接口 / 切前置后置：正在写的草稿跟着清掉
    watch(
      () => props.resetKey,
      () => {
        editingId.value = '';
      }
    );

    // 编辑中的那一条被删掉（或换了项目）时，别留一个没有归属的编辑框
    watch(list, (rows) => {
      if (!editingId.value || editingId.value === '__new__') return;
      if (!rows.some((r) => r.id === editingId.value)) editingId.value = '';
    });

    return {
      editingId, setNameEl, draft, list, hasScript,
      beginEdit, beginNew, cancel, save, remove, insert, onRowKey,
    };
  },
  template: `
    <aside class="snip-panel" :class="{ editing: !!editingId }" aria-label="脚本片段">
      <div class="snip-head">
        <span class="snip-title">脚本片段</span>
        <button
          class="icon-btn snip-add"
          title="新建片段"
          @click="beginNew('')"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
        </button>
      </div>
      <div class="snip-hint" v-if="list.length || editingId">点一下插到光标处</div>

      <div class="snip-list">
        <div class="snip-empty" v-if="!list.length && !editingId">
          <p class="snip-empty-title">还没有片段</p>
          <p>常用的存下来，点一下插进来</p>
          <div class="snip-empty-actions">
            <button class="btn btn-sm" @click="beginNew('')">新建片段</button>
            <button
              class="btn btn-sm btn-quiet"
              v-if="sample && !hasScript"
              @click="insert(sample)"
            >插入一段示例</button>
          </div>
        </div>

        <template v-for="item in list" :key="item.id">
          <!-- 正在改这一条：原地展开，面板同时变宽，代码才写得开 -->
          <div class="snip-form" v-if="editingId === item.id">
            <input
              :ref="setNameEl"
              class="snip-name-input"
              v-model="draft.name"
              placeholder="片段名称"
              @keydown.enter.prevent="save"
              @keydown.esc.stop="cancel"
            />
            <textarea
              class="snip-code-input"
              v-model="draft.code"
              spellcheck="false"
              placeholder="脚本内容，插进编辑框时原样带过去"
              @keydown.esc.stop="cancel"
            ></textarea>
            <div class="snip-form-actions">
              <button class="btn btn-sm btn-primary" @click="save">保存</button>
              <button class="btn btn-sm" @click="cancel">取消</button>
              <button class="snip-del" @click="remove(item.id)">删除</button>
            </div>
          </div>

          <div
            v-else
            class="snip-row"
            role="button"
            tabindex="0"
            :title="'插入「' + item.name + '」'"
            @click="insert(item.code)"
            @keydown="onRowKey($event, item.code)"
          >
            <div class="snip-name">{{ item.name }}</div>
            <div class="snip-code">{{ item.preview }}</div>
            <button class="snip-edit" title="改名 / 改内容" @click.stop="beginEdit(item)">编辑</button>
          </div>
        </template>

        <!-- 新建：和「改某一条」同一套表单，只是不在列表里占位 -->
        <div class="snip-form" v-if="editingId === '__new__'">
          <input
            :ref="setNameEl"
            class="snip-name-input"
            v-model="draft.name"
            placeholder="片段名称"
            @keydown.enter.prevent="save"
            @keydown.esc.stop="cancel"
          />
          <textarea
            class="snip-code-input"
            v-model="draft.code"
            spellcheck="false"
            placeholder="脚本内容，插进编辑框时原样带过去"
            @keydown.esc.stop="cancel"
          ></textarea>
          <div class="snip-form-actions">
            <button class="btn btn-sm btn-primary" @click="save">保存</button>
            <button class="btn btn-sm" @click="cancel">取消</button>
          </div>
        </div>
      </div>

      <!-- 写好的脚本顺手存成片段：不用先复制、再新建、再粘贴 -->
      <div class="snip-foot">
        <button
          class="snip-save-cur"
          :disabled="!hasScript"
          :title="hasScript ? '把编辑框里这一段存成片段，以后复用' : '编辑框里还没有脚本'"
          @click="beginNew(currentScript)"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
            <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
          把当前脚本存为片段
        </button>

        <details class="snip-api" v-if="hints.length">
          <summary>脚本能用的 API</summary>
          <div class="snip-api-body">
            <code v-for="h in hints" :key="h">{{ h }}</code>
            <p class="snip-api-note" v-if="note">{{ note }}</p>
          </div>
        </details>
      </div>
    </aside>
  `,
});
