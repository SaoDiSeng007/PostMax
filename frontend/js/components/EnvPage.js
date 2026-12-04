import { computed, defineComponent, ref, watch } from 'vue';
import InfoTip from './InfoTip.js';
import Icon from './Icon.js';
import KeyValueTable from './KeyValueTable.js';
import SyncAlert from './SyncAlert.js';
import SyncBadge from './SyncBadge.js';
import {
  renameEnv, renameGroup, renameUser, state, uid, userRuntimeGroups, vars, projectVarDecls,
} from '../store.js';

/**
 * 环境变量页面。
 *   左列：环境列表 + 用户列表（新建按钮都在各自列表底部）
 *   右区：当前环境的「环境变量」分组 + 当前选中用户的「认证信息」
 *        + 当前用户自己的运行时数据
 *
 * 变量在请求里统一用 {{名字}} 引用，优先级：环境配置 < 用户认证 < 用户运行时数据。
 *
 * 「先选环境，再选用户，才有自己的数据」：脚本 / 提取写出来的值挂在用户上，
 * 换个人就换一份，环境级不再有共享的运行时数据。
 *
 * 这一页**没有保存按钮**，和设置页一样：改动直接写 state，由 store/persist.js
 * 防抖 400ms 自动落盘。顶栏那颗同步徽标就是状态本身（「保存中… / 已保存 /
 * 失败 / 冲突」），有改动时点它能跳过等待立刻写 —— 需要人介入的只有失败和冲突，
 * 那两种点它分别给重试和出路，所以不必再摆一颗常亮的按钮。
 */
