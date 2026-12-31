# PostMax 代码审查报告（2026-12-25，只读分析）

## 0. 基线、范围与验证方法

- **审查基线**：`HEAD = e809f44`（`修复：静态资源等非 /api 路径的 404/405 原样返回状态码…`）。
- **上一轮报告**：`CODE_REVIEW_2026-12-24.md`（基线 `d2b9583`，21 条问题）。此后落地了 `8f60152`（42 文件，+1801/−292）与 `e809f44` 两个提交。本报告**不重复已闭环项**，聚焦：
  1. 上一轮**未真正闭环**的问题；
  2. 本轮修复**引入的新问题**；
  3. 上一轮未覆盖、本轮新发现的问题。
- **测试基线**（本次实测）：
  - `npm test`：**881 通过 / 0 失败**（`node --test tests/*.test.js`）。
  - `python -m unittest discover -s tests -p "test_*.py" -t tests`：**Ran 524 tests … OK (skipped=14)**，退出码 0。跳过的 14 项是需显式跑 `tests/run_contract.py` 的跨端对拍。
  - **结论：测试全绿，但本报告列出的问题全部落在测试未覆盖的跨模块交互上**（前后端口径分叉、失败脚本的落库副作用、列表接口的载荷体积），不能靠"测试绿"判断安全。
- **验证方式**：标注「**已实证**」的条目，均用一次性脚本在系统临时目录（mock `config.base_dir`）或 Flask test client / Node 上真实跑通，未改动仓库业务代码。标注「**代码确认**」的条目已核对完整调用链。脚本已删除。
- **路径约定**：相对路径均以仓库根目录为基准。

---

## 一、🔴 P0 — 严重（本轮新引入，或上一轮误判为已修）

### 1. 后端 query 编码与前端不编码：同一请求在「发送」与「单独运行脚本」时脚本看到的 `pm.request` 不一致【已实证】

- **位置**：
  - `backend/engine/vars.py:312-335` `final_url()`：`repl_q`（`:328-334`）对 **query 段里 `{{变量}}` 替换出来的值**做 `quote(js_str(value), safe='')`。
  - `frontend/js/api.js:170-172` `finalUrl()`：只做 `interpolate`，**不编码**。
  - `frontend/js/api.js:57-66` `buildQuery()`：注释明写"不做 URL 编码"，直接 `${key}=${value}` 拼接。
  - `frontend/js/api.js:187-216` `requestInfo()`：基于**前端** `finalUrl` 解析 `query`。
  - `frontend/js/store/send.js:334,349`：`runActiveScript` 用**前端** `requestInfo` 的结果作为 `request` 字段发给 `/api/script/run`。
  - `backend/engine/executor.py:172,219`：真正发送时用**后端** `request_info(req, vars_now)`。
- **判断依据（已实证）**：URL `https://api.example.com/p?q={{v}}`，变量值 `a&b c`：
  - 后端 `final_url` → `https://api.example.com/p?q=a%26b%20c`，`request_info.query` → `{'q': 'a&b c'}`；
  - 前端 `finalUrl` → `https://api.example.com/p?q=a&b c`，`requestInfo.query` → `{'q': 'a', 'b c': ''}`（**值被 `&` 拆成两个参数**）。
  - 同一段签名脚本 `env.set('sig', request.url + '|' + JSON.stringify(request.query))`：
    - 发送口径 → `https://api.example.com/p?q=a%26b%20c|{"q":"a&b c"}`
    - 单独运行口径 → `https://api.example.com/p?q=a&b c|{"q":"a","b c":""}`
    - **两者不相等**。
- **影响范围**：
  - **签名类脚本（HMAC / 时间戳 / 参数排序）**在"单独运行"里验证通过，实际发送时服务端按另一个签名校验 → 401/403，且现象极具迷惑性（同一段代码、同一份变量，两种结果）。
  - 编辑器底部的"最终 URL"预览行显示未编码形态，与真正发出的地址不一致，用户按预览排查会走偏。
  - `frontend/js/curl.js` 的 `toCurl`（前端 fallback 路径）同样不编码，与后端 `backend/engine/executor.py:85-100` 的 `to_curl` 口径分叉。
  - 这一条是上一轮 #15e「query 值不编码」的**修复引入的新分叉**：后端改了、前端没同步，`tests/fixtures/contract-*.json` 里**没有任何 URL 组装用例**，所以契约测试无法发现。
