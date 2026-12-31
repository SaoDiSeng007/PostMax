// ---------------------------------------------------------------------------
// 自动化方案：分组、方案标签页、步骤、测试数据、运行设置
//
// 方案本身存在 project.plans；标签页上编辑的是草稿，点保存才写回。
// 运行引擎在 planRunner.js。
// ---------------------------------------------------------------------------
import { computed, toRaw } from 'vue';
import { parseCsv } from '../csv.js';
import { MAX_REPEAT } from '../planSteps.js';
import { clone, state, uid } from './base.js';
import {
  activePlanTab,
  activeProject,
  allRequests,
  askAlert,
  askConfirm,
  askInput,
  blankRequest,
  dropPlanTab,
  findStepSource,
  planDraft,
  plans,
  projectEnvironments,
  setConfirm,
  unwatchDraft,
  watchDraft,
} from './core.js';
import { vars } from './env.js';
import { reloadProject, reportWriteError, syncSeq } from './persist.js';
import { planRunFor, syncActivePlanRun } from './planRunner.js';
import * as repo from './repo.js';
import { quietDraftEdit } from './tabState.js';

// ------------------------------- 自动化方案 -------------------------------
//
// 方案存的是请求的**副本**：在方案里改一步，项目里那个请求不受影响。
// 每步记着 sourceId（来自项目里的哪个请求），「同步」靠它把项目里的最新版拉过来。
//
// 方案挂在 project 下，跟着 projects 一起持久化，不用动 PERSISTED_KEYS。

/**
 * 某个方案标签页有没有未保存的改动。左栏列表和标签页上的点都用它。
 *
 * 和请求标签页同一条路：看修订号（见 tabIsDirty），不再整份 stringify。
 * 这里原来还有一层 200ms 防抖版本号 —— 那是为了压住 stringify 的代价：
 * 方案草稿里挂着整张测试数据表，每个按键都要把它序列化两遍。换成计数之后
 * 不需要防抖了，「未保存」当场就亮。
 *
 * 方案草稿的深监听特意摘掉了 data / dataLimit（见 watchDraft 调用处）：
 * 测试数据是「录进来的资料」，改完自动落盘（syncPlanData），从来不算改动。
 */
export const planTabIsDirty = (tab) => {
  if (!tab) return false;
  if (typeof tab.draftRev === 'number') return tab.draftRev !== tab.savedRev;
  return JSON.stringify(toRaw(tab.draft)) !== JSON.stringify(toRaw(tab.baseline));
};

export const planIsDirty = computed(() => planTabIsDirty(activePlanTab.value));

/**
 * 左栏那份扁平方案列表。
 *
 * 名字取的是**草稿**那份，不是 plans 里已保存的 —— 否则「重命名」和
 * 「从接口树添加接口」之后左栏纹丝不动，人会以为没生效。没开标签页就没有草稿，
 * 用已保存的那份（和它一致）。
 */
export const planTree = computed(() =>
  plans.value.map((plan) => {
    const tab = state.planTabs.find((t) => t.planId === plan.id);
    const draft = tab ? tab.draft : plan;
    return {
      id: plan.id,
      name: draft.name,
      steps: draft.steps || [],
      groupId: draft.groupId || '',
      dirty: planTabIsDirty(tab),
    };
  })
);

/**
 * 左栏的两级树：目录 → 方案。
 *
 * `ungrouped` 单独一栏而不是塞进某个目录：老方案没有 `groupId` 字段，
 * 新方案默认也不进任何目录 —— 自动归到「默认目录」只会让那个目录变成大杂烩。
 *
 * 方案没开标签页时 `planTree` 里也有它（走已保存那份），所以这里不用补。
 */
export const planGroupTree = computed(() => {
  const list = planTree.value;
  const groups = activeProject.value?.planGroups || [];
  const byGroup = new Map(groups.map((g) => [g.id, []]));
  const ungrouped = [];

  list.forEach((plan) => {
    const bucket = plan.groupId && byGroup.has(plan.groupId) ? byGroup.get(plan.groupId) : null;
    // 目录被删掉、方案还指着它的那种，也算未分组 —— 不能让方案凭空消失
    (bucket || ungrouped).push(plan);
  });

  return {
    groups: groups.map((g) => ({
      ...g,
      plans: byGroup.get(g.id),
      collapsed: state.collapsedPlanGroups.includes(g.id),
    })),
    ungrouped,
  };
});

