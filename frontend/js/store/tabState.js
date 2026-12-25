// ---------------------------------------------------------------------------
// 标签页的脏判定与草稿同步
//
// 脏判定靠修订号（见 tabIsDirty）；侧栏改名、拖目录、删公共脚本这类
// 「不是用户编辑」的同步走 quietDraftEdit，draft 与基准一起走。
// ---------------------------------------------------------------------------
import { computed } from 'vue';
import { state } from './base.js';

/**
 * 标签页里有没有未提交的改动。
 *
 * 判定靠**修订号**：草稿每变一次 +1（watchDraft），保存时把「已存到哪一版」
 * 对齐（savedRev），脏就是两个整数不相等。
 *
 * 以前这里是每次读都 stringify 两份草稿再比字符串。请求草稿还能忍，方案草稿里
 * 挂着整张测试数据表 —— 方案页每敲一个字都要把整份方案连表序列化两遍（还得先
 * toRaw，否则 stringify 顺手把每个嵌套属性都注册成依赖，越比越慢）。攒到现在
 * 一共三处要读它（标签条圆点、侧栏脏点、关标签页前那句问），读一次贵一次。
 *
 * 换成计数之后：
 *   · 贵的活只剩「写」那一侧的深遍历 —— 不拼字符串、不分配，比 stringify 便宜；
 *   · 读的一侧只比两个整数，读多少次都不花钱；
 *   · flush: 'sync' 不是为了实时，是为了让「draft 和基准一起改」的地方
 *     （改名、挪目录、数据表同步）能在同一行里把两边对齐，不必等下一个 tick。
 *
 * 手工构造的标签页（测试里那种）没有修订号，退回现场比较 —— 语义同上。
 */
export function tabIsDirty(tab) {
  if (!tab) return false;
  if (typeof tab.draftRev === 'number') return tab.draftRev !== tab.savedRev;
  return JSON.stringify(tab.draft) !== JSON.stringify(tab.baseline);
}

/**
 * 改 draft 里那些**不该算成用户改动**的字段：侧栏改名、拖去别的目录、
 * 公共脚本被删之后把悬空引用断掉。
 *
 * 做法是「两边一起走」：这几笔让修订号 +n，那就把已存版本也 +n。原来脏的还脏
 * （用户自己没保存的改动不会被抹掉），原来干净的还干净。不能反过来直接把
 * savedRev 对齐到 draftRev —— 那会把用户真没保存的改动一并标成已存。
 */
export function quietDraftEdit(tab, mutate) {
  const before = tab.draftRev;
  mutate(tab.draft);
  tab.savedRev += tab.draftRev - before;
  // 本地整理动作（改名 / 挪目录 / 断引用）已经把服务端新 rev 写进了列表行，
  // 草稿基准版本也要跟上，否则下次保存拿旧 baseRev 误撞 409。
  // 只在这里同步：远端同步不会走 quietDraftEdit，别人的修改仍会正常 409。
  if (tab.requestId) {
    for (const p of state.projects || []) {
      const row = (p.requests || []).find((r) => r.id === tab.requestId);
      if (row && typeof row.rev === 'number') {
        tab.baseRev = row.rev;
        break;
      }
    }
  }
  if (tab.planId) {
    for (const p of state.projects || []) {
      const row = (p.plans || []).find((x) => x.id === tab.planId);
      if (row && typeof row.rev === 'number') {
        tab.planRev = row.rev;
        break;
      }
    }
  }
}

/**
 * 保存按钮能不能点。
 *
 * 新标签页一个字没改也允许保存 —— 否则建完就没法落库，
 * 只能靠先随便敲一下再撤销这种歪门邪道。
 * 抓包载入的临时标签页走横幅上的「保存到接口目录」（saveCaptureTab），
 * 编辑器里那颗保存按钮不出现，这里返回 false。
 */
export const tabCanSave = (tab) => !!tab && !tab.fromCapture && (tab.isNew || tabIsDirty(tab));
/** 侧栏用来标脏点：哪些请求还挂着未提交的改动。 */
export const dirtyRequestIds = computed(() =>
  state.tabs.filter(tabIsDirty).map((t) => t.requestId).filter(Boolean)
);

/**
 * 把某个请求的目录归属与同级次序同步进它开着的标签页（draft 和基准一起）。
 *
 * draft 是开标签页时拷出来的，揣着旧的 dirId / sort；不同步的话，之后再点保存
 * 就会拿旧 draft 把位置写回去 —— 刚拖好的位置又跳回去。基准一起改才不凭空变脏。
 */
export function syncTabPos(request) {
  const tab = state.tabs.find((t) => t.requestId === request.id);
  if (!tab) return;
  const dirId = request.dirId || '';
  const sort = typeof request.sort === 'number' ? request.sort : 0;
  quietDraftEdit(tab, (draft) => {
    draft.dirId = dirId;
    draft.sort = sort;
  });
  tab.baseline.dirId = dirId;
  tab.baseline.sort = sort;
  if (typeof request.rev === 'number') tab.baseRev = request.rev;
}

