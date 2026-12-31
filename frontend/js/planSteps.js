// ---------------------------------------------------------------------------
// 方案的步骤：纯判断，不碰状态、不碰 DOM
//
// 抽出来是因为「哪些步骤按数据行重复」是这套自动化最核心、也最容易出错的一条
// 规则 —— 之前它混在 runPlan 那几百行里，既没法单独看，也没法测。它出错的
// 方式还特别安静：某一个接口被多调了几十遍，或者一个本该按行跑的步骤只跑了一次。
// ---------------------------------------------------------------------------
import { collectVarNames } from './api.js';
import { varNamesOfScript } from './varCatalog.js';
import { scriptSourceOf } from './scriptSource.js';

/** 步骤循环次数上限，与后端 backend/engine/plan_steps.py 的 MAX_REPEAT 同口径 */
export const MAX_REPEAT = 999;

/**
 * 步骤的循环次数：1~999 的整数，缺失 / 非法按 1（对应后端 step_repeat）。
 * 界面保存时会拦非法值，这里只是读旧方案（没有 repeat 字段）和手改数据时兜底。
 */
export function stepRepeat(step) {
  const raw = step?.repeat;
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return 1;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_REPEAT, n);
}

/**
 * 这一段真正会跑的脚本（与 store.scriptOf 同一份 scriptSourceOf 规则）。
 *
 * 引用了公共脚本：草稿优先，草稿缺失时取 publicScripts 库里的本体；
 * 依赖分析传 publicScripts 才能看到真正要跑的那段 {{列名}} / env.set。
 */
export function scriptTextOf(request, phase = 'pre', publicScripts = []) {
  return scriptSourceOf(request, phase, publicScripts);
}

/**
 * 一个请求里所有可能写 {{变量}} 的文本。
 *
 * 抽在一处，是因为「哪些字段算用到了变量」曾经有两个实现（执行引擎一份、
 * 接口编辑器一份），字段列表还不一样：一个含 bodyForm 不含 pathParams，
 * 另一个反过来 —— 于是「这一步依不依赖数据」和「有没有变量漏配」各说各话。
 *
 * @param {Object} request
 * @param {{enabledOnly?: boolean, publicScripts?: Array}} [options] enabledOnly 只看启用的
 *   params / headers（编辑器判断「漏配」时按这个算）；publicScripts 用于缺草稿时解析公共脚本本体。
 * @returns {string[]}
 */
export function requestVarTexts(request, { enabledOnly = false, publicScripts = [] } = {}) {
  const r = request || {};
  const keep = (rows) => (rows || []).filter((x) => !enabledOnly || x.enabled);
  return [
    r.url,
    // 路径参数的值也能写 {{变量}}，而且它属于 URL 那一部分。
    // finalUrl 就是「先填路径参数、再做变量替换」，漏掉这一段的话，
    // 靠 {{列名}} 决定数据依赖的那一步会被误判成「不依赖数据」
    ...keep(r.pathParams).flatMap((p) => [p.key, p.value]),
    ...keep(r.params).flatMap((p) => [p.key, p.value]),
    ...keep(r.headers).flatMap((h) => [h.key, h.value]),
    r.body,
    ...keep(r.bodyForm).flatMap((f) => [f.key, f.value]),
    // 前置 / 后置脚本：引用了公共脚本时看真正会跑的那段（草稿或库本体），
    // 后置里的 {{变量}} 也算这一步的引用 —— 漏了它，只用在后置脚本里的
    // 数据列会被判成「这步不依赖数据」
    scriptTextOf(r, 'pre', publicScripts),
    scriptTextOf(r, 'post', publicScripts),
  ].filter((v) => v !== undefined && v !== null);
}

/** 一个请求引用到的全部变量名（去重、保持出现顺序） */
export function requestVarNames(request, options) {
  return collectVarNames(requestVarTexts(request, options).join('\n'));
}

/**
 * 这一步依不依赖测试数据：请求里引用了任一数据列。
 *
 * 注意列名可以是非 ASCII（中文表头很常见），所以变量名的识别必须和替换用的
 * 那一份一致 —— 这里走 collectVarNames，它用的是 vartoken.js 里带 u 标志的
 * 正则，天然对得上。
 */