/** 把方案归到某个目录下（空串 = 移出目录） */
export async function setPlanGroup(planId, groupId) {
  const plan = plans.value.find((p) => p.id === planId);
  if (!plan) return;
  try {
    const res = await repo.updatePlanMeta(planId, { groupId: groupId || '', baseRev: plan.rev });
    if (res.plan) Object.assign(plan, res.plan);
    else plan.groupId = groupId || '';
    syncSeq(res.seq);
  } catch (e) {
    reportWriteError(e, '移动方案失败');
    return;
  }

  // 开着标签页的话草稿要跟上，否则之后再点保存会把旧值写回去；
  // **基准也要跟上** —— 归到哪个目录是「整理」，不是方案内容的改动，
  // 只改 draft 会让标签页凭空变脏
  const tab = state.planTabs.find((t) => t.planId === planId);
  if (tab) {
    quietDraftEdit(tab, (draft) => {
      draft.groupId = plan.groupId;
    });
    tab.baseline.groupId = plan.groupId;
  }
}

export function createPlanGroup() {
  askInput('新建目录', '给这个目录起个名字：', '目录名称', '', async (name) => {
    const project = activeProject.value;
    if (!project) return;
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
      const res = await repo.createPlanGroup(project.id, { name: trimmed });
      const live = activeProject.value;
      if (!live) return;
      if (!Array.isArray(live.planGroups)) live.planGroups = [];
      live.planGroups.push(res.planGroup);
      syncSeq(res.seq);
    } catch (e) {
      reportWriteError(e, '新建方案目录失败');
    }
  });
}

export function renamePlanGroup(groupId) {
  const project = activeProject.value;
  const group = (project?.planGroups || []).find((g) => g.id === groupId);
  if (!group) return;

  askInput('重命名目录', '给这个目录起个新名字：', '目录名称', group.name, async (name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
      const res = await repo.updatePlanGroup(groupId, { name: trimmed, baseRev: group.rev });
      Object.assign(group, res.planGroup);
      syncSeq(res.seq);
    } catch (e) {
      reportWriteError(e, '重命名方案目录失败');
    }
  }, '保存');
}

/**
 * 删掉一个目录。
 *
 * **里面的方案一个都不删**，只是回到「未分组」—— 目录是整理用的，
 * 删目录顺带删掉十几个方案，是最不该有的意外。删除确认里也照实说。
 */
export function removePlanGroup(groupId) {
  const project = activeProject.value;
  const group = (project?.planGroups || []).find((g) => g.id === groupId);
  if (!group) return;

  const n = plans.value.filter((p) => p.groupId === groupId).length;
  askConfirm(
    '删除目录',
    n
      ? `确定删除目录「${group.name}」吗？里面的 ${n} 个方案不会删，会回到「未分组」。`
      : `确定删除目录「${group.name}」吗？`,
    async () => {
      try {
        // 后端把目录里的方案退回未分组（同一个事务）
        await repo.deletePlanGroup(groupId, group.rev);
      } catch (e) {
        reportWriteError(e, '删除方案目录失败');
        return;
      }
      const fresh = await reloadProject(project.id);
      const moved = new Set((fresh?.plans || []).filter((p) => !p.groupId).map((p) => p.id));
      moved.forEach((planId) => {
        const tab = state.planTabs.find((t) => t.planId === planId);
        if (!tab) return;
        quietDraftEdit(tab, (draft) => {
          draft.groupId = '';
        });
        tab.baseline.groupId = '';
      });
      state.collapsedPlanGroups = state.collapsedPlanGroups.filter((id) => id !== groupId);
    }
  );
}

export function togglePlanGroup(groupId) {
  const list = state.collapsedPlanGroups;
  const index = list.indexOf(groupId);
  if (index >= 0) list.splice(index, 1);
  else list.push(groupId);
}

/** 收起 / 展开步骤段。 */
export function togglePlanSection(kind) {
  const list = state.collapsedPlanSections;
  const index = list.indexOf(kind);
  if (index >= 0) list.splice(index, 1);
  else list.push(kind);
}

export const activeStep = computed(() => findStep(state.activeStepId)?.step || null);

/**
 * 测试数据的列名。
 *
 * 编辑接口时它们也要出现在 {{ }} 的候选里，否则只能靠记列名。
 */
export const planDataColumns = computed(() => planDraft.value?.data?.columns || []);

function blankStep(request, sourceId) {
  // repeat = 这一步每一遍的循环次数（1~999）。新步骤显式写 1，老步骤没有这个字段按 1 读
  return { id: 'step-' + uid(), sourceId, enabled: true, repeat: 1, request: clone(request) };
}

/** 关掉全部方案标签页，回到「什么都没打开」。 */
export function resetPlanTabs() {
  state.planTabs.forEach(unwatchDraft);
  state.planTabs = [];
  state.activePlanTabId = '';
  state.activeStepId = '';
  state.stepView = 'steps';
  state.planRun = null;
  // 切项目时把会话里那几份完整结果丢掉：它们的方案已经不在眼前了
  state.planRunCache = {};
}

