// ---------------------------------------------------------------------------
// 应用入口：只管页面骨架
//
//   store.js              全局状态 + 数据操作
//   ui.js                 拖拽、快捷键等视图行为
//   components/*Workspace 四块布局：整页（项目 / 环境 / 设置）、工作区骨架、
//                         接口页主区、自动化页主区
//   main.js               组件注册、setup 装配、弹窗、挂载（就是本文件）
// ---------------------------------------------------------------------------
import './bootstrap-auth.js';
import { createApp, onMounted, onUnmounted } from 'vue';
import ProjectViews from './components/ProjectViews.js';
import WorkspaceShell from './components/WorkspaceShell.js';
import ConfirmDialog from './components/ConfirmDialog.js';
import ImportPreview from './components/ImportPreview.js';
import ExportDialog from './components/ExportDialog.js';
import StepPicker from './components/StepPicker.js';
import {
  activeProject,
  addBlankStep,
  addStepsToPlan,
  closeConfirm,
  closeExport,
  closeImport,
  closeStepPicker,
  confirmImport,
  confirmThird,
  confirmYes,
  exportDialog,
  importPreview,
  interfaceTree,
  loadState,
  projectEnvironments,
  runExport,
  savePlanTab,
  saveTab,
  state,
} from './store.js';

const App = {
  components: {
    ProjectViews,
    WorkspaceShell,
    ConfirmDialog,
    ImportPreview,
    ExportDialog,
    StepPicker,
  },
  setup() {
    /**
     * Ctrl/Cmd + S 保存当前标签页。
     *
     * 手动保存的东西不给快捷键，迟早会因为忘了点而丢内容。顺手把浏览器自带的
     * 「保存网页」也拦掉 —— 不拦的话按下去弹的是下载框，看着像坏了。
     */
    const onKeydown = (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      // 保存的是「眼前这一摊」：自动化页存方案，接口页存请求；
      // 抓包页的保存（给选中的请求命名）在列表页里自己处理
      if (state.nav === 'automation') savePlanTab();
      else if (state.nav === 'capture') return;
      else saveTab();
    };
    onMounted(() => window.addEventListener('keydown', onKeydown));
    onUnmounted(() => window.removeEventListener('keydown', onKeydown));

    // 弹窗是全局的：它们不属于任何一屏，关掉/关不掉由 store 里的开关说了算
    return {
      state,
      activeProject,
      importPreview,
      exportDialog,
      interfaceTree,
      projectEnvironments,
      confirmYes,
      confirmThird,
      closeConfirm,
      confirmImport,
      closeImport,
      runExport,
      closeExport,
      addStepsToPlan,
      addBlankStep,
      closeStepPicker,
    };
  },
  template: `
    <div class="app">
      <!--
        整页的三选一（项目列表 / 环境 / 设置）在 ProjectViews 里；剩下那一屏
        （workspace）才是工作区。所以这里的分叉是「是不是工作区」，不是
        「哪一个整页」—— 三者谁在前谁在后不影响结果。
      -->
      <ProjectViews v-if="state.view !== 'workspace'" />
      <WorkspaceShell v-else-if="activeProject" />

      <ConfirmDialog
        :open="state.confirm.open"
        :title="state.confirm.title"
        :message="state.confirm.message"
        :confirm-text="state.confirm.confirmText"
        :alert-only="state.confirm.alertOnly"
        :with-input="state.confirm.withInput"
        :input-placeholder="state.confirm.inputPlaceholder"
        :input-value="state.confirm.inputValue"
        :third-text="state.confirm.thirdText"
        :hide-cancel="state.confirm.hideCancel"
        :with-select="state.confirm.withSelect"
        :select-options="state.confirm.selectOptions"
        :select-value="state.confirm.selectValue"
        @confirm="confirmYes"
        @third="confirmThird"
        @cancel="closeConfirm"
      />

      <ImportPreview
        :open="importPreview.open"
        :name="importPreview.name"
        :requests="importPreview.requests"
        :bundle-count="importPreview.bundles.length"
        :native="importPreview.native"
        :env-count="importPreview.environments.length"
        :warnings="importPreview.warnings"
        :error="importPreview.error"
        @confirm="confirmImport"
        @cancel="closeImport"
      />

      <ExportDialog
        :open="exportDialog.open"
        :tree="interfaceTree"
        :env-count="projectEnvironments.length"
        :error="exportDialog.error"
        :warnings="exportDialog.warnings"
        :exported-name="exportDialog.exportedName"
        @export="runExport"
        @close="closeExport"
      />

      <StepPicker
        :open="state.stepPickerOpen"
        :tree="interfaceTree"
        @confirm="addStepsToPlan($event)"
        @manual="addBlankStep"
        @cancel="closeStepPicker"
      />

      <!-- 全局页面中心 Toast（任何页面都能弹，state.toast 由 core.js 的 showToast 写入） -->
      <transition name="app-toast">
        <div
          v-if="state.toast.text"
          :key="state.toast.at"
          class="app-toast"
          role="status"
          aria-live="polite"
        >
          <span class="app-toast-ico" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M5 12.5l4.2 4.2L19 7" />
            </svg>
          </span>
          <span>{{ state.toast.text }}</span>
        </div>
      </transition>

    </div>
  `,
};

const app = createApp(App);

// 重命名输入框一出现就自动聚焦并全选：
// 只有「先获得焦点、再失焦」才会触发 blur，否则点别处退不出编辑状态。
app.directive('focus', {
  mounted(el) {
    el.focus();
    if (typeof el.select === 'function') el.select();
  },
});

// 先把后端存档读进来再挂载。否则会先渲染一下内存里的示例数据、
// 紧接着被真实数据替换，看起来像界面自己抽了一下
await loadState();

app.mount('#app');
