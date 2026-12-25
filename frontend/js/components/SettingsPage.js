import { defineComponent, ref } from 'vue';

/**
 * 设置页：全局的请求选项。
 *
 * 为什么放全局而不是每个请求一份 —— 超时、证书校验、重定向这几项，
 * 在同一个项目里基本不会变。做成每个请求一份的代价是：新建请求要配一遍、
 * 改一次要挨个改回去，而这些选项本身又很难记得住。放全局，改一次就够。
 */
export default defineComponent({
  name: 'SettingsPage',
  props: {
    settings: { type: Object, required: true },
  },
  emits: ['back'],
  setup() {
    // 说明文案统一放 JS 里返回，模板只做普通插值
    const timeoutHint = '单位毫秒。留空按默认 30000（也就是 30 秒）。';
    const redirectHint = '关掉之后，遇到 3xx 会直接把响应交给你，可以看到 Location 头和状态码本身。';
    const tlsHint = '连自签证书的测试环境时需要打开。开启后不再校验服务器身份，别在生产环境用。';
    const themeHint = '界面配色，纯外观。深色那套只是换了一组颜色变量，功能完全一样。';
    const captureHint =
      '留空 = 自动探测 Chrome / Edge。只支持 Chromium 内核浏览器；开始抓包会打开一个独立窗口（独立用户目录，不影响常用浏览器；首次需在该窗口里登录）；停止抓包不会关窗口，下次开始会复用。';

    // 「自动检测」：列出本机候选浏览器，点一条把路径填进输入框（不自动改设置）
    const browsers = ref([]);
    const detecting = ref(false);
    const detected = ref(false);
    const detectError = ref('');

    async function detectBrowsers() {
      if (detecting.value) return;
      detecting.value = true;
      detectError.value = '';
      try {
        const res = await fetch('/api/capture/browsers');
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error((data && data.error) || `探测失败（HTTP ${res.status}）`);
        browsers.value = Array.isArray(data && data.browsers) ? data.browsers : [];
        detected.value = true;
      } catch (e) {
        detectError.value =
          e instanceof TypeError ? '连不上本地后端，稍后再试' : e.message || '探测抓包浏览器失败';
        detected.value = false;
      } finally {
        detecting.value = false;
      }
    }

    return {
      timeoutHint, redirectHint, tlsHint, themeHint, captureHint,
      browsers, detecting, detected, detectError, detectBrowsers,
    };
  },
  template: `
    <div class="project-page">
      <header class="project-head">
        <button class="btn-square" title="返回" @click="$emit('back')">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
               stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M19 12H5" /><path d="m12 19-7-7 7-7" />
          </svg>
        </button>
        <div class="brand">
          <img class="brand-mark" src="./favicon.svg" alt="" /><span>设置</span>
        </div>
        <div class="topbar-spacer"></div>
      </header>

      <div class="project-body">
        <div class="page-head">
          <h1 class="page-title">全局设置</h1>
          <p class="page-sub">这些选项对所有请求生效，改完自动保存到本地数据文件。</p>
        </div>

        <div class="settings-card">
          <div class="settings-row">
            <div class="settings-info">
              <div class="settings-name">主题</div>
              <div class="settings-desc">{{ themeHint }}</div>
            </div>
            <div class="seg">
              <button
                type="button"
                :class="{ on: settings.theme !== 'dark' }"
                @click="settings.theme = 'light'"
              >浅色</button>
              <button
                type="button"
                :class="{ on: settings.theme === 'dark' }"
                @click="settings.theme = 'dark'"
              >深色</button>
            </div>
          </div>

          <div class="settings-row">
            <div class="settings-info">
              <div class="settings-name">超时</div>
              <div class="settings-desc">{{ timeoutHint }}</div>
            </div>
            <input
              class="kv-input settings-num"
              type="number"
              min="0"
              step="1000"
              v-model.number="settings.timeout"
              placeholder="30000"
            />
          </div>

          <div class="settings-row">
            <div class="settings-info">
              <div class="settings-name">跟随重定向</div>
              <div class="settings-desc">{{ redirectHint }}</div>
            </div>
            <label class="check">
              <input type="checkbox" v-model="settings.followRedirects" />
            </label>
          </div>

          <div class="settings-row">
            <div class="settings-info">
              <div class="settings-name">跳过 TLS 证书校验</div>
              <div class="settings-desc">{{ tlsHint }}</div>
            </div>
            <label class="check">
              <input type="checkbox" v-model="settings.skipTlsVerify" />
            </label>
          </div>

          <!-- 抓包：浏览器路径 + 自动检测 -->
          <div class="settings-row cap-settings-row">
            <div class="settings-info">
              <div class="settings-name">抓包浏览器路径</div>
              <div class="settings-desc">{{ captureHint }}</div>
            </div>
            <div class="cap-settings-ctrl">
              <div class="cap-settings-line">
                <input
                  class="kv-input cap-settings-input"
                  type="text"
                  v-model="settings.captureBrowserPath"
                  placeholder="留空自动检测 Chrome / Edge"
                  aria-label="抓包浏览器路径"
                  spellcheck="false"
                />
                <button
                  type="button"
                  class="btn btn-sm"
                  :disabled="detecting"
                  title="列出本机探测到的 Chrome / Edge（只列候选，不会改设置）"
                  @click="detectBrowsers"
                >{{ detecting ? '检测中…' : '自动检测' }}</button>
              </div>

              <div class="cap-settings-msg error-text" v-if="detectError">{{ detectError }}</div>
              <ul class="cap-browser-list" v-if="browsers.length">
                <li v-for="b in browsers" :key="b.path">
                  <button
                    type="button"
                    class="cap-browser-item"
                    :class="{ current: settings.captureBrowserPath === b.path }"
                    :disabled="!b.exists"
                    :title="b.exists ? '点一下把路径填进左边输入框' : '这个浏览器不在机器上'"
                    @click="settings.captureBrowserPath = b.path"
                  >
                    <span class="cap-browser-name">{{ b.name }}</span>
                    <span class="badge" :class="b.exists ? 'ok' : 'mute'">{{ b.exists ? '已安装' : '未找到' }}</span>
                    <span class="cap-browser-path">{{ b.path }}</span>
                  </button>
                </li>
              </ul>
              <div class="cap-settings-msg" v-else-if="detected">没有探测到 Chrome 或 Edge，请在输入框里手动填浏览器路径</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
});