export default defineComponent({
  name: 'EnvPage',
  components: { InfoTip, Icon, KeyValueTable, SyncAlert, SyncBadge },
  props: {
    environments: { type: Array, required: true },
    activeEnvId: { type: String, default: '' },
    activeUserId: { type: String, default: '' },
  },
  emits: [
    'back', 'select', 'create', 'remove',
    'select-user', 'create-user', 'remove-user',
    'remove-group',
  ],
  setup(props, { emit }) {
    const editingId = ref('');
    const editingName = ref('');
    const editingGroupId = ref('');
    const editingGroupName = ref('');
    const editingUserId = ref('');
    const editingUserName = ref('');

    // 规则说明一律收进「?」气泡：悬停才展开，常驻的文字只留标题和值。
    // 文案里要出现字面量 {{var}}，必须放在 JS 字符串里，不能进模板插值。
    const hint =
      '用 {{名字}} 引用。同名时 环境配置 < 账号认证 < 用户数据，右边盖左边。';
    const keyPlaceholder = '变量名，如 baseUrl';
    const valuePlaceholder = '变量值';
    const authKeyPlaceholder = '变量名，如 token';
    const authValuePlaceholder = '值';

    const currentEnv = computed(
      () =>
        props.environments.find((e) => e.id === props.activeEnvId) ||
        props.environments[0] ||
        null
    );

    const currentUser = computed(() => {
      const env = currentEnv.value;
      if (!env || !env.users) return null;
      return env.users.find((u) => u.id === props.activeUserId) || env.users[0] || null;
    });

    // 这一页的表不再有「启用 / 停用」复选框：显示在表里的就是生效的。
    // 老数据里可能留着以前取消勾选的行，进来时一次性恢复启用，免得看见一行却不起作用。
    watch(currentEnv, (env) => {
      if (!env) return;
      const lists = [
        ...(env.groups || []).map((g) => g.vars),
        ...(env.users || []).map((u) => u.vars),
      ];
      lists.forEach((list) =>
        (list || []).forEach((v) => {
          if (v.enabled === false) v.enabled = true;
        })
      );
    }, { immediate: true });

    // ---------------- 自动写入的变量：脚本写的 / 提取来的，只读 ----------------
    // 脚本 env.set() 写的落在 g-script，声明式「提取变量」拿到的落在 g-extract
    // （见 store.js 的 RESERVED_GROUPS）。两边都只读：值下次运行 / 发送就会被覆盖，
    // 能编辑只会让人以为手改有效。分成两块是因为名字得对得上事实 ——
    // 提取出来的 token 从来没经过脚本，混在「脚本写入的变量」里有人真以为是脚本乱写。
    //
    // 只有一个落点：当前用户的 runtime.groups。升级前环境级那层的共享运行时数据
    // 已彻底废弃（不读、不写、不展示），本页只显示当前用户自己的这一栏。
    const SCRIPT_GROUP_ID = 'g-script';
    const EXTRACT_GROUP_ID = 'g-extract';
    const AUTO_GROUP_IDS = [SCRIPT_GROUP_ID, EXTRACT_GROUP_ID];

    const editableGroups = computed(() =>
      (currentEnv.value?.groups || []).filter((g) => !AUTO_GROUP_IDS.includes(g.id))
    );

    /** 某层里某个保留分组的变量（滤掉占位的空行） */
    const varsIn = (groups, id) => {
      const group = (groups || []).find((g) => g.id === id);
      return (group?.vars || []).filter((v) => v.key);
    };

    /** 当前用户专属的运行时变量 */
    const myScriptVars = computed(() => varsIn(userRuntimeGroups(currentUser.value), SCRIPT_GROUP_ID));
    const myExtractVars = computed(() => varsIn(userRuntimeGroups(currentUser.value), EXTRACT_GROUP_ID));

    /*
     * 还没产出、但脚本 / 提取声明会写的变量。
     *
     * 为什么环境页也要列：用户刚插入一份登录脚本，跑来这儿想确认「token 到底
     * 会不会有」，看到的却是一片空白 —— 只有跑过一次的人才知道它将来会出现。
     * 灰行说清「由谁写、现在还没有」，比空着不说有用。
     *
     * 判定「有没有」用当前生效的 vars：同名变量只要在环境 / 账号 / 运行时任一层
     * 已存在（哪怕值是空串），就不再补一行 —— 否则会和真实的配置行重复。
     */
    const pendingDecls = computed(() => {
      if (!currentEnv.value || !currentUser.value) return [];
      const seen = new Map();
      (projectVarDecls.value || []).forEach((decl) => {
        if (!decl || !decl.name) return;
        if (Object.prototype.hasOwnProperty.call(vars.value, decl.name)) return;
        const known = seen.get(decl.name);
        // 一个名字可能由多份脚本写：优先提「发送前」那份，它更接近「马上会有」
        if (!known || (decl.phase === 'before' && known.phase !== 'before')) {
          seen.set(decl.name, decl);
        }
      });
      return [...seen.values()];
    });

    /** 某一类（脚本 / 提取）还没产出的声明 —— 和已产出的行分成两段摆 */
    const pendingFor = (kind) =>
      pendingDecls.value
        .filter((decl) => decl.kind === kind)
        .map((decl) => ({
          key: decl.name,
          value: '',
          pending: true,
          tip: decl.label
            ? `由${decl.label}写入；现在还没有值`
            : '由脚本 / 提取写入；现在还没有值',
        }));

    /**
     * 两块只读区共用的形状，模板里一个 v-for 摆完，省得两处标记慢慢长歪。
     * tip 挂标题旁的「?」悬停展开；empty 是空态那一行可见的短句（空态本就
     * 没内容，得留一句话说清去哪儿产生，但不再铺一大段）。
     */
    const blocksOf = (groups) => {
      const block = (id, title, groupId, tip, empty, kind) => {
        const produced = varsIn(groups, groupId);
        const pending = pendingFor(kind);
        return {
          id,
          title,
          // 已产出的在前、还没产出的在后：一眼能看出「哪些是真值、哪些只是名字」
          rows: [...produced, ...pending],
          pending: pending.length,
          tip,
          empty,
        };
      };
      return [
        block(
          'extract',
          '提取的变量',
          EXTRACT_GROUP_ID,
          '点「发送」时按「提取变量」规则重新写入，手改会被覆盖',
          '发送后，提取到的值会出现在这里',
          'extract'
        ),
        block(
          'script',
          '脚本写入的变量',
          SCRIPT_GROUP_ID,
          '点「发送」时执行脚本 env.set() 写入，每次覆盖，手改无效',
          '执行脚本后，写入的值会出现在这里',
          'script'
        ),
      ];
    };

    /** 运行时值的写入时间。老数据没有 at，返回空串，界面上就不摆这一行 */
    const timeOf = (at) => {
      if (!at) return '';
      try {
        return new Date(at).toLocaleString('zh-CN', { hour12: false });
      } catch {
        return '';
      }
    };

    const runtimeSections = computed(() => {
      if (!currentUser.value) return [];
      return [
        {
          id: 'mine',
          title: `${currentUser.value.name} · 自己的数据`,
          tip: '只属于当前账号：脚本 / 提取写入的值都在这里，换账号或换环境互不可见',
          blocks: blocksOf(userRuntimeGroups(currentUser.value)),
        },
      ];
    });

    // ---------------- 「被账号覆盖」的角标 ----------------
    /**
     * 当前账号里盖住了环境级的那些变量，按键名给 KeyValueTable 挂角标。
     *
     * 覆盖是静默的：在环境里改 baseUrl 却不见效（账号里也有一个同名的）是最容易
     * 踩的一个坑，而页面上只有一句"用户级会覆盖环境级"的规则说明，看不出谁盖了谁。
     *
     * 判定口径必须和 store.vars 一致：`enabled && key.trim()` 就算数 ——
     * **值是空的也算覆盖**（它会把环境里的值盖成空串），这种最该被看见。
     */
    const overriddenMarks = computed(() => {
      const marks = {};
      const user = currentUser.value;
      if (!user) return marks;
      (user.vars || []).forEach((v) => {
        const key = String(v.key || '').trim();
        if (!v.enabled || !key) return;
        marks[key] = {
          label: '被账号覆盖',
          title:
            `环境里这一行不生效：账号「${user.name}」里也有 ${key}，` +
            `实际用的是账号里的值${v.value === '' ? '（空值）' : `：${v.value}`}`,
        };
      });
      // 用户自己的运行时数据优先级比账号还高，同样要标出来 —— 不然在环境里
      // 改了一个同名变量没生效，页面上一点线索都没有
      userRuntimeGroups(user).forEach((group) => {
        (group.vars || []).forEach((v) => {
          const key = String(v.key || '').trim();
          if (!v.enabled || !key) return;
          marks[key] = {
            label: '被用户数据覆盖',
            title:
              `环境里这一行不生效：账号「${user.name}」这次运行写出的 ${key} 优先，` +
              `实际用的是${v.value === '' ? '空值' : ` ${v.value}`}`,
          };
        });
      });
      return marks;
    });

    // ---------------- 环境 / 用户：改名 ----------------
    const startRename = (env) => {
      editingId.value = env.id;
      editingName.value = env.name;
    };

    const commitRename = () => {
      renameEnv(editingId.value, editingName.value);
      editingId.value = '';
    };

    const startUserRename = (user) => {
      editingUserId.value = user.id;
      editingUserName.value = user.name;
    };

    const commitUserRename = () => {
      renameUser(editingUserId.value, editingUserName.value);
      editingUserId.value = '';
    };

    // ---------------- 分组：增 / 改名 / 删 ----------------
    const startGroupRename = (group) => {
      editingGroupId.value = group.id;
      editingGroupName.value = group.name;
    };

    const commitGroupRename = () => {
      renameGroup(editingGroupId.value, editingGroupName.value);
      editingGroupId.value = '';
    };

    const addGroup = () => {
      const env = currentEnv.value;
      if (!env) return;
      if (!env.groups) env.groups = [];
      const group = {
        // 和其它地方统一走 uid()：以前这里单独用 Math.random，
        // 两套并存的直接风险是和保留 id（g-base / g-script）撞上
        id: 'g-' + uid(),
        name: '新分组',
        vars: [],
      };
      env.groups.push(group);
      startGroupRename(group);
    };

    // 删除是不可逆操作，交给父组件统一下发确认弹层
    const removeGroup = (group) => emit('remove-group', group.id);

    /** Enter / 空格选中这一项（环境 / 用户列表都能用键盘走） */
    const keyActivate = (event, action) => {
      if (event.target !== event.currentTarget) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      action();
    };

    return {
      keyActivate,
      state,
      editingId, editingName,
      editingGroupId, editingGroupName,
      editingUserId, editingUserName,
      currentEnv, currentUser, hint,
      editableGroups, overriddenMarks, runtimeSections,
      myScriptVars, myExtractVars, timeOf,
      keyPlaceholder, valuePlaceholder, authKeyPlaceholder, authValuePlaceholder,
      startRename, commitRename,
      startUserRename, commitUserRename,
      addGroup, startGroupRename, commitGroupRename, removeGroup,
      emit,
    };
  },
  template: `
    <div class="project-page">
      <header class="project-head">
        <button class="btn-square" title="返回" @click="emit('back')">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M19 12H5" /><path d="m12 19-7-7 7-7" />
          </svg>
        </button>
        <div class="brand"><img class="brand-mark" src="./favicon.svg" alt="" /><span>环境变量</span></div>
        <div class="topbar-spacer"></div>
        <span class="topbar-label">{{ environments.length }} 个环境 · 本项目专用</span>
        <SyncBadge />
      </header>

      <!-- 冲突的出路在顶栏之外说不清（写不进去 = 刷新就丢），这一页同样要给一条 -->
      <SyncAlert />

      <div class="env-body">
        <!-- 宽度跟接口 / 历史那栏一个值（store 的 sidebarWidth，可拖）——
             两边宽窄一致，来回切页面时左列不会突然收一截 -->
        <aside class="env-side" :style="{ width: state.sidebarWidth + 'px' }">
          <div class="env-list">
            <div class="env-list-title">环境</div>
            <div
              class="env-item"
              v-for="e in environments"
              :key="e.id"
              :class="{ active: currentEnv && e.id === currentEnv.id }"
              tabindex="0"
              role="button"
              @click="emit('select', e.id)"
              @keydown="keyActivate($event, () => emit('select', e.id))"
            >
              <input
                v-if="editingId === e.id"
                v-focus
                class="kv-input"
                v-model="editingName"
                @keyup.enter="commitRename"
                @blur="commitRename"
                @click.stop
              />
              <span v-else class="req-name">{{ e.name }}</span>
              <button class="btn-icon edit" title="重命名" @click.stop="startRename(e)">
<Icon name="pencil" />
              </button>
              <button class="btn-icon" title="删除该环境" @click.stop="emit('remove', e.id)">
<Icon name="trash" />
              </button>
            </div>
            <button class="btn btn-sm btn-block" @click="emit('create')">
              ＋ 新建环境
            </button>
          </div>

          <div class="env-list" v-if="currentEnv">
            <div class="env-list-title">用户（认证信息）</div>
            <div
              class="env-item"
              v-for="u in currentEnv.users"
              :key="u.id"
              :class="{ active: currentUser && u.id === currentUser.id }"
              tabindex="0"
              role="button"
              @click="emit('select-user', u.id)"
              @keydown="keyActivate($event, () => emit('select-user', u.id))"
            >
              <input
                v-if="editingUserId === u.id"
                v-focus
                class="kv-input"
                v-model="editingUserName"
                @keyup.enter="commitUserRename"
                @blur="commitUserRename"
                @click.stop
              />
              <span v-else class="req-name">{{ u.name }}</span>
              <button class="btn-icon edit" title="重命名" @click.stop="startUserRename(u)">
<Icon name="pencil" />
              </button>
              <button class="btn-icon" title="删除该用户" @click.stop="emit('remove-user', u.id)">
<Icon name="trash" />
              </button>
            </div>
            <button class="btn btn-sm btn-block" @click="emit('create-user')">
              ＋ 新建用户
            </button>
          </div>
        </aside>

        <div class="env-detail">
          <template v-if="currentEnv">
            <div class="env-detail-head">
              <span class="rail-title">{{ currentEnv.name }} · 环境变量</span>
              <InfoTip :text="hint" />
              <div class="topbar-spacer"></div>
              <button class="btn btn-sm" @click="addGroup">＋ 添加分组</button>
            </div>

            <div class="env-group" v-for="g in editableGroups" :key="g.id">
              <div class="env-group-head">
                <input
                  v-if="editingGroupId === g.id"
                  v-focus
                  class="kv-input"
                  v-model="editingGroupName"
                  @keyup.enter="commitGroupRename"
                  @blur="commitGroupRename"
                />
                <template v-else>
                  <span class="env-group-name">{{ g.name }}</span>
                  <span class="count">{{ g.vars.length }}</span>
                  <button class="btn-icon edit" title="重命名分组" @click="startGroupRename(g)">
<Icon name="pencil" />
              </button>
                  <button class="btn-icon" title="删除分组" @click="removeGroup(g)">
<Icon name="trash" />
              </button>
                </template>
              </div>

              <KeyValueTable
                :model-value="g.vars"
                @update:model-value="g.vars = $event"
                :key-placeholder="keyPlaceholder"
                :value-placeholder="valuePlaceholder"
                :marks="overriddenMarks"
                :auto-add="true"
                :show-checkbox="false"
              />
            </div>

            <div class="env-group" v-if="currentUser">
              <div class="env-group-head auth-head">
                <span class="env-group-name">{{ currentUser.name }} · 认证信息</span>
                <span class="count">{{ currentUser.vars.length }}</span>
              </div>
              <KeyValueTable
                :model-value="currentUser.vars"
                @update:model-value="currentUser.vars = $event"
                :key-placeholder="authKeyPlaceholder"
                :value-placeholder="authValuePlaceholder"
                :auto-add="true"
                :show-checkbox="false"
              />
            </div>

            <!-- 只读的运行时数据：只显示当前用户自己的那份。切用户后各归各的 -->
            <div
              class="env-group runtime-section"
              v-for="sec in runtimeSections"
              :key="sec.id"
            >
              <div class="env-group-head">
                <span class="env-group-name">{{ sec.title }}</span>
                <span class="count">{{ sec.blocks[0].rows.length + sec.blocks[1].rows.length }}</span>
                <InfoTip :text="sec.tip" />
              </div>
              <div class="runtime-block" v-for="block in sec.blocks" :key="block.id">
                <div class="runtime-block-head">
                  <span class="env-group-name">{{ block.title }}</span>
                  <span
                    class="count"
                    :title="block.pending ? block.rows.length + ' 个名字，其中 ' + block.pending + ' 个还没产出' : block.rows.length + ' 个'"
                  >{{ block.rows.length }}</span>
                  <span class="runtime-pending" v-if="block.pending">{{ block.pending }} 待产出</span>
                  <InfoTip :text="block.tip" />
                </div>
                <div class="script-vars" v-if="block.rows.length">
                  <div class="script-var" v-for="v in block.rows" :key="v.key">
                    <span class="sv-key">{{ v.key }}</span>
                    <span
                      class="sv-value"
                      v-if="v.value !== ''"
                      :title="timeOf(v.at) ? '写入于 ' + timeOf(v.at) : ''"
                    >{{ v.value }}</span>
                    <span
                      class="sv-value sv-pending"
                      v-else-if="v.pending"
                      :title="v.tip"
                    >待产出</span>
                    <span class="sv-value sv-empty" v-else>空值</span>
                  </div>
                </div>
                <div class="runtime-empty" v-else>{{ block.empty }}</div>
              </div>
            </div>
          </template>

          <div v-else class="hint">左边先建一个环境。</div>
        </div>
      </div>
    </div>
  `,
});
