# PostMax 代码全面审查报告（只读审查）

> **后续状态（2026-12-24）**：用户确认“仅本机单用户 + 存在多窗口同时编辑同一项目”前提后，本报告中的 R1、O1–O9 以及 S1–S6（含顺手加固项）已完成代码修复并补充回归测试，全量测试通过（Python 505 OK / JS 871 pass / 跨语言契约 23 OK）。逐项复现路径、根因与修复方式详见同目录 **`CODE_FIX_REPORT.md`**；下文保留审查当时的原始结论作为对照记录。

> 审查方式：静态走读 + 隔离复现 + 测试基线与依赖漏洞实时核查。
> 全程未修改任何业务代码与测试文件；后端复现均在系统临时目录的独立 `POSTMAX` 数据目录（mock `config.base_dir`）中进行，前端复现用 `tests/vue-loader.mjs` + `tests/helpers/fake-api.js` 驱动真实 `store.js` / `persist.js`，复现脚本与临时数据在用完即删，未触碰真实 `data/`。

---

## 0. 审查结论与基线核查摘要

- **整体安全模型扎实，未发现可直接利用的高危 Web 漏洞（SQL 注入 / XSS / CSRF / 未授权 SSRF 入口）或硬编码密钥**：
  - SQL 写入/查询基本全部参数化，`require_row`/`count` 的表名参数均为固定字面量；目录成环、跨项目 `parentId`/`dirId` 挂载、跨项目节点移动/删除均已校验（`backend/repo/imports.py`、`tree.py`）。
  - 本机防护到位：监听 `127.0.0.1`，`Host` 白名单 + `Origin` 端口校验防 DNS rebinding 与跨站调用，除 `/api/health` 外 `/api/*` 强制 `X-PostMax-Token`（`secrets.token_hex(32)` 或环境变量，`hmac.compare_digest` 比对）；`bootstrap-auth.js` 只对同源 `/api/` 注入 Token，不会外泄到外部源。
  - CSP 采用内联脚本 SHA-256 hash 而非 `unsafe-inline`；`v-html` 仅有的几处（`jsonView.js` `highlightJson`、`VarHighlight.js`、`Icon.js`）均先转义或来自静态注册表。
  - Tauri `capabilities/default.json` 仅 `core:default`，`connect-src 'none'` 的内置错误页用 query 编码参数 + `textContent` 渲染错误，不走 `eval`；`browser.py` 对用户指定浏览器路径有 PE 品牌校验，`session.json` 校验 pid + 可执行路径后才 `taskkill`。
- **循环依赖**：后端 41 个 Python 模块、前端 122 个 ESM 模块经 Tarjan SCC 静态分析均为 **0 个循环依赖**。分层（`app.py`/`routes_data.py` → `repo/` → `db.py`，引擎 `engine/` 独立）清晰。
- **依赖已知漏洞（OSV API 实时查询）**：Python 依赖（flask 3.1.3、requests 2.34.2、urllib3 2.8.0、quickjs-ng 0.18.0.2、werkzeug 3.1.9 等）、前端 vendor（vue 3.5.42、js-yaml 5.4.2、crypto-js 4.2.0）均未命中已知漏洞；Rust 侧 `tauri 2.12.4`/`wry 0.57.0` 干净，仅传递依赖 `tao 0.37.1` 命中 `RUSTSEC-2026-0717`（仅 Linux 无 X11 display 空指针解引用，Windows 桌面基本不受影响，见 🟡-6）。
- **测试基线**：
  - Python `unittest discover`：**485 项通过**（`skipped=14`，耗时约 46s）。
  - Node `node --test tests/*.test.js`：顶层统计 **pass 859 / fail 1**。唯一失败是 `tests/contract.test.js` **整个文件加载崩溃（exitCode 1）**，原因是第 17 行读取 `docs/抓包功能设计.md`，而该文件在工作区未提交改动中已被删除（`git status` 显示 `D`）。该文件内部的子测试因此未执行（见 🟡-6）。本次另外单独跑了 `contract-script-interp.test.js` + `script-vars.test.js`（17/17 通过）。
- **主要问题集中在数据一致性（多窗口/异步同步）与并发/脚本边界**：共确认 **1 项 🔴、9 项 🟠、6 项 🟡**，其中核心问题均已在隔离环境动态复现（非纯猜测）。

---

## 🔴 严重（数据丢失风险）

### R1. 跨窗口增量同步会静默覆盖并永久丢失本地未保存的环境修改（已复现）

- **文件/位置**：
  - `frontend/js/store/persist.js:1062-1065`：`applyChanges` 收到当前项目的任意非 `env` 实体变更（`needProject`：别的窗口新增/修改接口、目录、方案、测试数据，甚至 `project` 字段变更）即调 `loadProjectData(nowPid)`；`needEnvs` 直接调 `loadProjectEnvs`。
  - `frontend/js/store/persist.js:448-470`：`loadProjectData` 第 **468** 行无条件 `await loadProjectEnvs(pid)`。
  - `frontend/js/store/persist.js:496-525`：`loadProjectEnvs` 直接拉后端全量环境构造 `fresh` 并替换 `state.environments` 中该项目全部环境，**既不检查 `dirtyEnvIds`，也不合并本地未落盘改动**。
- **问题描述与放大路径**：
  1. 本地刚改了一个环境变量（处于 300ms 防抖窗口内），或上一次 `PUT /api/environments/<id>` 失败（`dirtyEnvIds` 保留该 id 等待重试）。
  2. 另一窗口（或另一来源）在项目内改了一个接口/目录/方案，甚至只是在别的窗口改了一行方案测试数据——`save_plan_data` 会写 `log_change(conn, 'plan', ...)`（`backend/repo/plans.py:171`）——都会触发本窗口 `applyChanges` → `needProject` → `loadProjectData` → `loadProjectEnvs`。
  3. 本地环境对象被 server 旧快照整个替换，`savedEnvJson` 也被设为 server 快照。虽然 `dirtyEnvIds` 对仍存在的 id 没立即删，但下次 `flushEntities` 第 598 行先 `dirtyEnvIds.clear()`，随后第 611 行判断 `envSnapshot(env) === savedEnvJson.get(id)` 相等而直接 `continue`——**永远不会把本地修改写回去，也不弹任何冲突/提示**。
- **隔离复现结果（真实 `store.js` + `fake-api.js`）**：
  - 本地将 `e1` 的 `k1` 改为 `'LOCAL_UNSAVED'`（未触发保存）→ 模拟另一窗口直接 POST 新增一个接口 → 调 `pullChanges()` → 控制台输出：`env k1 value after remote request change pull: edit1 (expected LOCAL_UNSAVED)`；随后 `await flushSave()` 后仍为 `'edit1'`，本地修改无声消失。