export function activatePlanTab(id) {
  if (state.activePlanTabId === id) return;
  state.activePlanTabId = id;
  state.stepView = 'steps';
  // 不自动展开任何一步：主区那一列步骤本身就是这一页要看的东西，
  // 一进来就摊开一个编辑器，反而把整条流程挤下去了
  state.activeStepId = '';

  // 把最近一次的结果端出来。会话里跑过的优先（那份带响应体），
  // 其次是落盘那份里最新的（数组第一个）—— 报告读的一直是 state.planRun，
  // 历次运行切换是另外去改它，两边不用分叉
  const tab = state.planTabs.find((t) => t.id === id);
  state.planRun = planRunFor(tab?.planId);
}

/** 打开一个方案。已经开着就切过去，不重复开。 */
export function openPlanTab(planId) {
  const opened = state.planTabs.find((t) => t.planId === planId);
  if (opened) {
    activatePlanTab(opened.id);
    // 页面刷新后回到方案：后端可能还在跑，接上进度
    syncActivePlanRun(planId);
    return;
  }
  const plan = plans.value.find((p) => p.id === planId);
  if (!plan) return;

  const draft = clone(plan);
  /*
   * 老方案可能把步骤放在前置 / 后置段（功能已废弃）。合并进主流程，让 UI 和模型统一：
   * 不依赖测试数据的步运行时自动只跑一次（等价于原来的前置），依赖数据的按行重复。
   *
   * 判的是「字段在不在」而不是「非不非空」：早先的版本给每个新方案都建了这两个空数组，
   * 只看非空的话，它们会一直留在存档里。
   */
  if ('setupSteps' in draft || 'teardownSteps' in draft) {
    draft.steps = [
      ...(draft.setupSteps || []),
      ...(draft.steps || []),
      ...(draft.teardownSteps || []),
    ];
    delete draft.setupSteps;
    delete draft.teardownSteps;
  }
  const tab = {
    id: 'ptab-' + uid(),
    planId,
    draft,
    baseline: clone(draft),
    /** 方案正文的乐观锁基准版本（测试数据自动保存更新它，别的窗口改正文不改它） */
    planRev: typeof plan.rev === 'number' ? plan.rev : undefined,
    /** 同请求标签页：脏判定只看这两个数，见 planTabIsDirty */
    draftRev: 0,
    savedRev: 0,
  };
  state.planTabs.push(tab);
  // 深监听把 data / dataLimit 摘出去：那是「录进来的资料」，走的是自动落盘，
  // 不算改动 —— 几千行的表也不该在打字时被遍历一遍。
  // 注意是「不读」而不是「读完再删」：读一眼这个属性，它就进了依赖，
  // 之后改数据照样会把修订号顶上去（白摘）。
  watchDraft(state.planTabs[state.planTabs.length - 1], (draftNow) => {
    if (!draftNow) return draftNow;
    const rest = {};
    Object.keys(draftNow).forEach((key) => {
      if (key === 'data' || key === 'dataLimit') return;
      rest[key] = draftNow[key];
    });
    return rest;
  });
  // 切方案时把上一摊的运行环境临时选择清掉，回到这个方案自己的默认
  state.planEnvOverride = '';
  state.planUserOverride = '';
  activatePlanTab(tab.id);
  syncActivePlanRun(planId);
}

/**
 * 关方案标签页。有未保存的改动先问一句 —— 三个出口缺一不可，
 * 和请求标签页一个道理：少了「不保存」就没法丢弃，少了「取消」就没法反悔。
 */
export function closePlanTab(id = state.activePlanTabId) {
  const tab = state.planTabs.find((t) => t.id === id);
  if (!tab) return;

  // 判的是**要关的这个标签页**脏不脏，不是当前激活那个 —— 关后台的脏标签页
  // 也该弹提示，否则改完切走再关，改动就无声地没了
  if (!planTabIsDirty(tab)) {
    dropPlanTab(id);
    return;
  }

  setConfirm({
    title: '有未保存的改动',
    message: `「${tab.draft.name}」还有改动没保存，关掉这个标签页就会丢掉。`,
    confirmText: '保存并关闭',
    thirdText: '不保存',
    // 同 closeTab：取消靠点外面 / Esc
    hideCancel: true,
    action: async () => {
      // 保存失败（409 / 断网）不关闭标签页，保留草稿
      if (await savePlanTab(id)) dropPlanTab(id);
    },
    thirdAction: () => dropPlanTab(id),
  });
}

