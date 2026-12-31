import { computed, defineComponent, onMounted, onUnmounted, watch } from 'vue';
import {
  activeEnv,
  activeHistory,
  activePlanRun,
  activePlanRunning,
  activePlanTab,
  activeProject,
  activeUser,
  allPlanRuns,
  backToProjects,
  clearHistory,
  clearPlanRunHistory,
  closePlanRunPage,
  createDir,
  createPlan,
  createPlanGroup,
  createRequest,
  dirtyRequestIds,
  duplicatePlan,
  duplicateRequest,
  historyRun,
  interfaceTree,
  moveNodes,
  openEnvPage,
  openExport,
  openHistory,
  openHistoryRun,
  importProjectFile,
  openPlanTab,
  openSettings,
  pausePlan,
  pickedRequestIds,
  planDraft,
  planGroupTree,
  projectEnvironments,
  readOpenApiFile,
  removeDir,
  removePickedNodes,
  removePlan,
  removePlanGroup,
  removeRequest,
  renameDir,
  renamePlan,
  renamePlanGroup,
  renameRequest,
  requestCount,
  resumePlan,
  runPlan,
  selectEnv,
  selectRequest,
  selectUser,
  selectWorkbenchTool,
  setHistoryTab,
  setNav,
  setPlanGroup,
  state,
  stopPlan,
  toggleDir,
  toggleNav,
  togglePlanGroup,
  toggleUngrouped,
} from '../store.js';
import { envChoices, userChoices } from '../ctxOptions.js';
import { captureEnter, captureLeave, captureProjectChanged } from '../store/capture.js';
import { beginResizeSidebar, resizeByKey } from '../ui.js';
import ApiWorkspace from './ApiWorkspace.js';
import AutomationPanel from './AutomationPanel.js';
import AutomationWorkspace from './AutomationWorkspace.js';
import CaptureWorkspace from './CaptureWorkspace.js';
import CtxPicker from './CtxPicker.js';
import FeatureRail from './FeatureRail.js';
import HistoryDetail from './HistoryDetail.js';
import HistoryPanel from './HistoryPanel.js';
import PlanRunPage from './PlanRunPage.js';
import PlanRunResult from './PlanRunResult.js';
import Sidebar from './Sidebar.js';
import SyncAlert from './SyncAlert.js';
import SyncBadge from './SyncBadge.js';
import WorkbenchPanel from './WorkbenchPanel.js';
import WorkbenchView from './WorkbenchView.js';

/**
 * 工作区骨架：顶栏（含同步徽标 / 冲突横幅）+ 左栏 + 可拖分隔条 + 主区。
 *
 * 主区里放哪一屏由 state.nav 决定，四栏各自成块（接口见 ApiWorkspace、
 * 自动化见 AutomationWorkspace，历史和历史里的运行报告就地摊开）。
 * 运行页是盖在主区上的浮层，跟着自动化栏走，所以留在这里、排在最后。
 */