- **风险说明**：环境变量通常保存 token、账号、鉴权参数等关键值。多窗口使用、或一边跑方案写回变量一边编辑环境时，用户输入会被静默回滚成旧值，后续请求带着错误的旧变量发出，且用户完全无感知，符合“数据丢失风险”。
- **修复建议**：
  1. `loadProjectData` 不应无条件重拉全量环境（项目结构包与全量环境对象分开拉取）；`loadProjectEnvs` 对 `dirtyEnvIds` 中的环境做保留或三方合并，绝不直接覆盖：
  ```js
  // loadProjectEnvs 内，构造 fresh 时：
  const dirtySet = new Set(dirtyEnvIds);
  const localById = new Map(old.map((e) => [e.id, e]));
  const fresh = [];
  for (const raw of list) {
    const serverEnv = { ...raw };
    normalizeEnvironments([serverEnv]);
    const local = localById.get(serverEnv.id);
    if (local && dirtySet.has(local.id)) {
      // 本地有未落盘改动：保留本地对象引用（只对齐 rev 若本地无冲突），别替换掉未保存输入
      local.rev = serverEnv.rev;
      fullEnvIds.add(local.id);
      // savedEnvJson 保持本地“上次已保存”基线不变，让 watcher/flushEntities 继续把它落盘
      fresh.push(local);
    } else {
      fullEnvIds.add(serverEnv.id);
      savedEnvJson.set(serverEnv.id, envSnapshot(serverEnv));
      dirtyEnvIds.delete(serverEnv.id);
      fresh.push(serverEnv);
    }
  }
  ```
  2. 若担心本地改动与后端变量写回冲突，可复用三方合并（先修好下面的 O2 数组删除语义），并在合并后若仍有差异则继续标脏并触发 `scheduleEntitySave()`。
  3. 后端 `save_plan_data` 只改测试数据时，变更流 `entity` 可用单独的 `'plan_data'`（或前端 `applyChanges` 识别无 `rev` 变化的 plan data-only 变更），前端收到后只局部刷新对应方案的 `data`，不走 `loadProjectData` 整包重拉（同时消除 O9 的跨窗口连锁反应）。

---

## 🟠 中等（逻辑缺陷 / 并发竞态 / 性能瓶颈）

### O1. 环境保存瞬时失败后，重试成功仍永久阻断后续发送与方案运行（已复现）

- **文件/位置**：
  - `frontend/js/store/persist.js:576-661`：`flushEntities` 成功路径只推进 `savedEnvJson`/`rev`，**从不清 `syncState.error`**；失败时 `reportWriteError`（第 298 行）把 `syncState.error = msg` 写入。
  - `frontend/js/store/persist.js:667-677`：`flushSave()` 末尾固定 `return !syncState.error`。
  - 全仓 `syncState.error = ''` 只出现在冲突保留本地重载（`persist.js:294`）、初次 `loadState`（`437`）与 `reloadFromDisk`（`914`）三处。
  - **消费方**：`frontend/js/store/send.js:170-178`（`sendThrough` 中 `if (!okSave) throw new Error(... syncState.error ...)`）、`send.js:472-480`（`sendRequest` 中 `if (!(await flushSave())) { applyToOrigin({error: ...}); return; }`）、`frontend/js/store/planRunner.js:381-384`（`if (syncState.error) { askAlert('方案保存失败', syncState.error); return false; }`）。
- **隔离复现结果**：mock 第一次 `PUT /api/environments/e1` 返回 500（`模拟后端 500`），第二次恢复走 fake-api 正常保存：
  - 第一次 `flushSave()` → `false`（符合预期）；
  - 第二次 `flushSave()`（网络已恢复、PUT 实际已成功落库）→ **仍返回 `false`，`syncState.error` 仍是 `"模拟后端 500"`**。
- **风险说明**：任何一次瞬时网络抖动、后端重启或短暂 500 导致环境/偏好保存失败，此后即便重试成功落库，本窗口的**单次发送和方案运行都会被这条陈旧错误持续拦截**，用户看到“环境变量尚未保存成功 / 方案保存失败”，只能刷新整个页面或手动触发整库重载才能恢复。另外 `sendThrough`（`send.js:172`）与 `sendRequest`（`send.js:472`）在同一次发送链路里重复调了两次 `flushSave()`。
- **修复建议**：让 `flushSave()` 依据“本次落盘结果”返回布尔值，并在本轮全部成功时清除保存类错误；不要用全局历史 `syncState.error` 做门槛：
  ```js
  export async function flushSave() {
    if (!syncState.ready || syncState.readOnly || syncState.conflict) return false;
    clearTimeout(saveTimer);
    saveTimer = 0;
    let failed = false;
    if (dirtyEnvIds.size || prefsDirty || syncState.pending) {
      await flushEntities();
    }
    if (runtime.saving) await runtime.saving;
    // 重试后仍有未落盘的 dirty 项才算失败；全部落盘成功则清掉旧的保存错误
    const stillDirty = dirtyEnvIds.size > 0 || prefsDirty;
    if (stillDirty) return false;
    if (syncState.error && !syncState.conflict) syncState.error = '';
    return true;
  }
  ```
  并去掉 `sendThrough` 与 `sendRequest` 中的重复 `flushSave`（保留外层一次即可）。

### O2. 环境三方合并 `threeWayMerge` 数组分支双向吞掉删除，本地已删变量被复活并重新写库（已复现）

- **文件/位置**：`frontend/js/store/persist.js:731-732`（数组分支）与 `:758`（兜底 `return clone(local)`）；调用点 `applyBackendPatch`（`:778`）。
  ```js
  if (inL && inS) out.push(threeWayMerge(baseMap.get(k), localMap.get(k), serverMap.get(k)));
  else if (inL) out.push(threeWayMerge(baseMap.get(k), localMap.get(k), undefined)); // 服务端已删 → 仍 push 本地项
  else out.push(clone(serverMap.get(k))); // 本地已删 → 无条件把服务端项加回来！
  ```
- **隔离复现结果**：基线环境含 `k1=v1`、`k2=v2` 且已保存 → 本地删除 `k2`（dirty 防抖窗口内）→ 模拟后端因脚本写回 `k1` 下发 `applyBackendPatch`（server 端仍有 `k2`）→ 合并后打印变量：`[ 'k1=v1_from_server', 'k2=v2' ]`。
- **风险说明**：
  - `!inL && inS`（本地删除、服务端未删/改动）：无条件保留 server 项，**本地删除丢失**；且合并结果与 `savedEnvJson` 不同会被重新标脏，`nextTick` 自动 `scheduleEntitySave()`（`persist.js:818`），把复活的 `k2` 再次写进数据库。
  - `inL && !inS`（本地保留、服务端删除或移走，如后端 `env.unset`/提取变量清理）：`threeWayMerge(base, local, undefined)` 走到末尾 `clone(local)`，**服务端删除被忽略**。对比同函数下方的 plain object 分支（`749-755`）是正确处理了 `undefined` 删除语义的，数组分支明显漏了同样规则。