/** 保存草稿 —— **唯一**会改到 project.plans 的入口。 */
export async function savePlanTab(id = state.activePlanTabId) {
  const project = activeProject.value;
  const tab = state.planTabs.find((t) => t.id === id);
  if (!project || !tab) return false;
  if (!project.plans) project.plans = [];

  const data = clone(tab.draft);
  const sentDraftRev = tab.draftRev;
  const index = project.plans.findIndex((p) => p.id === data.id);
  const baseRev = typeof tab.planRev === 'number'
    ? tab.planRev
    : (index >= 0 ? project.plans[index].rev : undefined);
  try {
    const res = await repo.savePlan(data.id, data, baseRev);
    const saved = res.plan || data;
    const freshIndex = project.plans.findIndex((p) => p.id === data.id);
    if (freshIndex >= 0) project.plans[freshIndex] = saved;
    else project.plans.push(saved);
    if (saved && typeof saved.rev === 'number') tab.planRev = saved.rev;
    // 对齐到发出去的那份快照，不把等待期间的新输入标成已保存
    tab.baseline = clone(data);
    tab.savedRev = sentDraftRev;
    syncSeq(res.seq);
    return true;
  } catch (e) {
    reportWriteError(e, '保存方案失败');
    return false;
  }
}

/**
 * 新建一个方案。
 *
 * @param {string} groupId 归到哪个目录下，空串 = 未分组。
 *   目录头那个 ＋ 传目录 id，底部那颗「新建方案」不传。
 */
export function createPlan(groupId = '') {
  const project0 = activeProject.value;
  if (!project0) return;
  if (!project0.planGroups) project0.planGroups = [];
  const group = project0.planGroups.find((g) => g.id === groupId);
  const where = group ? `（放进「${group.name}」）` : '';

  askInput('新建方案', `给这个方案起个名字${where}：`, '方案名称', '', async (name) => {
    const project = activeProject.value;
    if (!project) return;
    if (!project.plans) project.plans = [];
    const plan = {
      id: 'plan-' + uid(),
      name: (name || '').trim() || `新方案 ${project.plans.length + 1}`,
      groupId: group && (project.planGroups || []).some((g) => g.id === groupId) ? groupId : '',
      envId: state.activeEnvId,
      userId: state.activeUserId,
      // 某一步挂了怎么办。默认**继续跑完** —— 一轮就能把问题看全：挂在第三步，
      // 后面几步照样跑到，不至于只剩一堵「因为缺变量而失败」的红墙
      onError: 'continue',
      // 运行节奏。默认逐个跑、不限速，也就是原来的行为
      concurrency: 1,
      intervalMs: 0,
      /** 失败重试次数。默认 2，见 planRetry */
      retry: 2,
      /** 方案自己的请求超时（ms）。0 = 用全局设置 */
      timeoutMs: 0,
      /**
       * 步骤：一条有序的流程。依赖测试数据的按数据行重复，不依赖的整轮只跑一次
       * （判定见 runPlan）
       */
      steps: [],
      /** 方案自己的变量。环境 / 账号只读，要自己的东西放这儿 */
      vars: [],
      data: null,
      /** 只跑测试数据的前多少行。0 = 全部 */
      dataLimit: 0,
      /**
       * 数据行作用范围：'step'（默认）= 每个步骤各自按行跑完再下一步；
       * 'round' = 取一行把所有步骤依次跑完，再换下一行。老方案没这个字段按 'step'。
       */
      dataScope: 'step',
    };
    try {
      const res = await repo.createPlan(project.id, plan);
      const saved = res.plan || plan;
      const live = activeProject.value;
      if (!live) return;
      if (!Array.isArray(live.plans)) live.plans = [];
      live.plans.push(saved);
      syncSeq(res.seq);
      openPlanTab(saved.id);
    } catch (e) {
      reportWriteError(e, '新建方案失败');
    }
  });
}

/**
 * 改方案名。按 id 认方案，不认「当前打开的那个」——
 * 左栏每一行都能改名，改的可能是个没打开的方案。
 *
 * 名字是给左栏列表读的，而它读的是 plans（已保存那份），所以这里**直接落到三处**，
 * 不靠保存按钮 —— 否则改完名字列表里还是旧的。
 * 也不能直接 savePlanTab()：那会把草稿里其他没保存的改动一起提交了。
 */
export function renamePlan(planId) {
  const saved = plans.value.find((p) => p.id === planId);
  if (!saved) return;

  askInput('重命名方案', '给这个方案起个新名字：', '方案名称', saved.name, async (name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
      const res = await repo.updatePlanMeta(planId, { name: trimmed, baseRev: saved.rev });
      if (res.plan) Object.assign(saved, res.plan);
      else saved.name = trimmed;
      syncSeq(res.seq);
    } catch (e) {
      reportWriteError(e, '重命名方案失败');
      return;
    }

    // 开着标签页的话，草稿和它的基准都要跟上 ——
    // 不同步的话，之后再点保存会把旧名字写回去
    const tab = state.planTabs.find((t) => t.planId === planId);
    if (tab) {
      quietDraftEdit(tab, (draft) => {
        draft.name = trimmed;
      });
      tab.baseline.name = trimmed;
    }
  }, '保存');
}

