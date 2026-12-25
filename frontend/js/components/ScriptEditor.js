// ---------------------------------------------------------------------------
// 脚本编辑区（前置 / 后置共用）
//
// 从 RequestEditor.js 拆出来：工具带、脚本框、公共脚本库、单跑结果、新增对话框
// 本来是一整块，留在请求编辑器里把 URL / Params / Body 的代码挤到看不见。
// 只负责「这一段脚本」的编辑与运行；发送、保存仍归父组件。
// ---------------------------------------------------------------------------
import { computed, defineComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import InfoTip from './InfoTip.js';
import ScriptSuggest from './ScriptSuggest.js';
import VarField from './VarField.js';
import { collectVarNames } from '../api.js';
import { scriptEditorSuggest } from '../scriptsuggest.js';
import { SCRIPT_PANEL_SIZE } from '../caret.js';
import {
  hasDynamicScriptWrites,
  varNamesOfScript,
} from '../varCatalog.js';
import { useCopyFlag } from '../useCopy.js';
import { enterDialog, leaveDialog, trapTab } from '../dialogFocus.js';
import {
  publicScripts, publicScriptOf, scriptOf, checkoutPublicScript, commitPublicScript,
  createPublicScript, removePublicScript, renamePublicScript, askConfirm,
} from '../store.js';

export default defineComponent({
  name: 'ScriptEditor',
  components: { InfoTip, ScriptSuggest, VarField },
  props: {
    request: { type: Object, required: true },
    vars: { type: Object, default: () => ({}) },
    /** 变量目录：给补全 / 插入浮层与高亮层用 */
    declared: { type: Array, default: () => [] },
    declaredStatus: { type: Object, default: () => ({}) },
    /** 编辑时取不到值、但不算漏配的变量名（方案里的测试数据列） */
    placeholderVars: { type: Array, default: () => [] },
    /** 'pre' 前置 / 'post' 后置 */
    phase: { type: String, default: 'pre' },
    /** 历史预览：只读，不提供运行 / 保存到公共脚本 */
    preview: { type: Boolean, default: false },
    /** 正在发送请求：这一段脚本运行按钮也要跟着置灰 */
    sending: { type: Boolean, default: false },
    scriptRunning: { type: Boolean, default: false },
    scriptRun: { type: Object, default: null },
    hideScriptRun: { type: Boolean, default: false },
  },
  emits: ['run-script', 'open-env'],
  setup(props, { emit }) {
    /** 当前编辑的是哪一段脚本（前置 / 后置共用同一块编辑区） */
    const isAfterScript = computed(() => props.phase === 'post');

    // 运行按钮那颗「?」：把「跑什么、写到哪、发不发请求」一次说清
    const runTip = computed(() =>
      isAfterScript.value
        ? '不发送请求，用上一次的响应执行这一段的脚本：env.set 写的变量立刻存进当前环境；' +
          '没有响应时按空响应执行。'
        : '不发送请求，执行这一段的脚本：env.set 写的变量立刻存进当前环境。'
    );

    /*
     * 占位符只留一行。
     *
     * 原先这里是一整段能跑通的示例代码 —— 它长得和「已经写好的脚本」一模一样，
     * 于是有人直接点发送，以为脚本在跑，实际 textarea 是空的、一个字都没执行，
     * 变量自然一个也没写进去。示例改成片段栏空态里的一个按钮：
     * 点一下才真的填进去，看不出「有」和「没有」的差别就不该留在占位里。
     */
    const scriptPlaceholder = "// 空的：不写就不执行。例如 env.set('ts', Date.now())";
    const afterScriptPlaceholder =
      "// 空的：不写就不执行。例如 env.set('token', response.json.token)";

    /** 编辑时取不到值、也不算漏配的名字（测试数据列、前面步骤提取的变量） */
    const placeholderNames = computed(() => new Set(props.placeholderVars || []));

    /**
     * 一个变量名算不算「没取到值」。
     *
     * 三条例外：内置变量由前端现算；测试数据列编辑时本来就空；值配了但为空字符串
     * 也算没配 —— 替换上去等于把参数抹了，和没配一样会出错。
     *
     * 只给脚本页用：脚本在沙箱里跑时 pending 也会变成「替换不上」，
     * 所以那里仍按「有没有值」报，不按目录状态放行。
     */
    function isUnresolvedVar(name) {
      if (name.startsWith('$')) return false;
      if (placeholderNames.value.has(name)) return false;
      return !Object.prototype.hasOwnProperty.call(props.vars, name) || props.vars[name] === '';
    }

    /** 当前编辑的是哪一段脚本对应的字段（自定义脚本存这儿） */
    const scriptField = computed(() => (isAfterScript.value ? 'afterScript' : 'script'));
    /** 前置 / 后置：决定公共脚本检出到哪个字段，不再用来过滤候选 */
    const scriptPhase = computed(() => (isAfterScript.value ? 'post' : 'pre'));
    /** 这一段的脚本框是不是空的：框里显示什么就按什么算，和运行走的是同一段 */
    const scriptBody = computed(() => scriptOf(props.request, scriptPhase.value));
    const scriptEmpty = computed(() => !scriptBody.value.trim());

    /*
     * 脚本页只报**这段脚本里**没取到值的变量：URL 里缺 userId 不影响跑脚本，
     * 混在一起说反而把真正的问题淹了。
     */
    const scriptMissingVars = computed(() => {
      const names = collectVarNames(scriptBody.value);
      return names.filter(isUnresolvedVar);
    });
    const scriptMissingTip = computed(
      () =>
        '脚本里引用的这些变量没取到值：' +
        scriptMissingVars.value.join('、') +
        '。运行或发送时替换不上会直接报错，先去环境变量页把它们配上。'
    );

    // ---------------- 公共脚本：一个框、两个来源，右栏决定编辑谁，两边各存各的 --------
    /*
     * 自定义（本接口）→ request.script / request.afterScript
     * 引用的公共脚本   → request.scriptDrafts[id]（检出时从库里复制的一份草稿）
     *
     * 关键是两边**不共用一个字段**：选公共脚本不会写上自定义那段，切回「自定义」
     * 原样还在；公共脚本这边怎么改也只是本请求的草稿，点「保存到公共脚本」才写库。
     */
    /** 前置 / 后置各自的来源字段 */
    const refField = computed(() => (isAfterScript.value ? 'postScriptId' : 'preScriptId'));
    /** 当前检出的公共脚本 id，空串 = 纯自定义（或已取消引用） */
    const selectedRef = computed({
      get: () => props.request[refField.value] || '',
      set: (id) => {
        checkoutPublicScript(props.request, id, scriptPhase.value);
        remeasureScript();
      },
    });
    /** 候选：公共脚本不区分前置 / 后置，全部列出 */
    const refOptions = computed(() => publicScripts.value || []);
    /** 当前检出的来源本体；没检出（或已被删）给 null */
    const activePublic = computed(() => publicScriptOf(props.request, scriptPhase.value));
    /** 某份公共脚本会写哪些变量（列表项 / 引用前的提示） */
    const providesOf = (item) => varNamesOfScript(item?.script || '');
    const providesTitle = (item) => {
      const list = providesOf(item);
      return list.length ? `会写入：${list.join('、')}` : '不会写入变量';
    };
    const pickTitle = (item) =>
      `引用「${item.name}」：${providesTitle(item)}。内容检出到左边脚本框，改动只影响当前请求`;

    /** 这一段会写出哪些变量。插入后立刻能用它们，靠的就是这份静态扫描 */
    const scriptProvides = computed(() => varNamesOfScript(scriptBody.value));
    /** 有动态拼的名字没认出来时，界面补一句，别让人以为列表是完整的 */
    const scriptProvidesDynamic = computed(() => hasDynamicScriptWrites(scriptBody.value));
    /** 本接口自己写的那段：切换提示用（被公共脚本挡着时它还在自己字段里） */
    const ownScriptBody = computed(() => String(props.request[scriptField.value] || ''));
    /** 只有历史预览才只读；选中公共脚本照样能改（改的是草稿） */
    const scriptLocked = computed(() => !!props.preview);
    /** 有检出的来源、且草稿和库里不一致 = 有未提交的改动 */
    const publicDirty = computed(
      () => !!activePublic.value && scriptBody.value !== String(activePublic.value.script || '')
    );

    /**
     * 输入写到哪：有引用写那份草稿，没有写本接口自己的字段。
     * 两处分开存，谁也不覆盖谁。
     */
    function writeScriptBody(text) {
      if (props.preview) return;
      const item = activePublic.value;
      if (item) {
        if (!props.request.scriptDrafts || typeof props.request.scriptDrafts !== 'object') {
          props.request.scriptDrafts = {};
        }
        props.request.scriptDrafts[item.id] = text;
        return;
      }
      props.request[scriptField.value] = text;
    }

    /**
     * 把当前脚本框里的内容写回当前来源（VarField 的浮层插入 / 补全 / 手敲都走它）。
     * 同样只写当前来源，不碰库。
     */
    function commitScriptText(text) {
      writeScriptBody(text);
    }

    /** 一键复制：当前脚本框里显示什么就复制什么，自定义 / 检出都一样 */
    const { copied: scriptCopied, copy: copyScriptText } = useCopyFlag();
    async function copyCurrentScript() {
      if (!scriptBody.value.trim()) return;
      await copyScriptText(scriptBody.value);
    }

    /** 保存：先确认，再把当前脚本框内容写回库里的本体，并同步所有检出它的请求（含方案里的副本） */
    function saveToPublicScript() {
      const item = activePublic.value;
      if (!item || props.preview) return;
      // 锁定点击这一刻的内容：确认弹层开着时框里再变也不影响这次保存
      const text = scriptBody.value;
      askConfirm(
        '保存到公共脚本',
        `确定把当前内容保存到公共脚本「${item.name}」吗？保存后，所有引用这份公共脚本的接口都会使用这份新内容。`,
        () => commitPublicScript(item.id, text),
        '保存到公共脚本'
      );
    }

    /** ---------------- 新增公共脚本：独立弹窗，和当前脚本框互不影响 ---------------- */
    const newPublicOpen = ref(false);
    const newPublicBox = ref(null);
    const newPublicForm = reactive({ name: '', script: '' });

    async function openNewPublic() {
      if (props.preview) return;
      // 每次打开都从空白开始：不预填当前脚本框，创建后也不自动选中，
      // 所以「新增」这件事不会改到用户正在写的任何内容。
      newPublicForm.name = '';
      newPublicForm.script = '';
      newPublicOpen.value = true;
      await enterDialog(() => newPublicBox.value, '.public-name-input');
    }

    async function closeNewPublic() {
      if (!newPublicOpen.value) return;
      newPublicOpen.value = false;
      await leaveDialog();
    }

    function createFromDialog() {
      const name = (newPublicForm.name || '').trim() || '新建公共脚本';
      createPublicScript({ name, script: newPublicForm.script });
      closeNewPublic();
    }

    function onPublicDialogKeydown(event) {
      trapTab(event, newPublicBox.value);
    }

    onBeforeUnmount(() => {
      if (newPublicOpen.value) leaveDialog();
    });

    /*
     * 「运行」：不发送请求，单独把这段脚本跑一遍。
     *
     * 脚本原先只在发送时执行 —— 于是「写了 env.set、没点发送、环境里没有」看起来
     * 像功能坏了。这个按钮就是让人在没有任何接口可发的情况下，也能确认自己的
     * 脚本写不写得进去，以及写进了哪一节。这一段空着就没什么可跑 —— 按钮置灰，
     * 鼠标指上去用 title 说明原因。
     */
    const canRunScript = computed(
      () => !props.sending && !props.scriptRunning && !scriptEmpty.value
    );
    /*
     * 点完「运行」当场给一句话，就摆在按钮旁边。
     *
     * 详细结果在下面那块 .script-result 里，但编辑器是固定高度的 —— 脚本一长，
     * 结果框就被下面的响应区盖住了。用户点完看不到任何变化，仍然会认为「没写入」。
     * 这一行必须短、必须贴着按钮、必须说清三件事：写了几个、写到哪儿、存没存盘。
     */
    const runFlash = computed(() => {
      const r = currentScriptRun.value;
      if (!r || !r.manual) return null;
      if (r.error) return { ok: false, text: '失败：' + r.error };
      const list = r.writes || [];
      if (!list.length) return { ok: true, text: '执行成功，但没有写入变量' };
      const where =
        list.length === 1
          ? ` → 环境「${list[0].envName}」› ${list[0].groupName}`
          : ` → ${list.length} 处`;
      const saved = r.saving ? ' · 保存中…' : r.saved ? ' · 已存到磁盘' : ' · 没存到磁盘';
      return { ok: true, text: `已写入 ${list.length} 个${where}${saved}` };
    });

    /** 当前这一段的执行结果（前置 / 后置各一份，都在 state.scriptRun 里） */
    const currentScriptRun = computed(() => {
      const run = props.scriptRun;
      if (!run || run.requestId !== props.request.id) return null;
      return isAfterScript.value ? run.post : run.pre;
    });

    /** 脚本：用 js-beautify 重排缩进。前置 / 后置都走这儿，写回当前脚本的来源是公共脚本还是自己 */
    function formatScript() {
      if (scriptLocked.value) return;
      const raw = scriptBody.value;
      if (!raw.trim()) return;
      const beautify = window.js_beautify;
      if (typeof beautify !== 'function') return;
      try {
        commitScriptText(
          beautify(raw, {
            indent_size: 2,
            preserve_newlines: true,
            max_preserve_newlines: 2,
            end_with_newline: false,
          })
        );
        // 重排之后行数会变，滚动位置和文字区宽度都可能跟着变
        remeasureScript();
      } catch (e) {
        // 格式化失败就保持原样
      }
    }

    /*
     * ---------------- 脚本编辑器 ----------------
     *
     * 插入变量和 URL / Body / 键值表格是同一套：光标点进脚本框，右下角浮现钥匙
     * 按钮，点开是那个能搜、能看当前值的浮层。工具带上不再另放一个文字按钮 ——
     * 同一个动作在两处、两种长相，就是之前「两个入口」的来源。
     */
    const scriptFieldEl = ref(null);

    /** 补全策略用函数给：「能不能补 response」要现读（前置脚本执行时它还不存在） */
    const scriptSuggestStrategy = () =>
      scriptEditorSuggest({ afterScript: isAfterScript.value });

    /** 从外部重量一次脚本框的光标（切页签 / 检出 / 格式化之后内容变了） */
    const remeasureScript = () => nextTick(() => scriptFieldEl.value?.measure());

    /*
     * 页签切过来时重量一次（组件是 v-if 挂载的，挂载后也要量）。
     *
     * 量的是「输入框内容区实际多宽」—— 脚本长到冒出竖向滚动条时，文字区会窄掉
     * 一个滚动条的宽度，高亮层得跟着变，否则长行的折行位置会和输入框里不一致。
     * 打开页面后直接切过来（还没点过输入框）时，只有这一步能拿到宽度。
     */
    watch(() => props.phase, remeasureScript);
    onMounted(remeasureScript);

    return {
      runTip, scriptPlaceholder, afterScriptPlaceholder,
      isAfterScript, scriptField, scriptPhase, scriptBody, scriptEmpty,
      scriptMissingVars, scriptMissingTip,
      refField, selectedRef, refOptions, activePublic, ownScriptBody, scriptLocked, publicDirty,
      scriptProvides, scriptProvidesDynamic, providesOf, providesTitle, pickTitle,
      copyCurrentScript, scriptCopied, saveToPublicScript,
      openNewPublic, closeNewPublic, createFromDialog,
      newPublicOpen, newPublicForm, newPublicBox, onPublicDialogKeydown,
      removePublicScript, renamePublicScript,
      canRunScript, runFlash, currentScriptRun, formatScript,
      scriptFieldEl, scriptSuggestStrategy, remeasureScript, commitScriptText,
      ScriptSuggest, SCRIPT_PANEL_SIZE,
      emit,
    };
  },
  template: `
    <div class="script-bar" v-if="!preview">
      <button
        class="btn btn-sm btn-quiet script-copy"
        :class="{ copied: scriptCopied }"
        :disabled="!scriptBody.trim()"
        :title="scriptCopied ? '已复制' : '一键复制脚本框里的内容'"
        @click="copyCurrentScript"
      >{{ scriptCopied ? '已复制 ✓' : '复制脚本' }}</button>
      <button
        class="btn btn-sm btn-quiet"
        :disabled="scriptLocked"
        :title="scriptLocked ? '历史预览不能改脚本' : '重排缩进'"
        @click="formatScript"
      >格式化</button>

      <div class="script-bar-run">
        <InfoTip
          v-if="scriptMissingVars.length"
          tone="danger"
          :label="'缺 ' + scriptMissingVars.length + ' 个变量'"
          :text="scriptMissingTip"
        />
        <span
          v-if="runFlash"
          class="run-flash"
          :class="runFlash.ok ? 'ok' : 'err'"
          :title="runFlash.text"
        >{{ runFlash.text }}</span>
        <button
          class="btn btn-sm btn-primary"
          v-if="!hideScriptRun"
          :disabled="!canRunScript"
          :title="canRunScript ? runTip : '脚本是空的，没有可运行的东西'"
          @click="emit('run-script', isAfterScript ? 'post' : 'pre')"
        >{{ scriptRunning ? '运行中…' : '运行' }}</button>
      </div>
    </div>

    <div class="script-body">
      <div class="script-main">
        <!-- 锚点容器、候选下拉、插入浮层都在 VarField 里；补全走代码词表策略 -->
        <VarField
          ref="scriptFieldEl"
          :model-value="scriptBody"
          anchor-class="script-anchor hl-script"
          multiline
          pin-panel
          input-class="json-editor script-editor hl-input hl-code"
          :placeholder="isAfterScript ? afterScriptPlaceholder : scriptPlaceholder"
          :readonly="preview"
          :vars="vars"
          :declared="declared"
          :declared-status="declaredStatus"
          js
          :get-suggest="scriptSuggestStrategy"
          :suggest-component="ScriptSuggest"
          :panel-size="SCRIPT_PANEL_SIZE"
          :commit="commitScriptText"
        />

        <!--
          这段脚本会写哪些变量：贴在脚本框下方，插入前就说清楚哪个 {{名字}} 能用。
          放在左边而不是右边的公共脚本面板 —— 它说的是「当前这段脚本」，
          自定义脚本也照样有，挂在「公共脚本」标题下面会让人以为是库的说明。
        -->
        <div class="script-provides" v-if="scriptProvides.length">
          <span class="script-provides-label">会写入</span>
          <span class="script-provides-name" v-for="n in scriptProvides" :key="n">{{ n }}</span>
          <span
            class="script-provides-more"
            v-if="scriptProvidesDynamic"
            title="还有动态拼出来的变量名，静态扫描认不出来"
          >+动态</span>
        </div>
      </div>

      <!-- 公共脚本库：引用 / 新增 / 改名 / 删除都收在这一栏，和脚本框并排 -->
      <aside class="script-lib" v-if="!preview">
        <div class="script-lib-head">
          <span class="script-lib-title">公共脚本</span>
          <button
            class="btn btn-sm btn-quiet script-lib-add"
            title="新建一份空白的公共脚本（独立弹窗，不影响当前脚本框）"
            @click="openNewPublic"
          >＋ 新增</button>
        </div>

        <div class="script-lib-list">
          <!--
            自定义：取消引用，只清 id。自定义脚本一直存在自己的字段里，
            被公共脚本「挡着」时点一下就能切回来 —— 右边那个小点就是提醒
            「它还在这儿」，免得以为被公共脚本覆盖了。
          -->
          <button
            class="script-lib-item script-lib-custom"
            :class="{ active: !selectedRef }"
            title="用本接口自己写的脚本"
            @click="selectedRef = ''"
          >
            <span class="sli-name">自定义（本接口）</span>
            <span class="sli-current" v-if="!selectedRef">当前</span>
            <span
              class="sli-own-dot"
              v-else-if="ownScriptBody.trim()"
              title="本接口自己的脚本还在，点这里切回去"
            ></span>
          </button>

          <div
            v-for="s in refOptions"
            :key="s.id"
            class="script-lib-item"
            :class="{ active: selectedRef === s.id, dirty: selectedRef === s.id && publicDirty }"
          >
            <button
              class="sli-pick"
              :title="pickTitle(s)"
              @click="selectedRef = s.id"
            >
              <span class="sli-name">{{ s.name }}</span>
            </button>
            <span class="sli-ops">
              <button class="sli-op" :title="'给「' + s.name + '」改名'" @click="renamePublicScript(s.id)">改名</button>
              <button class="sli-op sli-op-del" :title="'删除「' + s.name + '」'" @click="removePublicScript(s.id)">删除</button>
            </span>
          </div>

          <div class="script-lib-empty" v-if="!refOptions.length">还没有公共脚本，点「＋ 新增」建一份。</div>
        </div>

        <!-- 底部：引用了公共脚本才出现，有未提交改动时「保存」才亮 -->
        <div class="script-lib-foot" v-if="activePublic">
          <div class="sli-foot-tip" :class="{ dirty: publicDirty }">
            {{ publicDirty ? '左边有未保存的改动' : '已引用「' + activePublic.name + '」，可直接改左边' }}
          </div>
          <button
            class="btn btn-sm script-save-public"
            :class="{ dirty: publicDirty }"
            :disabled="!publicDirty"
            :title="publicDirty ? '把当前内容保存回公共脚本「' + activePublic.name + '」，所有检出它的接口一起更新' : '当前内容和公共脚本一致，没有要保存的改动'"
            @click="saveToPublicScript"
          >保存到公共脚本</button>
        </div>
      </aside>
    </div>

    <div class="script-result" v-if="currentScriptRun">
      <div class="script-result-head">
        <span class="badge" :class="currentScriptRun.ok ? 'ok' : 'err'">
          {{ currentScriptRun.ok ? '执行成功' : '执行失败' }}
        </span>
        <span class="metric" v-if="currentScriptRun.manual">单独运行</span>
        <span class="metric">{{ scriptRun.at }}</span>
        <!-- 写没写变量，直接摆在这儿：不然只能去环境页翻，还不一定翻得到 -->
        <span
          class="metric"
          v-if="currentScriptRun.changes && Object.keys(currentScriptRun.changes).length"
        >
          写入 {{ Object.keys(currentScriptRun.changes).join('、') }}
        </span>
        <span class="metric" v-else-if="currentScriptRun.ok">没有写入变量</span>
        <span
          class="metric"
          v-if="currentScriptRun.removals && currentScriptRun.removals.length"
        >
          删除 {{ currentScriptRun.removals.join('、') }}
        </span>
        <span class="metric" v-if="currentScriptRun.logs.length">
          日志 {{ currentScriptRun.logs.length }} 条，{{
            currentScriptRun.manual ? '已自动打开响应区的「控制台」' : '见响应区的「控制台」'
          }}
        </span>
      </div>

      <!--
        单独运行的落点：写到哪个环境、哪一节，以及有没有真的落到磁盘。
        只报「写入 N 个」不够 —— 同名变量可能就地更新在账号或普通分组里，
        去「脚本写入的变量」那一组翻是翻不到的，看着就像没写。
      -->
      <div class="writes-line" v-if="currentScriptRun.writes && currentScriptRun.writes.length">
        <span class="wl-title">写入 {{ currentScriptRun.writes.length }} 个变量</span>
        <span class="wl-item" v-for="w in currentScriptRun.writes" :key="w.key + ':' + w.scope">
          <b>{{ w.key }}</b>
          <span class="wl-where">环境「{{ w.envName }}」› {{ w.groupName }}</span>
        </span>
        <span
          class="wl-save"
          :title="currentScriptRun.writeMessage || ''"
          :class="currentScriptRun.saving ? '' : currentScriptRun.saved ? 'wl-ok' : 'wl-bad'"
        >{{ currentScriptRun.saving ? '保存中…' : currentScriptRun.saved ? '已存到磁盘' : '没存到磁盘' }}</span>
        <button class="btn btn-sm" @click="emit('open-env')">去环境变量页看</button>
      </div>

      <div class="hint" style="padding: 8px 10px" v-if="currentScriptRun.noResponse">
        这次没有真实响应，按空响应执行（response.json 为 null）—— 要验证取响应字段，先发送一次请求。
      </div>
      <pre class="script-logs" v-if="currentScriptRun.error">{{ currentScriptRun.error }}</pre>
      <div class="hint" style="padding: 8px 10px" v-else-if="currentScriptRun.droppedLogs">
        另有 {{ currentScriptRun.droppedLogs }} 条日志因超出上限未保留
      </div>
    </div>

    <!--
      新增公共脚本：独立弹窗，空白起步，创建后不自动选中 —— 当前脚本框一点不动。

      Teleport 不占位置（内容搬到 body），组件多根节点也没关系：父组件不往上
      传 attrs，Vue 不会报 fragment 的透传警告。
    -->
    <Teleport to="body" v-if="newPublicOpen">
      <div class="mask" @click.self="closeNewPublic">
        <div
          ref="newPublicBox"
          class="dialog public-script-dialog"
          role="dialog"
          aria-modal="true"
          aria-label="新增公共脚本"
          @keydown="onPublicDialogKeydown"
        >
          <div class="dialog-title">新增公共脚本</div>
          <label class="public-field">
            <span>名称</span>
            <input
              class="dialog-input public-name-input"
              v-model="newPublicForm.name"
              placeholder="给这份公共脚本起个名字"
            />
          </label>
          <label class="public-field public-script-field">
            <span>脚本内容</span>
            <textarea
              class="json-editor hl-code public-script-input"
              v-model="newPublicForm.script"
              spellcheck="false"
              placeholder="在这里写公共脚本，创建时原样保存"
            ></textarea>
          </label>
          <div class="dialog-actions">
            <button class="btn btn-sm dialog-cancel" @click="closeNewPublic">取消</button>
            <button class="btn btn-sm btn-primary" @click="createFromDialog">创建公共脚本</button>
          </div>
        </div>
      </div>
    </Teleport>
  `,
});