- **修复建议**：数组按 key 合并时显式处理“相对 base 的删除意图”，参考对象分支：
  ```js
  for (const k of order) {
    const inL = localMap.has(k), inS = serverMap.has(k);
    const inB = baseMap.has(k);
    if (inL && inS) {
      out.push(threeWayMerge(baseMap.get(k), localMap.get(k), serverMap.get(k)));
    } else if (inL && !inS) {
      // 服务端没了：只有“服务端相对 base 删掉、且本地相对 base 没改”才尊重删除；本地改过的保留本地
      const localChanged = !inB || !_sameJson(localMap.get(k), baseMap.get(k));
      if (localChanged) out.push(clone(localMap.get(k)));
    } else if (!inL && inS) {
      // 本地没了：服务端相对 base 也没改 → 本地是删除方，不复活；服务端改过的才保留服务端版本
      const serverChanged = !inB || !_sameJson(serverMap.get(k), baseMap.get(k));
      if (serverChanged) out.push(clone(serverMap.get(k)));
    }
  }
  ```

### O3. 脚本 `env.set` / 变量提取的写回落点与变量读取优先级不一致：返回写成功，下次读取仍是旧值（已复现）

- **文件/位置**：
  - 写回落点 `backend/var_store.py:130-215`（`_apply_set`）：按 **`user.vars`（134-147 行）→ `env.groups` 非自动组（156-174 行）→ `user.runtime.groups` 对应保留组（176-205 行）** 的顺序找第一个同名项覆盖。
  - 读取覆盖 `backend/engine/vars.py:441-473`（`vars_of_state`）与 `frontend/js/store/env.js:117-133`（`vars` computed）：按 **`env.groups` → `user.vars` → `user.runtime.groups`** 的顺序后者覆盖前者，即 **`user.runtime.groups` 优先级最高**。
- **隔离复现结果**：
  - 构造环境：`env.groups` 里有 `shared='env_val'`，`runtime.groups` 的 `g-script` 里有同名 `shared='script_old'`。初始生效读取为 `script_old`。
  - 调 `var_store.apply_ops(envs, 'e1', 'u1', 'p1', [('set', 'shared', 'new_val', 'script')], 123)`：
    - 返回 `writes: [{'key': 'shared', 'value': 'new_val', 'scope': 'group', 'groupName': 'G1', 'updated': True}]`（报告写进了 G1 环境组）；
    - 随后用 `vars_of_state` 读该环境列表：`{'shared': 'script_old'}`——**生效值纹丝不动**。
  - 同理，`key` 同时存在于 `user.vars` 与 `g-extract` 保留组时（本例 `ukey`），`_apply_set` 更新了 `user.vars`，生效值仍被 `g-extract` 的旧值覆盖。
- **风险说明**：前置脚本 `env.set`、接口提取器（`run_extracts`）在运行后虽然当次内存 `vars_now` 会更新，但**落库后再发请求、或刷新/变量面板重算后全部回退为旧值**；UI 提示“已写入 xx 组”且 `statePatch` 下发的环境里手配共享变量被改了，而脚本实际想改的 runtime 变量还是旧值。这是脚本变量语义层面的确定性逻辑错误。
- **修复建议**：写回落点优先命中**当前读取优先级最高**的那个现存同名项（即按读取覆盖的逆序找：`runtime.groups` → `user.vars` → `env.groups`），找到哪层写哪层；只有各层都不存在同名项时才新建到 `source` 对应的保留组。这样“改的就是当前生效的那个变量”，无需删除任何用户手配项，副作用最小：
  ```python
  # _apply_set 内，调整候选层搜索顺序（先找覆盖优先级最高的 runtime，再 user.vars，最后 env.groups）：
  groups = _ensure_runtime(user)
  # 1) runtime 组（优先当前 source 组，其次另一保留组，保持上层覆盖优先级）
  ordered_runtime = sorted(groups, key=lambda g: 0 if isinstance(g, dict) and g.get('id') == spec['id'] else 1)
  # 在 ordered_runtime → user.vars → env.groups 顺序下找到第一个同名项就地更新并 return
  # 全部未命中再走“新建到 spec 保留组”的原第 4 步
  ```
  （若产品语义希望“脚本写入永远优先落到脚本 runtime 组”并且不被 `env.groups` 遮蔽，则需同时明确 `env.groups` 与 runtime 的同名优先级规则，并在测试里固化；核心是**写后读一致**。）

### O4. 模板字符串扫描不解析 `${...}` 嵌套，变量值可突破字面量边界被当作 JS 执行（沙箱内代码注入，已复现）

- **文件/位置**：
  - `backend/engine/jsscan.py:121-130`：遇到反引号后直接扫到下一个未转义反引号作为 `string` token，**完全忽略 `${...}` 表达式块、花括号配对和内层字符串/反引号**。
  - `backend/engine/vars.py:242-269`（`interpolate_script`）：靠每个 `string` token 的首/尾字符切换 `quote` 状态决定把变量按字符串转义还是按裸 JS 值插入；token 错位后 `quote` 判断彻底失真。
  - 执行链路调用点：`backend/engine/executor.py:36`、`:238`（前置/后置/公共脚本执行前插值）与 `backend/engine/plan_runner.py:201`（方案步骤脚本插值）。
  - 前端同源代码：`frontend/js/jsscan.js` 模板字符串分支与 `frontend/js/api.js:428-477`（`interpolateScript`，两端同一套逻辑，需同步修）。
- **隔离复现结果（QuickJS 沙箱实跑）**：
  - 代码注入用例：脚本 ``const s = `outer ${ `inner {{a}}` }`; env.set("s", s); env.set("pwn", globalThis.__pwn || 0);``，变量 `a = 'x` + (globalThis.__pwn = 1) + \`'`。
    - 插值产物：``const s = `outer ${ `inner "x` + (globalThis.__pwn = 1) + `"` }`; ...``（变量值被插成了双引号字符串字面量，而其中的反引号把内层模板字面量提前闭合）。
    - `run_script` 实测：`ok: True`，`changes = {'s': 'outer inner "x1"', 'pwn': '1'}`——**变量值里的 JS 表达式被真实执行了**，而不是作为字面文本存入 `s`。
  - 语法破坏用例：脚本 ``const s = `outer ${ {"k": "{{a}}"} }`;``，变量 `a = 'val"quote'` → 插值产物含 `{"k": "val"quote"}`，QuickJS 报 `Unexpected identifier 'quote'`。
  - 现有测试未覆盖该场景：`contract-script-interp.test.js` + `script-vars.test.js` 17/17 通过，但不含嵌套反引号 / `${}` 内嵌字符串用例。