/**
 * 复制一个方案。
 *
 * 步骤要换新 id：不然两个方案的步骤 id 撞上，运行报告里按 stepId 找结果会串。
 * 上次的运行结果不带过来 —— 那是原方案跑出来的，复制品还没跑过。
 */
export async function duplicatePlan(planId) {
  const project = activeProject.value;
  const plan = plans.value.find((p) => p.id === planId);
  if (!project || !plan) return;

  const copy = clone(plan);
  copy.id = 'plan-' + uid();
  copy.name = `${plan.name} 副本`;
  copy.steps = (copy.steps || []).map((s) => ({ ...s, id: 'step-' + uid() }));
  delete copy.rev;
  try {
    const res = await repo.createPlan(project.id, copy);
    const saved = res.plan || copy;
    const live = activeProject.value;
    if (!live) return;
    if (!Array.isArray(live.plans)) live.plans = [];
    live.plans.push(saved);
    syncSeq(res.seq);
    openPlanTab(saved.id);
  } catch (e) {
    reportWriteError(e, '复制方案失败');
  }
}

export function removePlan(planId) {
  const plan = plans.value.find((p) => p.id === planId);
  if (!plan) return;

  askConfirm('删除方案', `确定删除方案「${plan.name}」吗？`, async () => {
    try {
      // 一个事务删掉方案 + 步骤 + 运行记录；后端会叫停正在跑的任务
      await repo.deletePlan(planId, plan.rev);
    } catch (e) {
      reportWriteError(e, '删除方案失败');
      return;
    }
    const list = activeProject.value?.plans || [];
    const index = list.findIndex((p) => p.id === planId);
    if (index >= 0) list.splice(index, 1);

    // 它的运行结果也一并丢掉，别在后端留一堆孤儿
    delete state.planRuns[planId];
    delete state.planRunCache[planId];
    if (state.planRunningId === planId) {
      state.planRunning = false;
      state.planRunningId = '';
      state.planPaused = false;
    }

    // 标签页也收掉。走 dropPlanTab，不再问一次「有未保存的改动」——
    // 上一步的删除确认问的就是这个
    const tab = state.planTabs.find((t) => t.planId === planId);
    if (tab) dropPlanTab(tab.id);
  });
}

/**
 * 从接口树里挑接口加进方案：每个挑中的复制一份当步骤，追加在末尾。
 *
 * @param {string[]} requestIds
 */
export function addStepsToPlan(requestIds) {
  const draft = planDraft.value;
  if (!draft) return;
  if (!draft.steps) draft.steps = [];

  const before = draft.steps.length;
  (requestIds || []).forEach((requestId) => {
    const source = allRequests.value.find((r) => r.id === requestId);
    if (source) draft.steps.push(blankStep(source, requestId));
  });

  // 跳到刚加进来的第一步并把它摊开 —— 加完总得配点什么，省一次点击。
  // 视图要回到「步骤」：这一步是在那个列表里摊开的，停在数据 / 报告页会看不到
  if (draft.steps.length > before) {
    state.activeStepId = draft.steps[before].id;
    state.stepView = 'steps';
  }

  // 加完就关掉挑接口那个弹层：它是「挑一次、加一批」的动作，事办完了还杵在那儿，
  // 得再点一次「取消」才能看到刚加的步骤 —— 而这一步多半正是接着要做的事
  closeStepPicker();
}

/**
 * 换一份测试数据。数据是方案级的，见 runPlan 里对「按行重复」的说明。
 *
 * 顺手把「只跑前 N 行」清掉：那个数字是针对上一份数据的，换了数据还留着
 * 只会让人少跑了几百行却不知道为什么。
 */
export function setPlanData(data) {
  const draft = planDraft.value;
  if (!draft) return;
  draft.data = data;
  draft.dataLimit = 0;
}

export function clearPlanData() {
  const draft = planDraft.value;
  if (!draft) return;

  // 清空是不可逆的（导进来的 CSV、手敲的一整张表都会没），必须先问一句
  const rows = (draft.data && draft.data.rows && draft.data.rows.length) || 0;
  askConfirm(
    '清空测试数据',
    rows
      ? `确定清空这张表吗？${rows} 行数据会一起删掉，且不可恢复。`
      : '确定清空这张表吗？',
    () => {
      draft.data = null;
      draft.dataLimit = 0;
    },
    // 不写「确认删除」：它不是删一条，是清空整张表。破坏性动作的确认按钮
    // 一律用中性的「确定」——把动词写在标题和正文里（「清空测试数据」），
    // 按钮上不需要再重复一遍
    '确定'
  );
}

/** 手动新建一张空表：两列一行，够开个头；列名和单元格都是能改的 */
export function createPlanData() {
  setPlanData({ name: '手动填写', columns: ['列1', '列2'], rows: [['', '']] });
}