export function usesData(step, columns, publicScripts = []) {
  const cols = columns || [];
  if (!cols.length) return false;
  return requestVarNames(step?.request, { publicScripts }).some((v) => cols.includes(v));
}

/**
 * 这一步算不算通过。
 *
 * 两个判据，**缺一不可**：
 *
 *   1. HTTP 状态码 ≥ 400 —— 服务端自己说的「这个请求没成」；
 *   2. 有断言没过。
 *
 * 只认断言的话会出一个很安静的错：一个返回 500 的接口，只要没配断言（或者断言
 * 恰好只写了「状态码存在」这种），就会被标成通过。而重试逻辑**是知道它挂了的**
 * （≥ 400 会重发），于是同一轮里出现「重试了 3 次」和「这一步通过」并存，
 * 一个处处 500 的方案还能显示「全绿」。
 */
export function stepVerdict(result, assertions) {
  const status = Number(result?.status) || 0;
  if (status >= 400) return { ok: false, error: `HTTP ${status}` };
  if ((assertions || []).some((a) => !a.ok)) return { ok: false, error: '断言未通过' };
  return { ok: true, error: '' };
}

/*
 * 一个步骤跑几遍 —— 这套自动化最容易出错的一条规则，所以单独摆在这儿。
 *
 *   · 用到「逐行变化」的变量   → 每行跑一遍（几行数据就跑几遍）
 *   · 用到的全是固定值         → 整轮只跑一遍
 *
 * 「逐行变化」是**顺着变量来源往前追**出来的：
 *   · 数据表的列                                  → 逐行变
 *   · 某个「每行跑」的步骤产出的变量（提取 / 脚本）→ 逐行变，所以链条要一路追上去
 *   · 环境变量 / 方案变量 / 「只跑一遍」步骤的产出  → 固定
 *
 * 例：登录（不引用任何数据列）只跑一遍；取用户用 {{userId}}，每行跑；
 * 下单用「取用户」提取出来的 userId，它没直接引用数据列，但追得到上游，也是每行跑。
 *
 * 追不到的只有一种：脚本里动态拼出来的变量名（`env.set('t-' + i, v)`）——
 * 静态认不出，靠步骤上的手动指定兜底。
 *
 * 这里原来还有一个 splitSteps：按**位置**把步骤切成「开头跑一次 / 按数据行跑 /
 * 收尾跑一次」三段。那是位置说了算，看不见也猜不着 —— 现在改成按**依赖**判定，
 * 结论摆在步骤行上（×N / ×1），能核对也能改。
 */

/**
 * 这一步会产出哪些变量名：提取配置里的 key + 脚本里 `env.set('x', …)` 写死的那些。
 *
 * 脚本那条规则唯一一份在 varCatalog.js（变量目录也靠它）。动态拼的扫不出来，
 * 见那里对结尾 `[,)]` 的说明。
 */
export function stepProduces(step, publicScripts = []) {
  const out = new Set();
  // 提取配置里变量名存在 `to` —— 不是 key
  (step?.request?.extracts || []).forEach((e) => {
    if (e?.to) out.add(e.to);
  });
  // 前置和后置脚本都算产出：一个在发之前算，一个在响应回来之后算，
  // 对下游步骤来说都是「这一步会给出这个变量」
  [scriptTextOf(step?.request, 'pre', publicScripts), scriptTextOf(step?.request, 'post', publicScripts)].forEach((code) => {
    varNamesOfScript(code).forEach((name) => out.add(name));
  });
  return out;
}

/** 手动指定过的步骤（''/undefined = 自动判定） */
const pinned = (step) => step?.scope === 'each' || step?.scope === 'once';

/**
 * 这次运行的执行计划：哪些步骤整轮只跑一次（shared），哪些按数据行跑（perRow）。
 *
 * step（默认）：沿用 stepScopes 的判定 —— 依赖数据的按行跑，不依赖的整轮一次。
 * round：只有**手动**标成 once 的步骤才整轮一次；自动判成 once 的步骤在每一轮里
 *        跟着跑（需求③的语义是「一轮把所有接口依次跑完」）。
 *
 * 这是纯函数，好单独测；执行引擎只按它返回的分组去跑，不再自己判一遍。
 *
 * @returns {{shared:number[], perRow:number[]}}
 */
