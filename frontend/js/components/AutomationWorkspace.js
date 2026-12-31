import { computed, defineComponent } from 'vue';
import {
  activatePlanTab,
  activePlanTab,
  activePlanRunning,
  activeStep,
  clearPlanData,
  closePlanTab,
  createPlan,
  createPlanData,
  envVarsOf,
  importPlanData,
  moveStep,
  openPlanRunPage,
  openStepPicker,
  planDataColumns,
  planDraft,
  planIsDirty,
  planRunHistory,
  planRunIndex,
  planTabIsDirty,
  planVarMap,
  projectEnvironments,
  removeStep,
  removeSteps,
  rerunFailedPlan,
  resolvePlanEnvUser,
  runPlan,
  savePlanTab,
  selectStep,
  sessionPlanRun,
  setPlanDataLimit,
  setPlanEnv,
  setPlanOnError,
  setPlanRunOptions,
  setPlanUser,
  setPlanVars,
  setStepRepeat,
  setStepView,
  showPlanRun,
  state,
  stepChanged,
  stepSourceMissing,
  stopPlan,
  syncAllSteps,
  syncStep,
  toggleStep,
  varsOf,
} from '../store.js';
import TabBar from './TabBar.js';
import PlanView from './PlanView.js';

/**
 * 自动化页主区：方案标签条 + 方案编辑区（步骤流程 / 运行设置 / 结果）。
 *
 * 没有打开方案时是那张「测试方案」空卡。运行页（PlanRunPage）不在这儿 ——
 * 它是盖在整个主区上的浮层，调度在 WorkspaceShell 里。
 */
export default defineComponent({
  name: 'AutomationWorkspace',
  components: { TabBar, PlanView },
  setup() {
    // 方案标签和请求标签同一个组件：以前它是缩水版（不能滚、没有菜单），
    // 方案开多了右边的既看不到也点不着。菜单里「新建方案」够了 —— 方案没有
    // 请求那种批量关闭的确认链，不硬凑。
    const planTabMenuBase = [{ id: 'new', label: '＋ 新建方案' }];

    const planTabItems = computed(() =>
      state.planTabs.map((t) => ({
        id: t.id,
        label: t.draft.name,
        dirty: planTabIsDirty(t),
      }))
    );

    const onPlanTabMenu = (id) => {
      if (id === 'new') return createPlan();
      if (id.startsWith('tab:')) return activatePlanTab(id.slice(4));
    };

    /** 方案选的那个环境下的账号列表 —— 和顶栏那两个下拉是一个道理 */
    const planUsers = computed(() => {
      // 运行设置里临时切的环境优先：账号列表得跟着新环境走，不能还停在方案默认那个
      const envId = state.planEnvOverride || planDraft.value?.envId || '';
      const env = projectEnvironments.value.find((e) => e.id === envId);
      return env?.users || [];
    });

    /**
     * 步骤编辑器里的变量表 = 环境 + 用户 + **方案自己的变量** + 测试数据的列名。
     *
     * 方案变量要放进来：不然在方案里定义了一个变量，步骤里打 `{{` 却看不到它，
     * 会被当成「没配的变量」高亮成红的。
     *
     * 列名的值给空串：它真正的值取决于跑到哪一行，编辑时并不知道。
     * 摆进去是为了让打 `{` 弹出的候选里能看见列名 —— 否则只能靠记。
     */
    /** 方案这次运行实际用的环境 / 账号（覆盖 → 方案默认 → 当前 → 第一个） */
    const planContext = computed(() => resolvePlanEnvUser(planDraft.value));

    const stepVars = computed(() => {
      const out = {
        ...varsOf(planContext.value.env, planContext.value.user?.id || ''),
        ...planVarMap(planDraft.value),
      };
      planDataColumns.value.forEach((col) => {
        if (!(col in out)) out[col] = '';
      });
      return out;
    });

    /**
     * 方案步骤的 URL 栏用哪份变量表。
     *
     * 和 envVars 一样不含账号的认证信息（token 该写进请求头，不该出现在地址里），
     * 但要把方案自己的变量加进去 —— 地址里引用 {{tenant}} 这类是完全正常的；
     * 环境也按方案实际用的那套取，而不是顶栏当前选中的那套。
     */
    const planUrlVars = computed(() => ({
      ...envVarsOf(planContext.value.env),
      ...planVarMap(planDraft.value),
    }));

    return {
      state,
      planDraft,
      activePlanTab,
      planIsDirty,
      activeStep,
      projectEnvironments,
      planUsers,
      stepVars,
      planUrlVars,
      sessionPlanRun,
      activePlanRunning,
      planRunHistory,
      planRunIndex,
      stepChanged,
      stepSourceMissing,
      planTabItems,
      planTabMenuBase,
      onPlanTabMenu,
      activatePlanTab,
      closePlanTab,
      openStepPicker,
      setStepView,
      selectStep,
      toggleStep,
      moveStep,
      removeStep,
      removeSteps,
      syncStep,
      setPlanEnv,
      setPlanUser,
      setPlanOnError,
      setPlanRunOptions,
      setPlanVars,
      setStepRepeat,
      createPlanData,
      setPlanDataLimit,
      showPlanRun,
      savePlanTab,
      syncAllSteps,
      runPlan,
      stopPlan,
      openPlanRunPage,
      rerunFailedPlan,
      importPlanData,
      clearPlanData,
    };
  },
  template: `
    <template v-if="planDraft">
      <TabBar
        v-if="state.planTabs.length"
        :items="planTabItems"
        :active-id="state.activePlanTabId"
        :menu-items="planTabMenuBase"
        aria-label="打开的方案"
        @activate="activatePlanTab"
        @close="closePlanTab"
        @menu="onPlanTabMenu"
      />

      <PlanView
        :plan="planDraft"
        :step="activeStep"
        :view="state.stepView"
        :dirty="planIsDirty"
        :environments="projectEnvironments"
        :users="planUsers"
        :step-vars="stepVars"
        :url-vars="planUrlVars"
        :run="state.planRun"
        :session-run="sessionPlanRun"
        :running="activePlanRunning"
        :plan-run-history="planRunHistory"
        :run-index="planRunIndex"
        :changed="stepChanged"
        :missing="stepSourceMissing"
        :editor-height="state.editorHeight"
        @open-picker="openStepPicker"
        @set-view="setStepView"
        @select-step="selectStep"
        @toggle-step="toggleStep"
        @move-step="moveStep($event.from, $event.to)"
        @remove-step="removeStep"
        @remove-steps="removeSteps"
        @sync-step="syncStep"
        @set-step-repeat="setStepRepeat($event.stepId, $event.value)"
        @change-env="setPlanEnv"
        @change-user="setPlanUser"
        @change-on-error="setPlanOnError"
        @change-run-options="setPlanRunOptions"
        @change-vars="setPlanVars"
        @create-data="createPlanData"
        @set-data-limit="setPlanDataLimit"
        @pick-run="showPlanRun"
        @save="savePlanTab()"
        @sync-all="syncAllSteps"
        @run="runPlan()"
        @stop="stopPlan"
        @open-run="openPlanRunPage"
        @rerun-failed="rerunFailedPlan()"
        @import-data="importPlanData"
        @clear-data="clearPlanData"
      />
    </template>

    <div v-else class="card" style="flex: 1">
      <div class="empty">
        <span class="empty-title">测试方案</span>
        <span class="empty-hint">左侧新建一个方案，或者点开已有的</span>
      </div>
    </div>
  `,
});
