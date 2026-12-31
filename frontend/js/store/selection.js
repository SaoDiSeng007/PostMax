// ---------------------------------------------------------------------------
// 批量勾选：勾了哪些请求 / 目录
//
// 勾选是项目级的会话状态（不落盘）。读的时候顺手对账，滤掉已经不存在的 id，
// 写入那边就不用到处补清理。
// ---------------------------------------------------------------------------
import { computed } from 'vue';
import { applyPick, toggleOne } from '../pickScope.js';
import { state } from './base.js';
import { activeProject, allRequests } from './core.js';

// ------------------------------- 批量勾选 -------------------------------

/**
 * 眼下有效的勾选（读的那一份）。
 *
 * 顺手对一次账：单个删除、批量删除、导入替换、换项目之后，原始数组里会留下
 * 已经不存在的 id —— 不过滤的话「已选 N」虚高，删除确认框里的数字也是错的。
 * 放在读取这一侧，写入那边就不用到处补清理。
 */
export const pickedRequestIds = computed(() => {
  const alive = new Set(allRequests.value.map((r) => r.id));
  return state.pickedRequestIds.filter((id) => alive.has(id));
});

/** 勾选的目录（读的那份）：目录没了（删掉 / 换项目）就自动滤掉，不用到处补清理 */
export const pickedDirIds = computed(() => {
  const alive = new Set((activeProject.value?.dirs || []).map((d) => d.id));
  return state.pickedDirIds.filter((id) => alive.has(id));
});

/** 整批勾上 / 移出勾选（「全选」、整目录勾选、未分组那一格走它） */
export function pickRequests(ids, checked) {
  state.pickedRequestIds = applyPick(state.pickedRequestIds, ids, checked);
}

/** 空目录的勾选框：勾 / 取消的是目录本身（会连子目录与请求一起算进删除范围） */
export function toggleDirSelfPick(id, checked) {
  state.pickedDirIds = applyPick(state.pickedDirIds, [id], checked);
}

/** 单条勾 / 取消 */
export function toggleRequestPick(id) {
  state.pickedRequestIds = toggleOne(state.pickedRequestIds, id);
}

/** 清空勾选：批量操作做完、拖完、点「取消」 */
export function clearPickedRequests() {
  state.pickedRequestIds = [];
  state.pickedDirIds = [];
}

