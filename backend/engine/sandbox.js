// ---------------------------------------------------------------------------
// 脚本沙箱（在 QuickJS Context 里执行）
//
// 由 backend/engine/scripts.py 加载：Context 里先跑 CryptoJS，再跑本文件，
// 最后调用 __run(args) 并把返回的 JSON 字符串解析出来。
// 规则逐行对应原 frontend/js/script-worker.js：
//   · env / console / pm / response / request / CryptoJS 六个注入
//   · 前置阶段不给 response 形参（拿到的是 ReferenceError 而不是 undefined）
//   · 日志上限 200 条 + droppedLogs，toLogValue 的结构化规则不变
// ---------------------------------------------------------------------------

var MAX_LOGS = 200;

function toStoredValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch (e) {
      return String(value);
    }
  }
  return String(value);
}

var LOG_DEPTH = 8;
var LOG_ENTRIES = 200;

function toLogValue(value, depth, seen) {
  if (depth === undefined) depth = 0;
  if (seen === undefined) seen = new Set();
  if (value === null) return null;

  var t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return value;
  if (t === 'undefined') return { __t: 'undefined' };
  if (t === 'bigint') return { __t: 'bigint', value: String(value) };
  if (t === 'symbol') return { __t: 'symbol', value: String(value) };
  if (t === 'function') return { __t: 'function', value: String(value).slice(0, 200) };

  if (value instanceof Error) {
    return { __t: 'error', name: value.name, message: value.message, stack: value.stack || '' };
  }
  if (value instanceof Date) return { __t: 'date', value: value.toISOString() };
  if (value instanceof RegExp) return { __t: 'regexp', value: String(value) };

  if (depth >= LOG_DEPTH) return { __t: 'deep' };
  if (seen.has(value)) return { __t: 'circular' };
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      var arr = value.slice(0, LOG_ENTRIES).map(function (v) { return toLogValue(v, depth + 1, seen); });
      if (value.length > LOG_ENTRIES) arr.push({ __t: 'more', count: value.length - LOG_ENTRIES });
      return arr;
    }
    if (value instanceof Map) {
      return {
        __t: 'map',
        entries: Array.from(value.entries()).slice(0, LOG_ENTRIES).map(function (kv) {
          return [toLogValue(kv[0], depth + 1, seen), toLogValue(kv[1], depth + 1, seen)];
        }),
      };
    }
    if (value instanceof Set) {
      return {
        __t: 'set',
        values: Array.from(value.values()).slice(0, LOG_ENTRIES).map(function (v) {
          return toLogValue(v, depth + 1, seen);
        }),
      };
    }
    if (t === 'object') {
      var out = {};
      var keys = Object.keys(value);
      keys.slice(0, LOG_ENTRIES).forEach(function (k) {
        out[k] = toLogValue(value[k], depth + 1, seen);
      });
      if (keys.length > LOG_ENTRIES) out.__more = { __t: 'more', count: keys.length - LOG_ENTRIES };
      return out;
    }
  } finally {
    seen.delete(value);
  }

  return String(value);
}

function makeResponse(raw) {
  if (!raw) return undefined;
  var parsed;
  var done = false;
  var out = {
    status: raw.status,
    statusText: raw.statusText,
    time: raw.time,
    size: raw.size,
    headers: raw.headers || [],
    body: raw.body === undefined ? '' : raw.body,
  };

  var parseBody = function () {
    if (!done) {
      done = true;
      try {
        parsed = JSON.parse(out.body);
      } catch (e) {
        parsed = null;
      }
    }
    return parsed;
  };

  out.json = new Proxy(function json() {}, {
    apply: function () {
      return parseBody();
    },
    get: function (target, prop, receiver) {
      if (prop === 'then') return undefined;
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver);
      var value = parseBody();
      if (value && typeof value === 'object') return value[prop];
      return undefined;
    },
    has: function (target, prop) {
      if (Reflect.has(target, prop)) return true;
      var value = parseBody();
      return !!value && typeof value === 'object' && prop in value;
    },
  });

  Object.defineProperty(out, 'data', { enumerable: true, get: parseBody });
  out.text = function () { return out.body == null ? '' : String(out.body); };
  return out;
}

