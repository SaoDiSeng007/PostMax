import {
  computed,
  defineComponent,
  nextTick,
  onMounted,
  onUnmounted,
  reactive,
  ref,
  watch,
} from 'vue';
import { state, openSettings } from '../store.js';
import {
  captureLoadToDebug,
  clearCapture,
  closeCaptureBrowser,
  retryCapturePoll,
  saveCaptureRow,
  setCaptureFilter,
  setCaptureKeyword,
  startCapture,
  stopCapture,
  unsaveCaptureRow,
} from '../store/capture.js';
import {
  countsOf,
  filterItems,
  filterSavedRecords,
  highlightSegments,
  hostOf,
  itemKey,
  keywordTerms,
  methodClass,
  stampName,
  statusBadgeClass,
  typeLabelOf,
} from '../captureMap.js';
import { formatSize } from '../format.js';

const pad2 = (n) => String(n).padStart(2, '0');

/** 耗时：小于 1 秒按毫秒，超过按秒（保留两位） */
const fmtMs = (ms) => {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(2)} s`;
};

/** 抓包行时间：HH:mm:ss */
const clockOf = (ts) => {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
};

/** 已保存行时间：MM-DD HH:mm */
const savedClockOf = (ts) => {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

/** 状态徽标：{ cls, text, title, detail } */
const statusOfRow = (row) => {
  if (row.state === 'pending') return { cls: 'wait', text: '等待中', title: '等待响应', detail: '' };
  if (row.state === 'failed') return { cls: 'fail', text: '失败', title: row.error || '请求失败', detail: '' };
  if (row.state === 'canceled') {
    return { cls: 'mute', text: '已取消', title: '请求被取消（canceled）', detail: '' };
  }
  if (row.status === null || row.status === undefined) return { cls: 'mute', text: '—', title: '', detail: '' };
  const statusText = String(row.statusText || '');
  const detail = row.state === 'done' && statusText && statusText.length <= 10 ? statusText : '';
  return {
    cls: statusBadgeClass(row.status),
    text: String(row.status),
    title: `${row.status} ${statusText}`.trim(),
    detail,
  };
};

/**
 * 抓包页：只做展示与选择的一张列表。
 *
 *   · 只收 HTTP / HTTPS 请求；筛选分「全部」「Fetch/XHR」「已保存」；URL 关键词空格分隔、全部命中并高亮；
 *   · 单击选中 → 底部浮出操作条（保存 / 载入请求 / 取消），双击或 Enter = 载入请求；
 *   · 「保存」先弹命名框，名称可空，空名按保存时刻 YYYY-MM-DD HH:mm:ss 命名；保存 / 取消保存成功都在页面中心弹 Toast；
 *   · 「载入请求」把抓到的请求作为临时标签页开到接口调试页（见 store.js 的 openCaptureTab）。
 */
export default defineComponent({
  name: 'CaptureWorkspace',
  setup() {
    const now = ref(Date.now());
    let timer = 0;
    const syncTimer = (on) => {
      if (timer) {
        clearInterval(timer);
        timer = 0;
      }
      if (!on) return;
      now.value = Date.now();
      timer = setInterval(() => {
        now.value = Date.now();
      }, 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    };
    watch(
      () => [state.capture.running, state.capture.startedAt],
      ([run, at]) => syncTimer(!!run && !!Number(at)),
      { immediate: true }
    );

    const scrollEl = ref(null);
    const filterInputEl = ref(null);
    const nameInputEl = ref(null);

    // ------------------------------- 列表数据 -------------------------------

    const savedById = computed(() => {
      const map = new Map();
      (state.capture.saved || []).forEach((rec) => {
        if (rec && rec.id) map.set(rec.id, rec);
      });
      return map;
    });

    const rows = computed(() => {
      const cap = state.capture;
      if (cap.filter === 'saved') {
        return filterSavedRecords(cap.saved, cap.keyword).map((rec) => {
          const row = {
            key: itemKey('saved', rec.id),
            kind: 'saved',
            id: rec.id,
            method: rec.method || 'GET',
            url: rec.url || '',
            type: rec.type || 'other',
            preflight: !!rec.preflight,
            state: 'done',
            status: rec.status === undefined ? null : rec.status,
            statusText: '',
            error: '',
            timeMs: Number(rec.timeMs) || 0,
            sizeBytes: Number(rec.sizeBytes) || 0,
            startedAt: Number(rec.savedAt) || 0,
            savedAt: Number(rec.savedAt) || 0,
            fromCache: false,
            saved: true,
            savedId: rec.id,
            name: rec.name || '',
          };
          row.st = statusOfRow(row);
          return row;
        });
      }
      return filterItems(cap.items, cap.filter, cap.keyword).map((it) => {
        const status = it.status === undefined ? null : it.status;
        const savedRec = it.savedId ? savedById.value.get(it.savedId) || null : null;
        const row = {
          key: itemKey('raw', it.id),
          kind: 'raw',
          id: it.id,
          method: it.method || 'GET',
          url: it.url || '',
          type: it.type || 'other',
          preflight: !!it.preflight,
          state: it.state || (status == null ? 'pending' : 'done'),
          status,
          statusText: it.statusText || '',
          error: it.error || '',
          timeMs: Number(it.timeMs) || 0,
          sizeBytes: Number(it.sizeBytes) || 0,
          startedAt: Number(it.startedAt) || 0,
          savedAt: savedRec ? Number(savedRec.savedAt) || 0 : 0,
          fromCache: !!it.fromCache,
          saved: !!savedRec,
          savedId: savedRec ? savedRec.id : '',
          name: savedRec ? savedRec.name || '' : '',
        };
        row.st = statusOfRow(row);
        return row;
      });
    });

    const terms = computed(() => keywordTerms(state.capture.keyword));
    const counts = computed(() => countsOf(state.capture.items, state.capture.saved));
    const baseTotal = computed(() => {
      if (state.capture.filter === 'saved') return counts.value.saved;
      if (state.capture.filter === 'fetchxhr') return counts.value.fetchxhr;
      return counts.value.all;
    });

    const selectedKey = computed(() => {
      const sel = state.capture.selected;
      return sel && sel.kind && sel.id ? itemKey(sel.kind, sel.id) : '';
    });
    const selectedRow = computed(() => rows.value.find((r) => r.key === selectedKey.value) || null);

    /** 选中的行被筛掉 / 被移除（取消保存、清空列表）后，选区跟着清掉 */
    watch(rows, (list) => {
      const sel = state.capture.selected;
      if (!sel || !sel.kind || !sel.id) return;
      const key = itemKey(sel.kind, sel.id);
      if (!list.some((r) => r.key === key)) state.capture.selected = { kind: '', id: '' };
    });

    // ------------------------------- 文案 -------------------------------

    const elapsed = computed(() => {
      const started = Number(state.capture.startedAt) || 0;
      if (!started) return '00:00';
      const total = Math.floor(Math.max(0, now.value - started) / 1000);
      return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
    });

    const liveText = computed(() => {
      const cap = state.capture;
      if (cap.running) return '抓包中';
      return cap.browserAlive ? '已停止' : '浏览器已关闭';
    });

    const subText = computed(() => {
      const cap = state.capture;
      if (cap.browserStarting) return '正在打开抓包浏览器窗口…';
      if (cap.running) {
        return cap.browserAlive
          ? 'Chrome 独立窗口 · 实时采集所有 HTTP(S) 请求；首次需在打开的窗口里登录一次'
          : '抓包中 · 浏览器已关闭，点「开始抓包」重新打开（沿用上次的登录态）';
      }
      if (cap.browserAlive) return '已停止采集 · 浏览器窗口仍保留，再次开始会复用（登录态也在）';
      return '浏览器已关闭 · 点「开始抓包」重新打开（沿用上次的登录态）';
    });

    const filterCount = computed(() => `显示 ${rows.value.length} 条 / 共 ${baseTotal.value} 条`);
    const timeHead = computed(() => (state.capture.filter === 'saved' ? '保存时间' : '时间'));
    const footLeft = computed(
      () => `共 ${counts.value.all} 条 · 当前显示 ${rows.value.length} 条 · 已保存 ${counts.value.saved} 条`
    );

    const termsText = computed(() => {
      const list = terms.value;
      if (!list.length) return '没有匹配的请求，换个关键词试试。';
      return `没有地址同时包含 ${list.map((t) => `「${t}」`).join(' ')} 的请求。多个关键词要同时命中，可以删掉几个词再试。`;
    });

    /** 列表空态：没有内容时给出标题 / 说明 / 一个出口 */
    const emptyState = computed(() => {
      if (rows.value.length) return null;
      const cap = state.capture;
      const kw = String(cap.keyword || '').trim();
      if (cap.filter === 'saved') {
        if (!counts.value.saved) {
          return {
            icon: 'star',
            title: '还没有保存的记录',
            text: '在「全部」里选中一条抓到的请求，点下方「保存」；保存后的记录会留在这里，清空列表后也还在。',
            action: 'show-all',
            actionText: '去「全部」看看',
            primary: false,
          };
        }
        return {
          icon: kw ? 'search' : 'inbox',
          title: kw ? '没有 URL 匹配的请求' : '没有可显示的请求',
          text: kw ? termsText.value : '换个筛选条件试试。',
          action: kw ? 'clear-filter' : '',
          actionText: kw ? '清空筛选' : '',
          primary: false,
        };
      }
      if (!counts.value.all) {
        if (cap.running && cap.browserAlive) {
          return {
            icon: 'capture',
            title: '等待请求…',
            text: '抓包已开启。在打开的浏览器窗口里操作页面，HTTP / HTTPS 请求会一条条实时出现在这里。',
            action: '',
            actionText: '',
            primary: false,
          };
        }
        if (!cap.browserAlive && !cap.running) {
          return {
            icon: 'capture',
            title: '抓包浏览器已关闭',
            text: '点「开始抓包」会重新打开独立浏览器窗口，并沿用上次的登录态，之前在窗口里登录过的站点不用再登一次。',
            action: 'start',
            actionText: '开始抓包',
            primary: true,
          };
        }
        return {
          icon: 'capture',
          title: '还没有抓到请求',
          text: '点「开始抓包」，在弹出的浏览器窗口里正常操作页面，HTTP / HTTPS 请求会实时出现在这张表里。',
          action: 'start',
          actionText: '开始抓包',
          primary: true,
        };
      }
      if (cap.filter === 'fetchxhr' && !kw && !counts.value.fetchxhr) {
        return {
          icon: 'inbox',
          title: '没有 Fetch/XHR 请求',
          text: '当前抓到的都是页面、图片、脚本等资源；JS 发出的接口请求（fetch / XHR）和预检请求会出现在这里。',
          action: 'show-all',
          actionText: '去「全部」看看',
          primary: false,
        };
      }
      return {
        icon: kw ? 'search' : 'inbox',
        title: kw ? '没有 URL 匹配的请求' : '没有可显示的请求',
        text: kw ? termsText.value : '换个筛选条件试试。',
        action: kw ? 'clear-filter' : '',
        actionText: kw ? '清空筛选' : '',
        primary: false,
      };
    });

    // ------------------------------- 交互 -------------------------------

    const keyword = computed({
      get: () => state.capture.keyword,
      set: (v) => setCaptureKeyword(v),
    });

    const pick = (row) => {
      if (!row) return;
      state.capture.selected = { kind: row.kind, id: row.id };
    };

    const clearSelection = () => {
      state.capture.selected = { kind: '', id: '' };
    };

    const loading = ref(false);
    const load = async (row) => {
      if (!row || loading.value) return;
      loading.value = true;
      try {
        await captureLoadToDebug(row.kind, row.id);
      } finally {
        loading.value = false;
      }
    };

    const toggleCapture = () => {
      if (state.capture.running) return stopCapture();
      return startCapture();
    };

    const onEmptyAction = (action) => {
      if (action === 'show-all') {
        setCaptureFilter('all');
        return;
      }
      if (action === 'start') {
        startCapture();
        return;
      }
      if (action === 'clear-filter') {
        setCaptureKeyword('');
        if (state.capture.filter !== 'all') setCaptureFilter('all');
      }
    };

    /** URL 高亮分段：host 一段色、path 一段色，命中的关键词用 <mark> */
    const urlSegs = (row) => {
      const url = String((row && row.url) || '');
      const list = terms.value;
      const host = hostOf(url);
      if (!host) {
        return highlightSegments(url, list).map((seg) => ({ ...seg, cls: 'cg-u-path' }));
      }
      const at = url.indexOf(host);
      const rest = at >= 0 ? url.slice(at + host.length) : '';
      const out = [];
      highlightSegments(host, list).forEach((seg) => out.push({ ...seg, cls: 'cg-u-host' }));
      if (rest) {
        highlightSegments(rest, list).forEach((seg) => out.push({ ...seg, cls: 'cg-u-path' }));
      }
      return out;
    };

    const timeTextOf = (row) =>
      state.capture.filter === 'saved' ? savedClockOf(row.savedAt) : clockOf(row.startedAt);

    // ------------------------------- 保存命名弹窗 -------------------------------

    const saveDialog = reactive({
      open: false,
      kind: '',
      id: '',
      name: '',
      method: 'GET',
      url: '',
      stamp: '',
    });
    let stampTimer = 0;

    const refreshStamp = () => {
      saveDialog.stamp = stampName();
    };

    const startStampTimer = () => {
      if (stampTimer) clearInterval(stampTimer);
      refreshStamp();
      stampTimer = setInterval(() => {
        if (!saveDialog.open) {
          clearInterval(stampTimer);
          stampTimer = 0;
          return;
        }
        refreshStamp();
      }, 500);
      if (stampTimer && typeof stampTimer.unref === 'function') stampTimer.unref();
    };

    const openSaveDialog = (row) => {
      if (!row || row.saved) return;
      Object.assign(saveDialog, {
        open: true,
        kind: row.kind,
        id: row.id,
        name: '',
        method: row.method || 'GET',
        url: row.url || '',
        stamp: stampName(),
      });
      startStampTimer();
      nextTick(() => {
        const el = nameInputEl.value;
        if (el && typeof el.focus === 'function') {
          el.focus();
          if (typeof el.select === 'function') el.select();
        }
      });
    };

    const closeSaveDialog = () => {
      if (stampTimer) clearInterval(stampTimer);
      stampTimer = 0;
      saveDialog.open = false;
      saveDialog.kind = '';
      saveDialog.id = '';
      saveDialog.name = '';
    };

    const confirmSaveDialog = async () => {
      if (!saveDialog.open || state.capture.saving) return;
      const kind = saveDialog.kind;
      const id = saveDialog.id;
      const typed = String(saveDialog.name || '').trim();
      const stamp = saveDialog.stamp || stampName();
      const finalName = (typed || stamp).slice(0, 120);
      closeSaveDialog();
      await saveCaptureRow(kind, id, finalName);
    };

    const toggleSaveRow = async (row) => {
      if (!row) return;
      if (row.saved) {
        await unsaveCaptureRow(row.savedId || row.id);
        return;
      }
      openSaveDialog(row);
    };

    // ------------------------------- 键盘 -------------------------------

    const moveSelection = (step) => {
      const list = rows.value;
      if (!list.length) return;
      const cur = selectedRow.value;
      let idx = cur ? list.findIndex((r) => r.key === cur.key) : -1;
      if (idx < 0) idx = step > 0 ? 0 : list.length - 1;
      else idx = Math.min(list.length - 1, Math.max(0, idx + step));
      const next = list[idx];
      if (!next || (cur && next.key === cur.key)) return;
      state.capture.selected = { kind: next.kind, id: next.id };
      nextTick(() => {
        const el = scrollEl.value && scrollEl.value.querySelector('tr.cg-row.sel');
        if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
      });
    };

    const onKeydown = (event) => {
      if (!event) return;
      const key = event.key;
      const mod = event.ctrlKey || event.metaKey;

      if (saveDialog.open) {
        if (key === 'Escape') {
          event.preventDefault();
          closeSaveDialog();
          return;
        }
        if (key === 'Enter' && !event.isComposing && !mod) {
          event.preventDefault();
          confirmSaveDialog();
        }
        return;
      }

      if (mod && String(key || '').toLowerCase() === 's') {
        const row = selectedRow.value;
        if (row && !row.saved) {
          event.preventDefault();
          openSaveDialog(row);
        }
        return;
      }
      if (mod || event.altKey) return;

      const target = event.target;
      const tag = String((target && target.tagName) || '').toLowerCase();
      const typing =
        tag === 'input' || tag === 'textarea' || tag === 'select' || !!(target && target.isContentEditable);
      if (typing) {
        if (key === 'Escape' && state.capture.keyword) {
          event.preventDefault();
          setCaptureKeyword('');
        }
        return;
      }

      if (key === 'ArrowDown') {
        event.preventDefault();
        moveSelection(1);
        return;
      }
      if (key === 'ArrowUp') {
        event.preventDefault();
        moveSelection(-1);
        return;
      }
      if (key === 'Enter') {
        const row = selectedRow.value;
        if (row) {
          event.preventDefault();
          load(row);
        }
        return;
      }
      if (key === 'Escape') {
        if (state.capture.keyword) {
          setCaptureKeyword('');
          return;
        }
        if (selectedRow.value) clearSelection();
        return;
      }
      if (key === '/') {
        event.preventDefault();
        const el = filterInputEl.value;
        if (el && typeof el.focus === 'function') {
          el.focus();
          if (typeof el.select === 'function') el.select();
        }
      }
    };

    onMounted(() => {
      window.addEventListener('keydown', onKeydown);
    });
    onUnmounted(() => {
      window.removeEventListener('keydown', onKeydown);
      if (timer) clearInterval(timer);
      if (stampTimer) clearInterval(stampTimer);
    });

    return {
      state,
      openSettings,
      scrollEl,
      filterInputEl,
      nameInputEl,
      rows,
      counts,
      selectedKey,
      selectedRow,
      filterCount,
      timeHead,
      footLeft,
      liveText,
      subText,
      elapsed,
      emptyState,
      keyword,
      saveDialog,
      pick,
      clearSelection,
      load,
      toggleCapture,
      onEmptyAction,
      urlSegs,
      timeTextOf,
      openSaveDialog,
      closeSaveDialog,
      confirmSaveDialog,
      toggleSaveRow,
      methodClass,
      typeLabelOf,
      fmtMs,
      formatSize,
      startCapture,
      stopCapture,
      clearCapture,
      closeCaptureBrowser,
      retryCapturePoll,
      setCaptureFilter,
      setCaptureKeyword,
    };
  },
  template: `
    <div class="cg-page">
      <div class="cg-head">
        <div class="cg-head-main">
          <div class="cg-title-row">
            <h1 class="cg-title">抓包</h1>
            <span class="cg-live" :class="{ off: !state.capture.running }">
              <span class="dot"></span>
              <span>{{ liveText }}</span>
              <b v-if="state.capture.running">{{ elapsed }}</b>
            </span>
          </div>
          <div class="cg-sub">{{ subText }}</div>
        </div>
        <div class="cg-head-actions">
          <button
            class="btn btn-sm"
            :class="state.capture.running ? 'btn-stop' : 'btn-primary'"
            type="button"
            :disabled="state.capture.browserStarting"
            :title="state.capture.running ? '停止抓包（抓包浏览器窗口保留，下次开始直接复用）' : '打开一个独立的抓包浏览器窗口（独立用户目录，不影响常用浏览器）'"
            @click="toggleCapture"
          >{{ state.capture.running ? '停止抓包' : (state.capture.browserStarting ? '正在打开浏览器…' : '开始抓包') }}</button>
          <button
            class="btn btn-sm btn-ghost"
            type="button"
            :disabled="!state.capture.browserAlive"
            title="关闭本工具启动的抓包浏览器（已抓到的列表会保留）"
            @click="closeCaptureBrowser"
          >关闭浏览器</button>
          <button
            class="btn btn-sm btn-ghost"
            type="button"
            :disabled="!state.capture.items.length"
            title="只清未保存的原始列表，已保存的记录不受影响"
            @click="clearCapture"
          >清空列表</button>
        </div>
      </div>

      <div class="cg-msgs" v-if="state.capture.lastError || state.capture.pollError">
        <div class="cg-msg" v-if="state.capture.lastError">
          <span>{{ state.capture.lastError }}</span>
          <button
            v-if="state.capture.needBrowserPath"
            class="cg-link"
            type="button"
            title="打开设置指定浏览器路径"
            @click="openSettings"
          >去设置</button>
        </div>
        <div class="cg-msg" v-if="state.capture.pollError">
          <span>{{ state.capture.pollError }}</span>
          <button
            v-if="state.capture.running"
            class="cg-link"
            type="button"
            title="重新拉取抓包事件"
            @click="retryCapturePoll"
          >重试</button>
        </div>
      </div>
      <div
        class="cg-notice"
        :class="state.capture.notice.tone ? 'tone-' + state.capture.notice.tone : ''"
        role="status"
        aria-live="polite"
        v-show="state.capture.notice.text"
      >{{ state.capture.notice.text }}</div>

      <div class="cg-toolbar">
        <div class="cg-filter-box">
          <span class="ico">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
            </svg>
          </span>
          <input
            ref="filterInputEl"
            class="cg-filter-input"
            type="text"
            v-model="keyword"
            placeholder="按 URL 筛选，多个关键词用空格分隔，如 goods /api"
            spellcheck="false"
            autocomplete="off"
            aria-label="按 URL 筛选"
          />
          <button
            v-if="state.capture.keyword"
            class="cg-clear"
            type="button"
            title="清空筛选（Esc）"
            aria-label="清空筛选"
            @click="setCaptureKeyword('')"
          >×</button>
        </div>
        <div class="cg-seg" role="tablist" aria-label="筛选">
          <button
            type="button"
            role="tab"
            :class="{ on: state.capture.filter === 'all' }"
            :aria-selected="state.capture.filter === 'all' ? 'true' : 'false'"
            @click="setCaptureFilter('all')"
          >全部<span class="n">{{ counts.all }}</span></button>
          <button
            type="button"
            role="tab"
            :class="{ on: state.capture.filter === 'fetchxhr' }"
            :aria-selected="state.capture.filter === 'fetchxhr' ? 'true' : 'false'"
            title="页面里用 JS 发出的接口请求（fetch / XHR，含 CORS 预检）"
            @click="setCaptureFilter('fetchxhr')"
          >Fetch/XHR<span class="n">{{ counts.fetchxhr }}</span></button>
          <button
            type="button"
            role="tab"
            :class="{ on: state.capture.filter === 'saved' }"
            :aria-selected="state.capture.filter === 'saved' ? 'true' : 'false'"
            title="保存下来的抓包记录"
            @click="setCaptureFilter('saved')"
          >已保存<span class="n">{{ counts.saved }}</span></button>
        </div>
        <span class="cg-filter-count">{{ filterCount }}</span>
      </div>

      <div class="cg-card" :class="{ 'has-sel': !!selectedRow }">
        <div class="cg-scroll" ref="scrollEl">
          <table class="cg-table" aria-label="抓到的请求">
            <colgroup>
              <col style="width: 74px" />
              <col />
              <col style="width: 124px" />
              <col style="width: 64px" />
              <col style="width: 66px" />
              <col style="width: 78px" />
              <col style="width: 84px" />
              <col style="width: 46px" />
            </colgroup>
            <thead>
              <tr>
                <th class="c-method">方法</th>
                <th class="c-url">请求地址</th>
                <th class="c-status">状态</th>
                <th class="c-type">类型</th>
                <th class="c-ms">耗时</th>
                <th class="c-size">大小</th>
                <th class="c-time">{{ timeHead }}</th>
                <th class="c-star" title="保存 / 取消保存">保存</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="r in rows"
                :key="r.key"
                class="cg-row"
                :class="{ sel: selectedKey === r.key }"
                title="单击选中，双击载入请求"
                @click="pick(r)"
                @dblclick="load(r)"
              >
                <td class="c-method">
                  <span class="method" :class="methodClass(r.method)">{{ r.method }}</span>
                </td>
                <td class="c-url">
                  <div class="cg-u-line">
                    <span
                      v-if="r.saved && r.name"
                      class="cg-name-chip"
                      :title="'保存名称：' + r.name"
                    >{{ r.name }}</span>
                    <template v-for="(seg, i) in urlSegs(r)" :key="i">
                      <mark v-if="seg.hit" class="cg-hl">{{ seg.text }}</mark>
                      <span v-else :class="seg.cls">{{ seg.text }}</span>
                    </template>
                  </div>
                </td>
                <td class="c-status">
                  <div class="cg-st-wrap">
                    <span class="cg-st" :class="r.st.cls" :title="r.st.title">{{ r.st.text }}</span>
                    <span class="cg-st-text" v-if="r.st.detail" :title="r.st.detail">{{ r.st.detail }}</span>
                  </div>
                </td>
                <td class="c-type"><span class="cg-type-tag">{{ typeLabelOf(r) }}</span></td>
                <td class="c-ms">{{ r.state === 'pending' ? '—' : fmtMs(r.timeMs) }}</td>
                <td class="c-size">{{ r.sizeBytes ? formatSize(r.sizeBytes) : '—' }}</td>
                <td class="c-time">{{ timeTextOf(r) }}</td>
                <td class="c-star">
                  <button
                    class="cg-star"
                    :class="{ on: r.saved }"
                    type="button"
                    :title="r.saved ? '已保存，点击取消保存' : '保存这条请求（需填写名称）'"
                    :aria-label="r.saved ? '取消保存' : '保存这条请求'"
                    @click.stop="toggleSaveRow(r)"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24"
                         :fill="r.saved ? 'currentColor' : 'none'"
                         stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">
                      <path d="M12 3.5l2.6 5.3 5.9.86-4.25 4.14 1 5.87L12 16.9l-5.25 2.77 1-5.87L3.5 9.66l5.9-.86z" />
                    </svg>
                  </button>
                </td>
              </tr>
            </tbody>
          </table>

          <div class="cg-empty" v-if="emptyState">
            <div class="cg-empty-ico">
              <svg v-if="emptyState.icon === 'capture'" width="22" height="22" viewBox="0 0 24 24" fill="none"
                   stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="2" />
                <path d="M16.24 7.76a6 6 0 0 1 0 8.49" /><path d="M7.76 16.24a6 6 0 0 1 0-8.49" />
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14" /><path d="M4.93 19.07a10 10 0 0 1 0-14.14" />
              </svg>
              <svg v-else-if="emptyState.icon === 'search'" width="22" height="22" viewBox="0 0 24 24" fill="none"
                   stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
              </svg>
              <svg v-else-if="emptyState.icon === 'star'" width="22" height="22" viewBox="0 0 24 24" fill="none"
                   stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">
                <path d="M12 3.5l2.6 5.3 5.9.86-4.25 4.14 1 5.87L12 16.9l-5.25 2.77 1-5.87L3.5 9.66l5.9-.86z" />
              </svg>
              <svg v-else width="22" height="22" viewBox="0 0 24 24" fill="none"
                   stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 13h4l2 3h4l2-3h4" />
                <path d="M5.5 5h13l2.5 8v4a2 2 0 0 1-2 2h-14a2 2 0 0 1-2-2v-4z" />
              </svg>
            </div>
            <h3>{{ emptyState.title }}</h3>
            <p>{{ emptyState.text }}</p>
            <button
              v-if="emptyState.action"
              class="btn btn-sm"
              :class="{ 'btn-primary': emptyState.primary }"
              type="button"
              @click="onEmptyAction(emptyState.action)"
            >{{ emptyState.actionText }}</button>
          </div>
        </div>

        <div class="cg-select-bar" v-if="selectedRow">
          <div class="cg-sb-info">
            <span class="cg-sb-label">已选</span>
            <span class="method" :class="methodClass(selectedRow.method)">{{ selectedRow.method }}</span>
            <span class="cg-sb-url" :title="selectedRow.url">{{ selectedRow.url }}</span>
            <span class="cg-st" :class="selectedRow.st.cls" :title="selectedRow.st.title">{{ selectedRow.st.text }}</span>
            <span
              v-if="selectedRow.saved"
              class="cg-sb-saved"
              :title="selectedRow.name ? '保存名称：' + selectedRow.name : ''"
            >已保存{{ selectedRow.name ? ' · ' + selectedRow.name : '' }}</span>
          </div>
          <div class="cg-sb-actions">
            <button
              class="btn btn-sm"
              :class="{ 'cg-btn-saved': selectedRow.saved }"
              type="button"
              :disabled="state.capture.saving"
              :title="selectedRow.saved ? '再点一次取消保存' : '保存到「已保存」（需填写名称，可留空）'"
              @click="toggleSaveRow(selectedRow)"
            >{{ selectedRow.saved ? '已保存 ✓' : '保存' }}</button>
            <button
              class="btn btn-sm btn-primary"
              type="button"
              title="载入到接口调试页（双击行也行）"
              @click="load(selectedRow)"
            >载入请求 →</button>
            <button
              class="cg-icon-btn"
              type="button"
              title="取消选择（Esc）"
              aria-label="取消选择"
              @click="clearSelection"
            >×</button>
          </div>
        </div>
      </div>

      <div class="cg-foot">
        <span>{{ footLeft }}</span>
        <span class="cg-foot-keys">
          <kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 载入请求 · <kbd>/</kbd> 筛选 · <kbd>Esc</kbd> 取消
        </span>
      </div>

      <div class="cg-modal-mask" v-if="saveDialog.open" @mousedown.self="closeSaveDialog">
        <div class="cg-modal" role="dialog" aria-modal="true" aria-labelledby="cgSaveTitle">
          <div class="cg-modal-head">
            <span class="cg-modal-title" id="cgSaveTitle">保存请求</span>
            <button class="cg-icon-btn" type="button" title="取消（Esc）" aria-label="取消" @click="closeSaveDialog">×</button>
          </div>
          <div class="cg-modal-body">
            <div class="cg-req-line">
              <span class="method" :class="methodClass(saveDialog.method)">{{ saveDialog.method }}</span>
              <span class="cg-req-url" :title="saveDialog.url">{{ saveDialog.url }}</span>
            </div>
            <label class="cg-modal-label" for="cgSaveName">名称 <span class="cg-opt">（可留空）</span></label>
            <input
              id="cgSaveName"
              ref="nameInputEl"
              class="cg-modal-input"
              type="text"
              v-model="saveDialog.name"
              :placeholder="saveDialog.stamp"
              maxlength="120"
              spellcheck="false"
              autocomplete="off"
            />
            <div class="cg-modal-hint">
              留空时按保存时刻命名，格式为年月日时分秒，例如 <code>{{ saveDialog.stamp }}</code>
            </div>
          </div>
          <div class="cg-modal-foot">
            <button class="btn btn-sm" type="button" @click="closeSaveDialog">取消</button>
            <button
              class="btn btn-sm btn-primary"
              type="button"
              :disabled="state.capture.saving"
              @click="confirmSaveDialog"
            >保存</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