- **改进方向**：
  1. 确立**唯一口径**：query 段的变量替换值一律 `quote(value, safe='')`，前端 `api.js` 补上同一规则（保留已合法的 `%XX` 避免二次编码），或反向取消后端编码 —— 二选一，但必须两边同步；
  2. 把"前端 `finalUrl` 与后端 `final_url` 对同一输入产出同一字符串"固化成**契约 fixture**（新增 `contract-url.json`，同时挂进 `tests/run_contract.py`），让双写实现的对拍覆盖 URL 组装；
  3. 修完后，`/api/script/run` 不再由前端传 `request`，改为后端用 `request_info(req, vars_now)` 自己算（与 `execute_request` 同源），从根上消除"两条链路口径不同"的结构性隐患。

### 2. 后端只编码「变量替换出来的值」，字面量 query 仍不编码 → 参数表拼出的 URL 语义依然会被破坏【已实证】

- **位置**：`backend/engine/vars.py:328-335`。`repl_q` 只替换 `VAR_TOKEN_RE` 命中的 `{{...}}`；`?q=a&b` 这类**字面量** query 原样透传。`frontend/js/api.js:57-66` `buildQuery` 生成的正是字面量 query（参数表 → URL），`frontend/js/components/RequestEditor.js:237-247` `onParamsChange` 每次改参数表都把它写回 `request.url`。
- **判断依据（已实证）**：
  - `?q={{v}}`（变量）→ `q=a%26b` ✅ 已编码
  - `?q=a&b`（字面量）→ `q=a&b` ❌ 仍被拆成两个参数
  - `?q=a#b`（字面量）→ `q=a#b` ❌ `#` 之后的内容被当作 fragment，根本发不到服务端
- **影响范围**：用户在**参数表**里填一个含 `&` 或 `#` 的值（token、带 fragment 的回调地址是常见场景）→ 静默发出错误的请求，服务端要么 400 要么参数错乱，界面无任何提示。这是上一轮 #15e 描述的原始场景，**只修了变量一条路径**。
- **改进方向**：把编码责任收敛到**单一出口** —— 所有 query 段（无论来源是参数表、变量替换还是手写 URL）在发送前统一按 `urllib.parse.parse_qsl` + `urlencode` 规范化；或明确产品约定"参数表的值视为已编码、需用户自行编码"并在界面上写清（当前两条都不成立：既不统一也没说明）。

### 3. 脚本执行失败后的部分 `env.set` / `env.unset` 仍被写入共享环境库并持久化【已实证】

- **位置**（上一轮 #6，**未修**）：
  - `backend/engine/sandbox.js:232-236` `done()`：`catch` 分支（`:262-265`）调 `done({ok:false, error})`，但 `done` 仍把已累积的 `changes` / `removals` 放进返回 JSON。
  - `backend/engine/executor.py:175-181`：先 `_apply_changes(pre_run, vars_now)`，`:177` 才判 `pre_run['ok']`；后置同理（`:222-228`）。
  - `backend/app.py:374-397` `_execution_ops()`：只读 `out.pre/post` 的 `changes`，**不看 `ok`**；`:449` 在 `out['ok']` 为假时依然调 `_write_back` 落库。
  - `backend/app.py:493-548` `/api/script/run`：同样不看 `ok` 就写回。
  - `backend/engine/plan_runner.py:306-315`：先把 changes/removals 写进 `sink`/`removed`，`:332` 才判失败 → 失败脚本的半成品变量**继续影响同一行后续步骤**。
- **判断依据（已实证，端到端）**：Flask test client 走真实 `/api/execute`，前置脚本 `env.set('token','half-baked'); throw new Error('boom');`：
  ```
  execute -> 200
    ok = False | phase = pre | error = 前置脚本执行失败：boom
    writeStatus = {'applied': True, 'message': '', 'persisted': True}   ← 谎报成功
    writes = [{... 'key': 'token', 'value': 'half-baked', 'stage': 'pre'}]
    DB 里的 runtime 变量 = [('g-script', 'token', 'half-baked')]          ← 真的落库了
  ```
  请求根本没发出去，环境库却已被写入，且 `persisted: True`。
- **影响范围**：
  - 共享环境库被半成品状态污染，**后续其它请求 / 其它窗口**都会读到它；
  - 界面只显示"前置脚本执行失败"，用户不会想到环境已被改；
  - 方案引擎里更隐蔽：失败步骤的变量进了 `sink`，同一行后续步骤会拿到它继续跑。
