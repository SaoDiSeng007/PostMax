// ---------------------------------------------------------------------------
// HTTP 薄封装：统一解析 JSON、把失败转成 ApiError（带 status / code / conflict）
//
// 所有实体写操作走这里：后端返回 409 时带 {conflict:true, entity, current}，
// 调用方据此提示「这份数据在别处被改过」。
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(status, message, data = {}) {
    super(message || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = (data && data.code) || '';
    this.conflict = !!(data && data.conflict);
    this.entity = (data && data.entity) || '';
    this.current = (data && data.current) || null;
    this.data = data || {};
  }
}

/**
 * 发一个 JSON 请求。失败（网络错误 / 非 2xx）一律抛 ApiError。
 *
 * @param {string} url
 * @param {{method?: string, body?: any, signal?: AbortSignal, cache?: string}} [options]
 */
export async function requestJson(url, options = {}) {
  const { method = 'GET', body, signal, cache } = options;
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  if (signal) init.signal = signal;
  if (cache) init.cache = cache;

  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(0, '连不上后端服务', { code: 'network' });
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const payload = data && typeof data === 'object' ? data : {};
    throw new ApiError(res.status, payload.error || `HTTP ${res.status}`, payload);
  }
  return data === null ? {} : data;
}