function makeRequest(raw) {
  var src = raw && typeof raw === 'object' ? raw : {};
  return {
    method: String(src.method || ''),
    url: String(src.url || ''),
    host: String(src.host || ''),
    path: String(src.path || ''),
    query: src.query && typeof src.query === 'object' ? src.query : {},
  };
}

globalThis.__run = function (args) {
  var code = args.code;
  var vars = args.vars || {};
  var response = args.response === undefined ? null : args.response;
  var request = makeRequest(args.request);

  var logs = [];
  var droppedLogs = 0;
  var changes = Object.create(null);
  var removals = [];

  var makeLogger = function (level) {
    return function () {
      if (logs.length >= MAX_LOGS) {
        droppedLogs += 1;
        return;
      }
      var items = [];
      for (var i = 0; i < arguments.length; i += 1) items.push(toLogValue(arguments[i]));
      logs.push({ level: level, args: items });
    };
  };

  var alive = function (key) { return removals.indexOf(String(key)) < 0; };

  var env = {
    get: function (key) {
      var name = String(key);
      if (Object.prototype.hasOwnProperty.call(changes, name)) return changes[name];
      return alive(name) && Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : undefined;
    },
    has: function (key) {
      var name = String(key);
      return (
        Object.prototype.hasOwnProperty.call(changes, name) ||
        (alive(name) && Object.prototype.hasOwnProperty.call(vars, name))
      );
    },
    all: function () {
      var out = Object.create(null);
      Object.keys(vars).forEach(function (k) {
        if (alive(k)) out[k] = vars[k];
      });
      Object.keys(changes).forEach(function (k) {
        out[k] = changes[k];
      });
      return out;
    },
    set: function (key, value) {
      var name = String(key);
      changes[name] = toStoredValue(value);
      var i = removals.indexOf(name);
      if (i >= 0) removals.splice(i, 1);
    },
    unset: function (key) {
      var name = String(key);
      delete changes[name];
      if (removals.indexOf(name) < 0) removals.push(name);
    },
  };

  var pm = { environment: env, variables: env, request: request };
  var sandboxConsole = {
    log: makeLogger('log'),
    info: makeLogger('info'),
    warn: makeLogger('warn'),
    error: makeLogger('error'),
  };

  if (!globalThis.CryptoJS) {
    try {
      globalThis.CryptoJS = new Proxy(
        {},
        {
          get: function () {
            throw new Error('CryptoJS 未能加载，这里用不了加密函数');
          },
        }
      );
    } catch (e) {
      // 忽略
    }
  }

  var done = function (extra) {
    var result = { logs: logs, droppedLogs: droppedLogs, changes: changes, removals: removals };
    Object.keys(extra).forEach(function (k) { result[k] = extra[k]; });
    return JSON.stringify(result);
  };

  try {
    var hasResponse = response !== null && response !== undefined;
    var resp = hasResponse ? makeResponse(response) : undefined;

    Object.defineProperty(pm, 'response', {
      enumerable: true,
      get: function () {
        if (!resp) {
          throw new Error('前置脚本拿不到响应：response 只有「后置脚本」里才有，把这段挪到后置脚本');
        }
        return resp;
      },
    });

    var params = hasResponse
      ? ['env', 'console', 'pm', 'CryptoJS', 'response', 'request']
      : ['env', 'console', 'pm', 'CryptoJS', 'request'];
    var callArgs = hasResponse
      ? [env, sandboxConsole, pm, globalThis.CryptoJS, resp, request]
      : [env, sandboxConsole, pm, globalThis.CryptoJS, request];

    var fn = new Function(params.join(','), '"use strict";\n' + code);
    fn.apply(null, callArgs);
    return done({ ok: true });
  } catch (e) {
    var message = e && e.message !== undefined ? String(e.message) : String(e);
    return done({ ok: false, error: message });
  }
};