- **改进方向**：把语义统一为「**脚本失败不产生副作用**」。最小改动：`backend/engine/scripts.py:149-156` 的 `run_script` 在 `data.get('ok')` 为假时把 `changes` 归 `{}`、`removals` 归 `[]`（单点改动，三条链路 —— 单次发送 / 单独运行 / 方案运行 —— 同时生效）。同时 `backend/app.py:_execution_ops` 增补 `ok` 过滤作为第二道防线；`plan_runner._run_script_phase` 在判失败时回滚本次已写入 `sink` 的键。

---

## 二、🟠 P1 — 中等（上一轮未闭环 / 本轮新发现）

### 4. 历史列表接口仍返回全量详情，进项目即拉取【已实证】

- **位置**：`backend/history.py:196-205` `list_entries()` 无摘要模式、无分页，逐行 zlib 解压 `detail_z` 并组装完整 JSON；`backend/app.py:650-657` `/api/history` 直接全量返回；`frontend/js/store/nav.js:37` 每次 `openProject` 立刻 `loadHistory(id)`；`frontend/js/store/history.js:101-131` 全量收进 `state.history`。
- **判断依据（已实证）**：50 条历史、每条请求体与响应体各 256KB（`HISTORY_BODY_LIMIT`）：
  ```
  条目数 = 50
  序列化后体积 = 37.5 MB
  单条 entry 体积 = 768.3 KB
  ```
  按项目 `MAX_HISTORY = 200` 上限，最坏约 **150MB** 一次响应。上一轮 #13 只补了"请求体截断"（`history.py:43-52` `clip_request_doc`），**列表瘦身完全没做**。
- **影响范围**：切项目时浏览器主线程 `JSON.parse` 这份大响应（实测 200 条老记录补算断言另需 ~80ms，纯 CPU），前端内存与 GC 压力直接反映为界面卡顿；用户根本没点开历史栏也在付这个代价。
- **改进方向**：
  1. 列表接口只返回摘要字段（`id, projectId, at, requestId, name, method, url, status, time`），详情按 `GET /api/history/<id>` 单条拉取；
  2. `history.list_entries` 增加 `summary=True` 分支，前端 `loadHistory` 只取摘要；
  3. 与第 7 条（变更流）合并做：历史列表改成"按变更事件增量拉摘要"。

### 5. 方案运行的响应体仍全量驻留内存，落盘精简与快照裁剪只解决了其中一环【已实证】

- **位置**：
  - `backend/engine/plan_runner.py:506` `entry['response'] = result` —— 每步把**完整响应**（body 最大 10MB，`proxy.py:36` `MAX_BODY_BYTES`）挂到 `job.run` 上。
  - `backend/jobs.py:24` `MAX_KEPT_FINISHED = 5`：内存里常驻 **5 个已结束任务的完整结果**；`:615-626` `_on_finished` 只淘汰更旧的。
  - `backend/jobs.py:164` 与 `:476`：`include_responses=True` 时 `plan_runs.json_clone(self.run)` —— 再深拷贝**一整份**。
- **判断依据（已实证）**：20 行 × 3 步 × 1MB 响应体（假上游）：
  ```
  run 内含响应体后 json 体积 = 60.0 MB
  json_clone 全量副本        = 60.0 MB
  slim_run 落盘版            =  0.0 MB   ← 只有落盘那份被修好了
  ```
  内存里 60MB × 常驻 5 份 = 300MB 起，再叠加 `json_clone` 的临时副本。
- **影响范围**：跑几千行的方案时，后端常驻内存可轻易到 GB 级；`GET /api/plan-runs/<id>?include=responses`（前端任务结束时会调 `fetchFull`，`frontend/js/store/planRunner.js:258`）会一次性吐出几十 MB JSON。
- **改进方向**：
  1. 成功步骤**不存** `entry['response']`（失败步骤只留 `response.request` 供复现）—— 与 `plan_runs.slim_step`（`:46-58`）已有的口径一致，把落盘规则前移到内存；
  2. `jobs.Job.snapshot(include_responses=True)` 改为**按需惰性加载**（响应体从 `detail_z`/临时文件流式读），而不是 `json_clone` 整份；
  3. `MAX_KEPT_FINISHED` 的清理策略改为"按字节预算淘汰"而非"按条数"。

