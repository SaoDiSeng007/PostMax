// ---------------------------------------------------------------------------
// 最底层的状态容器
//
// 单独一个模块，是为了让 store / persist / planRunner 都能拿到同一份 state，
// 又不会在模块初始化时踩到 import 循环的 TDZ —— 这里不 import 任何本项目模块。
// ---------------------------------------------------------------------------
import { reactive } from 'vue';

/** 生成一个短 id。环境分组那边也要用，所以导出。 */
export const uid = () => Math.random().toString(36).slice(2, 9);
/** 深拷贝。请求是纯数据，没有函数也没有循环引用，JSON 来回一趟就够。 */
export const clone = (value) => JSON.parse(JSON.stringify(value));
/**
 * 存档格式版本，必须和 backend/storage.py 的 SCHEMA_VERSION 一致。
 *
 * 用处是认出「这份存档比本程序新」：新版本写过之后又回退到旧版本跑，旧代码读不懂
 * 新字段，随手一保存就把它们抹了 —— 所以那种情况下直接停用自动保存，只看不写。
 */
export const SCHEMA_VERSION = 2;

export const state = reactive({
  // 'projects' 项目列表页 / 'environments' 环境变量页 / 'workspace' 工作区
  view: 'projects',
  activeProjectId: '',

  nav: 'api',
  showNav: true,
  /**
   * 工作台里当前打开哪个工具（见 frontend/js/workbench.js 的清单）。
   * 空串 = 还没选过，落到清单第一个。会话状态，不落盘 —— 和 nav 一个道理。
   */
  workbenchTool: '',

  // 可拖拽尺寸（编辑区初始高度按窗口收敛，避免小窗口下溢出）
  // 左栏显示的是接口树 / 历史 / 方案列表，262 挤了点，按 1.5 倍放宽
  sidebarWidth: 393,
  /*
   * 编辑区初始高度：跟着窗口长大，而不是封死在一个常数里。
   *
   * 42% / 55% / 66% 那几版响应区都占了大头 —— 用户反馈「响应区太高」。现在 64%：
   * 编辑区是主工作面，响应区默认矮矮一条（约 220~230px），嫌矮的用户拖一下
   * 分隔条就能撑大，反过来（响应区撑满整屏、编辑区被压扁）却是每次都要手动调。
   * 关键是默认值必须**比拖拽上限低一截**：334 = 顶栏 48 + 主区上下内边距 20 +
   * 标签条 36 + 分隔带 10 + resizeBounds 给响应区保留的 170（状态行 + 页签 + 最小正文）
   * 再加 60px 余量 —— 否则一打开分隔条就顶在上限上，往下拉（编辑区变高、响应区变矮）
   * 一动不动，只有往上拉有反应。66% 那版（h-364）正好顶死在上限，就是这个坑。
   * 下限 200 和 resizeBounds 的编辑区下限同一个数：URL 栏、发送、页签永不消失。
   * 窗口继续缩由 ui.js 的 clamp 按同一套边界收敛。
   */
  editorHeight: Math.max(200, Math.min(window.innerHeight * 0.64, window.innerHeight - 334)),

  /**
   * 历史详情里请求区的高度。
   *
   * 和接口页各记各的：那边要摆标签条和整套脚本工具，这边只是回看 / 改一份请求，
   * 两份内容不一样，拖到舒服的高度自然也不一样。
   * 和接口页同一套「按窗口收敛」的公式（64%，比例同款）。
   * 兜底 316：历史页外层 chrome 比接口页少一条标签条（顶栏 48 + 主区上下
   * 内边距 20 + 详情头上那行 8 + 分隔带 10 + resizeBounds 保留 170），实测得来；
   * 同样留了 60px 余量，别顶到拖拽上限上。
   */
  historyEditorHeight: Math.max(200, Math.min(window.innerHeight * 0.64, window.innerHeight - 316)),

  /**
   * 勾选的请求 id。**项目级**：接口树本来就跨整个项目，批量移动 / 删除也该跨。
   *
   * 放在这里而不是侧栏组件里，是因为用它的有两处：侧栏树上的勾选框，
   * 以及浮在主区顶上的那条批量操作条（见 PickBar.js）。会话状态，不落盘 ——
   * 刷新之后留着一屏勾选没有意义。
   */
  pickedRequestIds: [],

  /**
   * 勾选的**目录** id。只有空目录的勾选框勾的是目录本身（非空目录那一格
   * 勾的是里面的请求，见 Sidebar 的 toggleDirPick）—— 空目录没有请求可勾，
   * 不给它个落点的话，「多选几个空目录一起删」就没法做。同样会话状态，不落盘。
   */
  pickedDirIds: [],

  // 不内置任何示例数据：装上就是白纸一张，第一次进来直接建自己的项目。
  // 早期版本在这里塞了两个示例项目和三个环境，正式使用时反而得先手动删干净。
  projects: [],

  environments: [],

  activeEnvId: '',
  activeUserId: '',
  activeRequestId: '',

  /**
   * 同步游标：本窗口已经应用到哪一号变更（后端 changes.seq）。
   * 每次本地写成功返回的 seq 直接推进它；多窗口同步从这里接着拉增量。
   */
  sync: {
    seq: 0,
  },

  /**
   * 打开的标签页。每项：
   *   { id, requestId, isNew, draft, baseline,
   *     response, error, assertionResults, scriptRun }
   *
   * `draft` 才是编辑器实际操作的那个对象；项目里那份是**已保存的真身**，
   * 只有点保存才会被写入。
   *
   * 为什么非要分成两份：自动保存盯的是整份快照，而它写的是 state。
   * 如果编辑直接落在项目里，改一个环境变量就会顺带把当前请求的未保存改动
   * 一起写进文件 —— 保存按钮看着在工作，实际白设。
   *
   * 不进 PERSISTED_KEYS：刷新后回到「没开任何标签页」，与「没保存就是没保存」一致。
   */
  tabs: [],
  activeTabId: '',

  /**
   * 自动化：打开的方案标签页、正在编哪一步、右侧切到哪一页、上次运行结果。
   *
   * 都是会话状态，刻意不持久化 —— 方案本身存在 project.plans 里，已经有归宿了。
   * 每个方案标签页各带一份草稿，编辑落在草稿上，点保存才写回 plans。
   */
  planTabs: [],
  activePlanTabId: '',
  activeStepId: '',
  /**
   * 运行设置里临时选的环境 / 账号：**会话级、不持久化**。
   * 改了它不进方案草稿、不触发「未保存」、不写盘；刷新或切方案就清零，
   * 回到方案自己的默认（plan.envId / plan.userId）。让它和并发数那些
   * 真正要落盘的设置分开：环境账号只管「这次跑用哪个」，不该被存下来。
   */
  planEnvOverride: '',
  planUserOverride: '',
  /**
   * 运行页（跑起来之后那个全屏进度页）开着没。
   *
   * 一开跑就打开 —— 一轮要跑几分钟，人得看得见跑到哪儿了、能不能停；关掉它
   * 只是回到方案编辑页，运行照旧在跑（再点工具栏那颗按钮还能打开）。
   */
  planRunPage: false,
  /**
   * 这一轮在跑、但被暂停了。给界面读的一份 —— 真身在后端任务上
   * （/api/plan-runs/<jobId> 的 paused），轮询快照回来时同步到这里。
   */
  planPaused: false,
  /** 右侧切到哪一页：步骤 / 测试数据 / 报告 */
  stepView: 'steps',
  /** 左栏收起了哪些目录。会话状态，不落盘 —— 和侧栏宽度一个道理 */
  collapsedPlanGroups: [],
  /**
   * 接口树里**点开过**哪些目录（按目录 id）。同样是会话状态。
   *
   * 记「展开的」而不是「收起的」：目录默认是折着的，这样一来新建的目录、
   * 刚导入的项目天然就是折叠状态，不用在别处补一轮初始化；
   * 展开父目录时子目录也不会跟着一起铺开 —— 一次只展开一层。
   */
  expandedDirs: [],
  /** 「未分组」那一栏展开没。默认和目录一样是折起来的，只剩一棵树，一个布尔就够 */
  expandedUngrouped: false,
  /** 步骤页三段（前置 / 步骤 / 后置）收起了哪几段。同样是会话状态 */
  collapsedPlanSections: [],
  planRun: null,
  /** 正在跑。要在这儿声明，运行时才挂上去的字段不算响应式状态 */
  planRunning: false,
  /**
   * 正在跑的是哪个方案。
   *
   * 「正在跑」必须是**按方案**的：报告页的「停止」按钮、步骤行上的实时结果，
   * 都只能挂在真正在跑的那个方案上。不然在看方案 B 的时候，B 的报告上会冒出
   * 一个停止按钮，点下去停掉的却是 A 的运行。
   */
  planRunningId: '',

  /**
   * 每个方案最近几次运行的结果（精简版），按方案 id 存。
   *
   * 数据存在后端 data/plan-runs.json（GET /api/plan-runs 读回来当会话镜像），
   * 不再写进 data.json；这里只放当前项目的。
   */
  planRuns: {},
  /**
   * 本次会话里跑过的完整结果（带响应体），切标签页回来还能点开看。
   * 刻意不落盘：有了它，落盘那份才敢只留摘要。
   */
  planRunCache: {},

  /** 「从接口树添加接口」弹层。勾选状态在组件自己手里，这里只管开没开 */
  stepPickerOpen: false,
  /**
   * 自动化步骤的单接口调试结果（键 `${planId}:${stepId}`），只活在本次会话。
   *
   * 发送的是当前步骤草稿（含页面上的参数 / 断言 / 提取），结果挂回这一步；
   * 切步骤互不串，也不写历史、不改环境变量（与方案运行的变量归属一致）。
   */
  planStepDebug: {},

  // 全局请求设置：对所有请求生效，改完自动保存
  settings: {
    timeout: 30000,
    followRedirects: true,
    skipTlsVerify: false,
    /** 'light' | 'dark'。落在 <html data-theme> 上，见 ui.js 的 applyTheme */
    theme: 'light',
    /** 抓包用哪个浏览器：留空自动检测 Chrome / Edge（见「设置 → 抓包」） */
    captureBrowserPath: '',
  },

  /** 当前项目的接口历史（会话镜像；真身是后端 data/history.json） */
  history: [],
  activeHistoryId: '',
  /**
   * 历史详情里「按这份请求再发一次」这一次的状态（会话级，不落盘）。
   *
   * entryId 是「这一次算在哪条记录头上」：发送中指向点「发送」的那条，成功后指向
   * 新记下的那条。换了记录还挂着上一份的断言结果，等于把别人的结论摆在这儿。
   */
  historySend: {
    entryId: '',
    sending: false,
    error: '',
    cancelled: false,
    /** 这次发送的断言 / 提取 / 脚本写入；只留到下一次发送或换记录 */
    run: null,
  },
  /**
   * 历史页现在看哪一栏：'req' 接口请求 / 'run' 自动化运行。
   *
   * 放在 store 里而不是组件自己手里 —— **右侧主区要跟着它换**。留在组件里的话，
   * 切到「接口请求」栏时右边还挂着上一栏那份运行报告，点接口记录也换不过来。
   */
  historyTab: 'req',
  /**
   * 「自动化运行」那一栏选中的是哪一次（方案 id + 运行时刻）。
   * 和 activeHistoryId 各管一摊：一个选接口调用，一个选方案运行。
   */
  activeHistoryRunPlanId: '',
  activeHistoryRunAt: 0,

  /**
   * 抓包（见 docs/抓包功能设计.md 与 frontend/js/store/capture.js）。
   *
   * 会话状态，不落盘：原始条目在后端内存里（按 seq 增量拉取），已保存记录按
   * 当前项目从 /api/capture/saved 拉取。抓包页自己的编辑区高度也记在这儿，
   * 不和接口页 / 历史页共用（三处内容不一样，拖出来的高度自然也不一样）。
   */
  capture: {
    running: false,
    browserAlive: false,
    browserStarting: false,
    startedAt: 0,
    seq: 0,
    lastError: '',
    /** 启动失败是因为找不到浏览器 / 路径不对 → 界面附「去设置」入口 */
    needBrowserPath: false,
    items: [],
    saved: [],
    savedDetails: {},
    savedProjectId: '',
    filter: 'all',
    keyword: '',
    selected: { kind: '', id: '' },
    /** key → { draft, meta, baseline, savedId, source } */
    drafts: {},
    /** key → 'captured' | 'replay' */
    respSource: {},
    /** key → { sending, response, error, stopped, at } */
    replay: {},
    sending: false,
    saving: false,
    loadingSaved: false,
    editorHeight: 0,
    pollError: '',
    loaded: false,
    notice: { text: '', tone: '', at: 0 },
  },

  response: null,
  sending: false,
  error: '',
  /** 上一次发送是**我们点「停止」叫停的**。和 error 分开：一个是我们自己的动作，一个是真出事了 */
  cancelled: false,
  assertionResults: [],
  /* 这一次发送的提取结果（成功 / 为什么没取到）。和断言一样只活在内存里 */
  extractResults: [],
  /*
   * 这一次发送里脚本 env.set() 写的变量，以及**落到哪一节**。
   *
   * 落点不等于「脚本写入的变量」组：同名变量已存在于账号或普通分组时是就地更新，
   * 那一组不会多出新行。只报「写了几个」而不报「写去哪儿」，用户翻环境页看不到
   * 新行就会认定「没写入」——这条链路已经被这么误判过好几轮。
   */
  scriptWrites: [],
  /** 后端写回落库状态 { persisted, message }，用于「已提取但未落库」等准确提示 */
  scriptWriteStatus: null,
  /** 这次写入发生的时刻。用它和 syncState.savedAt 比，才能说清「存没存到磁盘」 */
  scriptWriteAt: 0,
  /*
   * 发送时仍没有值的变量（sendThrough 的缺口盘点）。
   *
   * 编辑器顶上的告示是「编辑时」的：本请求前置会写就先不拦。发送时前置跑完了，
   * 还缺的就是真缺的 —— 这份名单在响应区列出来，两边各说各的时机，不互相顶掉。
   * 会话状态，不落盘。
   */
  unresolvedAtSend: [],
  scriptRun: null,
  /** 正在单独跑脚本（不发送请求）。按钮据此显示「运行中…」并防重入 */
  scriptRunning: false,

  /** 页面中心短 Toast（全局通用，任何页面都能弹）：{ text, at }；由 core.js 的 showToast 写入 */
  toast: { text: '', at: 0 },

  // 页内确认弹层（替代原生 confirm / alert / prompt）
  confirm: {
    open: false,
    title: '',
    message: '',
    confirmText: '确认删除',
    /** 第三个按钮。目前只有「关标签页时的未保存提示」会用到 */
    thirdText: '',
    /**
     * 不渲染「取消」按钮。
     *
     * 只给「关标签页时发现未保存改动」这类弹层用：取消本来就够得着 —— 点弹层外面
     * 或按 Esc 都是取消，按钮区再摆一个「取消」，三个按钮里就有一个是多余的。
     *
     * 去掉之后默认焦点不能在「不保存」上（回车就丢改动），ConfirmDialog 会把它
     * 挪到「保存并关闭」；所以这个开关别用在「回车就会丢数据」的场合。
     */
    hideCancel: false,
    alertOnly: false,
    withInput: false,
    inputPlaceholder: '',
    inputValue: '',
    /** 弹层里放一个下拉选择（目前只有「保存到哪个目录」会用） */
    withSelect: false,
    /** [{ value, label }] */
    selectOptions: [],
    selectValue: '',
    action: null,
    thirdAction: null,
  },
});
