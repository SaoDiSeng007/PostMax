import { computed, defineComponent, nextTick, ref, watch } from 'vue';
import { EXTRACT_SOURCES, OP_LABELS, extractRuleIssues } from '../assert.js';
import KeyValueTable from './KeyValueTable.js';
import CtxPicker from './CtxPicker.js';
import ScriptEditor from './ScriptEditor.js';
import VarField from './VarField.js';
import PanelTabs from './PanelTabs.js';
import Icon from './Icon.js';
import {
  activeHeaders,
  BODY_TYPES,
  buildBody,
  buildQuery,
  bodyTypeOf,
  finalUrl,
  interpolateJson,
  pathParamNames,
  queryRowsFromUrl,
  splitUnresolved,
  stripJsonComments,
  withUrlQuery,
} from '../api.js';
import { VAR_TOKEN_G, VAR_TOKEN_HEAD, varNameOf } from '../vartoken.js';
import { requestVarNames } from '../planSteps.js';
import {
  VAR_STATUS,
  buildVarCatalog,
  declsOfExtracts,
  declsOfScript,
  isPendingStatus,
  varEntryOf,
} from '../varCatalog.js';
import { parseCurl, toCurl } from '../curl.js';
import { useCopyFlag } from '../useCopy.js';
import {
  publicScriptOf, scriptOf, projectVarDecls, publicScripts,
} from '../store.js';