### 6. 历史 / 方案运行记录 / 抓包保存记录的增删仍不进变更流 → 多窗口长期不一致【代码确认】

- **位置**：`backend/history.py:143-158` `add()`、`:208-216` `clear()` 均不写 `changes`；`backend/plan_runs.py:269-289` `delete()` 不写；`backend/capture_store.py:386/481/510/535` 的 create/update/delete/clear 全部不写（全文件 grep `log_change` 无命中）。对照 `backend/repo/*` 各模块都有 `common.log_change(...)`。
- **影响范围**：A 窗口发请求 / 清空历史 / 清空运行记录 / 保存删除抓包记录，B 窗口的这些列表一直不更新；B 点开一条已被 A 清空的历史会看到内容，刷新后凭空消失。README 宣称"多窗口通过变更流增量同步"，实际只覆盖主表。
- **改进方向**：给这三张附属表各记一条**实体级**变更（`entity='history'` / `'plan_run'` / `'capture_record'`，`entity_id=projectId`，不必每条一行）；前端 `applyChanges` 收到后只拉对应列表摘要。为避免每次发送都产生变更噪音，可按秒合并或用带 TTL 的轻量信号。

### 7. 变量写回每次深拷贝全部环境两遍【代码确认】

- **位置**：`backend/repo/envs.py:131` `originals = {e['id']: copy.deepcopy(e) for e in envs}`（逐环境深拷贝）+ `backend/var_store.py:289` `original = copy.deepcopy(envs ...)`（整个列表再深拷贝一遍）。两处拷的是同一份数据；`var_store.py:317` 的 `working != original` 又做一次全列表深度比较。
- **影响范围**：环境 / 账号 / 变量较多时，`/api/execute` 哪怕只 `env.set` 一个值，也付出 **O(全部环境大小) × 2 次拷贝 + 1 次深比较** 的成本。这是所有请求的高频路径。
- **改进方向**：只对 `ops` 实际涉及的目标环境做克隆与比较；或让 `var_store.apply_ops` 返回"改了哪些 env id"的增量，由调用方只写回这些行（写回逻辑已经是按行增量更新的，`envs.py:145-166`）。

### 8. 自动备份仍在写请求线程里同步执行【代码确认】

- **位置**：`backend/app.py:232-238` `guard_local_origin` 的 `before_request` 里对每个写接口调 `storage.backup_if_due()`；`backend/storage.py:105-166` `_backup_if_due_impl` 里 `src.backup(dst)` 是**同步整库拷贝**。`:97` 的非阻塞锁只保证"别的请求不排队"，抢到锁的那个用户请求仍然被卡住。
- **影响范围**：大库每 5 分钟有一次写请求（含 `/api/execute`）被整库备份阻塞住，耗时随库体积线性增长。上一轮 #16b 的"槽位提前释放"部分已修（`app.py:490` `finally` 已覆盖写回+历史），但备份这一半没动。
- **改进方向**：把备份交给独立后台线程（写请求只置一个"该备份了"的标记），并让备份在低峰或空闲时执行；备份期间对前台请求不做 IO 争抢。

### 9. `scriptVars` 仍是全仓库无消费方的死代码，且落盘时每步多带一份【代码确认】

- **位置**：`backend/engine/plan_runner.py:317-330` 合并 pre/post 的脚本变更写入 `entry['scriptVars']`；`backend/plan_runs.py:19-25` `STEP_KEEP` 把它列为落盘字段。grep 全仓库：只有 `plan_runner.py` 写入、`plan_runs.py` 保留、**没有任何读取方**（前端、导出、报告页均无）。
- **影响范围**：每步多一份 `changes`/`removals` 深拷贝（`plan_runner.py:319` 还额外 `json_clone` 一次），并进 `run_json` 落盘。上轮 #16e 指出合并逻辑有误（后段重新 `set` 的 key 仍留在 `removals` 里）——该逻辑已在 `8f60152` 修好，但**字段本身仍是死代码**。
- **改进方向**：确认无人消费后从 `STEP_KEEP` 与引擎中删除；若要保留为"重跑依赖链"的依据，则补上消费方与测试，否则它只是每步的纯开销。

---

## 三、🟡 P2 — 较低 / 可读性 / 可维护性

### 10. `backend/storage.py:33-72` `load()` 是无人调用的死函数，且残留 v1 遗留键【代码确认】

