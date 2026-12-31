// ---------------------------------------------------------------------------
// 公共脚本：项目级脚本库与请求的引用 / 草稿
//
// 脚本体存在项目上，请求只记 id + 一份本地草稿；保存写回本体并同步所有引用。
// ---------------------------------------------------------------------------
import { computed } from 'vue';
import { scriptSourceOf } from '../scriptSource.js';
import { declsOfExtracts, declsOfScript } from '../varCatalog.js';
import { state, uid } from './base.js';
import { activeProject, allRequests, askConfirm, askInput } from './core.js';
import { reloadProject, reportWriteError, syncSeq } from './persist.js';
import * as repo from './repo.js';
import { quietDraftEdit } from './tabState.js';

// ------------------------------- 公共脚本 -------------------------------
//
// 一段 HMAC 签名、一个通用的 token 提取，本来每个接口的前置 / 后置脚本里都要抄一遍。
// 这里把它抽成项目级的「公共脚本」：脚本体存在项目上，请求记一个 id + 一份本地草稿。
//
// **改一次，所有引用一起变**是这件事的意义 —— 所以保存时写的是库里的本体，
// 再把所有引用的草稿同步过去；草稿只是「没保存的编辑先放这儿」，不是各改各的副本。

/** 当前项目的公共脚本库。老存档没有这个字段，兜一个空数组。 */
export const publicScripts = computed(() => activeProject.value?.publicScripts || []);

/** 这个请求在指定位置引用了哪份公共脚本；没引用（或已被删）给 null。 */
export function publicScriptOf(request, phase = 'pre') {
  const id = request && (phase === 'post' ? request.postScriptId : request.preScriptId);
  if (!id) return null;
  return publicScripts.value.find((s) => s.id === id) || null;
}

/**
 * 一个请求在某个位置真正要跑的脚本。
 *
 * 一个框、两个来源，二选一：
 *   · 引用了公共脚本 → request.scriptDrafts 里那份草稿（检出时从库复制的，可能改过）
 *   · 没引用 → request.script / afterScript，本接口自己写的
 *
 * 两边**各存各的字段**：选公共脚本不会动自定义那段，切回「自定义」原样还在。
 * 返回空串表示没有要跑的脚本。发送、单独运行、跑方案三条执行链都必须走这里，
 * 否则「点运行跑的和发送跑的不是同一段」。
 */
export function scriptOf(request, phase = 'pre') {
  return scriptSourceOf(request, phase, publicScripts.value);
}

/**
 * 整个项目的变量声明：哪些脚本 / 提取会写出哪些名字。
 *
 * 派生，不落盘 —— 脚本改了、删了，声明自然跟着变，不会出现「库里改了名，
 * 别处还挂着一个永远产不出的旧声明」。扫的是 `scriptOf`（真正会跑的那段），
 * 所以公共脚本的本地草稿也算数，不是只认库里那份本体。
 *
 * 公共脚本库也整体扫一遍，`phase` 记成 `any`：没被插进任何请求时，
 * 它到底是发送前跑还是响应后跑还不知道，不能假装它是前置的。
 *
 * 这是给「其他地方引用脚本写入的变量」用的：在 B 请求里写 {{token}}，
 * 目录能说出它由「登录 · 前置脚本」产出，而不是当成一个没配的变量。
 */
export const projectVarDecls = computed(() => {
  const out = [];
  const seen = new Set();
  const push = (decl) => {
    const key = [decl.name, decl.phase, decl.kind, decl.label].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    out.push(decl);
  };

  (allRequests.value || []).forEach((request) => {
    const name = request.name || '未命名请求';
    [
      ['pre', 'before', '前置脚本'],
      ['post', 'after', '后置脚本'],
    ].forEach(([phase, at, suffix]) => {
      const text = scriptOf(request, phase);
      if (!String(text || '').trim()) return;
      const pub = publicScriptOf(request, phase);
      const label = pub
        ? `公共脚本「${pub.name}」· ${name}${phase === 'pre' ? '前置' : '后置'}`
        : `${name} · ${suffix}`;
      // ref = 产出请求的 id：告示里的变量名点了能跳到「去跑它」的地方
      declsOfScript(text, { phase: at, label, ref: request.id }).forEach(push);
    });
    declsOfExtracts(request, { label: `${name} · 提取`, ref: request.id }).forEach(push);
  });

  (publicScripts.value || []).forEach((item) => {
    declsOfScript(item.script, { phase: 'any', label: `公共脚本「${item.name}」` }).forEach(push);
  });

  return out;
});

/**
 * 从库里「检出」一份公共脚本到当前请求。
 *
 * 只写这份脚本的草稿（scriptDrafts[id]），**不碰自定义字段** —— 这就是
 * 「公共脚本和自定义脚本数据不混」的那条线。草稿按 id 存：切到自定义脚本
 * 看一眼再切回来，没保存的编辑还在；换到另一份才装另一份的内容。
 * 选空只清 id，草稿和自定义字段都原地留着 —— 「取消引用」不该删任何内容。
 */
