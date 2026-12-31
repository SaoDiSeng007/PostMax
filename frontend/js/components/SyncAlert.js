import { computed, defineComponent } from 'vue';
import { askConfirm, dirtyRequestIds, planTabIsDirty, reloadFromDisk, resolveConflictKeepMine, state, syncState } from '../store.js';

/** 冲突里那个实体说人话（新实体接口的 conflictReason 是实体名） */
const ENTITY_LABELS = {
  project: '项目',
  dir: '目录',
  request: '接口',
  plan: '方案',
  plan_group: '方案目录',
  env: '环境变量',
  script: '公共脚本',
  prefs: '偏好设置',
};

/** 老版本的冲突键名（整份存档时代的兼容文案） */
const KEY_LABELS = {
  projects: '项目',
  environments: '环境变量',
  activeEnvId: '当前环境',
  activeUserId: '当前账号',
  settings: '设置',
  history: '调用历史',
  planRuns: '运行结果',
  version: '存档版本',
};

/**
 * 同步横幅：顶栏那颗胶囊说不清「你的改动存不进去 / 你看的不是最新的」，
 * 所以横一条并给出出路。
 *
 * 工作区顶栏下面一条、环境页顶栏下面一条 —— 两处是同一个东西，抽出来
 * 免得两句文案、两个按钮慢慢长得不一样。
 *
 * 两种状态，出路不一样：
 *   冲突（存不进去）  磁盘那边赢了，只能选「载入磁盘」还是「用我的覆盖」；
 *   过期（存得进去，但看的不是最新的）  什么都不丢，载入即可 —— 只是本窗口
 *   还有没落盘的改动时要先问一句，载入会把它们丢掉。
 */
export default defineComponent({
  name: 'SyncAlert',
  setup() {
    /** 冲突那句话按原因分开说：三种原因的处理方式完全不同，混成一句等于没提示 */
    const conflictWhy = computed(() => {
      if (ENTITY_LABELS[syncState.conflictReason]) {
        return `另一个窗口已经改过同一个${ENTITY_LABELS[syncState.conflictReason]}，`
          + '这边这次改动没有写进去，界面还是改之前的样子。';
      }
      if (syncState.conflictReason === 'external') {
        return '数据文件在程序背后被改过（手工编辑、备份恢复或别的程序写入），'
          + '这次保存没有写进去。';
      }
      if (syncState.conflictReason === 'keys') {
        const names = syncState.conflictKeys.map((key) => KEY_LABELS[key] || key).join('、');
        return `另一个窗口改过同一份数据里的${names || '这几个字段'}，`
          + '这边的新改动会被丢掉（刷新就没了）。';
      }
      return '另一个窗口或另一个 PostMax 实例也在改同一份数据，这边的新改动会被丢掉（刷新就没了）。';
    });

    /** 本窗口还有没落盘的东西（环境变量、设置这些自动保存的，以及请求草稿） */
    const hasUnsaved = computed(
      () =>
        !!syncState.pending ||
        dirtyRequestIds.value.length > 0 ||
        state.planTabs.some(planTabIsDirty)
    );

    /**
     * 载入磁盘。
     *
     * 有未保存的东西时先问一句：载入是整份替换，问都不问就按下去，
     * 用户手刚敲的那几行就没了 —— 而他们点的是「看看最新数据」，不是「放弃我的改动」。
     */
    const loadFromDisk = () => {
      if (!hasUnsaved.value) return reloadFromDisk();
      askConfirm(
        '载入磁盘上的数据？',
        '本窗口还有没保存的改动（没落盘的环境变量 / 设置，以及没保存的请求 / 方案草稿），'
          + '载入后会被丢弃。',
        reloadFromDisk,
        '载入'
      );
    };

    /** 只有自动保存的环境 / 偏好（以及老整包存档冲突）能用「用我的覆盖」硬写回去 */
    const canKeepMine = computed(
      () =>
        !syncState.conflictReason ||
        ['external', 'keys', 'env', 'prefs'].includes(syncState.conflictReason)
    );

    return {
      syncState,
      conflictWhy,
      canKeepMine,
      loadFromDisk,
      reloadFromDisk,
      resolveConflictKeepMine,
    };
  },
  template: `
    <div class="sync-alert" v-if="syncState.conflict">
      <span>
        <strong>改动没有保存到磁盘。</strong>
        {{ conflictWhy }}
      </span>
      <span class="spacer"></span>
      <button class="btn btn-sm" @click="loadFromDisk" title="放弃本窗口未落盘的改动，重新读后端那份">
        重新读取
      </button>
      <button class="btn btn-sm btn-primary" v-if="canKeepMine" @click="resolveConflictKeepMine" title="用本窗口的数据覆盖（另一个窗口的改动会丢）">
        用我的覆盖
      </button>
    </div>

    <!-- 过期不是错误：本页存得进去，只是看到的不是最新的。用提醒色，不动红 -->
    <div class="sync-alert stale" v-else-if="syncState.stale">
      <span>
        <strong>磁盘上的数据比这一页新。</strong>
        另一个窗口或外部修改已经写进去了（磁盘上是第 {{ syncState.remoteRevision || '?' }} 版），
        这一页显示的还是载入时那份。
      </span>
      <span class="spacer"></span>
      <button class="btn btn-sm" @click="loadFromDisk" title="换成磁盘上的那份（本窗口没保存的改动会丢）">
        载入磁盘上的
      </button>
    </div>
  `,
});