- **判断依据**：grep 全仓库，`storage.load` 无任何调用点（`app.py:301` 只用 `storage.meta()`）。函数内仍读 `meta` 的 `legacy_extra` 键（v1 一行 JSON 存档时代的产物）。
- **影响范围**：误导维护者以为"整库快照导出"走这里；`legacy_extra` 分支在 v2 结构下永远为空。
- **改进方向**：删除，或明确标注为"调试/导出用"并补调用点。

### 11. `backend/app.py:163-906` `create_app()` 是 743 行的巨型工厂函数，所有路由以闭包内联定义【代码确认】

- **位置**：30+ 个 `@app.get/post/put/patch/delete` 全部写在 `create_app()` 函数体内，靠闭包捕获 `app` / `token` / `execute_sem` / `script_sem` / `csp_cache`。
- **影响范围**：
  - 单个函数承载鉴权、来源校验、备份、响应头、缓存头、30+ 路由、错误契约 —— 任何改动都要在这一个函数里定位；
  - 路由处理逻辑无法被单元测试直接调用（只能走 `test_client` 整体跑）；
  - `e809f44` 修一个 404 语义就要动这个函数（见该提交的 diff），说明改动半径过大。
- **改进方向**：拆成 `backend/routes/` 下按域分文件（`routes_execute.py` / `routes_capture.py` / `routes_static.py` / `routes_admin.py`），用 `Blueprint` 注册；鉴权与来源校验、响应头装饰器、备份钩子抽成独立装饰器/扩展。收益是文件职责单一、可单测、冲突面小；风险是路由装饰器与 `before_request` 的执行顺序容易在搬迁中出错 —— 必须保留现有"静态资源 404/405 原样返回"的语义并补回归测试。

### 12. 前后端同名双写实现仍无对拍覆盖，契约测试入口仍不默认执行【代码确认】

- **位置**：双写面包括 `frontend/js/api.js` ↔ `backend/engine/vars.py`、`frontend/js/planSteps.js` ↔ `backend/engine/plan_steps.py`、`frontend/js/jsscan.js` ↔ `backend/engine/jsscan.py`、`frontend/js/vartoken.js` ↔ `backend/engine/vartoken.py`、`frontend/js/assert.js` ↔ `backend/engine/assertions.py` 等。契约用例在 `tests/fixtures/contract-*.json`，**只覆盖断言/提取/变量目录/变量规则/脚本插值/步骤作用域**（6 个 fixture），**不覆盖 URL 组装、请求体拼装、header 组装**。
  `package.json:7` 只有 `"test": "node --test tests/*.test.js"`；后端 14 项契约比对默认 skip（需显式 `python tests/run_contract.py`）。
- **影响范围**：本报告 #1 / #2 两条口径分叉，**正是从这个缺口漏出去的** —— 契约 fixture 里没有 URL 组装用例，前端改了 `finalUrl` 也不会触发任何失败。
- **改进方向**：补齐"URL 组装 / body 拼装 / header 组装"三类契约 fixture；新增统一入口（如 `npm run test:all` 或 `python tests/run_all.py`）串起前端全量 + 后端全量 + `run_contract.py`，并在打包脚本里强制执行。

### 13. 操作元组长度不一致，语义靠下标硬编码【代码确认】

- **位置**：`backend/app.py:380,382,390,396` 构造的 op 有两种形状：`('set', key, value, source, stage)`（5 元组）与 `('unset', key)`（2 元组）；消费方 `backend/var_store.py:300-314` 用 `len(op) >= 4` / `len(op) >= 2` 判断，再靠 `op[0]` 分派、`op[1]/op[2]/op[3]/op[4]` 取值。
- **影响范围**：`stage` 是可选的第 5 位、含义（pre/extract/post）靠位置决定，加一个字段就要改所有构造点与消费点；`stage` 的实际用途只是给前端区分展示，而前端已能从 `writes` 里读到。
- **改进方向**：改成 `NamedTuple` / dataclass（`kind, key, value=None, source=None, stage=None`），构造与消费都变成具名访问。

### 14. 大文件与职责集中【代码确认】

