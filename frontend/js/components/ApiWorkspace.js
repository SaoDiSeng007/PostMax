import { computed, defineComponent } from 'vue';
import {
  activeRequest,
  activeTab,
  activateTab,
  clearConsole,
  closeAllTabs,
  closeTab,
  consoleLog,
  createFirstRequest,
  createRequest,
  envVars,
  interfaceTree,
  moveNodes,
  openEnvPage,
  openRequest,
  removePickedNodes,
  requestCount,
  runActiveScript,
  saveCaptureTab,
  saveTab,
  sendRequest,
  state,
  stopSend,
  tabCanSave,
  tabIsDirty,
  vars,
} from '../store.js';
import { beginResizeResponse, resizeByKey } from '../ui.js';
import { missingReasonText } from '../captureMap.js';
import PickBar from './PickBar.js';
import TabBar from './TabBar.js';
import RequestEditor from './RequestEditor.js';
import ResponsePanel from './ResponsePanel.js';

/**
 * 接口页主区：勾选浮条 + 请求标签条 + 「编辑器 / 响应区」那张卡。
 *
 * 只在这一栏（state.nav === 'api'）渲染 —— 调度在 WorkspaceShell 里，
 * 所以这里不再自报家门地判断一次 nav。
 */
export default defineComponent({
  name: 'ApiWorkspace',
  components: { PickBar, TabBar, RequestEditor, ResponsePanel },
  setup() {
    // 接口页标签的菜单基础条目。被裁掉的标签页由 TabBar 自己追加在后面。
    const requestTabMenuBase = [
      { id: 'new', label: '＋ 新建请求' },
      { id: 'close-all', label: '关闭所有' },
      { id: 'close-others', label: '关闭其他' },
    ];

    /** TabBar 要的形状：标签上名字 / 悬停完整地址 / 方法色块 / 未保存圆点 / 抓包标记 */
    const requestTabItems = computed(() =>
      state.tabs.map((tab) => ({
        id: tab.id,
        label: tab.draft.name,
        menuLabel: `${tab.draft.method} ${tab.draft.name}`,
        title: tab.draft.url,
        method: tab.draft.method,
        dirty: tabIsDirty(tab),
        capture: !!tab.fromCapture,
      }))
    );

    /*
     * 抓包载入的临时标签页：响应区可以在「抓包原始响应」与「重发结果」两档之间切。
     * 原始响应摆在 tab.capture.captured 上（载入时就带过来）；发送后的结果走
     * state.response（和普通请求同一条链路）。发送时 store 会把 source 切到 'sent'。
     */
    const captureInfo = computed(() =>
      activeTab.value && activeTab.value.capture ? activeTab.value.capture : null
    );
    const capSource = computed(() => {
      const info = captureInfo.value;
      if (!info) return 'sent';
      return info.captured && info.source === 'captured' ? 'captured' : 'sent';
    });
    const capViewing = computed(() => capSource.value === 'captured');
    const showCapSeg = computed(() => {
      const info = captureInfo.value;
      return !!info && !!info.captured;
    });
    const capNote = computed(() => {
      const info = captureInfo.value;
      const resp = info && info.captured;
      return resp && resp.bodyMissing ? missingReasonText(resp.bodyMissingReason) : '';
    });
    const setRespSource = (source) => {
      const info = captureInfo.value;
      if (!info) return;
      if (source !== 'captured' && source !== 'sent') return;
      if (source === 'captured' && !info.captured) return;
      info.source = source;
    };

    const onTabMenu = (id) => {
      // 凭空新建：保存时会先问「存到哪个目录」
      if (id === 'new') return createRequest('', true);
      if (id === 'close-all') return closeAllTabs();
      if (id === 'close-others') return closeAllTabs(state.activeTabId);
      if (id.startsWith('tab:')) activateTab(id.slice(4));
    };

    return {
      state,
      activeRequest,
      activeTab,
      vars,
      envVars,
      requestCount,
      consoleLog,
      requestTabItems,
      requestTabMenuBase,
      captureInfo,
      capSource,
      capViewing,
      showCapSeg,
      capNote,
      setRespSource,
      onTabMenu,
      activateTab,
      closeTab,
      tabCanSave,
      sendRequest,
      stopSend,
      saveCaptureTab,
      saveTab,
      runActiveScript,
      openEnvPage,
      openRequest,
      createFirstRequest,
      beginResizeResponse,
      resizeByKey,
      interfaceTree,
      moveNodes,
      removePickedNodes,
      clearConsole,
    };
  },
  template: `
    <!--
      勾选了接口之后的操作条：浮在这一栏的顶上（.pick-float 是 absolute，
      定位参照就是 .main），只在这一栏是接口树时出现。
    -->
    <PickBar
      :tree="interfaceTree"
      @move-nodes="moveNodes"
      @remove-picked="removePickedNodes"
    />

    <!--
      右侧内容跟着左侧那一列走。切走时标签页**不清** —— 它们存在 store 的
      state.tabs 里，草稿也在那儿，切回接口直接就在，未保存的编辑一起带回来。
    -->
    <TabBar
      v-if="state.tabs.length"
      :items="requestTabItems"
      :active-id="state.activeTabId"
      :menu-items="requestTabMenuBase"
      aria-label="打开的请求"
      @activate="activateTab"
      @close="closeTab"
      @menu="onTabMenu"
    />

    <template v-if="activeRequest">
      <!--
        编辑器和响应区包在**同一张卡**里（.workspace）：
        它们讲的是同一次请求的前后两半，以前是两张各自带边框、各自带圆角的白卡，
        中间空 10px —— 看着像两张不相关的纸，拖拽条还悬在那道缝里。
        现在是一整块工作区，中间只剩一条可拖的分隔带。
      -->
      <div class="workspace">
        <!--
          抓包载入的临时标签页：顶上一条说明 + 保存到接口目录 + 响应来源切换
          （抓包原始响应 / 重发结果）。还没进接口目录，关掉标签页就丢弃；
          改完参数直接点「发送」就能重发，点「保存到接口目录」则转成普通请求。
        -->
        <div class="cg-dbg-banner" v-if="activeTab && activeTab.fromCapture">
          <svg class="cg-dbg-banner-ico" width="14" height="14" viewBox="0 0 24 24" fill="none"
               stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="2" />
            <path d="M16.24 7.76a6 6 0 0 1 0 8.49" /><path d="M7.76 16.24a6 6 0 0 1 0-8.49" />
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14" /><path d="M4.93 19.07a10 10 0 0 1 0-14.14" />
          </svg>
          <span class="cg-dbg-banner-text">
            来自抓包的临时请求 · 尚未保存到接口目录，改完参数直接点「发送」
          </span>
          <button
            type="button"
            class="cg-dbg-save"
            title="把这个请求保存到接口目录（Ctrl+S），之后像普通请求一样管理"
            @click="saveCaptureTab(activeTab.id)"
          >保存到接口目录</button>
          <div class="cg-src-seg" role="tablist" aria-label="响应来源" v-if="showCapSeg">
            <button
              type="button"
              role="tab"
              data-src="captured"
              :class="{ on: capSource === 'captured' }"
              :aria-selected="capSource === 'captured' ? 'true' : 'false'"
              title="浏览器实际抓到的那一次响应"
              @click="setRespSource('captured')"
            >抓包原始响应</button>
            <button
              type="button"
              role="tab"
              data-src="sent"
              :class="{ on: capSource === 'sent' }"
              :aria-selected="capSource === 'sent' ? 'true' : 'false'"
              title="按当前编辑内容重新发送后拿到的响应"
              @click="setRespSource('sent')"
            >重发结果</button>
          </div>
        </div>

        <RequestEditor
          :request="activeRequest"
          :vars="vars"
          :url-vars="envVars"
          :sending="state.sending"
          :script-running="state.scriptRunning"
          :script-run="state.scriptRun"
          :can-save="tabCanSave(activeTab)"
          :hide-save="!!activeTab && !!activeTab.fromCapture"
          :style="{ height: state.editorHeight + 'px' }"
          @send="sendRequest"
          @stop="stopSend"
          @save="saveTab()"
          @run-script="runActiveScript"
          @open-env="openEnvPage"
          @open-request="openRequest"
        />
        <div
          class="splitter-h"
          title="拖拽调整响应区高度（键盘：↑ / ↓）"
          role="separator"
          aria-orientation="horizontal"
          aria-label="调整响应区高度"
          :aria-valuenow="state.editorHeight"
          tabindex="0"
          @mousedown="beginResizeResponse"
          @keydown="resizeByKey('response', $event)"
        ></div>
        <!-- 抓包原始响应：只读展示抓到时的那一次结果，不跟发送状态走 -->
        <ResponsePanel
          v-if="capViewing"
          :key="'cap-resp-' + activeTab.id"
          simple
          :response="captureInfo.captured"
          :sending="false"
          :body-note="capNote"
        />
        <!-- 重发结果：和普通请求同一套响应区（包含脚本 / 断言 / 提取 / 控制台） -->
        <ResponsePanel
          v-else
          :response="state.response"
          :sending="state.sending"
          :error="state.error"
          :cancelled="state.cancelled"
          :assertions="state.assertionResults"
          :extracts="state.extractResults"
          :writes="state.scriptWrites"
          :write-status="state.scriptWriteStatus"
          :unresolved="state.unresolvedAtSend"
          :script-ran="!!(state.scriptRun && (state.scriptRun.pre || state.scriptRun.post))"
          :console-entries="consoleLog.entries"
          :console-dropped="consoleLog.dropped"
          :console-reveal="consoleLog.reveal"
          @clear-console="clearConsole"
        />
      </div>
    </template>

    <div v-else class="card" style="flex: 1">
      <div class="empty">
        <span class="empty-title">
          {{ requestCount ? '没有打开任何请求' : '这个项目还没有请求' }}
        </span>
        <span class="empty-hint">
          {{ requestCount
            ? '在左边点一个请求，它会在上方开一个标签页'
            : '新建一个请求，或者从 OpenAPI 文档导入一整个目录树' }}
        </span>
        <button
          v-if="!requestCount"
          class="btn btn-primary btn-sm"
          @click="createFirstRequest"
        >＋ 添加 request</button>
      </div>
    </div>
  `,
});
