import { computed, defineComponent, onUnmounted, ref, watch } from 'vue';
import BodyView from './BodyView.js';
import ConsolePanel from './ConsolePanel.js';
import JsonSearchBar from './JsonSearchBar.js';
import PanelTabs from './PanelTabs.js';
import { EXTRACT_SOURCES, formatValue } from '../assert.js';
import { splitUnresolved } from '../api.js';
import { formatSize, truncateNotice } from '../format.js';
import { caretOnly } from '../caretOnly.js';
import { useCopy, useCopyFlag } from '../useCopy.js';
import { useJsonSearch } from '../useJsonSearch.js';

/** 下方：响应状态 + Body / Headers / 实际请求 / 断言结果 / 提取结果 / 控制台。 */
export default defineComponent({
  name: 'ResponsePanel',
  components: { BodyView, ConsolePanel, JsonSearchBar, PanelTabs },
  props: {
    response: { type: Object, default: null },
    sending: { type: Boolean, default: false },
    error: { type: String, default: '' },
    /** 上一次发送是被「停止」叫停的。和 error 分开：不是失败，没什么可查的 */
    cancelled: { type: Boolean, default: false },
    assertions: { type: Array, default: () => [] },
    /** 这一次发送的提取结果：成功几条、失败的为什么失败（见 store 的 extractResults） */
    extracts: { type: Array, default: () => [] },
    /**
     * 历史里的结果是从留存响应补算的（旧记录当时没存）。
     * 值来自当时的响应，但和环境里「现在的值」不一定是同一回事，明说一句。
     */
    checksRebuilt: { type: Boolean, default: false },
    /**
     * 这一次发送里脚本 env.set() 写进去的变量，每条带落点（账号 / 哪个分组）。
     * 只报数量不够：写进账号或已存在的分组时，环境页里不会多出新行。
     */
    writes: { type: Array, default: () => [] },
    /** 后端写回结果：{ persisted, message }，区分「已提取但未落库」和「已写入环境」 */
    writeStatus: { type: Object, default: null },
    /** 这次发送到底跑没跑脚本 —— 跑了却零写入，得说一句，否则看起来像功能坏了 */
    scriptRan: { type: Boolean, default: false },
    /**
     * 发送时仍没有值的变量（sendThrough 的缺口盘点，见 store.unresolvedAtSend）。
     * 每条 { name, status, desc }：desc 说清是谁会写 / 为什么来不及 / 去哪儿配。
     */
    unresolved: { type: Array, default: () => [] },
    /** 控制台那一页：会话里脚本的 console 输出（不是请求日志） */
    consoleEntries: { type: Array, default: () => [] },
    consoleDropped: { type: Number, default: 0 },
    /**
     * 抓包页 / 历史重发用的精简模式：只留 Body / Headers 两页，
     * 不渲染「实际请求 / 断言 / 提取变量 / 控制台」与脚本相关提示行。
     */
    simple: { type: Boolean, default: false },
    /** simple 模式下 Body 页顶部的提示（抓包原始响应缺失正文的原因） */
    bodyNote: { type: String, default: '' },
    /**
     * 「单独点『运行』跑脚本、这次有 console 输出」的自增信号（store 的 consoleLog.reveal）。
     * 靠着它自动切到控制台；发送时前置/后置脚本的输出不带这个信号，默认仍看 Body。
     */
    consoleReveal: { type: Number, default: 0 },
    /** 还没有响应时那句指引；空 = 接口页默认那句 */
    emptyHint: { type: String, default: '' },
  },
  emits: ['clear-console'],
  setup(props) {
    const tab = ref('body');
    /** 控制台是不是被自动打开的：只有这种才会在新响应回来时自动退回 Body */
    let autoConsole = false;

    /** 手点页签一律算用户自己的选择，之后的自动回退不再插手 */
    const chooseTab = (name) => {
      tab.value = name;
      autoConsole = false;
    };

    /** 页签清单：计数为 0 / 缺省的角标不画（PanelTabs 的口径，编辑器同款） */
    const responseTabs = computed(() => {
      if (props.simple) {
        return [
          { id: 'body', label: 'Body' },
          { id: 'headers', label: 'Headers', count: props.response?.headers?.length || 0 },
        ];
      }
      return [
        { id: 'body', label: 'Body' },
        { id: 'headers', label: 'Headers', count: props.response?.headers?.length || 0 },
        { id: 'request', label: '实际请求' },
        { id: 'assert', label: '断言', count: props.assertions?.length || 0 },
        { id: 'extract', label: '提取变量', count: props.extracts?.length || 0 },
        // 控制台放最后：脚本的输出和「请求结果」是一件事的两面
        { id: 'console', label: '控制台', count: props.consoleEntries?.length || 0 },
      ];
    });

    watch(
      () => props.consoleReveal,
      (now, before) => {
        if (now <= (before ?? 0) || !props.consoleEntries.length) return;
        tab.value = 'console';
        autoConsole = true;
      }
    );

    // 上一次单独跑脚本自动打开的控制台，别把下一次「发送」回来的响应盖住。
    // 用户手点的页签不动 —— 那是明确的选择，不是默认行为。
    watch(
      () => props.response,
      (r) => {
        if (!r || !autoConsole) return;
        tab.value = 'body';
        autoConsole = false;
      }
    );
    const { copied, copy } = useCopyFlag();
    /** 复制失败时给一句话 —— 静默 return 会让人分不清「没点上」还是「不支持」 */
    const copyError = ref('');
    /** 复制失败的提示共用一条定时器：连续点几条时，别让前一条的定时器提前清掉后一条 */
    let copyErrTimer = 0;
    const copyFail = (msg) => {
      copyError.value = msg;
      clearTimeout(copyErrTimer);
      copyErrTimer = setTimeout(() => (copyError.value = ''), 2500);
    };
    onUnmounted(() => clearTimeout(copyErrTimer));
    /**
     * Body 的三种看法由 BodyView 管，这里留一份给搜索用：
     * 搜索按当前视图走 —— JSON / Raw 档在可见文本里原地高亮，展开折叠档按节点定位；
     * 敲关键词只更新搜索状态，不会自动切视图。
     * 关键词、命中列表、上下条与「provide('jt')」都在 useJsonSearch 里 ——
     * 历史详情接的是同一份，两处别各写一遍。
     */
    const {
      bodyView, jt, searchInput, canSearch, matchPaths, textMatches, matchTotal,
      searchCapped, searchNodeLimit, currentIndex, nextMatch, prevMatch,
    } = useJsonSearch(computed(() => props.response?.body));

    const statusClass = computed(() => {
      const s = props.response?.status ?? 0;
      if (s >= 200 && s < 300) return 'ok';
      if (s >= 400) return 'err';
      return 'warn';
    });

    /**
     * 提取结果里「从哪儿取的」写成人话。
     *
     * 提取规则本身有三个字段（来源 / 路径 / 变量名），结果行如果只摆变量名，
     * 取错路径时根本看不出是哪条规则。状态码没有路径，别硬拼一个空括号。
     */
    const sourceLabel = (from) =>
      (EXTRACT_SOURCES.find((s) => s.value === (from || 'body')) || {}).label || 'JSON';

    const extractFromText = (x) => {
      const from = x.from || 'body';
      if (from === 'status') return '状态码';
      return `${sourceLabel(from)} · ${x.path || '(没填路径)'}`;
    };

    /**
     * 提取结果一行一个「复制」：几个变量就几个按钮，点哪个复制哪个 ——
     * 不做勾选、不批量，省掉「先选再复制」那一步。
     *
     * 复制的是**值本身**（对象按 JSON 给），不拼「名字=值」：
     * 拿 token、拿 id 去别处粘贴时，多数只要那一段。变量名就在旁边摆着，
     * 需要 {{名字}} 的话走编辑区的变量插入，不用从这儿拷。
     */
    const { copied: copiedExtract, copy: copyExtract } = useCopy();
    const copyExtractValue = async (x, i) => {
      if (await copyExtract(formatValue(x.value), 'x' + i)) {
        copyError.value = '';
        return;
      }
      copyFail(`自动复制失败，请手动选中「${x.key || '这个变量'}」的值`);
    };

    /** 把整条响应（状态 + 头 + 体）拼成纯文本，用于一键复制。 */
    const buildFullText = () => {
      const r = props.response;
      if (!r) return '';
      const lines = [`HTTP ${r.status} ${r.statusText}`, `耗时: ${r.time} ms`, `大小: ${r.size} B`, ''];
      lines.push('--- 响应头 ---');
      r.headers.forEach((h) => lines.push(`${h.key}: ${h.value}`));
      lines.push('', '--- 响应体 ---', r.body);
      return lines.join('\n');
    };

    const copyAll = async () => {
      if (await copy(buildFullText())) {
        copyError.value = '';
        return;
      }
      copyFail('自动复制失败，请手动选择内容');
    };

    /** 大响应那句话；空串 = 不用提示 */
    const truncateNote = computed(() => truncateNotice(props.response));
    /** 提取结果徽标：只有后端明确确认落库才写「已写入」，否则写「已提取」或「未落库」 */
    const extractOkLabel = computed(() => {
      if (!props.writeStatus) return '已提取';
      if (props.writeStatus.persisted === false) return '已提取·未落库';
      if (props.writeStatus.persisted === true) return '已写入';
      return '已提取';
    });

    return {
      tab, chooseTab, responseTabs, bodyView, copied, copyError, canSearch, statusClass,
      extractOkLabel,
      extractFromText, copiedExtract, copyExtractValue,
      formatSize, copyAll, formatValue, splitUnresolved, truncateNote,
      jt, searchInput, matchPaths, textMatches, matchTotal, searchCapped, searchNodeLimit,
      currentIndex, nextMatch, prevMatch, caretOnly,
    };
  },
  template: `
    <div class="card card-response">
      <!--
        脚本跑了一次却零写入时给一句说明 —— 不说清楚，看起来像功能坏了。
        写成功的变量不再在这里展示，去环境变量页看。
      -->
      <div class="writes-line" v-if="!simple && !sending && scriptRan && !writes.length">
        <span class="wl-title wl-none">脚本跑了，但没写入任何变量</span>
        <span class="wl-hint" v-if="writeStatus && writeStatus.message">{{ writeStatus.message }}</span>
        <span class="wl-hint" v-else>脚本里要有一句 <code>env.set('名字', 值)</code> 才会写</span>
      </div>

      <!--
        发送时仍没有值的变量（「这一次发送」的事实清单）。
        编辑器顶上的告示是发送前的判断 —— 本请求前置会写的先不拦；前置真跑完了还缺，
        这次就只能原样占位符发出去，这里照单列出。琥珀色：请求照样发了，这不是拦路，
        是让你对着名单决定去跑哪个请求 / 补哪个配置。
      -->
      <div class="writes-line unresolved-line" v-if="!simple && !sending && unresolved.length">
        <span class="wl-title">发送时有 {{ unresolved.length }} 个变量没有值</span>
        <span class="wl-item" v-for="u in unresolved" :key="u.name" :title="u.desc">
          <b>{{ u.name }}</b>
          <span class="wl-where" v-if="u.desc">{{ u.desc }}</span>
        </span>
      </div>

      <!-- 三种空态统一成「一句话 + 一句指引」，和全站其他地方一个形状 -->
      <div v-if="sending" class="empty">
        <div class="spinner"></div>
        <span class="empty-title">请求发送中…</span>
      </div>

      <!-- 叫停不是失败：标题不写「发送失败」，也不上红 -->
      <div v-else-if="cancelled" class="empty">
        <span class="empty-title">已取消这次发送</span>
        <span class="empty-hint">请求可能已经发到上游了，这里只是不再等它的响应</span>
      </div>

      <div v-else-if="error && !response" class="empty empty-bad">
        <span class="empty-title">发送失败</span>
        <span class="empty-hint">{{ error }}</span>
      </div>

      <div v-else-if="!response" class="empty">
        <span class="empty-title">还没有响应</span>
        <span class="empty-hint">{{ emptyHint || '填好 URL 后点「发送」，结果会显示在这里' }}</span>
      </div>

      <template v-else>
        <!--
          状态行不再单独占一行：响应信息（状态徽章 / 耗时 / 大小 / 断言提取统计 /
          复制）全部挪到页签行最右边，跟着搜索框共用一行 —— 响应区少占一整行。
        -->
        <!-- 已拿到 200 响应但后置脚本失败：保留响应正文可看，顶部另挂一条错误说明 -->
        <div class="truncated-hint" v-if="error" role="alert">{{ error }}</div>
        <div class="truncated-hint" v-if="truncateNote">{{ truncateNote }}</div>

        <PanelTabs :items="responseTabs" :model-value="tab" @update:model-value="chooseTab">
          <template #end>
            <!-- 不是 JSON 时这框永远禁用，纯属占地方：直接不画，省出一条搜索框的宽 -->
            <JsonSearchBar
              v-if="canSearch"
              v-model="searchInput"
              :can-search="canSearch"
              :total="matchTotal"
              :index="currentIndex"
              :capped="bodyView === 'tree' && searchCapped"
              :node-limit="searchNodeLimit"
              :show-nav="canSearch && !!jt.keyword.trim()"
              @prev="prevMatch"
              @next="nextMatch"
            />
            <span class="badge" :class="statusClass">{{ response.status }} {{ response.statusText }}</span>
            <span class="badge mute" v-if="simple && response.fromCache" title="浏览器直接从缓存返回，没有走网络">来自缓存</span>
            <span class="metric">耗时 <b>{{ response.time }} ms</b></span>
            <span class="metric">大小 <b>{{ formatSize(response.size) }}</b></span>
            <span class="copy-fail" v-if="copyError">{{ copyError }}</span>
            <button class="btn btn-sm" @click="copyAll">{{ copied ? '已复制' : '复制完整响应' }}</button>
          </template>
        </PanelTabs>

        <!-- 控制台那一页自己滚（列表跟着新日志走），外层就别再套一层滚动 -->
        <div class="pane" :class="{ 'pane-console': tab === 'console' }">
          <template v-if="tab === 'body'">
            <div class="hint cap-body-missing" v-if="simple && bodyNote">{{ bodyNote }}</div>
            <BodyView
              v-model:view="bodyView"
              :text="response.body || ''"
              :keyword="jt.keyword"
              :current-index="currentIndex"
            />
          </template>

          <template v-else-if="tab === 'headers'">
            <div class="data-table">
              <div class="data-row" v-for="(h, i) in response.headers" :key="i">
                <span class="data-key">{{ h.key }}</span>
                <span class="data-value">{{ h.value }}</span>
              </div>
            </div>
          </template>

          <template v-else-if="tab === 'request'">
            <div class="sent-line">
              <span class="method" :class="response.request.method">{{ response.request.method }}</span>
              <span class="kv-url">
                <span
                  v-for="(p, i) in splitUnresolved(response.request.url)"
                  :key="i"
                  :class="{ 'var-miss': p.miss }"
                >{{ p.text }}</span>
              </span>
            </div>

            <div class="sent-label" v-if="response.request.headers.length">请求头</div>
            <div class="data-table" v-if="response.request.headers.length">
              <div class="data-row" v-for="(h, i) in response.request.headers" :key="i">
                <span class="data-key">{{ h.key }}</span>
                <span class="data-value"><span
                  v-for="(p, j) in splitUnresolved(h.value)"
                  :key="j"
                  :class="{ 'var-miss': p.miss }"
                >{{ p.text }}</span></span>
              </div>
            </div>

            <div class="sent-label" v-if="response.request.body">请求体</div>
            <div class="code-box" v-if="response.request.body"><pre class="jt selectable" v-bind="caretOnly"><span
              v-for="(p, i) in splitUnresolved(response.request.body)"
              :key="i"
              :class="{ 'var-miss': p.miss }"
            >{{ p.text }}</span></pre></div>
          </template>

          <!--
            断言是断言、提取是提取：两页各管一件事。
            以前提取结果塞在断言页里当第二段，看着像「一条断言」，翻起来还得先知道
            它藏在断言下面 —— 提取规则配在另一页，结果却跑去断言页，对不上。
          -->
          <template v-else-if="tab === 'assert'">
            <div v-if="checksRebuilt" class="hint">
              这条记录没存当时的断言结果，下面是按留存的响应重新算出的
            </div>
            <div v-if="!assertions.length" class="hint">
              没有断言结果 —— 这个请求没配断言，或者这次还没执行。
            </div>
            <div class="assert-result" v-for="(a, i) in assertions" :key="'a' + i">
              <span class="badge" :class="a.ok ? 'ok' : 'err'">{{ a.ok ? '通过' : '失败' }}</span>
              <span class="assert-label">{{ a.label }}</span>
              <span class="assert-actual">实际：{{ formatValue(a.actual) }}</span>
              <span class="assert-reason" v-if="a.reason && !a.ok">原因：{{ a.reason }}</span>
            </div>
          </template>

          <template v-else-if="tab === 'extract'">
            <div v-if="checksRebuilt" class="hint">
              这条记录没存当时的提取结果，下面是按留存的响应重新算出的
            </div>
            <div v-if="!extracts.length" class="hint">
              没有提取结果 —— 这个请求没配提取规则（在请求编辑区的「提取变量」页里加一行），或者这次还没执行。
            </div>
            <div class="extract-result" v-for="(x, i) in extracts" :key="'x' + i">
              <span class="badge" :class="x.ok ? 'ok' : 'err'">{{ x.ok ? extractOkLabel : '没取到' }}</span>
              <div class="extract-main">
                <div class="extract-head">
                  <span class="extract-name">{{ x.key || '(没填变量名)' }}</span>
                  <span class="extract-from" :title="extractFromText(x)">{{ extractFromText(x) }}</span>
                </div>
                <div class="extract-value" v-if="x.ok">{{ x.value }}</div>
                <div class="extract-value extract-miss" v-else>
                  {{ x.reason || '没取到值' }}
                </div>
              </div>
              <!-- 一行一个复制：多个变量各取所需，不用勾选 -->
              <button
                class="btn btn-sm btn-ghost extract-copy"
                v-if="x.ok"
                :class="{ copied: copiedExtract === 'x' + i }"
                :title="'复制 ' + (x.key || '这个变量') + ' 的值'"
                @click="copyExtractValue(x, i)"
              >{{ copiedExtract === 'x' + i ? '已复制' : '复制' }}</button>
            </div>
          </template>

          <template v-else>
            <ConsolePanel
              :entries="consoleEntries"
              :dropped="consoleDropped"
              @clear="$emit('clear-console')"
            />
          </template>
        </div>
      </template>
    </div>
  `,
});