- **位置**（行数）：前端 `frontend/js/store/persist.js` 1326、`frontend/js/store/capture.js` 1219、`frontend/js/components/RequestEditor.js` 965、`frontend/js/components/CaptureWorkspace.js` 884、`frontend/js/components/PlanView.js` 802、`frontend/js/store/plan.js` 772；后端 `backend/capture_parse.py` 960、`backend/engine/plan_runner.py` 879、`backend/app.py` 906。
- **判断依据**：`persist.js` 同时负责 bootstrap 落库、环境/偏好的三方合并与自动保存、测试数据防抖队列、变更流应用、冲突处理、重载；`plan_runner.py` 同时负责调度拓扑、脚本执行、变量合成、结果装配。
- **影响范围**：单文件改动半径大，评审与回归成本高；本轮 #1（前后端口径）与 #6（变更流缺口）都发生在这些文件里。
- **改进方向**：按职责切分而非按行数切分 —— `persist.js` 拆为 `persist/bootstrap.js`、`persist/envAutosave.js`、`persist/planData.js`、`persist/changes.js`、`persist/conflict.js`；`plan_runner.py` 拆出调度（拓扑/并发）、步骤执行、变量合成三块。拆分时保留单一入口 re-export，避免调用方大面积改 import。

---

## 四、值得重构的两处（目标 / 收益 / 风险）

### 重构 A：把「请求组装」收敛为后端唯一实现

- **目标**：`finalUrl` / `requestInfo` / `buildBody` / `activeHeaders` 四个口径只在 `backend/engine/vars.py` 保留一份；前端不再自己算 `requestInfo`，改为向后端要（`/api/request/preview` 已存在这个通道，可扩展为同时返回 `requestInfo`）。
- **收益**：
  - 直接消灭本报告 #1（两条链路口径分叉）——这是签名类脚本"验证通过但发送失败"这类极难排查问题的根因；
  - 顺带消灭 #2（query 编码只做一半），因为编码规则只剩一处；
  - 前端 `api.js` 减少约 60 行与后端重复的插值/拼装逻辑。
- **潜在风险**：
  - 每次"单独运行脚本"多一次后端往返（当前是纯前端计算）。可用"仅在变量解析结果变化时重算"或把 `requestInfo` 随 `/api/script/run` 的响应回传来缓解；
  - 前端编辑器"最终 URL"预览目前是纯前端即时计算，改成后端计算会引入延迟 —— 建议预览保留前端实现（只做展示、不参与执行），而**执行路径**统一走后端，并在预览上标注"以实际发送为准"；
  - 需要一次性把 URL/body/header 三类契约 fixture 补齐，否则搬迁过程中出错无网可拦。

### 重构 B：附属表（历史 / 运行记录 / 抓包记录）统一走「摘要列表 + 变更流」

- **目标**：`history`、`plan_runs`、`capture_records` 三张表都有同样的两个毛病 —— 列表返回全量详情、增删不进变更流。抽出统一的"附属表读模型"：列表一律摘要、详情按 id 单取、写操作统一记实体级变更。
- **收益**：
  - 消灭 #4（37.5MB 列表响应）与 #6（多窗口不一致）两个问题；
  - 三张表从"各自为政"变成同一套模式，将来再加附属表（如定时任务、接口用例集）可以直接套用；
  - 与 #5（方案运行内存驻留）配套：摘要列表 + 按需详情后，`include_responses` 这类"全量 JSON"接口可以整体退役。
- **潜在风险**：
  - 改动面横跨后端 4 个模块 + 前端 3 个 store，是本报告里最大的一处改动；
  - 前端"历史详情"目前直接吃列表里的 `detail`，改成按需拉取后需要处理加载态与"记录已被删除"的空态；
  - 变更事件会增加写入频率 —— 用按秒合并 + 只记 projectId 级别事件来控制；
  - **建议拆成三步落地**：先做"摘要列表"（只改读，不改事件），验证性能与体验达标后再做"变更流"，最后做"退役全量接口"。不要一次性合并。

---

## 五、建议的落地顺序

1. **第一批（口径与数据正确性）**：#1（前后端 URL 口径统一 + 补契约 fixture）、#2（query 编码单一出口）、#3（失败脚本零副作用）。
2. **第二批（资源与一致性）**：#4（历史摘要列表）、#5（方案响应体不驻留）、#6（附属表变更流）、#8（备份移出请求线程）、#7（变量写回免深拷贝）。
3. **第三批（可维护性）**：#9（删死代码）、#10（删死函数）、#11（`create_app` 拆 blueprint）、#12（统一测试入口 + 补契约）、#13（op 元组具名化）、#14（大文件按职责拆分）。

---

## 六、第二批实施记录（2026-12-25）

