import { defineComponent } from 'vue';
import {
  closeEnvPage,
  closeSettings,
  createEnv,
  createProject,
  createUser,
  duplicateProject,
  exportProject,
  importProjectFile,
  openEnvPage,
  openProject,
  projectEnvironments,
  removeEnv,
  removeGroup,
  removeProject,
  removeUser,
  selectEnv,
  selectUser,
  state,
} from '../store.js';
import ProjectPage from './ProjectPage.js';
import EnvPage from './EnvPage.js';
import SettingsPage from './SettingsPage.js';

/**
 * 工作区之外的三个整页：项目列表 / 环境管理 / 设置。
 *
 * 它们互斥，且都盖住整个窗口（不套在 .topbar + .layout 里面），
 * 所以单独一节，和工作区骨架并列。
 */
export default defineComponent({
  name: 'ProjectViews',
  components: { ProjectPage, EnvPage, SettingsPage },
  setup() {
    return {
      state,
      projectEnvironments,
      openProject,
      createProject,
      duplicateProject,
      exportProject,
      importProjectFile,
      removeProject,
      openEnvPage,
      closeEnvPage,
      selectEnv,
      createEnv,
      removeEnv,
      selectUser,
      createUser,
      removeUser,
      removeGroup,
      closeSettings,
    };
  },
  template: `
    <ProjectPage
      v-if="state.view === 'projects'"
      :projects="state.projects"
      @open="openProject"
      @create="createProject"
      @duplicate="duplicateProject"
      @export="exportProject"
      @import="importProjectFile"
      @remove="removeProject"
      @open-env="openEnvPage"
    />

    <EnvPage
      v-else-if="state.view === 'environments'"
      :environments="projectEnvironments"
      :active-env-id="state.activeEnvId"
      :active-user-id="state.activeUserId"
      @back="closeEnvPage"
      @select="selectEnv"
      @create="createEnv"
      @remove="removeEnv"
      @select-user="selectUser"
      @create-user="createUser"
      @remove-user="removeUser"
      @remove-group="removeGroup"
    />

    <SettingsPage
      v-else-if="state.view === 'settings'"
      :settings="state.settings"
      @back="closeSettings"
    />
  `,
});