/** 主编辑区：URL 栏 + Params / Headers / Body / 前置脚本 / 断言 / 提取变量。 */
export default defineComponent({
  name: 'RequestEditor',
  components: {
    KeyValueTable, CtxPicker, ScriptEditor,
    VarField, PanelTabs, Icon,
  },
  props: {
    request: { type: Object, required: true },
    vars: { type: Object, default: () => ({}) },
    /** URL 栏的候选来源：只有环境配置，不含当前用户的认证信息（见 store.js 的 envVars） */
    urlVars: { type: Object, default: () => ({}) },
    /**
     * 「编辑时本来就取不到值、但不算漏配」的变量名（如方案里的测试数据列）。
     * 它们的值取决于跑到哪一行，编辑时无从得知 —— 不能按「空 = 没配」报警，
     * 否则在步骤里引用 {{列名}} 会被误报成「这些变量没取到值」。
     */
    placeholderVars: { type: Array, default: () => [] },
    sending: { type: Boolean, default: false },
    /** 正在单独跑脚本（点「运行」，不发送请求） */
    scriptRunning: { type: Boolean, default: false },
    scriptRun: { type: Object, default: null },
    /** 有没有未提交的改动。false 时保存按钮置灰 —— 改都没改，没什么可存 */
    canSave: { type: Boolean, default: false },
    /**
     * 藏掉「保存」这一颗（发送照旧）。
     * 抓包载入的临时请求在横幅上用「保存到接口目录」转正，编辑器里留一颗
     * 永远灰着的保存只会让人误以为忘了改什么。
     */
    hideSave: { type: Boolean, default: false },
    /**
     * 藏掉右下角的「保存 / 发送」。
     * 自动化里编辑的是方案步骤，发送和保存都归方案管，这两个按钮在这儿没意义。
     */
    hideActions: { type: Boolean, default: false },
    /**
     * 藏掉脚本页的「运行」。
     * 历史详情里的脚本是只读快照，那边也没有当前请求（activeRequest）：
     * 单独跑不知道结果该报到哪条记录上 —— 与其点了没反应，不如不摆出来。
     */
    hideScriptRun: { type: Boolean, default: false },
    /**
     * 只读预览：历史记录里嵌这份编辑器时用。
     *
     * 摆的是**当时填的那一份**，所以变量不按当前环境判「有没有值」（那时候是什么值
     * 现在已经不知道了），保存 / 运行 / 快捷添加这些会改东西或指向某个环境的按钮
     * 全部收起 —— 这里只回答「我当时写的是什么」。历史详情要的「发送」由 sendInBar
     * 单独摆一颗，和接口页同一个位置。
     */
    preview: { type: Boolean, default: false },
    /**
     * 这条记录**实际发出**的完整地址（变量已换成真值、路径参数也填好了）。
     * 只在历史详情里给：URL 框摆的是当时填的模板，这一行回答「真正发的是哪儿」。
     */
    sentUrl: { type: String, default: '' },
    /**
     * 把「发送 / 停止」摆在 URL 后面，和接口页那颗同一个位置。
     * 历史详情用它：那儿没有保存，也不必再单起一条窄栏摆发送。
     */
    sendInBar: { type: Boolean, default: false },
    /** URL 后面那颗发送按钮的字（默认「发送」） */
    sendLabel: { type: String, default: '发送' },
    /** 发送按钮的悬停说明；空 = 按预览 / 普通请求给默认那句 */
    sendTitle: { type: String, default: '' },
  },
  emits: ['send', 'save', 'stop', 'run-script', 'open-env', 'open-request'],
  setup(props, { emit }) {
    const tab = ref('params');
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
    const urlPlaceholder = 'https://api.example.com/users/{{userId}}';
    const kvKeyPlaceholder = 'Header 名';
    const kvValuePlaceholder = '值，支持 {{token}}';
    const paramKeyPlaceholder = '参数名';
    const paramValuePlaceholder = '参数值，支持 {{token}}';
    const pathValuePlaceholder = '路径参数值，支持 {{token}}';
    const curlPlaceholder = "curl 'https://api.example.com/users' -H 'Accept: application/json'";
    // 说明文案里要出现字面量 {{var}}，必须放在 JS 字符串里
    const extractHint =
      '提取到的值当场就能用 {{变量名}} 引用。接口页里会写进当前环境变量；' +
      '方案里跑，只在那一次运行的这一行内部往后传，不会改环境。';
    /*
     * 说明文案统一交给 <InfoTip> 的「?」气泡：悬停 / 键盘聚焦才展开。
     * 以前把它们整段用 .hint 摊在页面上，一屏里全是解释、真正的代码反而被挤下去。
     * 文案里有字面量 {{变量名}}，必须放字符串里 —— 摆进模板会被当成插值。
     */
    // 脚本页：缺变量大告示收起来（脚本里的缺变量由工具带单独提示）。
    // URL 解析预览 / 实际地址照常显示 —— 写脚本时也要看得到「这次发到哪个地址」。
    const isScriptPage = computed(() => tab.value === 'script' || tab.value === 'afterScript');

    // ---------------- URL ←→ Params 双向同步 ----------------
    let syncingUrl = false;
    const paramRows = computed(() => props.request.params || []);

    // ---------------- 路径参数 ----------------
    /*
     * URL 里写了 {名称}，这里就多出一行给它填值。
     *
     * 路径参数那几行**跟着 URL 走**，不让用户自己加、也不给删除按钮：这两处是同一件事的
     * 两种写法，各加各的必然对不上。URL 上删掉 {id}，这一行就自己没了。
     *
     * 表里允许有 URL 上已经不存在的行（改错名字再改回来，填过的值还在），
     * 所以下面一律以 URL 扫出来的键为准，多的忽略、少的不显示。
     */
    const pathKeys = computed(() => pathParamNames(props.request.url));
    const pathLabel = (key) => '{' + key + '}';

    const pathValue = (key) => {
      const row = (props.request.pathParams || []).find((r) => r.key === key);
      return row ? row.value : '';
    };

    function setPathValue(key, value) {
      if (!props.request.pathParams) props.request.pathParams = [];
      const rows = props.request.pathParams;
      const at = rows.findIndex((r) => r.key === key);
      if (at >= 0) rows[at].value = value;
      else rows.push({ key, value });
    }

    /** 还有几个没填。URL 上留着字面量 {id} 发出去必然不对，得让人看见 */
    const unfilledPaths = computed(
      () => pathKeys.value.filter((k) => !String(pathValue(k)).trim()).length
    );

    function syncParamsFromUrl() {
      const url = props.request.url || '';
      const prevRows = props.request.params || [];
      const usedPrev = new Set();
      // 解析规则与 api.js 的 queryRowsFromUrl 同一份（buildQuery 的逆运算）：
      // 只解开我们自己编码过的 & # =，用户手敲的其它转义原样留着。
      const rows = queryRowsFromUrl(url).map((row) => {
        // 同名旧行若是用户手动停用的，改 URL 参数值时保留停用状态
        const hitIndex = prevRows.findIndex(
          (r, idx) => !usedPrev.has(idx) && r && r.key === row.key
        );
        if (hitIndex >= 0) usedPrev.add(hitIndex);
        return {
          enabled: hitIndex >= 0 ? prevRows[hitIndex].enabled !== false : true,
          key: row.key,
          value: row.value,
        };
      });
      /*
       * 解析出来跟表里一模一样，就一个字节都别写。
       *
       * 脏判定看的是修订号（见 store.js 的 tabIsDirty）：草稿被写一次就 +1，
       * 哪怕写进去的内容和原来完全一样。而给 params 换一个新数组，在 Vue 眼里
       * 永远是「变了」（新旧数组不同一个引用）—— 于是只做一次等价改写，标签页
       * 就凭空亮起未保存的圆点。这里先比再写，把这类空转挡在源头。
       */
      const current = props.request.params || [];
      const same =
        rows.length === current.length &&
        rows.every((row, i) => {
          const cur = current[i];
          return (
            !!cur && cur.enabled === row.enabled && cur.key === row.key && cur.value === row.value
          );
        });
      if (same) return;
      props.request.params = rows;
    }

    /*
     * URL 变了就重新解析出 params —— 只响应用户改 URL（手输、curl 导入、
     * 在 URL 里插变量），**不能在编辑器挂载时跑**。
     *
     * 这里原本带着 immediate: true，那是错的。params 才是查询串的真身：
     * 改表格会反过来重写 URL（见下面 onParamsChange），发送时用的又只有 URL
     * —— 两个方向里，打开时该信的是 params。
     *
     * 挂载时反向从 URL 重建会把它冲掉：OpenAPI 导入的接口，query 参数只放在
     * params 里、URL 上没有 `?`（见 openapi.js），一进来就被清成空数组。
     * 症状是标签页刚打开就显示「有未保存的改动」，实际还把导入的参数弄丢了。
     * 新建的请求 params 本来就是空的，清完还是空的，所以只有导入的会发作。
     *
     * 去掉 immediate 还不够：这个编辑器实例是**被复用**的（ApiWorkspace 里没给
     * `:key`），切标签页时同一个实例换了 props，url 跟着变 —— 光看 url 分不清
     * 「用户改了 URL」和「换成了另一个请求」。所以两个都盯：请求对象换了就不是
     * 用户在改，那是刚摆上来的那份，一个字都不该动（否则切过去就变脏，URL 没有
     * `?` 而表里有行的那种还会被清空）。
     */
    watch(
      // 逐元素比较（Vue 对数组源是这么比的），旧值里就带着上一个请求
      () => [props.request, props.request.url],
      ([request], [prevRequest]) => {
        if (syncingUrl) return;
        // 换了请求：URL 是刚摆上来的，不是用户改的 —— 打开时该信的是 params
        if (request !== prevRequest) return;
        syncParamsFromUrl();
      },
      // sync：onParamsChange 会先置 syncingUrl 再写 URL，同步 flush 才能在这
      // 一次写入里就被拦下；换成默认的异步 flush，拦截会晚一拍，params 被自己冲掉
      { flush: 'sync' }
    );

    function onParamsChange(rows) {
      props.request.params = rows;
      // 拼法和 OpenAPI 导入共用同一个函数；只重写 query 段，原样保留 #fragment
      const query = buildQuery(rows);
      syncingUrl = true;
      props.request.url = withUrlQuery(props.request.url, query);
      nextTick(() => {
        syncingUrl = false;
      });
    }

    // ---------------- curl 导入 / 导出 ----------------
    const showCurl = ref(false);
    const curlText = ref('');
    const curlError = ref('');
    const { copied: curlCopied, copy: copyToClipboard } = useCopyFlag();

    function applyCurl() {
      curlError.value = '';
      try {
        const parsed = parseCurl(curlText.value);
        props.request.method = parsed.method;
        props.request.url = parsed.url;
        // 即使新 curl 没带 -H 也要整体替换 headers，否则旧请求的 Authorization 会残留
        props.request.headers = parsed.headers || [];
        const body = parsed.body || '';
        props.request.body = body;
        // bodyType / bodyForm 同步重置：否则旧的 form 请求只读 bodyForm，粘贴 JSON curl 后照样发旧表单
        const ct = String(
          (props.request.headers.find((h) => String(h.key || '').toLowerCase() === 'content-type') || {}).value || ''
        ).toLowerCase();
        if (ct.includes('application/x-www-form-urlencoded')) {
          const formRows = body
            ? body.split('&').filter(Boolean).map((pair) => {
              const eq = pair.indexOf('=');
              const decode = (s) => {
                try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch { return String(s); }
              };
              return {
                enabled: true,
                key: decode(eq >= 0 ? pair.slice(0, eq) : pair),
                value: decode(eq >= 0 ? pair.slice(eq + 1) : ''),
              };
            })
            : [];
          props.request.bodyType = 'form';
          props.request.bodyForm = formRows;
        } else if (body.trim()) {
          props.request.bodyType = ct.includes('json') || /^[\[{]/.test(body.trim()) ? 'json' : 'text';
          props.request.bodyForm = [];
        } else {
          props.request.bodyType = 'json';
          props.request.bodyForm = [];
        }
        showCurl.value = false;
        curlText.value = '';
      } catch (e) {
        curlError.value = '解析失败：' + ((e && e.message) || String(e));
      }
    }

    async function copyCurl() {
      // 优先后端组装（与真发出去的 build_payload 同一处逻辑，含自动补 Content-Type）；
      // 连不上后端时回退到本地同口径拼装，保证按钮仍可用。
      let text = '';
      try {
        const res = await fetch('/api/request/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ request: props.request, vars: props.vars }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.curl) throw new Error(data.error || `HTTP ${res.status}`);
        text = data.curl;
      } catch {
        text = toCurl({
          method: props.request.method,
          url: finalUrl(props.request, props.vars),
          headers: activeHeaders(props.request, props.vars),
          body: buildBody(props.request, props.vars),
        });
      }
      const ok = await copyToClipboard(text);
      if (ok) {
        return;
      }
      // 复制失败就把内容摊在下面的框里，让用户自己选
      curlText.value = text;
      showCurl.value = true;
      curlError.value = '自动复制失败，请在下面的框里手动复制';
    }

    // ---------------- 变量解析状态 ----------------
    /** 编辑时取不到值、也不算漏配的名字（测试数据列、前面步骤提取的变量） */
    const placeholderNames = computed(() => new Set(props.placeholderVars || []));

    /**
     * 本请求草稿的变量声明。
     *
     * 特意扫 `props.request`（正在编辑的这份），不是项目里已保存的那份：
     * 刚在脚本框里敲完 env.set('token', …)，还没点保存/发送，目录就得知道
     * 有 token 了 —— 否则「插入脚本后立刻能引用」只在存过之后才成立。
     *
     * 公共脚本取 `scriptOf`（真正会跑的那段草稿），不是库里的本体：本地改过
     * 但没提交的脚本，产出的变量名也得算数。
     */
    const localDecls = computed(() => {
      const name = props.request.name || '本请求';
      const out = [];
      [
        ['pre', 'before', '前置脚本'],
        ['post', 'after', '后置脚本'],
      ].forEach(([phase, at, suffix]) => {
        const text = scriptOf(props.request, phase);
        if (!String(text || '').trim()) return;
        const pub = publicScriptOf(props.request, phase);
        const label = pub
          ? `公共脚本「${pub.name}」· ${name}${phase === 'pre' ? '前置' : '后置'}`
          : `${name} · ${suffix}`;
        out.push(...declsOfScript(text, { phase: at, label, own: true }));
      });
      out.push(...declsOfExtracts(props.request, { label: `${name} · 提取`, own: true }));
      return out;
    });

    /**
     * 变量目录：声明（静态）+ 值（运行态）合成一张表。
     *
     * 项目级声明让「别的请求写出来的变量」在这里也认得出；本请求那份覆盖上去，
     * own=true 的声明才有「发送时一定会写」这层保证。
     */
    const varCatalog = computed(() =>
      buildVarCatalog({
        vars: props.vars,
        decls: [...(projectVarDecls.value || []), ...localDecls.value],
        placeholders: props.placeholderVars,
      })
    );

    /** 给补全 / 插入浮层用（数组） */
    const varDeclared = computed(() => varCatalog.value.entries);
    /** 给高亮层用（Map，按名字查状态） */
    const varDeclaredStatus = computed(() => varCatalog.value.byName);

    /** 一个名字此刻是什么状态；内置变量单独算，不进目录 */
    const statusOfVar = (name) => {
      if (String(name || '').startsWith('$')) return VAR_STATUS.READY;
      return varEntryOf(varCatalog.value, name).status;
    };

    /** 这一小段没解析出来的 {{变量}}，是不是「编辑时本来就取不到值」的那个 */
    const isPlaceholderPart = (text) => {
      const m = VAR_TOKEN_HEAD.exec(text);
      const name = m ? varNameOf(m[1]) : null;
      return !!name && statusOfVar(name) === VAR_STATUS.PLACEHOLDER;
    };

    /*
     * 最终 URL 的分段。三种「没解析出来」要分开：
     *   · 待产出 / 占位变量 —— 不标红，它们本来就不是配错
     *   · 来不及 / 真漏配 —— 标红
     * 以前只有 miss 一档，于是刚插入脚本、还没跑过的 token 会把整个 URL 染红。
     */
    const finalUrlParts = computed(() =>
      splitUnresolved(finalUrl(props.request, props.vars)).map((p) => {
        const status = p.miss ? statusOfVar(varNameOf((VAR_TOKEN_HEAD.exec(p.text) || [])[1] || '')) : '';
        const pending = isPendingStatus(status) || status === VAR_STATUS.PLACEHOLDER;
        return { ...p, miss: p.miss && !pending, pending: p.miss && pending };
      })
    );
    // 预览（历史）里不判「变量有没有解析出来」：当时的环境值现在拿不到，
    // 拿现在的变量表去标红，只会把一条正常的旧记录画成错的
    const urlHasMissing = computed(
      () => !props.preview && finalUrlParts.value.some((p) => p.miss)
    );

    /**
     * 要不要显示「实际会发出去的地址」这一行。
     *
     * 只有 URL 里写了变量、替换之后**确实和输入框里不一样**时才显示 ——
     * 没有变量的时候这一行就是把上面的 URL 原样再抄一遍，白占一行高度，
     * 而且两行一模一样的地址看着像出了什么错。
     */
    const showFinalUrl = computed(
      () => !props.preview && finalUrl(props.request, props.vars) !== (props.request.url || '')
    );

    /**
     * 一个变量名算不算「没取到值」。
     *
     * 三条例外：内置变量由前端现算；测试数据列编辑时本来就空；值配了但为空字符串
     * 也算没配 —— 替换上去等于把参数抹了，和没配一样会出错。
     *
     * 只给脚本页用：脚本在沙箱里跑时 pending 也会变成「替换不上」，
     * 所以那里仍按「有没有值」报，不按目录状态放行。
     */
    function isUnresolvedVar(name) {
      if (name.startsWith('$')) return false;
      if (placeholderNames.value.has(name)) return false;
      return !Object.prototype.hasOwnProperty.call(props.vars, name) || props.vars[name] === '';
    }

    /**
     * 请求正文里引用到的变量，按目录状态分四档。
     *
     * 以前只有 missing 一档：脚本明明会写、只是还没跑，也被画成「没取到值」。
     * 现在分开之后，pending 不拦发送（本请求前置脚本会先跑），late 才是真问题
     * （响应后才有，这次发出去时是空占位）。
     */
    const requestVarEntries = computed(() => {
      if (props.preview) return [];
      /*
       * 哪些字段算「引用到了变量」交给 planSteps 的 requestVarTexts。
       *
       * 这里**曾经**自己列一遍字段，而执行引擎那边也列了一遍，两边还不一致：
       * 一个含 bodyForm 不含 pathParams，另一个反过来 —— 于是「这一步依不依赖数据」
       * 和「有没有变量漏配」各说各话。enabledOnly：停用的 params / headers 不算漏配。
       */
      return requestVarNames(props.request, { enabledOnly: true, publicScripts: publicScripts.value }).map((name) => ({
        name,
        // 内置变量由前端现算，不在目录里；不排掉的话会被当成「没声明」
        entry: name.startsWith('$')
          ? { status: VAR_STATUS.READY, desc: '', decls: [] }
          : varEntryOf(varCatalog.value, name),
      }));
    });

    const missingVars = computed(() =>
      requestVarEntries.value
        .filter(({ entry }) => entry.status === VAR_STATUS.MISSING)
        .map(({ name }) => name)
    );
    const lateVars = computed(() =>
      requestVarEntries.value
        .filter(({ entry }) => entry.status === VAR_STATUS.TOO_LATE)
        .map(({ name }) => name)
    );
    const pendingOwnVars = computed(() =>
      requestVarEntries.value
        .filter(({ entry }) => entry.status === VAR_STATUS.PENDING_OWN)
        .map(({ name }) => name)
    );
    const pendingExternalVars = computed(() =>
      requestVarEntries.value
        .filter(({ entry }) => entry.status === VAR_STATUS.PENDING_EXTERNAL)
        .map(({ name }) => name)
    );
    /** 名字 → 那句解释，模板里挂在 title 上 */
    const varTips = computed(() =>
      Object.fromEntries(requestVarEntries.value.map(({ name, entry }) => [name, entry.desc]))
    );
    /*
     * 「这些变量还没有产出」里的名字点了跳到产出它的请求。
     * 只有请求产出的声明带 ref；公共脚本库那份（还没插入任何请求）没有可去的页面，
     * 保持不可点 —— title 里已经说了是谁写的。
     */
    const producerOf = (name) => {
      const entry = varEntryOf(varCatalog.value, name);
      const decl = (entry.decls || []).find((d) => d.ref);
      return decl ? decl.ref : '';
    };
    const jumpToProducer = (name) => {
      const ref = producerOf(name);
      if (ref) emit('open-request', ref);
    };

    // ---------------- Headers 快捷添加 ----------------
    // value 为空 = 只插头名，值留给用户自己填（有些服务用的头名不规范，
    // 硬塞个示例值反而要删）
    const commonHeaders = [
      { key: 'Content-Type', value: 'application/json' },
      { key: 'Accept', value: 'application/json' },
      { key: 'Authorization', value: '{{token}}' },
      { key: 'authoration', value: '' },
      { key: 'User-Agent', value: 'postmax' },
    ];

    /** 快捷添加撞名时的提示 —— 以前直接 return，点下去像没反应 */
    const headerHint = ref('');
    let headerHintTimer = null;

    function addHeader(item) {
      const headers = props.request.headers || (props.request.headers = []);
      const exists = headers.some(
        (h) => h.key.trim().toLowerCase() === item.key.toLowerCase()
      );
      if (exists) {
        headerHint.value = `${item.key} 已经在头部里了`;
        clearTimeout(headerHintTimer);
        headerHintTimer = setTimeout(() => (headerHint.value = ''), 2000);
        return;
      }
      headers.push({ enabled: true, key: item.key, value: item.value });
    }

    // ---------------- 其它 ----------------
    const enabledHeaderCount = computed(
      () => (props.request.headers || []).filter((h) => h.enabled && h.key.trim()).length
    );

    const tabs = computed(() => [
      {
        id: 'params',
        label: 'Params',
        count: paramRows.value.filter((p) => p.enabled && p.key.trim()).length,
      },
      { id: 'headers', label: 'Headers', count: enabledHeaderCount.value },
      { id: 'body', label: 'Body', count: (props.request.body || '').trim() ? 1 : 0 },
      {
        id: 'script',
        label: '前置脚本',
        // 看真正要跑的那段（含引用的公共脚本），不是只看自定义字段
        count: scriptOf(props.request, 'pre').trim() ? 1 : 0,
      },
      {
        id: 'afterScript',
        label: '后置脚本',
        count: scriptOf(props.request, 'post').trim() ? 1 : 0,
      },
      { id: 'assert', label: '断言', count: (props.request.assertions || []).length },
      { id: 'extract', label: '提取变量', count: (props.request.extracts || []).length },
    ]);

    const bodyTypes = BODY_TYPES;

    /** 当前 body 格式。老请求没有 bodyType 字段，bodyTypeOf 会兜到 JSON。 */
    const currentBodyType = computed(() => bodyTypeOf(props.request.bodyType));

    // 只有 JSON 需要格式校验：纯文本没有「格式」，XML 浏览器里也没有现成的校验器
    const bodyCheck = computed(() => {
      /*
       * 历史预览里不校验，尤其是**不判变量有没有值**。
       *
       * 那是一份只读快照：body 里留着当时的 `{{account}}`，而变量表根本没递进来
       * （现在的环境也不是当时那个）。照常跑一遍校验，括号里就会多出一句
       * 「格式有问题：变量未赋值：account」—— 把一条正常的旧记录画成错的，
       * 和历史页另外几处（URL 的 urlHasMissing、整条 missingVars、脚本的缺变量提示）
       * 早就说好的「预览不判变量」自相矛盾。
       */
      if (props.preview) return { ok: true, msg: '' };
      if (currentBodyType.value.id !== 'json') return { ok: true, msg: '' };

      // 注释（`//` 到行尾）发送时会被去掉，所以校验前先做同一件事：
      // 否则一段合法的、只是带了注释的 body 会被报成 JSON 语法错误。
      // 全是注释时去掉后为空，和「body 空着」一样算通过。
      const raw = stripJsonComments(props.request.body).trim();
      if (!raw) return { ok: true, msg: '' };

      /*
       * 先替换变量、再校验，而且用的是 interpolateJson —— 和真正发出去的那份
       * 完全同一套替换，校验通过就等于发送没问题。
       *
       * 拿带占位符的原文去 JSON.parse 必然失败，但那不是用户的错：
       * `"pass": {{pass}}` 本来就是给变量留位置的。
       */
      // 测试数据列（方案里的 {{列名}}）编辑时本来就没有值，但不算漏配。
      // 先给它们一个普通字符串占位：interpolateJson 会按「带引号 / 裸值」两种情况
      // 分别放好，JSON 语法校验得以照常跑，也不会把它们误报成未赋值。
      const checkVars = { ...props.vars };
      placeholderNames.value.forEach((n) => {
        if (checkVars[n] === undefined || checkVars[n] === '') checkVars[n] = 'x';
      });
      const resolved = interpolateJson(raw, checkVars);

      // 变量还没配上的，占位符会原样留着。这时候报「JSON 语法错误」等于误导，
      // 直接说清楚缺哪个变量更有用
      //
      // 占位符里可能是 `'明文'|sha256` 这种，变量名要单独提出来；提不出来
      // （明文套了个不认识的过滤器）就把整段摆出来 —— 总之得让人看见是哪一处。
      const missing = [...resolved.matchAll(VAR_TOKEN_G)].map((m) => varNameOf(m[1]) || m[1]);
      if (missing.length) {
        return { ok: false, msg: `变量未赋值：${[...new Set(missing)].join('、')}` };
      }

      try {
        JSON.parse(resolved);
        return { ok: true, msg: 'JSON 格式正确' };
      } catch (e) {
        return { ok: false, msg: e.message };
      }
    });

    // Body 里的 {{变量}} 高亮由 <VarHighlight> 负责，位置数据取自 caretPos

    // ---------------- 格式化 ----------------

    /**
     * 按当前格式做「一键格式化」。认不出来的内容一律保持原样 ——
     * 格式化失败时把内容改坏，比不格式化糟得多。
     */
    function formatBody() {
      const type = currentBodyType.value.id;

      if (type === 'form') {
        // 表单没有「缩进」可言，排序才是它的格式化：两次请求的字段顺序对齐后好对比
        (props.request.bodyForm || []).sort((a, b) =>
          String(a.key || '').localeCompare(String(b.key || ''))
        );
        return;
      }

      if (type === 'text') return;

      const raw = props.request.body || '';
      if (!raw.trim()) return;

      try {
        if (type === 'json') {
          props.request.body = JSON.stringify(JSON.parse(raw), null, 2);
        } else if (type === 'xml') {
          const beautify = window.js_beautify;
          if (typeof beautify === 'function') {
            props.request.body = beautify(raw, {
              indent_size: 2,
              end_with_newline: false,
            });
          }
        }
      } catch (e) {
        // 解析不了就保持原样，错误提示由 bodyCheck 负责
      }
    }


    const addAssertion = () => {
      props.request.assertions.push({ target: 'status', path: '', op: 'eq', expect: '200' });
    };
    const removeAssertion = (i) => props.request.assertions.splice(i, 1);

    const addExtract = () => {
      props.request.extracts.push({ from: 'body', path: '', to: '' });
    };
    const removeExtract = (i) => props.request.extracts.splice(i, 1);

    /*
     * 「填了一半」的提取规则。
     *
     * 发送时这些行会被**静默跳过**：没变量名就没地方写，没路径就取不到值。
     * 以前什么都不说，配完发送、看环境还是空，很容易判断成「提取功能坏了」。
     * 有几条不合格就在表格下面列出来，不用等发完才发现。
     */
    const extractIssues = computed(() => extractRuleIssues(props.request.extracts));

    // ---------------- Body 的变量补全 + 「插入数据」浮层 ----------------
    // 浮层三件套（插入按钮 / 候选 / 挑选）都在 VarField 里；这里只留下「值写到哪」。
    const bodyInputClass = computed(() => {
      let cls = 'json-editor';
      if (!bodyCheck.ok) cls += ' invalid';
      if (currentBodyType.value.id === 'json') cls += ' hl-code';
      return cls;
    });

    /*
     * ---------------- URL 栏的变量插入 ----------------
     *
     * 候选只来自「环境配置」，不包含当前用户的认证信息 —— 地址里该引用的
     * 永远是 baseUrl、版本号这类东西，token 混进来只会干扰。
     * 注意只是**候选范围**收窄：手写一个认证变量照样能解析，替换走的是完整的 vars。
     */
    const urlInputClass = computed(() => (urlHasMissing.value ? 'url-input has-missing' : 'url-input'));


    /**
     * URL 栏按回车发送。
     *
     * 候选列表开着时 VarField 不会把 enter 报上来（那一瞬间回车是「选中候选」），
     * 这里只需要管只读预览 —— 那会儿人是来看记录的，不是来发请求的。
     * 例外是历史详情（sendInBar）：发送按钮就摆在 URL 后面，回车和它同一个动作。
     */
    function onUrlEnter() {
      if (props.preview && !props.sendInBar) return;
      emit('send');
    }

    // 下拉直接从 assert.js 那份生成，不再抄一遍 —— 否则加个操作符要改两个文件
    const ops = Object.entries(OP_LABELS).map(([value, label]) => ({ value, label }));
    const extractSources = EXTRACT_SOURCES;

    /**
     * 断言「期望值」那一栏的提示。不同操作符要填的东西差得远 ——
     * 一个「期望值」摆在所有操作符后面，等于没说。
     */
    const expectPlaceholder = (op) => {
      if (op === 'matches') return '正则，如 ^\\d+$ 或 /^tr-/i';
      if (op === 'type') return 'string / number / integer / boolean / object / array / null';
      if (op === 'length') return '长度，如 3 或 >0';
      if (op === 'schema') return 'JSON Schema，如 {"type":"object","required":["token"]}';
      return '期望值';
    };

    /** 断言第二栏填什么，跟着目标变 */
    const assertPathPlaceholder = (target) => {
      if (target === 'json') return 'data.token';
      if (target === 'header') return 'Content-Type';
      return '—';
    };
    /** 只有 JSON 和响应头需要第二栏 */
    const needAssertPath = (target) => target === 'json' || target === 'header';

    /** 提取的第二栏含义跟着来源变：JSON 路径 / 头名 / 正则 */
    const extractPathPlaceholder = (from) => {
      if (from === 'header') return '响应头名，如 Authorization';
      if (from === 'text') return '正则，如 token=([^&]+)';
      if (from === 'status') return '—';
      return '响应 JSON 路径，如 data.token';
    };

    return {
      tab, methods, tabs, bodyCheck, urlPlaceholder,
      bodyTypes, currentBodyType,
      formatBody,
      finalUrlParts, urlHasMissing, missingVars, lateVars, pendingOwnVars, pendingExternalVars,
      varTips, varDeclared, varDeclaredStatus, producerOf, jumpToProducer,
      showFinalUrl, isScriptPage,
      commonHeaders, addHeader, headerHint,
      kvKeyPlaceholder, kvValuePlaceholder, paramKeyPlaceholder, paramValuePlaceholder,
      pathValuePlaceholder, pathKeys, pathLabel, pathValue, setPathValue, unfilledPaths,
      ops, extractSources, extractHint, extractIssues,
      assertPathPlaceholder, needAssertPath, extractPathPlaceholder, expectPlaceholder,
      paramRows, onParamsChange,
      showCurl, curlText, curlError, curlCopied, curlPlaceholder, applyCurl, copyCurl,
      addAssertion, removeAssertion, addExtract, removeExtract,
      bodyInputClass, urlInputClass, onUrlEnter,
      emit,
    };
  },
  template: `
    <div class="card card-editor">
      <div class="urlbar">
        <!--
          方法下拉带一条方法色的左边线（.method-select 上的方法类名）。
          这一条让「这是 POST 还是 GET」在第一眼就有答案，不用读那四个字母。
        -->
        <select class="method-select" :class="request.method" v-model="request.method" :disabled="preview">
          <option v-for="m in methods" :key="m" :value="m">{{ m }}</option>
        </select>
        <VarField
          v-model="request.url"
          anchor-class="url-anchor hl-url"
          :input-class="urlInputClass"
          :placeholder="urlPlaceholder"
          :readonly="preview"
          :input-title="urlHasMissing ? 'URL 里有变量没解析出来' : ''"
          insert-title="插入环境变量"
          :vars="urlVars"
          :highlight-vars="vars"
          :declared="varDeclared"
          :declared-status="varDeclaredStatus"
          :neutral="preview"
          @enter="onUrlEnter"
        />
        <!--
          历史详情：发送就摆在 URL 后面，和接口页同一个位置。
          发送中同一颗变「停止」—— 卡在超时上只能干等是最难熬的一种卡。
        -->
        <template v-if="sendInBar">
          <button
            v-if="sending"
            class="btn btn-stop"
            title="不等这次响应了（请求可能已经发到上游）"
            @click="emit('stop')"
          >停止</button>
          <button
            v-else
            class="btn btn-primary"
            :title="sendTitle || (preview
              ? '按这条记录原样再发一次，结果会记成一条新历史'
              : '发送当前请求')"
            @click="emit('send')"
          >{{ sendLabel }}</button>
        </template>
        <template v-else-if="!hideActions && !preview">
          <button
            v-if="!hideSave"
            class="btn btn-save"
            :class="{ 'btn-primary': canSave }"
            :disabled="!canSave || sending"
            :title="canSave ? '保存这个请求（Ctrl+S）' : '没有未保存的改动'"
            @click="emit('save')"
          >
            保存
          </button>
          <!--
            发送中这颗按钮变成「停止」而不是置灰：卡在超时上的请求（默认 30 秒、
            最长 10 分钟）只能干等，是最难熬的一种卡。点了只中止等待，见 store.stopSend
          -->
          <button
            v-if="sending"
            class="btn btn-stop"
            title="不等这次响应了（请求可能已经发到上游）"
            @click="emit('stop')"
          >停止</button>
          <button v-else class="btn btn-primary" @click="emit('send')">发送</button>
        </template>
        <button
          class="btn-square"
          v-if="!preview"
          :title="showCurl ? '收起 curl 导入' : '粘贴 curl 导入'"
          @click="showCurl = !showCurl"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 3v10" /><path d="m8 9 4 4 4-4" />
            <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
          </svg>
        </button>
        <button
          class="btn-square"
          :title="curlCopied ? '已复制' : '复制为 curl'"
          @click="copyCurl"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="m9 8-4 4 4 4" /><path d="m15 8 4 4-4 4" />
          </svg>
        </button>
      </div>

      <div class="curl-box" v-if="showCurl && !preview">
        <textarea
          class="json-editor curl-text"
          v-model="curlText"
          spellcheck="false"
          :placeholder="curlPlaceholder"
        ></textarea>
        <div class="curl-actions">
          <button class="btn btn-primary btn-sm" @click="applyCurl">解析并填入</button>
          <button class="btn btn-sm" @click="showCurl = false">取消</button>
          <span class="error-text" v-if="curlError">{{ curlError }}</span>
        </div>
      </div>

      <PanelTabs :items="tabs" v-model="tab" />

      <!--
        提示条统一摆在**页签下方**：切 Params / 脚本页时上面这些条有出现有消失
        （脚本页只留工具带上的「!」），摆在页签上方的话页签行会跟着上下跳一截。
        压到页签下面，页签钉死在 URL 栏底下，消失的只是下面这段。

        URL 变量替换预览：所有页签都显示 —— 前置 / 后置脚本里也常要照着这个地址写逻辑，
        藏起来反而得切回别的页签才知道这次发到哪儿。缺变量照样在工具带里提示。
      -->
      <div class="hint final-line" v-if="showFinalUrl">
        <span class="final-method">{{ request.method }}</span>
        <span
          v-for="(p, i) in finalUrlParts"
          :key="i"
          :class="{ 'var-miss': p.miss, 'var-pending': p.pending }"
        >{{ p.text }}</span>
      </div>

      <!--
        历史详情：URL 框里是当时填的模板（{{变量}} 原样保留），
        这一行摆的是**真正发出去**的完整地址 —— 变量换成真值、路径参数也填好了。
        没有变量时两行一模一样，那就不重复摆（条件里已经排掉）。
        前置 / 后置脚本页同样显示：回看历史时翻到脚本页也要能看到当时发的地址。
      -->
      <div
        class="hint final-line actual-line"
        v-if="preview && sentUrl && sentUrl !== request.url"
        :title="sentUrl"
      >
        <span class="actual-tag">实际地址</span>
        <span class="final-method">{{ request.method }}</span>
        <span>{{ sentUrl }}</span>
      </div>

      <!--
        变量告示分三档，因为「没值」不是一种情况：
          1. 本请求前置脚本会写 → 不拦，也不标红，只说一句它会写（还可以先跑一遍）
          2. 外部脚本会写、但没跑 → 琥珀色警告，发送时不会自动运行
          3. 响应后才有 / 真没配 → 红色，这两类必须显眼
        脚本页只留工具带上的「!」，不摆整条 —— 那里扫的是整条请求，会把脚本的错淹没。
      -->
      <div class="var-pending-line" v-if="pendingOwnVars.length && !isScriptPage">
        <span class="vpl-label">发送时由前置脚本写入</span>
        <span class="vpl-name" v-for="n in pendingOwnVars" :key="n" :title="varTips[n]">{{ n }}</span>
        <button
          class="vpl-run"
          v-if="!preview && !hideScriptRun"
          title="现在就把这段前置脚本跑一遍，把变量提前写进当前用户"
          @click="emit('run-script', 'pre')"
        >先跑一遍</button>
      </div>

      <div class="var-warning pending" v-if="pendingExternalVars.length && !isScriptPage">
        <span class="var-warning-title">这些变量还没有产出</span>
        <template v-for="n in pendingExternalVars" :key="n">
          <button
            v-if="producerOf(n)"
            class="var-miss var-jump"
            :title="varTips[n] + '。点开产出它的请求'"
            @click="jumpToProducer(n)"
          >{{ n }}</button>
          <span v-else class="var-miss" :title="varTips[n]">{{ n }}</span>
        </template>
        <span class="var-warning-hint">
          产出它们的脚本不在本请求里，发送时不会自动运行。点名字可以打开产出它的请求，先跑那一次。
        </span>
      </div>

      <div class="var-warning" v-if="lateVars.length && !isScriptPage">
        <span class="var-warning-title">这次发送前还没有值</span>
        <span class="var-miss" v-for="n in lateVars" :key="n" :title="varTips[n]">{{ n }}</span>
        <span class="var-warning-hint">
          它们由提取 / 后置脚本在响应后写入；本次发出去时仍是原样的占位符。
        </span>
      </div>

      <div class="var-warning" v-if="missingVars.length && !isScriptPage">
        <span class="var-warning-title">这些变量没取到值</span>
        <span class="var-miss" v-for="n in missingVars" :key="n">{{ n }}</span>
        <span class="var-warning-hint">检查当前环境和用户里是否配好（URL、Params、Headers、Body、脚本都已检查）</span>
      </div>

      <!-- 脚本页要撑满编辑区：给 .pane 打标记，让脚本框 flex 长高而不是死守 180px -->
      <div class="pane" :class="{ 'pane-script': tab === 'script' || tab === 'afterScript' }">
        <template v-if="tab === 'params'">
          <!--
            路径参数：URL 里写了 {名称} 才有这一段，行也是从 URL 扫出来的。
            放 query 表格上面 —— 它在 URL 里的位置本来也更靠前。
          -->
          <div class="path-params">
            <div class="path-params-head">
              <span>路径参数</span>
              <!--
                没有路径参数时也留着这一段，只换一句说明。
                以前是整块 v-if 掉，结果「有这个功能」得先会写 {id} 才知道 ——
                看不见的能力等于没有。
              -->
              <span class="hint" v-if="pathKeys.length">URL 里的花括号占位。值只对当前这个请求生效</span>
              <span class="hint" v-else>URL 写成 /users/{id} 这样，这里就会出现一行</span>
              <span class="unfilled" v-if="unfilledPaths && !preview">{{ unfilledPaths }} 个没填</span>
            </div>

            <div class="path-row" v-for="k in pathKeys" :key="k">
              <span class="path-key" :title="pathLabel(k)">{{ pathLabel(k) }}</span>
              <input
                class="kv-input"
                :class="{ miss: !preview && !String(pathValue(k)).trim() }"
                :value="pathValue(k)"
                :placeholder="pathValuePlaceholder"
                :readonly="preview"
                @input="setPathValue(k, $event.target.value)"
              />
            </div>
          </div>

          <KeyValueTable
            class="kv-hint-strong"
            :model-value="paramRows"
            @update:model-value="onParamsChange"
            :key-placeholder="paramKeyPlaceholder"
            :value-placeholder="paramValuePlaceholder"
            :vars="vars"
            :declared="varDeclared"
            :declared-status="varDeclaredStatus"
            :neutral="preview"
            :readonly="preview"
            :auto-add="true"
          />
        </template>

        <template v-else-if="tab === 'headers'">
          <div class="quick-row" v-if="!preview">
            <span class="hint">快捷添加</span>
            <button
              class="chip"
              v-for="h in commonHeaders"
              :key="h.key"
              @click="addHeader(h)"
            >{{ h.key }}</button>
            <span class="copy-fail" v-if="headerHint">{{ headerHint }}</span>
          </div>
          <KeyValueTable
            class="kv-hint-strong"
            v-model="request.headers"
            :key-placeholder="kvKeyPlaceholder"
            :value-placeholder="kvValuePlaceholder"
            :vars="vars"
            :declared="varDeclared"
            :declared-status="varDeclaredStatus"
            :neutral="preview"
            :readonly="preview"
            :auto-add="true"
          />
        </template>

        <template v-else-if="tab === 'body'">
          <div class="editor-tools">
            <div class="body-types">
              <button
                class="body-type"
                v-for="t in bodyTypes"
                :key="t.id"
                :class="{ active: currentBodyType.id === t.id }"
                :disabled="preview"
                @click="request.bodyType = t.id"
              >{{ t.label }}</button>
            </div>
            <button class="btn btn-sm" v-if="!preview" @click="formatBody">
              {{ currentBodyType.id === 'form' ? '按 key 排序' : '格式化' }}
            </button>
            <span class="hint" v-if="!bodyCheck.ok" style="color: var(--red)">
              格式有问题：{{ bodyCheck.msg }}
            </span>
            <span class="hint" v-else-if="bodyCheck.msg">{{ bodyCheck.msg }}</span>
            <span class="hint" v-else-if="currentBodyType.id === 'text'">
              纯文本，不做格式校验
            </span>
            <span class="hint" v-else-if="currentBodyType.id === 'form'">
              字段按行填在下面，发送时拼成 a=1&amp;b=2
            </span>
          </div>

          <KeyValueTable
            v-if="currentBodyType.id === 'form'"
            :model-value="request.bodyForm || []"
            @update:model-value="request.bodyForm = $event"
            key-placeholder="字段名"
            value-placeholder="字段值，支持变量"
            :vars="vars"
            :declared="varDeclared"
            :declared-status="varDeclaredStatus"
            :neutral="preview"
            :readonly="preview"
          />

          <VarField
            v-else
            v-model="request.body"
            anchor-class="hl-body"
            multiline
            pin-panel
            :input-class="bodyInputClass"
            :readonly="preview"
            :vars="vars"
            :declared="varDeclared"
            :declared-status="varDeclaredStatus"
            :json="currentBodyType.id === 'json'"
            :neutral="preview"
            insert-title="插入数据"
          />
        </template>

        <!-- 前置 / 后置脚本：整块在 ScriptEditor 里（工具带 / 脚本框 / 公共脚本库 / 单跑结果） -->
        <ScriptEditor
          v-else-if="tab === 'script' || tab === 'afterScript'"
          :request="request"
          :vars="vars"
          :declared="varDeclared"
          :declared-status="varDeclaredStatus"
          :placeholder-vars="placeholderVars"
          :phase="tab === 'afterScript' ? 'post' : 'pre'"
          :preview="preview"
          :sending="sending"
          :script-running="scriptRunning"
          :script-run="scriptRun"
          :hide-script-run="hideScriptRun"
          @run-script="emit('run-script', $event)"
          @open-env="emit('open-env')"
        />

        <template v-else-if="tab === 'assert'">
          <div class="assert-row" v-for="(a, i) in request.assertions" :key="i">
            <select class="kv-input" v-model="a.target" :disabled="preview">
              <option value="status">状态码</option>
              <option value="time">响应耗时</option>
              <option value="size">响应大小（字节）</option>
              <option value="header">响应头</option>
              <option value="json">JSON 路径</option>
            </select>
            <input
              class="kv-input"
              v-model="a.path"
              :disabled="preview || !needAssertPath(a.target)"
              :placeholder="assertPathPlaceholder(a.target)"
            />
            <select class="kv-input" v-model="a.op" :disabled="preview">
              <option v-for="o in ops" :key="o.value" :value="o.value">{{ o.label }}</option>
            </select>
            <input
              class="kv-input"
              v-model="a.expect"
              :disabled="preview || a.op === 'exists'"
              :placeholder="expectPlaceholder(a.op)"
            />
            <button class="btn-icon" v-if="!preview" title="删除" @click="removeAssertion(i)">
<Icon name="trash" />
            </button>
          </div>
          <button class="btn btn-sm" v-if="!preview" @click="addAssertion">＋ 添加断言</button>
          <div class="hint" style="margin-top: 8px">
            每次发送后自动校验，结果在下方的「断言」标签里。
          </div>
        </template>

        <template v-else>
          <div class="extract-row" v-for="(x, i) in request.extracts" :key="i">
            <!-- 老数据没有 from，缺省当 JSON / body（那时只有这一种来源） -->
            <select
              class="kv-input"
              :value="x.from || 'body'"
              :disabled="preview"
              @change="x.from = $event.target.value"
            >
              <option v-for="s in extractSources" :key="s.value" :value="s.value">
                {{ s.label }}
              </option>
            </select>
            <input
              class="kv-input"
              v-model="x.path"
              :disabled="preview || (x.from || 'body') === 'status'"
              :placeholder="extractPathPlaceholder(x.from || 'body')"
            />
            <span style="color: var(--text-mute); text-align: center">→</span>
            <input
              class="kv-input key"
              v-model="x.to"
              :readonly="preview"
              placeholder="写入变量名，如 token"
            />
            <button class="btn-icon" v-if="!preview" title="删除" @click="removeExtract(i)">
<Icon name="trash" />
            </button>
          </div>
          <button class="btn btn-sm" v-if="!preview" @click="addExtract">＋ 添加提取</button>
          <div class="hint error-text" v-if="extractIssues.length" style="margin-top: 8px">
            这些行发送时会被跳过：{{ extractIssues.join('；') }}
          </div>
          <div class="hint" style="margin-top: 8px">{{ extractHint }}</div>
        </template>
      </div>

    </div>
  `,
});