/** 这次只跑前多少行。0 = 全部 */
export function planDataLimit(plan) {
  const n = Math.floor(Number(plan?.dataLimit));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 数据行作用范围。老方案没这个字段 → 'step'，行为完全不变 */
export function planDataScope(plan) {
  return plan?.dataScope === 'round' ? 'round' : 'step';
}

/**
 * 这次运行真正要跑的数据行。
 *
 * 「只跑前 N 行」是给调试用的：200 行要跑三分钟，改了一处先跑 10 行看看。
 * 超出行数时按全部算 —— 填了 999 还当成 999 行，进度条会显示成跑不完。
 */
/** 方案运行引擎要用「这一轮实际跑哪些行」，见 planRunner.runPlan */
export function planDataRows(plan) {
  const rows = plan?.data?.rows || [];
  const limit = planDataLimit(plan);
  return limit ? rows.slice(0, limit) : rows;
}

export function setPlanDataLimit(value) {
  const draft = planDraft.value;
  if (!draft) return;
  const n = Math.floor(Number(value));
  draft.dataLimit = Number.isFinite(n) && n > 0 ? n : 0;
}

/** 导入一份 CSV 当测试数据。解析交给 csv.js，这里只管读文件和报错。 */
export async function importPlanData(file) {
  if (!file || !planDraft.value) return;
  try {
    const { columns, rows, duplicates } = parseCsv(await file.text());
    if (!columns.length) {
      askAlert('这个文件读不出内容', '没有解析到任何列。确认一下是逗号 / 分号分隔的 CSV。');
      return;
    }
    setPlanData({ name: file.name, columns, rows });
    if (duplicates.length) {
      askAlert(
        '有重复的列名',
        `${[...new Set(duplicates)].join('、')} 出现了不止一次，已自动加序号区分（如 ${duplicates[0]}_2）。\n` +
          '接口里取值要用改过之后的名字。'
      );
    }
  } catch (e) {
    askAlert('导入失败', e?.message || String(e));
  }
}

/** 右侧切到 步骤 / 测试数据 / 报告。 */
export function setStepView(view) {
  state.stepView = view;
}

/** 方案里的步骤。就一份列表 —— 前置 / 后置两段已经并进主流程了 */
function planSteps(plan) {
  return plan?.steps || [];
}

/**
 * 按 id 找一步。
 *
 * 勾选 / 删除 / 同步都是「按 id 认步」，调用方不用说明它在哪儿 ——
 * 过去要传「在哪一段」，漏传一次就改错地方。
 */
function findStep(stepId) {
  const draft = planDraft.value;
  const index = planSteps(draft).findIndex((s) => s.id === stepId);
  return index < 0 ? null : { index, step: draft.steps[index] };
}

export function removeStep(stepId) {
  const draft = planDraft.value;
  if (!draft) return;
  const found = findStep(stepId);
  if (!found) return;

  draft.steps.splice(found.index, 1);

  // 删掉的正是当前这一步，就顺势落到原位置那一步上，和关标签页一个道理。
  // 右侧要是空着，人会以为整个方案都空了
  if (state.activeStepId === stepId) {
    const next = draft.steps[found.index] || draft.steps[found.index - 1] || null;
    state.activeStepId = next ? next.id : '';
  }
}

export function toggleStep(stepId) {
  const found = findStep(stepId);
  if (found) found.step.enabled = !found.step.enabled;
}

/**
 * 改某一步的循环次数。
 *
 * 1 = 执行一次；填 N = 每一遍执行 N 次（1~999，不能为 0 也不能无限执行）。
 * 留空按 1 算。非法值只返回错误文案、不改草稿 —— 界面把文案显示在输入框旁边。
 * 写进草稿后由草稿 watch 自动标「未保存」，点保存才落盘。
 *
 * @returns {string} 错误文案，空串 = 成功
 */
export function setStepRepeat(stepId, value) {
  const found = findStep(stepId);
  if (!found) return '';
  const raw = String(value ?? '').trim();
  if (raw === '') {
    found.step.repeat = 1;
    return '';
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_REPEAT) {
    return `循环次数填 1~${MAX_REPEAT} 的整数`;
  }
  found.step.repeat = n;
  return '';
}

/**
 * 一次删掉多步。
 *
 * 单步删除是不问的 —— 删错了再挑一次就行。批量不一样：二十步删掉要重新挑
 * 二十次，所以先问一句，而且把数字写进问题里。
 */
export function removeSteps(stepIds) {
  const draft = planDraft.value;
  if (!draft) return;

  const ids = new Set(stepIds);
  const doomed = planSteps(draft).filter((s) => ids.has(s.id));
  if (!doomed.length) return;

  askConfirm(
    '删除步骤',
    `确定删掉这 ${doomed.length} 步吗？项目里的接口不动。`,
    () => {
      draft.steps = draft.steps.filter((s) => !ids.has(s.id));

      // 摊开着的那一步被删掉了，就落到还剩的第一步上。
      // 右侧要是空着，人会以为整个方案都空了
      if (ids.has(state.activeStepId)) {
        state.activeStepId = draft.steps[0]?.id || '';
      }
    }
  );
}

/** 拖拽排序。数组内的移动，直接用 splice 换位置。 */
export function moveStep(from, to) {
  const steps = planDraft.value?.steps;
  if (!steps || from === to) return;
  if (from < 0 || from >= steps.length || to < 0 || to >= steps.length) return;
  const [moved] = steps.splice(from, 1);
  steps.splice(to, 0, moved);
}

/** 单步同步：拿项目里那个请求的最新版覆盖这一步。 */
export function syncStep(stepId) {
  const found = findStep(stepId);
  const source = findStepSource(found?.step);
  if (found && source) {
    found.step.request = clone(source);
    // 顺手把失效的 sourceId 修过来：下次按 id 就能直接认到
    found.step.sourceId = source.id;
  }
}

/** 整体同步：所有还能找到源头的步骤都拉一遍。 */
export function syncAllSteps() {
  const draft = planDraft.value;
  if (!draft) return;
  planSteps(draft).forEach((step) => {
    const source = findStepSource(step);
    if (source) {
      step.request = clone(source);
      // 顺手把失效的 sourceId 修过来：下次按 id 就能直接认到
      step.sourceId = source.id;
    }
  });
}

/**
 * 换方案的运行环境：账号跟着切到那个环境的第一个，和外面 selectEnv 一个道理。
 *
 * 注意：只写**会话级**覆盖（state.planEnvOverride），不碰 draft。环境和账号是
 * 「这次跑用哪个」的临时选择，不该被存进方案、也不该让标签页变「未保存」——
 * 刷新页面就回到方案自己的默认配置。真正要落盘的环境在 plan.envId 里。
 */
export function setPlanEnv(envId) {
  state.planEnvOverride = envId;
  // 只在本项目里找：方案不该切到别的项目的环境上去（账号权限、baseUrl 都不是一套）
  const env = projectEnvironments.value.find((e) => e.id === envId);
  state.planUserOverride = env?.users?.[0]?.id || '';
}

export function setPlanUser(userId) {
  state.planUserOverride = userId;
}

/**
 * 某一步挂了怎么办：stop 停下（默认）/ continue 继续跑完。
 *
 * 默认「继续跑完」：一轮就能把问题看全 —— 十二步挂在第三步，不至于后面九步
 * 压根跑不到。老方案没这个字段也走这条。
 */
export function setPlanOnError(mode) {
  // 是方案自己的设置：写进草稿，点「保存」才落盘
  if (planDraft.value) planDraft.value.onError = mode === 'continue' ? 'continue' : 'stop';
}

/**
 * 并发上限，20。
 *
 * 并发由后端执行引擎实际调度（backend/engine/plan_runner.py 的 MAX_CONCURRENCY），
 * 前端不再受浏览器同源 6 连接的限制：任务在后端跑，刷新页面也继续。
 */
export const MAX_CONCURRENCY = 20;

/** 方案的并发数，夹在 1..MAX_CONCURRENCY。老方案没这个字段 → 1（= 原来的串行） */
export function planConcurrency(plan) {
  const n = Math.floor(Number(plan?.concurrency));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_CONCURRENCY, n);
}