第一批（见 `CODE_REVIEW_2026-12-25.md` 上一节与提交 `d561846`）解决了口径与副作用问题；
第二批处理资源与一致性，五项各自独立、互不依赖，按同一批落地。

### 6.1 #4 历史列表瘦身（摘要列表 + 按需详情）

- `backend/history.py` 新增 `list_summaries()`（只读索引列）与 `get_entry()`（按 id 取完整条目）。
- `backend/app.py`：`GET /api/history?summary=1` 回摘要；新增 `GET /api/history/<id>` 回单条完整内容。
  **默认行为不变**（仍回完整条目）—— 导出项目包走的就是它。
- 前端 `store/history.js`：列表改走 `summary=1`；`openHistory()` 触发 `loadHistoryDetail()` 按 id 取完整内容；
  取到后把上一条的重字段收掉（只收后端 `h-` 前缀的条目，抓包重发那种只活在会话里的不收）。
  摘要刷新不覆盖本地已有的 `detail`（刚发完那条的响应体不能因为一次列表刷新就没了）。
- `components/HistoryPanel.js`：状态点改看 `status` 列（摘要里没有 `detail`）；`components/HistoryDetail.js`：补「载入中」状态。

### 6.2 #5 方案响应体不再全量驻留

- `backend/jobs.py`：`MAX_RESIDENT_BODY_BYTES = 64MB`；`Job.release_response_bodies()` 丢响应体、留摘要与请求；
  `JobManager._enforce_body_budget()` 在任务结束时从**最老**的那次开始丢。
- 报告页对「这一步没有响应体」本就有降级显示（前端 `PlanRunResult.hasResp`），所以这是可控取舍。

### 6.3 #6 附属表进变更流

- `backend/history.py`：`add` / `clear` / 整包导入记 `entity='history'`；`backend/plan_runs.py`：`record_run` / `delete` / 导入记 `entity='plan_run'`。
- `backend/repo/common.py`：变更表只留最近 50000 行（`CHANGES_KEEP`），前端发现 seq 跳号就整包重拉（`persist.js` 的 gap 检测）。
- 前端 `persist.js`：`history` / `plan_run` 变化只重拉对应两张列表，不整包重拉项目；发送方用自己的 `historySeq` 认领回声，不重复拉。
- **抓包记录不进这一套**：它本来就有独立的增量通道（`/api/capture/events?sinceSeq=`）。

### 6.4 #7 变量写回免深拷贝

- `backend/var_store.py`：`_resolve_env` / `_resolve_user` / `_ensure_runtime` / `_apply_set` / `_apply_unset` 改为报告「动了什么」，
  `apply_ops(..., touched=集合)` 把改过的环境 id 填进去；`changed` 由这些信号直接得出。
- `backend/repo/envs.py`：不再深拷贝整份环境列表；只写回 `touched` 里的行，补丁里的环境列表用内存那份 + 改动行的库内新 rev 拼出。

### 6.5 #8 备份移出请求线程

- `backend/storage.py`：`backup_if_due()` 立刻返回，备份在后台线程里跑；新增 `wait_for_backup()`（测试用）。
- 备份目录里超过 1 小时的残留 `.tmp`（上次没备完）会被清掉。

### 6.6 行为变化与验证

| 变化 | 说明 |
|---|---|
| 备份不再严格早于写入 | 快照可能落在写入前后（后台线程）。备份是防损坏的兜底，不影响数据正确性 |
| 更早几次方案运行的响应体可能看不到 | 内存超 64MB 时从最老的一次开始丢；报告页退化成「只有摘要」 |
| 历史列表接口默认仍是完整条目 | 只有显式带 `summary=1` 才回摘要；导出接口不变 |
| 既有测试更新 2 处 | `test_storage.py`：备份改为等后台线程；`test_meta_ignores_writes_to_other_tables` → `test_meta_tracks_appended_tables_but_not_raw_sql`（历史 / 运行记录现在进变更流，版本号会前进） |

实测（一次性脚本，已删）：50 条带 200KB 响应体的历史，完整列表 29.32MB → 摘要列表 9.0KB（缩小 3330 倍）；
变量写回 10.1ms → 4.8ms；备份调用返回 1.62ms（备份本身在后台跑 1 秒）。
回归：后端 556 项通过（新增 19 项）、前端 892 项通过（新增 6 项）、契约对拍 26 项通过。
