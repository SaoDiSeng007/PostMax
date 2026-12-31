// ---------------------------------------------------------------------------
// 会话令牌注入：后端在 index.html 里写入 <meta name="postmax-token">，这里统一
// 给同源 /api/* 的 fetch 请求带上 X-PostMax-Token。
//
// 放在所有业务模块之前 import，保证 store / 组件里任何一处直接调用 fetch('/api/...')
// 都自动携带令牌，不需要逐处改造；非 /api/ 或跨源请求原样放行。
// ---------------------------------------------------------------------------

export function installApiTokenFetch(win = typeof window !== 'undefined' ? window : null) {
  if (!win || typeof win.fetch !== 'function' || win.__postmaxFetchPatched || !win.document) return;
  const meta = win.document.querySelector('meta[name="postmax-token"]');
  const token = meta ? meta.getAttribute('content') || '' : '';
  if (!token) return;
  const rawFetch = win.fetch.bind(win);
  win.fetch = (input, init) => {
    try {
      const rawUrl = typeof input === 'string' ? input : input && input.url ? input.url : '';
      const u = new URL(rawUrl, win.location ? win.location.href : 'http://127.0.0.1/');
      if (u.origin === (win.location && win.location.origin) && u.pathname.startsWith('/api/')) {
        const headers = new Headers(init && init.headers ? init.headers : input instanceof Request ? input.headers : undefined);
        headers.set('X-PostMax-Token', token);
        return rawFetch(input, { ...(init || {}), headers });
      }
    } catch {
      // URL 解析异常时退回原生 fetch，不吞请求本身
    }
    return rawFetch(input, init);
  };
  win.__postmaxFetchPatched = true;
}

installApiTokenFetch();