- **风险说明**：提取变量大量来自**外部 HTTP 响应的 JSON 字段或正则匹配结果**（`executor.py` 提取后直接写入 `vars_now` 供后续步骤脚本使用）。如果响应来自不受信接口或测试目标有反射输入，攻击者构造带反引号的返回值，就能在用户后续前置/后置脚本中注入并执行任意 JS（例如在沙箱内篡改断言对象、伪造 `env.set` 写回环境变量、刷爆内存/CPU 触发拒绝服务）。QuickJS 沙箱本身无网络/文件系统 API，未逃逸到宿主机系统，但测试结论与落库环境变量失去可信度；普通用户正常在嵌套模板中写 `{{a}}` 也会遭遇莫名 SyntaxError。
- **修复建议**：
  1. `scan_js` 模板字符串分支改为栈式扫描：进入 `` ` `` 后扫描模板文本；遇到未转义的 `${` 时压栈进入代码模式并记录花括号深度（`{` 深度 +1、`}` 深度 -1 回到 0 时弹栈回到模板文本模式），代码模式中正常处理 `'...'`/`"..."`/注释/**递归嵌套模板字符串**；字符串字面量与模板文本段才切出 `{{var}}` 给 `pushLiteral`。
  2. `interpolate_script` 不依赖 token 首尾字符猜 `quote`，而由 `scan_js` 在 var token 上直接给出明确的上下文标记（如 `ctx: 'string', quote: '\`'` / `ctx: 'code'`），消除前端 `quote` 状态机与后端状态机各自维护导致的前后不一致：
  ```python
  # scan_js 产出的 var token 增加 ctx / quote 字段示例：
  # 在字符串字面量内（含模板静态文本段）：{'text': '{{a}}', 'cls': 'var', 'expr': 'a', 'in_str': True, 'quote': '`'}
  # 在 ${ ... } 表达式或普通代码位置：     {'text': '{{a}}', 'cls': 'var', 'expr': 'a', 'in_str': False, 'quote': None}

  # interpolate_script 中直接使用 token 自带上下文：
  if token.get('in_str'):
      out.append(escape_js_string_body(str(value), token['quote']))
  else:
      out.append(value if _is_json_literal(str(value)) else js_json_dumps(value))
  ```
  同时为上面两个用例各补一个后端 pytest/unittest 用例与前端 `tests/*script-interp*` 对应用例。

### O5. 断言类型判断对超大整数抛 `OverflowError`，正常 200 响应被整体丢弃；且每条断言重复 `json.loads` 整个响应体（已复现）

- **文件/位置**：
  - `backend/engine/assertions.py:47-55`：`type_name` 对 `(int, float)` 直接 `float(value).is_integer()`。
  - `backend/engine/assertions.py:272-281`（`_actual_of` 末尾 `return get_by_path(parse_body(response), path)`）、`:383`（`_read_from`）与 `run_assertions`（`:319-347`）/`run_extracts`（`:389-416`）：每条目标为 `json` 的断言、每条提取规则都各自调用一次 `parse_body(response)` → `json.loads`。
  - 调用方：`backend/engine/executor.py:198`（`execute_request` 中无 try 保护，异常冒泡到 `app.py:403-406` 统一返回 500 JSON）、`backend/engine/plan_runner.py:365`（`_send_step` 中冒泡到步骤循环 `except Exception` 将整步判为失败）。
- **隔离复现结果**：构造合法 JSON 响应 `{"n": 999...9}`（400 位整数），配一条断言 `{'target':'json','path':'n','op':'type','expect':'integer'}`：`run_assertions` 直接抛 `OverflowError: int too large to convert to float`。（`schema` 断言内部有捕获所以未抛，但 `type` 断言直接抛出。）
- **风险说明**：
  - 目标接口返回了完全正常的 200 JSON，只要其中某个数值字段超过约 309 位十进制数（如超大 ID、高精度数值、异常上游返回），且请求配了 `type` 断言，单次发送就会丢掉整个响应：用户看不到响应体（收到 `500 后端处理出错：int too large to convert to float`），也不记历史；方案运行中该步骤直接判失败、后续提取步骤连带失败。
  - 性能放大：响应体上限为 10MB（`proxy.py`），若配 30 条 JSON 断言 + 20 条提取规则，一次请求会执行 **50 次全量 `json.loads`**（最坏反复解析数百 MB 字符串），方案并发时 CPU 消耗成倍放大。
- **修复建议**：
  ```python
  import math

  def type_name(value) -> str:
      if value is UNDEFINED:
          return 'undefined'
      if value is None:
          return 'null'
      if isinstance(value, bool):
          return 'boolean'
      if isinstance(value, list):
          return 'array'
      if isinstance(value, int):
          return 'integer'  # Python int 任意精度，无需转 float
      if isinstance(value, float):
          return 'integer' if math.isfinite(value) and value.is_integer() else 'number'
      if isinstance(value, str):
          return 'string'
      return 'object'
  ```
  并在 `run_assertions` / `run_extracts` 开头惰性解析一次响应 JSON 缓存复用（仅当存在 `target == 'json'` 或 `from == 'json'` 项时才解析，解析失败结果也缓存为 `UNDEFINED`），把 `parsed` 传给 `_actual_of` / `_read_from`。

### O6. 网络异常重试的 400ms 退避 sleep 在持有全局并发槽期间执行，故障时挤占全部槽位（已复现）

- **文件/位置**：`backend/engine/plan_runner.py:353-365`（`_send_step`）：
  ```python
  job.acquire_slot()
  try:
      result = proxy.forward(payload, cancel_event=job.cancel_event)
  except proxy.RunCancelled:
      raise StopRun()
  except proxy.ProxyError as e:
      if attempt['count'] > ctx.retry_times:
          raise
      if not job.sleep(RETRY_GAP_MS):  # 400ms sleep 在 except 里执行，finally 尚未运行！
          raise StopRun()
      continue
  finally:
      job.release_slot()               # 等 sleep 完才释放 inflight_sem
  ```
  对比同函数第 371-376 行：HTTP 5xx/429 重试是在 `try/finally` 结束、`release_slot()` 已执行后才 `job.sleep(RETRY_GAP_MS)`，不占槽——可见 `except` 分支持槽 sleep 并非有意设计。
- **隔离复现结果**：把全局信号量容量设为 `1` 后调 `_send_step`（`proxy.forward` mock 抛 `ProxyError`），在 `job.sleep` 中尝试非阻塞 `sem.acquire(blocking=False)` 返回失败（`slot available DURING retry sleep? False`），证实退避期间槽位一直被占。
- **风险说明**：全局在途槽位（`inflight_sem`，`jobs.py:220` 默认上限 32）被跨方案共享。当目标主机网络不通、连接被重置、代理异常等引发 `ProxyError` 时，最多 32 个步骤线程会在每次 400ms 退避期间同时空占全部全局槽位（`retry` 默认 2~多次），导致其它无关的方案步骤全部卡在 `acquire_slot()` 上无法发出请求。
- **修复建议**：用 `with` 上下文或显式先释放再 sleep，确保任何分支的退避都不持槽：
  ```python
  # 在 jobs.py 给 Job 加一个上下文管理器（或用 contextlib.contextmanager 包装 acquire/release）：
  from contextlib import contextmanager

  @contextmanager
  def slot(self):
      self.acquire_slot()
      try:
          yield
      finally:
          self.release_slot()

  # _send_step 中：
  try:
      with job.slot():
          result = proxy.forward(payload, cancel_event=job.cancel_event)
  except proxy.RunCancelled:
      raise StopRun()
  except proxy.ProxyError:
      if attempt['count'] > ctx.retry_times:
          raise
      if not job.sleep(RETRY_GAP_MS):  # 此时 with 已退出、槽位已释放
          raise StopRun()
      continue
  ```

### O7. 抓包唯一事件处理线程内同步 `cdp.call` 拉取 body（单次最长阻塞 5~10s），事件队列满后静默丢包（代码确认）

- **文件/位置**：
  - `backend/capture.py:367-396`：抓包只有一个 `capture-processor` 线程循环，每个 CDP 事件同步执行 `_handle_cdp_event`。
  - `backend/capture.py:618-624`：`on_cdp_event` 返回 actions 后，直接 `for action in actions: self._run_action(action, conn)`（同一线程串行）。
  - `backend/capture.py:630`（`Network.getRequestPostData`）与 `:651`（`Network.getResponseBody`）：`cdp.call(..., timeout=5.0)`。若同一事件同时派发取 postData 和取 body 两类 action，单个事件最坏阻塞处理器 10 秒。
  - `backend/cdp.py:288,296,509-513`：CDP 事件队列默认 `maxsize=10000`，满时 `put_nowait` 抛 `queue.Full`，只累加 `dropped_events` 并打日志后**直接丢弃事件**。
  - 附带小竞态：`backend/capture.py:119-124` 先 `cdp.start()` 启动收发线程，事后才给私有属性 `cdp._on_close = _closed` 赋值；若连接在启动后、赋值前断开，回调为 None，Manager 不会复位运行状态。
- **风险说明**：页面集中发起一批请求（如列表页并发拉几十个接口、下载/大响应、页面主线程繁忙导致 DevTools 响应变慢）时，processor 被一个慢 `getResponseBody` 卡住数秒。这期间 `requestWillBeSent` / `responseReceived` / `loadingFinished` 不断入队：轻则 body 拉取延迟雪崩、条目长时间卡在 pending；重则队列突破 10000 溢出丢弃关键生命周期事件，出现永久丢包、响应缺失、状态错位，用户感知为“抓包漏请求 / 卡死”。而且 body 拉取慢往往正是因为响应大，更容易触发同批请求积压。
- **修复建议**：把“消费 CDP 事件入内存状态机”与“向浏览器发命令拉 body”拆开：
  - processor 线程只做 `state.handle_event(...)`（纯内存、微秒级），立即回到 `cdp.get_event(timeout=0.2)`；
  - 产出的 `actions` 投递给独立有界工作池（如 `ThreadPoolExecutor(max_workers=4)`，队列满时只做丢弃 body 任务而不丢 CDP 生命周期事件），结果回写时校验 `self._session_gen == gen` 且条目仍在 `self.state` 中再 apply：
  ```python
  # __init__ 中：self._body_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix='capture-body')

  def _handle_cdp_event(self, session_id, method, params, cdp):
      with self.lock:
          actions = self.state.handle_event(session_id, method, params)
      for action in actions:
          # 提交后台工作池，绝不在 processor 循环里同步等 cdp.call
          try:
              self._body_pool.submit(self._run_action_guarded, action, cdp, self._session_gen)
          except RuntimeError:
              pass  # 关闭中

  def _run_action_guarded(self, action, cdp, gen):
      with self.lock:
          if self._session_gen != gen or self.state.get(action.get('itemId')) is None:
              return
      self._run_action(action, cdp)  # 内部原有锁回写逻辑保持不变
  ```
  同时把 `cdp._on_close` 改为在构造 `CDPConnection(..., on_close=_closed)` 时传入（`cdp.py` 已支持该参数），消除启动窗口竞态。

### O8. 方案运行每次状态变化轮询都把全部步骤响应体深拷贝一遍再丢弃（实测 20MB 响应约 96ms/次）

- **文件/位置**：`backend/jobs.py:432-436`（`JobManager.get_run`）：
  ```python
  snap = plan_runs.json_clone(job.run)  # json.dumps + json.loads 全量深拷贝（含所有步骤 response）
  ...
  if not include_responses:
      _strip_responses(snap)            # 拷完之后立刻把响应体丢掉
  ```
  同类模式也见于 `jobs.py` 的 `snapshot` / `active_for`（先深拷贝完整 run 再 strip）。`json_clone` 是 `json.loads(json.dumps(obj))`。前端 `planRunner.js` 运行中以 `POLL_MS = 350ms` 轮询，且 `fetchFull` 结束后再拉一次。
- **隔离实测**：构造含 20MB 步骤 `response.body` 的 run 对象，连续调 `plan_runs.json_clone` 10 次取平均：**每次约 96ms**（即每个活跃任务每秒仅深拷贝就消耗约 0.27 秒单核 CPU + 数百 MB/s 的临时内存分配；大方案 100MB 响应体时单次可达半秒，且持有 `job.lock`，会同时阻塞正在跑步骤的任务写状态！）。
- **风险说明**：多任务并发或响应体较大时，纯轮询接口就会占满 Flask worker 线程、引发明显的 GC/内存抖动，并因持有 `job.lock` 拖慢实际执行链路（`plan_runner` 更新 `job.run` 也要抢同一把锁）。注意 `snapshot` 若在锁内 clone，影响更重。
- **修复建议**：不要拷贝响应体。为轮询摘要构造轻量拷贝（顶层与 steps 数组只浅拷贝外壳，剔除或置空 `response` 里的 `body`），仅 `include_responses=True` 才对用户点开的那一次深拷贝：
  ```python
  def _slim_snapshot_unlocked(run: dict) -> dict:
      # 只浅拷贝容器结构；response 字段本来就不下发，无需 deepcopy
      snap = {k: v for k, v in run.items() if k not in ('rows', 'shared')}
      snap['rows'] = [_strip_row_shallow(r) for r in (run.get('rows') or [])]
      snap['shared'] = [_strip_step_shallow(s) for s in (run.get('shared') or [])]
      return snap

  def _strip_step_shallow(step):
      if not isinstance(step, dict):
          return step
      return {k: v for k, v in step.items() if k != 'response'} | ({'response': _meta_only(step['response'])} if isinstance(step.get('response'), dict) else {})
  # _meta_only 只保留 status/time/size 等标量字段（或按需 json_clone 极小的标量部分）
  ```

### O9. 方案测试数据自动保存不串行化、失败不重试，且每次落库触发其它窗口整包重拉（代码确认 + 联动已验证）

- **文件/位置**：
  - `frontend/js/store/persist.js:924-945`：`syncPlanData`（deep watch + 250ms 防抖触发）直接并发 `repo.savePlanData(planId, clone(draft.data), draft.dataLimit)`，无请求队列/序号保护；`.catch` 只调 `reportWriteError`（toast），不保留 dirty 标记也不重试。
  - `backend/repo/plans.py:152-177`：`save_plan_data` 刻意不推升 `rev`（避免正文编辑 409，这个初衷合理），也没有接收任何单调序号做新旧判断——纯 last-write-wins。
- **问题与风险**：
  1. **乱序覆盖**：用户在测试数据表格连续输入（或粘贴后立刻又改），间隔 >250ms 产生两笔在途 `PATCH /api/plans/<id>/data`。Flask `threaded=True` 并发处理，若第一笔因 DB 锁/调度慢于第二笔提交，**旧数据会后落库覆盖新数据**。客户端也完全没有察觉（两次都返回 200）。
  2. **失败即丢**：保存失败只弹一次 toast，草稿看似正常留在界面上，但后续若不再次编辑测试数据就永远不会重试，刷新后数据回退（对比环境保存失败至少保留了 `dirtyEnvIds`）。
  3. **跨窗口放大**：每次测试数据落库都 `log_change(entity='plan', op='upsert')`，另一窗口 `applyChanges` 收到后 `needProject = true` → `loadProjectData` 整包重拉所有接口/方案/脚本，并且触发 🔴-R1 覆盖本窗口未保存环境编辑。
- **修复建议**：
  1. 前端按 `planId` 维护串行 promise 链 + 待发送最新快照（去抖合并）：前一笔没写完不并发发下一笔；失败时把 `pendingDataSync` 保留并在下次 `flushSave()` / 编辑时重试：
  ```js
  const planDataChains = new Map(); // planId -> { busy: bool, pending: {data, dataLimit} | null }

  function syncPlanData(draft, plan) {
    if (!plan) return;
    const planId = plan.id;
    let st = planDataChains.get(planId);
    if (!st) { st = { busy: false, pending: null }; planDataChains.set(planId, st); }
    st.pending = { data: clone(draft.data), dataLimit: draft.dataLimit };
    if (st.busy) return;
    st.busy = true;
    (async () => {
      try {
        while (st.pending) {
          const batch = st.pending;
          st.pending = null;
          const res = await repo.savePlanData(planId, batch.data, batch.dataLimit);
          const tab = state.planTabs.find((t) => t.planId === planId);
          if (tab && typeof res.rev === 'number') tab.planRev = res.rev;
          syncSeq(res.seq);
        }
      } catch (e) {
        // 保留 pending 供下次编辑或 flushSave 时重试
        reportWriteError(e, '保存测试数据失败');
      } finally {
        st.busy = false;
        if (st.pending) syncPlanData({ data: st.pending.data, dataLimit: st.pending.dataLimit }, plan);
      }
    })();
  }
  ```
  2. 后端如需更强保证，可在 `data_json` 外给 `config` 或独立列存 `dataSeq`（客户端每次编辑 +1 的单调计数），拒绝 `dataSeq` 小于当前库值的写入；并把 `log_change` 的实体名改为 `'plan_data'`，前端 `applyChanges` 对 `'plan_data'` 仅做局部数据刷新、不触发 `loadProjectData`（尤其不在本地方案草稿 dirty 时强刷正文）。

---

## 🟡 建议（输入边界、资源开销与可维护性）

### S1. `sort` 传 `NaN` / `Infinity` / `1e400` 时多个实体创建接口漏成未捕获异常并返回 `500 text/html`（已复现）

- **文件/位置**：
  - `backend/repo/tree.py:81`（`create_dir`）、`:153`（`create_request`）、`:191`（`update_request`）：`int(sort) if isinstance(sort, (int, float)) ...`。
  - `backend/repo/plans.py:69`（`create_plan`）：`int(plan.get('sort')) if isinstance(plan.get('sort'), (int, float))`（这里还没排除 `bool`）。
  - `backend/repo/imports.py:33-37`：`_sort_of` 同样 `isinstance(value, (int, float))` 后直接 `int(value)`。
  - `backend/routes_data.py:22-23`：`request.get_json(silent=True)` 使用默认 `json.loads`，默认接受非标准 JSON 常量 `NaN`、`Infinity`（而 `1e400` 即使标准 JSON 也会被 Python 解析成 `float('inf')`）。`routes_data.py:56` 只注册了 `ApiError` 和 `sqlite3.IntegrityError` 处理器（注释明确写“不能漏成 HTML 500（前端只认 JSON 错误契约）”）。
- **隔离复现结果**：带 Token 直接 POST 原始 JSON 到 `/api/projects/p1/dirs`、`/api/projects/p1/requests`、`/api/projects/p1/plans`，`sort` 分别为 `NaN`、`Infinity`、`1e400` 时，**9 次请求全部返回 `500` 且 `Content-Type: text/html`**（Flask 默认 HTML 错误页，后端日志刷完整 Traceback：`ValueError: cannot convert float NaN to integer` / `OverflowError`）。
- **风险说明**：前端 `http.js`/`repo.js` 按 JSON 契约解析错误响应，拿到 HTML 500 后只能报笼统解析/网络错误；事务虽回滚无脏数据，但破坏了接口契约与可观测性（真实故障淹没在预期内输入引发的 ERROR 日志里）。
- **修复建议**：输入层统一拒绝非有限数，并在实体接口兜底成 JSON 错误：
  ```python
  import math

  def _valid_sort(value) -> int | None:
      if isinstance(value, bool) or not isinstance(value, (int, float)):
          return None
      if isinstance(value, float) and not math.isfinite(value):
          return None
      return int(value)
  # tree.py / plans.py / imports.py 中统一用 _valid_sort(sort)，为 None 走 _next_sort 兜底
  ```
  并加 `/api/` 通用异常兜底，防止未来任何 repo 边界漏出 HTML：
  ```python
  # app.py create_app 内
  @app.errorhandler(Exception)
  def handle_unexpected(e):
      if request.path.startswith('/api/'):
          from werkzeug.exceptions import HTTPException
          if isinstance(e, HTTPException):
              return jsonify({'error': e.description}), e.code
          app.logger.exception('接口未预期异常：%s', e)
          return jsonify({'error': '后端处理异常，请稍后重试'}), 500
      raise e
  ```
  （可选加强：`app.json` 自定义 provider 的 `loads` 传 `parse_constant` 抛 `ValueError`，使 `get_json(silent=True)` 对 `NaN`/`Infinity` 直接返回 None，由 `_body()` 统一回 `400 请求体不是合法的 JSON`。）

### S2. `/api/state/meta` 每次轮询做全表 BLOB 长度扫描计算无人消费的 `size`；`backup_if_due` 挂在所有写 POST（含发送请求）且无互斥锁

- **文件/位置**：
  - `backend/storage.py:74-84`（`meta`）：`SELECT LENGTH(CAST(doc_json AS BLOB)) AS n FROM requests` 逐行 Python 累加 `size`；全前端搜索无任何代码读取 `meta.size` 或 `meta.mtime`——`frontend/js/store/persist.js:1110` 的 `checkRemote` 只用 `meta.revision`（其值在 `backend/repo/common.py:78` 被设为变更 `seq`）。
  - 触发频率：`checkRemote` 每 30s 定时 + 每次窗口 `focus` + 每次切回标签页 `visibilitychange` 触发（仅 3s 最小间隔节流，`persist.js:1101`）。
  - `backend/app.py:211-216`：所有 `/api/` 的 `POST/PUT/PATCH/DELETE`（只排除 `/api/request/preview`）都在 `before_request` 里同步调 `storage.backup_if_due()`——**包括根本不改存档的 `/api/execute` 和 `/api/script/run`**；`storage.py:91-158` 的 `backup_if_due` 没有进程内互斥锁。
- **隔离实测**：插入 5000 条 × 20KB `doc_json`（约 100MB 表数据）后，单次 `storage.meta()` 实测耗时 **77–92ms**。而 v2 改造后 `requests` 通常就是全库最大表，每次窗口切回焦点都可能白跑一次近 0.1s 的全表扫描（并与写事务争抢 IO）。`backup_if_due` 到 5 分钟间隔后，会在用户点击“发送”的前置钩子里同步执行 `src.backup(dst)` 整库在线快照；两个并发写请求同时看到“过期”时会同时通过检查、各自跑一份全库备份。
- **修复建议**：
  - `meta()` 只查 `meta` 表里的 `revision`/`state_updated_at`（O(1) 主键查询），`size` 若无人消费直接删掉或固定返回 0（或改用 `PRAGMA page_count * page_size` 近似整库大小，O(1)）。
  - `backup_if_due` 的触发收窄到真正修改项目数据的接口（排除 `/api/execute`、`/api/script/run`、抓包轮询控制类接口），并加非阻塞锁 + 在锁内二次检查最新备份 mtime（或后台线程执行备份）：
  ```python
  _backup_lock = threading.Lock()

  def backup_if_due():
      if not _backup_lock.acquire(blocking=False):
          return  # 已有别的线程正在备份，本次直接跳过
      try:
          _backup_if_due_locked()  # 里面先重新查一次最新备份文件 mtime 再决定是否快照
      finally:
          _backup_lock.release()
  ```

### S3. `plan_from_row` 逐方案查询 `plan_steps` 存在 N+1，整包加载/重拉时按方案数放大查询次数

- **文件/位置**：`backend/repo/common.py:134-153`（`plan_from_row` 第 146 行 `conn.execute('SELECT step_json FROM plan_steps WHERE plan_id = ? ...', (row['id'],))`）；`backend/repo/projects.py:98-125`（`get_project_bundle` 对项目下每个方案调一次 `plan_from_row`）。此外 `imports.py` 的 `_sync_plans` 第 286 行 `_steps_match(conn, plan_id, steps)` 也在循环内对方案逐个 `SELECT`。
- **风险说明**：有 P 个方案的项目，每次打开项目、整包重拉（`loadProjectData`）、导入替换后回读 bundle 都要额外跑 P 次 SQL 并逐条 `db.loads`。方案多（几十~上百个）时虽不至于卡死，但属于典型的 N+1 模式，在 🟠-R1/O9 频繁触发整包重拉时叠加放大。索引方面其余主要表（`requests(project_id, dir_id, sort)`、`history(project_id, at DESC)`、`changes(project_id, seq)`）已覆盖主要查询路径，未发现明显缺索引问题。
- **修复建议**：一次批量查出后内存分组：
  ```python
  plan_ids = [r['id'] for r in plan_rows]
  steps_by_plan = {pid: [] for pid in plan_ids}
  if plan_ids:
      marks = ','.join('?' * len(plan_ids))
      for sr in conn.execute(
          f'SELECT plan_id, step_json FROM plan_steps WHERE plan_id IN ({marks}) ORDER BY sort, id',
          plan_ids,
      ):
          s = db.loads(sr['step_json'], {})
          if isinstance(s, dict):
              steps_by_plan[sr['plan_id']].append(s)
  ```
  让 `plan_from_row` 接受可选的预取 `steps` 列表（不传时保持原单查行为兼容其它单方案调用点）。

### S4. QuickJS 沙箱变量容器用普通对象 `{}`，`__proto__` 等原型键写入/枚举行为异常

- **文件/位置**：`backend/engine/sandbox.js:156`（`var changes = {};`）、`:193-198`（`env.set` 中 `changes[name] = toStoredValue(value)`）、`env.get`/`has` 对 `vars` 的键判断（以及 `Object.assign(out, changes)` 导出结果处）。
- **问题与风险**：JS 中普通对象字面量 `obj['__proto__'] = 值` 走的是原型 setter 而非自有属性赋值：当值是字符串/数字时**赋值被静默忽略**（`env.set('__proto__', 'abc')` 结果 `changes` 为空，变量没设置成功）；值是对象时则直接改对象原型。类似地 `env.has('toString')` 若用 `name in vars` 会把原型属性误判为存在。风险虽低，但属于一行可修的边界正确性坑。
- **修复建议**：`changes`、`removals` 关联映射及 `vars` 拷贝容器统一用 `Object.create(null)`，判断存在用 `Object.prototype.hasOwnProperty.call(obj, name)`：
  ```js
  var changes = Object.create(null);
  // has/get 中：
  var hasKey = function (obj, k) { return Object.prototype.hasOwnProperty.call(obj, k); };
  ```

### S5. `plan_runs` 落库信任载荷自带的 `projectId` 而不强制对齐方案真实所属项目，串项目过滤条件可被污染

- **文件/位置**：`backend/plan_runs.py:209-242`（`record_run`）与 `:267-286`（`merge_import_in_tx`）：
  ```python
  if not row['project_id']:                       # 只在为空时才补方案真实 project_id
      row['project_id'] = plan_row['project_id']
  ```
  以及 `:191`、`:197` 查询使用 `WHERE project_id = ? OR plan_id IN (...)`（`list_runs(project_id=...)`）。
- **问题与风险**：导入接口载荷里若某条运行记录的 `planId` 属于项目 A 的方案，但 `projectId` 字段填了库中已存在的项目 B，写入 `plan_runs` 后该行 `project_id = B` 而 `plan_id` 属于 A。此后按项目 B 查运行记录时会被 `WHERE project_id = ?` 捞出来（跨项目串数据展示），而删项目 A 方案又会通过 `ON DELETE CASCADE` 把它级联删掉。正常前端导出/映射流程一般会写对 `projectId`，但导入接口属于不可信外部输入边界，不应信任冗余归属字段。
- **修复建议**：`record_run` 和 `merge_import_in_tx` 里已查出 `plan_row['project_id']`，直接强制覆盖 `row['project_id'] = plan_row['project_id']`（以 `plan_id` 的真实归属为唯一权威），去掉 `if not row['project_id']` 条件即可。

### S6. 仓库/测试基线整洁性、依赖小尾巴与错误信息回传收敛

- **(a) `tests/contract.test.js:17` 引用已删除文档导致测试基线红**：`read('../docs/抓包功能设计.md')` 触发 `ENOENT`，整个文件加载失败（Node 顶层 1 个 fail，文件内子测试未执行）。若 `docs/` 下的设计文档删除是有意为之（当前工作区 `docs/` 已空），应同步删除或改写该契约测试中对这份文档的断言（改为检查代码常量或移除文档契约项），让 `npm test` 恢复全绿；若文档只是本地误删，建议恢复文档。
- **(b) 抓包 `SavedRecordStore.create` docstring 与已测试契约不一致**：`backend/capture_store.py:386` 附近 docstring 写“幂等：同 sourceItemId / savedId 已存在则更新并复用”，但 `:419-421` 遇到已存在记录直接复用旧 `record` 不更新内容，而 `tests/test_capture_store.py:164-172`（`test_idempotent_same_source_item_id`）与 `tests/test_capture_api.py:257` 明确断言**保留旧记录不更新**。代码行为是刻意契约，问题只在 docstring 误导（容易被后续维护者当 bug 改坏幂等语义）。建议把 docstring 改为“同 sourceItemId 已存在时不覆盖内容，直接返回已有记录（created=False）；更新请走更新接口”。另外 `SavedRecordStore.list` / `_records` 把全项目完整 `record_json`（含 body）解析成 dict 后，`capture.py` 的 `summary_of` 又丢掉 body 只留摘要——可在 SQL 层只取摘要字段与 `json_extract`/`LENGTH` 减少解析开销。
- **(c) 依赖 `tao 0.37.1`**：命中 OSV `RUSTSEC-2026-0717`（Linux 无 X11 display 时空指针解引用）。Windows 桌面（当前目标平台）不触发；若后续计划出 Linux 桌面版，升级 Tauri 依赖链到包含修复的 `tao` 版本。建议 Cargo 构建侧定期跑 `cargo audit`（CI 加一步）固化依赖漏洞检查。
- **(d) 异常文本直接回传 API 响应**：`backend/app.py:406` 把 `f'后端处理出错：{e}'` 回给客户端（例如 Python 内部类型/转换异常细节），`backend/capture_store.py` 多处 `CaptureError(500, f'...：{e}')` 把 sqlite3 错误文本（可能含磁盘路径）直接放进响应体。本机 Token 保护下风险低，建议 5xx 对外只回通用提示 + 错误码，详细异常用 `app.logger.exception` 落服务端日志（4xx 业务 `ApiError` 保持原文返回前端展示）。

---

## 需要用户确认 / 补充的信息（本次审查信息不足处）

1. **暴露面假设**：本报告将 PostMax 视为**仅本机单用户/多标签页使用**的工具（后端绑死 `127.0.0.1`、Token 在页面 meta 中下发）。如果后续计划通过反向代理、局域网端口映射或公网隧道把服务暴露给多人/多机访问，安全结论需要重做——当前 `/api/health` 免 Token 返回数据库绝对路径、Token 注入 HTML meta 而非 session、无账号权限隔离的设计只适合本机回环模型。
2. **多窗口并发场景的预期强度**：R1、O2、O9 的实际触发概率取决于用户是否常开多个窗口/标签同时编辑同一项目环境。即便只是单窗口 + 后台脚本写回变量，O2/O3 也可能在“本地手改环境变量未保存 + 发请求触发后端变量写回 `applyBackendPatch`”这一**单窗口路径**下触发（R1 的环境丢失在单窗口下则取决于 `needEnvs`/`needProject` 是否会有非 `ownSeqs` 回声，多窗口/导入/外部脚本改库时最确定）。
3. **变量同名优先级的产品语义**：O3 中 `env.groups`、`user.vars`、`runtime.groups` 允许同名变量共存时，业务上究竟希望哪一层最高优先级、脚本 `env.set` 应该改共享配置还是只改运行时？确认产品规则后再按建议调整 `_apply_set`（我们给出的“按读取逆序定位落点”方案改动最小且不破坏现有读取规则）。
4. **测试数据冲突策略**：O9 中后端 `save_plan_data` 刻意不 bump `rev` 是合理的；确认是否接受为测试数据单独引入 `dataSeq`（或仅前端串行队列即可满足单机使用强度）。

---

## 附：本次验证过且无需修改的关键点（避免后续重复排查）

- `RegexMatcher`（QuickJS 正则 200ms 超时）实测对 `^(a+)+$` 灾难性回溯在 0.2s 准确中止抛 `RegexError`，且**同一个 matcher 后续简单正则仍能正常匹配**（无超时后 Context 永久损坏问题）。
- 脚本沙箱 `scripts.py` 虽每次 `ctx.eval` 拼接 JSON 参数源码（大响应下会多花一次解析时间，10MB 响应时约几十 ms，可作为后续小优化点，但不构成独立高影响问题），其 5s 时间限制和 256MB 内存限制均真实生效。
- 历史记录后端每项目封顶 `MAX_HISTORY = 200`、方案运行记录每方案封顶 `MAX_PLAN_RUNS = 10`；前端历史面板先渲染 60 条再手动加载更多。`history.list_entries` 虽无 SQL 分页但上限 200 条有界，不报性能缺陷。
- `schema` 断言遇到超大整数不会因 `OverflowError` 崩溃（内部有捕获并判不通过）。
- `plan-groups` 的 `sort` 对 `NaN` 等值有回退处理，不会 500（仅 `dirs`/`requests`/`plans` 三处需要修）。