export function checkoutPublicScript(request, id, phase = 'pre') {
  if (!request) return false;
  const idField = phase === 'post' ? 'postScriptId' : 'preScriptId';
  request[idField] = id || '';
  if (!id) return true;
  const item = publicScripts.value.find((s) => s.id === id);
  if (!item) return false;
  if (!request.scriptDrafts || typeof request.scriptDrafts !== 'object') request.scriptDrafts = {};
  const library = String(item.script || '');
  const current = request.scriptDrafts[id];
  /*
   * 草稿缺失，或草稿是一段空白、库里却有内容时，都用库里的内容检出。
   *
   * 老数据 / 跨标签页同步可能留下 `scriptDrafts[id] = ''`，而库里后来已经有内容；
   * 只认「有没有草稿」会让脚本框显示空白，同时底部还以为「左边有未保存的改动」。
   * 非空草稿不动（未保存的编辑仍然保留），库里也空就维持空白。
   */
  if (
    typeof current !== 'string' ||
    (!current.trim() && library.trim())
  ) {
    request.scriptDrafts[id] = library;
  }
  return true;
}

/**
 * 把当前脚本框的内容提交回公共脚本库。
 *
 * 和 savePublicScriptEdit 的区别：这里除了写库，还把所有检出同一份的请求
 * （含方案步骤里的请求副本）的**草稿**一起更新 —— 「保存到公共脚本」的语义
 * 就是让所有引用它的人都用上这一版，否则别的请求还拿着旧草稿，看着像没保存上。
 * 自定义字段一个字都不碰。
 */
export async function commitPublicScript(id, script) {
  const item = publicScripts.value.find((s) => s.id === id);
  if (!item) return false;
  const text = String(script || '');
  let res;
  try {
    // 后端在单个事务里更新脚本本体 + 所有引用请求与方案步骤副本的草稿（syncDrafts），
    // 不再前端逐个 PUT（中途失败一半更新一半）。rev 冲突会整体 409 回滚。
    res = await repo.updateScript(id, { script: text, baseRev: item.rev, syncDrafts: true });
  } catch (e) {
    reportWriteError(e, '保存公共脚本失败');
    return false;
  }
  if (res.script) Object.assign(item, res.script);
  else item.script = text;

  const project = activeProject.value;
  if (!project) {
    syncSeq(res.seq);
    return true;
  }
  const latestScript = item.script;
  const sync = (r) => {
    if (!r) return false;
    if (r.preScriptId !== id && r.postScriptId !== id) return false;
    if (!r.scriptDrafts || typeof r.scriptDrafts !== 'object') r.scriptDrafts = {};
    r.scriptDrafts[id] = latestScript;
    return true;
  };
  (project.requests || []).forEach((r) => sync(r));
  (project.plans || []).forEach((plan) => {
    (plan.steps || []).forEach((step) => sync(step && step.request));
  });
  // 对齐后端同步时推升过的行级 rev（避免下一轮自动保存拿旧 rev 撞 409）
  (Array.isArray(res.requests) ? res.requests : []).forEach((fresh) => {
    const local = (project.requests || []).find((r) => r.id === fresh.id);
    if (local && typeof fresh.rev === 'number') local.rev = fresh.rev;
  });
  (Array.isArray(res.plans) ? res.plans : []).forEach((fresh) => {
    const local = (project.plans || []).find((p) => p.id === fresh.id);
    if (local && typeof fresh.rev === 'number') local.rev = fresh.rev;
  });
  // 开着的标签页手里是独立 draft：草稿里的 scriptDrafts 和基准也要跟上，
  // 否则别的标签页仍执行旧脚本，点保存还会拿旧 planRev / baseRev 撞 409。
  const syncTabDraft = (draft) => {
    if (!draft || (draft.preScriptId !== id && draft.postScriptId !== id)) return;
    if (!draft.scriptDrafts || typeof draft.scriptDrafts !== 'object') draft.scriptDrafts = {};
    draft.scriptDrafts[id] = latestScript;
  };
  const syncPlanTabDraft = (draft) => {
    (draft?.steps || []).forEach((step) => syncTabDraft(step && step.request));
  };
  state.tabs.forEach((tab) => {
    quietDraftEdit(tab, syncTabDraft);
    if (tab.baseline) syncTabDraft(tab.baseline);
  });
  state.planTabs.forEach((tab) => {
    quietDraftEdit(tab, syncPlanTabDraft);
    if (tab.baseline) syncPlanTabDraft(tab.baseline);
  });
  syncSeq(res.seq);
  return true;
}

/**
 * 一份空公共脚本。scope 只留作老存档兼容，界面不再按前置 / 后置区分，
 * 一律当通用处理；内容由调用方给，不预置示例 —— 猜不出来该写什么。
 */
function blankPublicScript(name, scope, script = '') {
  return { id: 'ps-' + uid(), name: name || '新建公共脚本', scope, script };
}