export function runSchedule(steps, columns, dataScope = 'step', publicScripts = []) {
  const scopes = stepScopes(steps, columns, publicScripts);
  const round = dataScope === 'round';
  const shared = [];
  const perRow = [];
  scopes.forEach((scope, i) => {
    const isShared = round ? steps[i]?.scope === 'once' : scope === 'once';
    (isShared ? shared : perRow).push(i);
  });
  return { shared, perRow };
}

/**
 * 「只重跑失败的」要跑哪些格子，以及每格是**本体**还是**陪跑**。
 *
 * 失败那格自己重跑没用：它要用的变量是这一轮现攒的，跑完就清了（见 runPlan 的
 * 双重清理）。所以得把它依赖的上游一起挑出来，上游还依赖上游的就继续往上追，
 * 一直追到没有依赖为止。
 *
 * 分两类标，是因为报告里要说得清「哪些是这次要修的、哪些只是来重新产出数据的」：
 * 陪跑那几步挂了不算新问题，但要是没跑起来，本体重跑也是白跑。
 *
 * @param {Object} run 上一次运行的结果
 * @param {Array} steps 这次要跑的步骤（顺序即执行顺序）
 * @param {string[]} columns 测试数据的列名
 * @param {string} [dataScope] 'step'（默认）或 'round'。round 下自动判成 once 的步骤
 *   每轮都跑、结果在行里；只有手动标 once 的才记在 -1 上。不传就是老行为。
 * @returns {Map<string, 'target'|'dep'>} key 是 `行下标:步骤下标`，整轮一遍的步骤行下标记 -1
 */
export function rerunTargets(run, steps, columns, dataScope = 'step', publicScripts = []) {
  const list = steps || [];
  const scopes = stepScopes(list, columns, publicScripts);
  const makes = list.map((s) => stepProduces(s, publicScripts));
  const round = dataScope === 'round';
  const marks = new Map();

  /** 产出这个变量的步骤（取它前面最近的一个）—— 靠后的步骤还没跑，产不出值 */
  const producerOf = (name, s) => {
    for (let j = s - 1; j >= 0; j -= 1) if (makes[j].has(name)) return j;
    return -1;
  };

  const add = (r, s, k, kind) => {
    // 整轮一遍的步骤不属于任何数据行，一律记在 -1 上（和执行时一致）。
    // round 下自动判成 once 的步骤每轮都跑，结果落在真实行上，别记成 -1。
    const shared = round ? list[s]?.scope === 'once' : scopes[s] === 'once';
    const row = shared ? -1 : r;
    // 循环次数 > 1 的步骤要认到「第几次」（r:s:k）；= 1 的保持两段 key（r:s），与后端同口径
    const repeat = stepRepeat(list[s]);
    const key = repeat > 1 ? `${row}:${s}:${k}` : `${row}:${s}`;
    const known = marks.get(key);
    // 「本体」不降级成「陪跑」；已经标过同样性质的不用再往下走一遍
    if (known === 'target' || known === kind) return;
    marks.set(key, kind);

    // 这一步要用的变量由谁产出，那个步骤也得跑 —— 否则它一开跑就是「未执行」
    requestVarNames(list[s]?.request, { publicScripts }).forEach((name) => {
      const j = producerOf(name, s);
      if (j >= 0) {
        // 上游步骤整步全部次数陪跑：下游要的是它跑完后的最终值，只跑一次序列对不上
        const upRepeat = stepRepeat(list[j]);
        for (let kk = 1; kk <= upRepeat; kk += 1) add(row, j, kk, 'dep');
      }
    });
  };

  // 上一次结果里的下标对应的是「上一次开跑时那批步骤」。跑完后用户可能插入、删除或停用了步骤，
  // 当前 list 的下标会移位：优先按 stepId（或 run.stepIds 快照）认回当前下标；已不在当前步骤里的
  // 失败记录直接跳过，不拿同位置的另一条步骤顶替。老记录没有 id 才退回旧下标（与后端保持一致）。
  const curIdMap = new Map();
  list.forEach((s, i) => {
    if (s && s.id !== undefined && s.id !== null && s.id !== '') {
      const sid = String(s.id);
      if (!curIdMap.has(sid)) curIdMap.set(sid, i);
    }
  });
  const prevIds = Array.isArray(run?.stepIds) ? run.stepIds : [];
  const resolveCurS = (oldS, rec) => {
    let sid = null;
    if (rec && rec.stepId !== undefined && rec.stepId !== null && rec.stepId !== '') {
      sid = String(rec.stepId);
    } else if (oldS >= 0 && oldS < prevIds.length && prevIds[oldS] !== undefined && prevIds[oldS] !== null && prevIds[oldS] !== '') {
      sid = String(prevIds[oldS]);
    }
    if (sid !== null) return curIdMap.has(sid) ? curIdMap.get(sid) : null;
    return oldS >= 0 && oldS < list.length ? oldS : null;
  };

  /** 这一格是第几次循环。老记录没有 loop 字段，按 1 */
  const loopOf = (rec) => {
    const k = Math.floor(Number(rec && rec.loop));
    return Number.isFinite(k) && k >= 1 ? k : 1;
  };

  // 失败的和缺数据没跑成的，都是「本体」
  (run?.shared || []).forEach((rec, oldS) => {
    if (rec && typeof rec === 'object' && (rec.status === 'failed' || rec.status === 'missing')) {
      const curS = resolveCurS(oldS, rec);
      if (curS !== null) add(-1, curS, loopOf(rec), 'target');
    }
  });
  (run?.rows || []).forEach((row, r) => {
    ((row && row.steps) || []).forEach((rec, oldS) => {
      if (rec && typeof rec === 'object' && (rec.status === 'failed' || rec.status === 'missing')) {
        const curS = resolveCurS(oldS, rec);
        if (curS !== null) add(r, curS, loopOf(rec), 'target');
      }
    });
  });

  return marks;
}