/** 两次发起之间至少等多少毫秒。老方案没这个字段 → 0，不限速 */
export function planInterval(plan) {
  const ms = Math.floor(Number(plan?.intervalMs));
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/** 重试次数上限。填 999 也不会真有人等，夹住免得一个输入框把整轮拖死 */
export const MAX_RETRY = 5;

/**
 * 某一步发失败后重试几次。
 *
 * **默认 2，和并发 / 间隔不一样 —— 这里默认值不是「关」。**
 * 一次网络抖动毁掉一整轮，代价太大，所以默认开着。想关就填 0。
 *
 * 填的是**重试次数**，不是总次数：填 2 = 首发 1 次 + 重试 2 次 = 一共发 3 次。
 * 触发条件是「这一步没成」—— 连不上、超时、状态码 ≥ 400、断言不过，都算，
 * 见 sendStep。被手动叫停不算失败，不重试。
 */
export function planRetry(plan) {
  const n = Math.floor(Number(plan?.retry));
  if (!Number.isFinite(n) || n < 0) return 2;
  return Math.min(MAX_RETRY, n);
}

/** 方案自己的请求超时（毫秒）。0 = 用全局设置里那个 30 秒 */
export function planTimeoutMs(plan) {
  const ms = Math.floor(Number(plan?.timeoutMs));
  return Number.isFinite(ms) && ms > 0 ? Math.min(600000, ms) : 0;
}

/** 两次重试之间先歇一下，别把一个本来就不舒服的服务端打得更死 */
export const RETRY_GAP_MS = 400;

/**
 * 方案自己的变量表，摊平成 { 名: 值 }。
 *
 * 这是方案唯一**可写**的一份数据。环境 / 账号对方案来说是只读的 —— 跑一次
 * 测试就悄悄改掉手配的环境变量，是最不该有的副作用；方案要自己的东西，
 * 就放这儿，和别处隔离。
 */
export function planVarMap(plan) {
  const out = {};
  (plan?.vars || []).forEach((v) => {
    if (v.enabled === false) return;
    const key = String(v.key || '').trim();
    if (key) out[key] = v.value ?? '';
  });
  return out;
}

/**
 * 换掉整个方案变量表。
 *
 * 整表收而不是逐行增删：键值表格本来就是整表提交的（改一个字也发一份新数组），
 * 两边形状一致，不用维护两套更新方式。
 */
export function setPlanVars(rows) {
  if (planDraft.value) planDraft.value.vars = (rows || []).map((r) => ({ ...r }));
}

/**
 * 改运行设置：并发 / 间隔 / 重试 / 超时 / 数据行作用范围。
 *
 * 写进**方案草稿**，和步骤、测试数据一样，点「保存」才落盘。
 *
 * 这里以前是会话级临时覆盖（改完刷新就没了），结果是：方案的数据结构里有这几个
 * 字段、界面上也有输入框，但**没有任何路径能把它写进去** —— 用户每次跑都得重设
 * 一遍。节奏参数本来就是方案的一部分，跟「这次跑用哪个环境」不是一回事。
 *
 * 传哪些就改哪些。几个值都在这里夹到合法范围 —— 界面上的输入框可以随便敲，
 * 但落进方案的一定是能跑的。
 */
export function setPlanRunOptions({ concurrency, intervalMs, retry, timeoutMs, dataScope } = {}) {
  const draft = planDraft.value;
  if (!draft) return;
  if (dataScope !== undefined) draft.dataScope = dataScope === 'round' ? 'round' : 'step';
  /**
   * 空串 / 非法值 = 「清掉这一项」，回落到默认（各 plan* 函数里的兜底）；
   * 给个数字才写进方案，并在这里夹到合法范围。
   */
  const setNum = (key, raw, clamp) => {
    if (raw === undefined) return;
    if (raw === '' || raw === null) {
      delete draft[key];
      return;
    }
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n)) {
      delete draft[key];
      return;
    }
    draft[key] = clamp(n);
  };
  setNum('concurrency', concurrency, (n) => Math.min(MAX_CONCURRENCY, Math.max(1, n)));
  setNum('intervalMs', intervalMs, (n) => (n > 0 ? n : 0));
  setNum('retry', retry, (n) => Math.min(MAX_RETRY, Math.max(0, n)));
  // 上限 10 分钟：再长就不像「超时」了，更像挂在那儿不动
  setNum('timeoutMs', timeoutMs, (n) => (n > 0 ? Math.min(600000, n) : 0));
}