/**
 * 新建一份公共脚本，返回它（界面拿到 id 后自己去引用）。
 *
 * 不在这里改请求：同一份库可能被项目页、别的地方调用，谁引用谁负责写 id。
 */
export async function createPublicScript({ name, scope = 'both', script = '' } = {}) {
  const project = activeProject.value;
  if (!project) return null;
  if (!Array.isArray(project.publicScripts)) project.publicScripts = [];
  const item = blankPublicScript((name || '').trim(), scope, script);
  try {
    const res = await repo.createScript(project.id, item);
    const saved = res.script || res.publicScript || item;
    const live = activeProject.value;
    if (!live) return null;
    if (!Array.isArray(live.publicScripts)) live.publicScripts = [];
    live.publicScripts.push(saved);
    syncSeq(res.seq);
    return saved;
  } catch (e) {
    reportWriteError(e, '新建公共脚本失败');
    return null;
  }
}

/**
 * 提交一次编辑：把草稿写回库里那一份。
 *
 * 编辑时界面上改的是草稿（取消就丢），只有点「保存」才走这里。写回的是库里
 * 那一份本体，所以所有引用它的接口下一次执行一起变 —— 引用语义全靠这一点。
 * 不在这里动请求：引用 id 一直留在请求自己身上。
 */
export async function savePublicScriptEdit(id, patch = {}) {
  const item = publicScripts.value.find((s) => s.id === id);
  if (!item) return false;
  const body = { baseRev: item.rev };
  if (patch.name !== undefined) body.name = patch.name;
  if (patch.scope !== undefined) body.scope = patch.scope;
  if (patch.script !== undefined) body.script = patch.script;
  try {
    const res = await repo.updateScript(id, body);
    if (res.script) Object.assign(item, res.script);
    syncSeq(res.seq);
    return true;
  } catch (e) {
    reportWriteError(e, '保存公共脚本失败');
    return false;
  }
}

export function renamePublicScript(id) {
  const item = publicScripts.value.find((s) => s.id === id);
  if (!item) return;
  askInput('重命名公共脚本', '新名字：', '公共脚本名称', item.name, async (name) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    try {
      const res = await repo.updateScript(id, { name: trimmed, baseRev: item.rev });
      if (res.script) Object.assign(item, res.script);
      else item.name = trimmed;
      syncSeq(res.seq);
    } catch (e) {
      reportWriteError(e, '重命名公共脚本失败');
    }
  }, '保存');
}

/**
 * 删掉一份公共脚本。
 *
 * 引用它的接口不跟着删，只是回到「不引用」—— 但这件事必须说清楚：删完之后
 * 那些位置就少跑一段脚本，界面上还看不出来。所以确认框里点名还有几处在用。
 */
export function removePublicScript(id) {
  const project = activeProject.value;
  const item = publicScripts.value.find((s) => s.id === id);
  if (!project || !item) return;

  // 项目里的请求、方案步骤里的请求副本，都存着引用 id
  const refs = [];
  (project.requests || []).forEach((r) => {
    if (r.preScriptId === id || r.postScriptId === id) refs.push(r);
  });
  (project.plans || []).forEach((plan) => {
    (plan.steps || []).forEach((step) => {
      const r = step && step.request;
      if (r && (r.preScriptId === id || r.postScriptId === id)) refs.push(r);
    });
  });

  askConfirm(
    '删除公共脚本',
    refs.length
      ? `「${item.name}」还有 ${refs.length} 处在引用，删掉之后这些位置的脚本框会变空、不再执行它。确定删除？`
      : `确定删除公共脚本「${item.name}」吗？`,
    async () => {
      try {
        // 后端在同一事务里删脚本并清掉请求 / 方案步骤里的引用
        await repo.deleteScript(id, item.rev);
      } catch (e) {
        reportWriteError(e, '删除公共脚本失败');
        return;
      }
      // 重拉项目整包：引用断开、方案步骤与 rev 都是后端算好的
      await reloadProject(project.id);
      const unlink = (r) => {
        if (!r) return;
        if (r.preScriptId === id) r.preScriptId = '';
        if (r.postScriptId === id) r.postScriptId = '';
        if (r.scriptDrafts && typeof r.scriptDrafts === 'object') delete r.scriptDrafts[id];
      };
      const unlinkPlan = (plan) => {
        if (!plan) return;
        (plan.steps || []).forEach((step) => unlink(step && step.request));
      };
      // 开着标签页时编辑的是 draft，不跟着断，点保存又会把悬空 id 写回存档
      state.tabs.forEach((tab) => {
        // 断掉悬空引用不是用户的编辑：草稿两边一起走（见 quietDraftEdit）
        quietDraftEdit(tab, unlink);
        unlink(tab.baseline);
      });
      state.planTabs.forEach((tab) => {
        quietDraftEdit(tab, unlinkPlan);
        unlinkPlan(tab.baseline);
      });
    }
  );
}

