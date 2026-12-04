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
  saveTab,
  sendRequest,
  state,
  stopSend,
  tabCanSave,
  tabIsDirty,
  vars,
} from '../store.js';
import { beginResizeResponse, resizeByKey } from '../ui.js';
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

    /** TabBar 要的形状：标签上名字 / 悬停完整地址 / 方法色块 / 未保存圆点 */
    const requestTabItems = computed(() =>
      state.tabs.map((tab) => ({
        id: tab.id,
        label: tab.draft.name,
        menuLabel: `${tab.draft.method} ${tab.draft.name}`,
        title: tab.draft.url,
        method: tab.draft.method,
        dirty: tabIsDirty(tab),
      }))
    );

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
      onTabMenu,
      activateTab,
      closeTab,
      tabCanSave,
      sendRequest,
      stopSend,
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
        <RequestEditor
          :request="activeRequest"
          :vars="vars"
          :url-vars="envVars"
          :sending="state.sending"
          :script-running="state.scriptRunning"
          :script-run="state.scriptRun"
          :can-save="tabCanSave(activeTab)"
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
        <ResponsePanel
          :response="state.response"
          :sending="state.sending"
          :error="state.error"
          :cancelled="state.cancelled"
          :assertions="state.assertionResults"
          :extracts="state.extractResults"
          :writes="state.scriptWrites"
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