/**
 * 点某一步 —— 设置「现在摊开的是哪一步」。
 *
 * 折叠由 PlanView 负责：它算好要摊开哪一行，再把结果发过来（同一行再点一次
 * 就发空）。这里只负责记下来，自己不去翻面 —— 否则「点一下」到底是开还是关，
 * 取决于调用方已经点过几次，两处状态各算各的，迟早对不上。
 */
export function selectStep(stepId) {
  state.activeStepId = stepId;
}

/** 打开「从接口树添加接口」。挑完统一加进方案的主流程步骤。 */
export function openStepPicker() {
  if (!planDraft.value) return;
  state.stepPickerOpen = true;
}

export function closeStepPicker() {
  state.stepPickerOpen = false;
}

/**
 * 手动加一个空白步骤。
 *
 * 「从接口树添加接口」是照着接口树里已有的复制一份；但常常这一步是刚想出来的、
 * 接口树里还没有，得能空着手起个头。加完直接把它摊开，接着就能写。
 *
 * 和「从接口树添加」同一个入口，手动加的空白步骤也进主流程。
 */
export function addBlankStep() {
  const draft = planDraft.value;
  if (!draft) return;

  closeStepPicker();

  // 先要个名字：步骤名是从接口带过来的，手动加的没有源头，不给个命名的地方，
  // 这一行就会一直挂着个「新建请求」，列表里认不出谁是谁
  askInput('手动写入接口', '给这个接口起个名字（加到方案步骤）：', '接口名称', '', (name) => {
    if (!draft.steps) draft.steps = [];
    const step = blankStep(blankRequest(), '');
    step.request.name = (name || '').trim() || '新接口';

    draft.steps.push(step);
    state.activeStepId = step.id;
    state.stepView = 'steps';
  }, '添加');
}