export default defineComponent({
  name: 'WorkspaceShell',
  components: {
    FeatureRail,
    Sidebar,
    HistoryPanel,
    WorkbenchPanel,
    AutomationPanel,
    CtxPicker,
    ApiWorkspace,
    AutomationWorkspace,
    CaptureWorkspace,
    PlanRunResult,
    HistoryDetail,
    WorkbenchView,
    PlanRunPage,
    SyncBadge,
    SyncAlert,
  },
  setup() {
    /**
     * 左栏方案行那个 ⋯ 里点了什么。
     *
     * 三个动作都按方案 id 走 —— 点的是哪一行就动哪一行，
     * 跟右侧现在开着哪个方案没关系。
     */
    const onPlanAction = ({ planId, action }) => {
      if (action === 'rename') return renamePlan(planId);
      if (action === 'duplicate') return duplicatePlan(planId);
      if (action === 'remove') return removePlan(planId);
    };

    /** 左栏目录行那个 ⋯ 里点了什么，和方案行一个路数 */
    const onGroupAction = ({ groupId, action }) => {
      if (action === 'rename') return renamePlanGroup(groupId);
      if (action === 'remove') return removePlanGroup(groupId);
    };

    /** 目录行的 ⋯ 里点了什么 */
    const onDirAction = ({ dirId, action }) => {
      if (action === 'rename') return renameDir(dirId);
      if (action === 'remove') return removeDir(dirId);
    };

    /** 侧栏建请求：可能在项目根（未分组），也可能在某个目录下 */
    const onTreeCreateRequest = ({ dirId }) => createRequest(dirId || '');

    /*
     * 顶栏两颗选择器的候选表。
     *
     * 原生下拉只能给一行名字；换成自绘之后就能多带一句 —— 环境告诉你有几个变量、
     * 几个账号，账号告诉你有几条自己的变量。选之前就知道两套差在哪儿，不用先切过去试。
     * 拼法在 ctxOptions.js 里，方案右栏那两颗用同一份，两处不能长得不一样。
     */
    const envOptions = computed(() => envChoices(projectEnvironments.value));
    const userOptions = computed(() => userChoices(activeEnv.value ? activeEnv.value.users : []));

    /*
     * 抓包页的生命周期：
     *   · 进入 / 回到抓包页 → captureEnter（从别的页面回来用已有 seq 增量续上）；
     *   · 切去别的功能页 / 离开工作区（设置、环境、项目列表） → captureLeave 停轮询
     *     （后端继续抓，回来再增量）；
     *   · 工作区内换项目 → 保存列表按新项目重拉。
     */
    onMounted(() => {
      if (state.nav === 'capture') captureEnter({ incremental: true });
    });
    onUnmounted(() => {
      if (state.nav === 'capture') captureLeave();
    });
    watch(
      () => state.nav,
      (nav, prev) => {
        if (nav === 'capture') captureEnter({ incremental: true });
        else if (prev === 'capture') captureLeave();
      }
    );
    watch(
      () => state.activeProjectId,
      () => {
        if (state.nav === 'capture') captureProjectChanged();
      }
    );

    return {
      state,
      activeProject,
      projectEnvironments,
      interfaceTree,
      dirtyRequestIds,
      planGroupTree,
      allPlanRuns,
      historyRun,
      activeHistory,
      planDraft,
      activePlanTab,
      activePlanRun,
      activePlanRunning,
      pickedRequestIds,
      activeEnv,
      activeUser,
      envOptions,
      userOptions,
      requestCount,
      toggleNav,
      backToProjects,
      setNav,
      openEnvPage,
      openSettings,
      selectEnv,
      selectUser,
      selectRequest,
      onTreeCreateRequest,
      renameRequest,
      removeRequest,
      removePickedNodes,
      duplicateRequest,
      readOpenApiFile,
      /**
       * 侧栏「＋ 导入项目包」：明确并进当前项目。
       *
       * 和 readOpenApiFile 里那条嗅探转交走的是同一条路，只是这个入口不用嗅 ——
       * 用户点的是「导入项目包」，意图已经在按钮上写明了。
       */
      importPackage: (file) => importProjectFile(file, { into: 'current' }),
      openExport,
      createDir,
      onDirAction,
      toggleDir,
      toggleUngrouped,
      moveNodes,
      openHistory,
      clearHistory,
      clearPlanRunHistory,
      openHistoryRun,
      setHistoryTab,
      selectWorkbenchTool,
      openPlanTab,
      createPlan,
      createPlanGroup,
      onPlanAction,
      onGroupAction,
      togglePlanGroup,
      setPlanGroup,
      beginResizeSidebar,
      resizeByKey,
      pausePlan,
      resumePlan,
      stopPlan,
      runPlan,
      closePlanRunPage,
    };
  },
  template: `
    <header class="topbar">
      <button
        class="btn-square"
        :class="{ on: state.showNav }"
        :title="state.showNav ? '隐藏侧栏' : '显示侧栏'"
        @click="toggleNav"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M9 4v16" />
        </svg>
      </button>
      <button class="btn-square" title="返回项目列表" @click="backToProjects">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 12H5" /><path d="m12 19-7-7 7-7" />
        </svg>
      </button>
      <div class="brand"><img class="brand-mark" src="./favicon.svg" alt="" /><span>{{ activeProject.name }}</span></div>
      <!--
        全局环境 / 账号只在接口页出现。
        方案自带环境和账号（一个方案可能只在预发跑），自动化页由方案工具条承担；
        同屏两个「环境」下拉，改错哪个都不知道。历史是只读记录，更不需要。

        这里不用 <select>：它展开的那一层是浏览器画的，CSS 碰不到，
        点开就是一张系统菜单，和界面其余部分完全不是一套东西。
        自绘的 CtxPicker 才有机会把"当前选中哪一项"和"这一套里有多少东西"讲清楚。
      -->
      <template v-if="state.nav === 'api'">
        <CtxPicker
          :value="state.activeEnvId"
          :options="envOptions"
          label="切换环境"
          empty-text="还没有环境"
          title="当前生效的环境（里面的变量供双花括号引用）"
          @pick="selectEnv"
        />
        <CtxPicker
          :value="activeUser ? activeUser.id : ''"
          :options="userOptions"
          tone="user"
          label="切换账号"
          empty-text="没有账号"
          title="当前生效的账号（同名的用户级变量会覆盖环境级）"
          @pick="selectUser"
        />
      </template>
      <!--
        管理环境变量。自动化页不在这儿放 —— 那边右栏已经有一颗了
        （方案自带环境，和接口页的全局环境是两件事）；
        工作台也不放：它整页都是本地小工具，和环境变量没关系。
      -->
      <button
        v-if="state.nav !== 'automation' && state.nav !== 'workbench' && state.nav !== 'capture'"
        class="btn-square"
        title="管理环境变量"
        @click="openEnvPage"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 7h9" /><path d="M17 7h3" /><circle cx="15" cy="7" r="2" />
          <path d="M4 17h3" /><path d="M11 17h9" /><circle cx="9" cy="17" r="2" />
        </svg>
      </button>
      <div class="topbar-spacer"></div>
      <span class="topbar-label">
        {{ requestCount }} 个请求
      </span>
      <!--
        同步状态：平时一句「已保存」，有改动就说「保存中…」并可点（立刻写）。
        冲突的出路只有下面那条横幅（含「载入磁盘 / 用我的覆盖」两个按钮）——
        顶栏不再重复摆这两个动作，徽标点一下把人送过去就够了。
      -->
      <SyncBadge />
    </header>

    <!--
      冲突不是「一个提示」，是「你的改动存不进去」。顶栏那颗小胶囊说不清这件事，
      所以在这儿横一条：不说清楚的话，用户会一直以为功能坏了 —— 变量明明写进去了，
      刷新就没了（因为那次保存被丢掉了）。
    -->
    <SyncAlert />

    <div class="layout">
      <FeatureRail
        v-if="state.showNav"
        :nav="state.nav"
        @change="setNav"
        @settings="openSettings"
      />

      <!--
        抓包页只保留功能列 + 主区（一张列表占满）：它的左栏没有导航作用，
        少一列挤出来的宽度正好留给列表的 8 列表格。
      -->
      <template v-if="state.showNav && state.nav !== 'capture'">
        <aside class="sidebar" :style="{ width: state.sidebarWidth + 'px' }">
          <Sidebar
            v-if="state.nav === 'api'"
            :tree="interfaceTree"
            :active-id="state.activeRequestId"
            :dirty-ids="dirtyRequestIds"
            @select="selectRequest"
            @create-request="onTreeCreateRequest"
            @rename-request="renameRequest"
            @remove-request="removeRequest"
            @remove-picked="removePickedNodes"
            @duplicate-request="duplicateRequest"
            @import-openapi="readOpenApiFile"
            @import-package="importPackage"
            @export="openExport"
            @create-dir="createDir($event.parentId)"
            @dir-action="onDirAction"
            @toggle-dir="toggleDir"
            @toggle-ungrouped="toggleUngrouped"
            @move-nodes="moveNodes"
          />
          <HistoryPanel
            v-else-if="state.nav === 'history'"
            :history="state.history"
            :runs="allPlanRuns"
            :tab="state.historyTab"
            :active-id="state.activeHistoryId"
            :active-run-at="state.activeHistoryRunAt"
            @open="openHistory"
            @clear="clearHistory"
            @clear-runs="clearPlanRunHistory"
            @open-run="openHistoryRun($event.planId, $event.at)"
            @set-tab="setHistoryTab"
          />
          <!--
            工作台：左栏是工具清单，主区是当前那个工具（见 WorkbenchPanel / WorkbenchView）。
            它和项目本身无关，但入口跟工作区走 —— 和设置页一个处理。
          -->
          <WorkbenchPanel
            v-else-if="state.nav === 'workbench'"
            :active="state.workbenchTool"
            @pick="selectWorkbenchTool"
          />
          <!--
            左栏是「目录 → 方案」两级，是导航。步骤回到右侧主区（见 PlanView）——
            262px 一列塞不下一条流程，只留名字反而要靠展开收起去找。
          -->
          <AutomationPanel
            v-else-if="state.nav === 'automation'"
            :tree="planGroupTree"
            :active-plan-id="activePlanTab ? activePlanTab.planId : ''"
            @open-plan="openPlanTab"
            @create-plan="createPlan"
            @create-group="createPlanGroup"
            @plan-action="onPlanAction"
            @group-action="onGroupAction"
            @toggle-group="togglePlanGroup"
            @move-plan="setPlanGroup($event.planId, $event.groupId)"
          />
          <!-- 抓包页：左栏收起，列表在主区（见 CaptureWorkspace） -->
        </aside>
        <div
          class="splitter-v"
          title="拖拽调整宽度（键盘：← / →）"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整侧栏宽度"
          :aria-valuenow="state.sidebarWidth"
          tabindex="0"
          @mousedown="beginResizeSidebar"
          @keydown="resizeByKey('sidebar', $event)"
        ></div>
      </template>

      <!--
        勾选接口之后（.picking）：这一栏虚化退后 —— 只盖这一栏，别处不动
        （见 .main.picking）。而这一栏是复杂的编辑器界面，这会儿用不上。

        条件里带着 nav === 'api'，和接口页那条浮条**一字不差**：这两件事是一回事
        （虚化是为了让浮条浮上来），判定必须同生同灭。少了这一半的话 —— 勾着几条
        切到自动化 / 历史 / 工作台，浮条不渲染，主区却还糊着一层，人只会以为自己
        的界面坏了，而且没有任何出路（只能切回接口页）。勾选本身照旧留着。
      -->
      <main class="main" :class="{ picking: state.nav === 'api' && pickedRequestIds.length }">
        <ApiWorkspace v-if="state.nav === 'api'" />

        <!--
          历史页选了「自动化运行」里的一条：右侧就地摊开那次报告。
          和接口历史一样是「左列表 + 右侧看内容」，不切页面 —— 看一条记录
          不该把人从当前上下文里搬走。

          两个条件都要：**在哪一栏**（historyTab）和**选了哪条**（historyRun）。
          只看选没选的话，切回「接口请求」栏时右边还挂着上一栏那份报告。
        -->
        <template v-else-if="state.nav === 'history'">
          <PlanRunResult
            v-if="state.historyTab === 'run' && historyRun"
            :run="historyRun.run"
            :plan-name="historyRun.planName"
            readonly
          />

          <!-- 在这一栏但还没点：给句话，别把接口历史那条详情顶上来 -->
          <div v-else-if="state.historyTab === 'run'" class="empty">
            <span class="empty-title">在这里看运行报告</span>
            <span class="empty-hint">在左边点一条运行记录，报告就在这儿摊开</span>
          </div>

          <HistoryDetail v-else :entry="activeHistory" />
        </template>

        <WorkbenchView v-else-if="state.nav === 'workbench'" :tool="state.workbenchTool" />

        <CaptureWorkspace v-else-if="state.nav === 'capture'" />

        <AutomationWorkspace v-else />

        <!--
          运行页：跑起来自动翻开的那一屏（进度环 / 逐条明细 / 暂停 / 终止）。
          **只铺第三栏**：左边两栏是导航 —— 左栏的方案列表还等着被点开看别的
          方案，糊住它们等于把人的回头路挡上；而这一屏从头到尾讲的都是「主区里
          这件事」。它跟着自动化栏走：切到接口 / 历史，主区照常显示那些内容，
          切回来它还在（运行不受影响）。
        -->
        <PlanRunPage
          v-if="state.planRunPage && activePlanTab && state.nav === 'automation'"
          :plan-name="planDraft ? planDraft.name : ''"
          :plan="planDraft"
          :run="activePlanRun"
          :running="activePlanRunning"
          :paused="state.planPaused"
          @pause="pausePlan"
          @resume="resumePlan"
          @stop="stopPlan"
          @rerun="runPlan()"
          @close="closePlanRunPage"
        />
      </main>
    </div>
  `,
});
