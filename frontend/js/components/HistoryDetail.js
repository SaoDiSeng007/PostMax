import { computed, defineComponent, ref, watch } from 'vue';
import RequestEditor from './RequestEditor.js';
import ResponsePanel from './ResponsePanel.js';
import { historyChecks, resendHistory, state, stopHistorySend } from '../store.js';
import { beginResizeResponse, resizeByKey } from '../ui.js';

/**
 * 历史记录右侧：和接口页是**同一个页面**。
 *
 * 上面是当时填的那份请求（请求编辑器原样摆出来，URL / 参数 / 请求头 / 请求体 /
 * 前置后置脚本都在各自的位置），下面是这次回来的响应。以前这里另做了一套
 * 「请求 / 响应 / 响应头」页签，同一个东西两套长相 —— 回看历史时要重新学一遍
 * 在哪儿找，还得来回切页签。
 *
 * 这是一份**只读快照**：{{变量}} 不替换、请求头是手填的那几行，没有编辑模式。
 * 「当时真正发到哪儿」由 URL 下面那行「实际地址」回答（取自后端 PreparedRequest）。
 *
 * 唯一的出口是「发送」：按这条记录原样再发一次，结果记成一条**新的**历史记录，
 * 原来那条一个字都不动。
 */
export default defineComponent({
  name: 'HistoryDetail',
  components: { RequestEditor, ResponsePanel },
  props: {
    entry: { type: Object, default: null },
  },
  setup(props) {
    /** 后端回来的那份 */
    const detail = computed(() => props.entry?.detail || null);

    /**
     * 正在按 id 取这条记录的完整内容。
     *
     * 列表只拉摘要（每条完整记录带响应体，后端最多留 256KB），
     * 点开哪条才去取哪条 —— 这段时间里显示「载入中」，别摆一句
     * 「只存了摘要」（那是老记录才该说的话）。
     */
    const loading = computed(() => !!props.entry?.detailLoading);

    /**
     * 交给编辑器的那份请求。
     *
     * 必须克隆：编辑器会把这个对象当自己的请求来用（URL 和 Params 互相反写、
     * 表格增删行、切 bodyType 的入口都还在，只是当前摆在只读模式）。直接把
     * entry.request 递进去，历史就跟着页面的读写一起变了 —— 它是证据，不是草稿。
     *
     * 顺手把字段补齐：老记录可能缺 params / bodyForm，编辑器里那些 v-for 会散架。
     * 更老的一批连 request 都没存，只有 detail.request（实际发出的那份），
     * 那就退而求其次摆它 —— 有总比只剩一句「只存了摘要」强。
     *
     * 用 ref 而不是 computed：换记录时整份换掉，编辑器内部再怎么读都不会就地改动它。
     * computed 靠依赖失效重算，而这里要的正是「换记录才换」。
     */
    const viewRequest = ref(null);

    function draftOf(entry) {
      const src = entry?.request || entry?.detail?.request;
      if (!src) return null;
      const draft = JSON.parse(JSON.stringify(src));

      draft.url = typeof draft.url === 'string' ? draft.url : '';
      draft.method = draft.method || 'GET';
      draft.body = typeof draft.body === 'string' ? draft.body : '';
      draft.script = typeof draft.script === 'string' ? draft.script : '';
      draft.afterScript = typeof draft.afterScript === 'string' ? draft.afterScript : '';
      draft.bodyType = draft.bodyType || 'json';

      ['params', 'headers', 'pathParams', 'bodyForm', 'assertions', 'extracts'].forEach((key) => {
        const rows = Array.isArray(draft[key]) ? draft[key] : [];
        // enabled 缺省当启用：老数据（尤其是从 detail.request 退回来的）没有这个字段，
        // 缺了会让表格里每一行都显示成「没勾」，看着像全都没发出去
        draft[key] = rows.map((row) =>
          row && typeof row === 'object' ? { enabled: row.enabled !== false, ...row } : row
        );
      });

      return draft;
    }

    /*
     * 换一条记录就换一份快照。
     *
     * 重发成功后会选中**新记下的那条**，这里跟着换 —— 新记录里存的正是刚才发出去
     * 的那份请求，所以页面上看到的内容不会跳。
     */
    watch(
      () => props.entry,
      (entry) => {
        viewRequest.value = draftOf(entry);
      },
      { immediate: true }
    );

    /**
     * 这一次重发的状态。只有「算在当前这条记录头上」的那份才拿来用 ——
     * 状态是全局一份，换了记录还挂着上一份的断言结果，等于把别人的结论摆在这儿。
     */
    const sendState = computed(() => {
      const s = state.historySend;
      if (!s || !props.entry || s.entryId !== props.entry.id) {
        return { sending: false, error: '', cancelled: false, run: null };
      }
      return s;
    });
    /** 刚发完那一次的断言 / 提取 / 脚本写入；看旧记录时是 null */
    const sendRun = computed(() => sendState.value.run);

    /**
     * 响应区要摆的断言 / 提取结果。
     *
     * 以前只认 sendRun：只有「刚在这页重发过」才有结果，接口页发完再去历史点开
     * 那条，提取变量页永远空着 —— 而那正是最常发生的路径。现在新记录发送时
     * 就存了结果，老记录按留存的响应补算；sendRun 只优先在刚发完那一下。
     */
    const checks = computed(() => {
      const run = sendRun.value;
      if (run) {
        return {
          assertions: run.assertions || [],
          extracts: run.extracts || [],
          rebuilt: false,
        };
      }
      return historyChecks(props.entry);
    });

    const resend = () => {
      if (!viewRequest.value || sendState.value.sending) return;
      resendHistory(props.entry, viewRequest.value);
    };
    const stop = () => stopHistorySend();

    /** 清掉这一次的脚本日志。清的是刚发那一次的展示，不碰会话里那份控制台 */
    const clearRunConsole = () => {
      const run = state.historySend.run;
      if (!run) return;
      run.console = [];
      run.consoleDropped = 0;
    };

    /**
     * 这条记录**实际发出**的完整地址（变量已换成真值、路径参数也填好了）。
     *
     * 只认后端 PreparedRequest 那份；没有 detail 的老记录退回摘要里的 url。
     * 编辑器里摆的是当时填的模板，这一行回答「真正发的是哪儿」。
     */
    const sentUrl = computed(() => detail.value?.request?.url || props.entry?.url || '');

    return {
      detail, viewRequest, sentUrl, loading,
      sendState, sendRun, checks, resend, stop,
      clearRunConsole,
      state, beginResizeResponse, resizeByKey,
    };
  },
  template: `
    <div class="hist-view">
      <div class="card" v-if="!entry">
        <div class="empty">
          <span class="empty-title">没有选中任何记录</span>
          <span class="empty-hint">在左边点一条，这里显示那次调用发出的请求和回来的响应</span>
        </div>
      </div>

      <div class="card" v-else-if="loading">
        <div class="empty">
          <span class="empty-title">正在载入这条记录…</span>
          <span class="empty-hint">请求与响应正在从后端取回来</span>
        </div>
      </div>

      <div class="card" v-else-if="!viewRequest">
        <div class="empty">
          <span class="empty-title">这条记录只存了摘要</span>
          <span class="empty-hint">
            它是旧版本记下的，只留了方法、地址、状态和耗时。<br />
            之后发送的记录都会带上完整的请求与响应。
          </span>
        </div>
      </div>

      <template v-else>
        <!--
          重发失败 / 被叫停时，原记录的响应继续留在下面 —— 这里只说明这一次没成，
          不抢响应区，也不改这条历史（历史是证据）。
        -->
        <div
          class="hist-send-note"
          :class="{ bad: sendState.error }"
          v-if="sendState.error || sendState.cancelled"
        >
          {{ sendState.error || '已取消这次发送：请求可能已经发到上游，这里不再等它的响应' }}
        </div>

        <!--
          和接口页同一个工作区：编辑器在上、响应在下，中间那条能拖。
          历史里以前是写死的 360，响应长一点就得靠整页滚 —— 现在和接口页一样可调。

          编辑器是**只读预览**：变量按占位符显示、不判有没有值；保存 / 运行都收起来。
          「发送」不在这儿另摆一颗 —— 它就在 URL 后面，和接口页同一个位置。
        -->
        <div class="workspace hist-workspace">
          <RequestEditor
            :request="viewRequest"
            :sent-url="sentUrl"
            :preview="true"
            send-in-bar
            :sending="sendState.sending"
            hide-actions
            hide-script-run
            :style="{ height: state.historyEditorHeight + 'px' }"
            @send="resend"
            @stop="stop"
          />
          <div
            class="splitter-h"
            title="拖拽调整响应区高度（键盘：↑ / ↓）"
            role="separator"
            aria-orientation="horizontal"
            aria-label="调整响应区高度"
            :aria-valuenow="state.historyEditorHeight"
            tabindex="0"
            @mousedown="beginResizeResponse($event, 'historyEditorHeight')"
            @keydown="resizeByKey('response', $event, 'historyEditorHeight')"
          ></div>
          <!-- 断言 / 提取跟着这条记录走：刚重发完用这次的，其它时候用存下来的 -->
          <ResponsePanel
            v-if="detail || sendState.sending"
            :response="detail"
            :sending="sendState.sending"
            :assertions="checks.assertions"
            :extracts="checks.extracts"
            :checks-rebuilt="checks.rebuilt"
            :writes="sendRun ? sendRun.writes : []"
            :write-status="sendRun ? sendRun.writeStatus : null"
            :unresolved="sendRun ? sendRun.unresolved || [] : []"
            :script-ran="!!(sendRun && (sendRun.pre || sendRun.post))"
            :console-entries="sendRun ? sendRun.console : []"
            :console-dropped="sendRun ? sendRun.consoleDropped : 0"
            @clear-console="clearRunConsole"
          />
          <div class="card" v-else>
            <div class="empty">
              <span class="empty-title">这次没有留下响应</span>
              <span class="empty-hint">记录里只有当时填的请求，重发一次才有响应可看</span>
            </div>
          </div>
        </div>
      </template>
    </div>
  `,
});