/**
 * 这一步有没有**直接**引用测试数据里的列 —— 只算 CSV / 手填的那些列。
 *
 * 和 stepScopes 是两件事，别混：
 *
 *   · stepScopes 要**顺着链条传递**（下游用上游取回来的值，就得跟着一起每行跑），
 *     那是执行的事 —— 不传递的话，下游拿到的是最后一行的值，跑出来一团乱。
 *   · 这个不传递。只用 `{{token}}`（上游取的）或环境变量的步骤，在这儿算「没用到
 *     测试数据」。步骤行上那句话说的是「我给它喂了几条数据」，不是「它会发几次
 *     请求」—— 后者去运行页看，那儿是实打实的次数。
 */
export function usesTestData(step, columns, publicScripts = []) {
  const cols = columns || [];
  if (!cols.length) return false;
  return requestVarNames(step?.request, { publicScripts }).some((name) => cols.includes(name));
}

/**
 * 每个步骤跑几遍：`'each'`（每行一遍）或 `'once'`（整轮一遍）。
 *
 * @param {Array} steps 这次要跑的步骤，顺序就是执行顺序
 * @param {string[]} columns 测试数据的列名
 * @returns {string[]} 与 steps 一一对应
 */
export function stepScopes(steps, columns, publicScripts = []) {
  const list = steps || [];
  const cols = new Set(columns || []);
  const names = list.map((s) => requestVarNames(s?.request, { publicScripts }));
  const makes = list.map((s) => stepProduces(s, publicScripts));

  // 手动指定的先落定，其余按「有没有直接引用数据列」起判
  const scope = list.map((s, i) =>
    pinned(s) ? s.scope : names[i].some((v) => cols.has(v)) ? 'each' : 'once'
  );

  /*
   * 再顺着链条往下传：引用了「某个每行跑的步骤」产出的变量，那这一步也得每行跑。
   *
   * 要迭代到不动点，不能一趟了事：A 每行跑 → B 用 A 的产出（B 也每行）→ C 用 B 的
   * 产出……一趟只往后传一格，传到链条尾巴要几趟。步骤数就是上限。
   */
  for (let round = 0; round < list.length; round += 1) {
    let changed = false;
    list.forEach((s, i) => {
      if (pinned(s) || scope[i] === 'each') return;
      const hit = names[i].some((v) =>
        list.some((other, j) => j < i && scope[j] === 'each' && makes[j].has(v))
      );
      if (hit) {
        scope[i] = 'each';
        changed = true;
      }
    });
    if (!changed) break;
  }

  return scope;
}
