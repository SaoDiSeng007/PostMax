import { computed, defineComponent } from 'vue';
import { flushSave, saveState, syncState } from '../store.js';

/**
 * 同步状态徽标：一眼看出「存没存」，点一下能立刻存。
 *
 * 为什么不摆一颗独立的「保存」按钮：这个程序里所有数据本来就自动落盘
 * （防抖 400ms 写一次整份状态，见 store/persist.js）。加一颗常亮的按钮，
 * 用户会以为「不点就不存」；而真正需要人介入的冲突 / 只读 / 写失败，
 * 恰恰是按钮点不动的时候。所以让按钮长成状态本身。
 *
 * 状态：
 *   保存中…   有改动还没落盘（含 400ms 防抖等待）。可点 = 立刻写。
 *   已保存    写进去了。title 里带最后写入时间。
 *   保存失败  写请求出错。可点 = 重试。
 *   有冲突    另一个窗口改过，写被挡。可点 = 跳到冲突处理条。
 *   磁盘已更新 别处已经写进去了，本页这份过期。可点 = 跳到载入条。
 *   只读      存档版本比本程序新，不写。
 *   未连接后端  启动就没读到数据，改动只在内存。
 */
export default defineComponent({
  name: 'SyncBadge',
  setup() {
    /** 有改动、但还没在写 —— 这时候点下去能省掉那 400ms */
    const waiting = computed(() => !syncState.saving && syncState.pending);

    const text = computed(() => {
      if (syncState.conflict) return '有冲突';
      if (syncState.readOnly) return `只读（存档 v${syncState.newerVersion}）`;
      if (syncState.error) return '保存失败';
      if (syncState.saving || syncState.pending) return '保存中…';
      if (!syncState.ready) return '未连接后端';
      // 排在「已保存」之前：存是存进去了，但这一屏不是磁盘上那份
      if (syncState.stale) return '磁盘已更新';
      return '已保存';
    });

    const savedAtText = computed(() => {
      if (!syncState.savedAt) return '';
      try {
        return new Date(syncState.savedAt).toLocaleTimeString('zh-CN', { hour12: false });
      } catch {
        return '';
      }
    });

    const title = computed(() => {
      if (syncState.conflict) {
        return '另一个窗口改过同一份数据，这边的改动还没落盘。点这里跳到下面的处理条';
      }
      if (syncState.readOnly) {
        return `存档版本 v${syncState.newerVersion} 比本程序新，已停用自动保存：` +
          '旧版本读不懂新字段，写回去会把它们抹掉。请用更新的版本打开它';
      }
      if (syncState.error) return `${syncState.error}\n点这里重试`;
      if (syncState.saving) return '正在写入数据文件…';
      if (syncState.pending) return '改动还在内存里，稍后自动写盘。点这里立刻保存';
      if (!syncState.ready) return '连不上后端：改动只在内存，刷新就没了';
      if (syncState.stale) {
        return '磁盘上的数据比这一页新（另一个窗口写过，或者文件被外部改过）。' +
          '点这里跳到「载入磁盘上的」';
      }
      return `已保存到数据文件${savedAtText.value ? ' · 最后写入 ' + savedAtText.value : ''}`;
    });

    /** 能点的几种：待保存（立刻写）、写失败（重试）、冲突 / 过期（跳处理条） */
    const actionable = computed(
      () => syncState.conflict || !!syncState.error || waiting.value || syncState.stale
    );

    const onClick = () => {
      if (syncState.conflict) {
        // 出路在下面那条横幅里，这里只负责把人送过去
        document
          .querySelector('.sync-alert')
          ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return;
      }
      if (syncState.stale) {
        // 同上：载入是一次整份替换，不该由一颗小胶囊替人按下去
        document
          .querySelector('.sync-alert')
          ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return;
      }
      if (syncState.error) {
        saveState();
        return;
      }
      if (waiting.value) flushSave();
    };

    return { syncState, text, title, actionable, onClick };
  },
  template: `
    <span
      class="sync-badge"
      :class="{
        err: syncState.error || syncState.conflict || syncState.readOnly,
        saving: syncState.saving || syncState.pending,
        amber: syncState.stale && !syncState.conflict && !syncState.error,
        act: actionable,
      }"
      :title="title"
      @click="onClick"
    >{{ text }}</span>
  `,
});
