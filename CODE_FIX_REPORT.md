# PostMax 问题修复报告（含复现路径、根因与修复方式）

> 修复依据的使用前提（用户已确认）：
> 1. **仅本机单用户使用**（服务绑定 `127.0.0.1`，不考虑公网多人暴露面）；
> 2. **存在多窗口同时编辑同一项目的场景**（因此跨窗口增量同步、环境变量写回、测试数据自动保存的竞态是真实高频业务风险，全部修复并保证多窗口收敛）；
> 3. **变量同名优先级规则**（即此前“第 3 条待确认信息”）：通俗说就是——当同一个变量名同时出现在「环境手配分组」「账号认证信息」「脚本/提取运行时变量」里的两处以上时，`env.set` / 提取写回后，下一次 `env.get` 读到谁。
>
> 本次采用的默认规则：**读取优先级完全保持现状不变**（生效顺序为 环境分组 `env.groups` → 账号信息 `user.vars` → 运行时组 `runtime.groups`，后读覆盖先读，即 `runtime.groups` > `user.vars` > `env.groups`）；修改时**写回改写当前真正生效的那一层同名变量**（运行时组有同名就改运行时组，没有再改 `user.vars`，再没有才改环境手配组，都没有才新建进运行时组）。这样保证“写后读一致”，且不会误改环境级共享配置。若以后想改成固定写回某一层，只需调整 `backend/var_store.py` 的 `_apply_set` 查找顺序。

---

## 一、回归测试结果汇总

全程未触碰真实 `data/`：后端测试均通过 mock `config.base_dir` 指向系统临时目录运行；前端测试用 `tests/vue-loader.mjs` + `tests/helpers/fake-api.js` 驱动真实 `store.js` / `persist.js`。

| 测试套件 | 结果 | 说明 |
|---|---|---|
| Python 全量 `python -m unittest discover -s tests -p "test_*.py"` | **505 通过，OK（skipped=14），exit=0** | 含新增 `tests/test_review_fixes.py` 20 项；修复前基线为 485 项 |
| 前端全量 `npm test`（`node --test "tests/*.test.js"`） | **871 通过 / 0 失败，exit=0** | 含新增 `tests/review-sync-fixes.test.js` 8 项，以及原先因 `ENOENT` 整文件加载失败的 `contract.test.js` 已恢复运行；修复前基线为 859 过 / 1 文件失败 |
| 跨语言契约 `python tests/run_contract.py` | **23 通过，OK** | 含 `test_script_interpolation_matches_js_side`，验证前后端脚本插值改动逐字一致 |

**新增回归测试覆盖映射**：
- `tests/test_review_fixes.py`：O3（2 项）、O4（3 项）、O5（3 项）、O6（2 项）、O7（2 项）、O8（1 项）、O9 后端 + S5（2 项）、S1（2 项）、S2（1 项）、S3（1 项）、S4（1 项）。
- `tests/review-sync-fixes.test.js`：R1（2 项）、O1（1 项）、O2（1 项）、O9（3 项：串行队列防乱序、失败重试、远端 `plan_data` 局部同步与收敛无回声）、O4 前端（1 项）。

---

## 二、逐项说明（🔴 1 项 + 🟠 9 项）

### R1. 跨窗口增量同步会静默覆盖并永久丢失本地未保存的环境修改（严重）

- **文件/位置**：`frontend/js/store/persist.js` `loadProjectEnvs`（约 498–560 行）、`threeWayMerge`（744 行起）。
- **复现路径**：
  1. 窗口 A 和窗口 B 同时打开同一项目的环境页。
  2. 窗口 A 修改某个环境变量（环境页是 300ms 防抖自动保存，无“保存”按钮）；在防抖窗口内（或上次保存失败尚未重试时），窗口 B 新增/修改了一个接口、目录、方案正文或脚本。
  3. 窗口 A 通过 `BroadcastChannel` 或轮询收到非本窗口的 `changes`，`applyChanges` 命中 `needProject = true` → `loadProjectData` → `loadProjectEnvs`。
  4. **修复前现象**：`loadProjectEnvs` 无条件用服务端返回的 `fresh` 替换本地 `state.environments`（不检查 `dirtyEnvIds`），窗口 A 刚敲进去还没落盘的变量值被覆盖回旧值，随后连脏标记一起被清掉，用户毫无感知地丢数据。隔离复现中本地 `'LOCAL_UNSAVED'` 在 `pullChanges` 后变回 `'edit1'`，`flushSave()` 也无法找回。
- **根因**：环境对象走“深监听 + 防抖自动保存”，本地存在 `dirtyEnvIds` 窗口期；而 `loadProjectEnvs` 没有区分“干净缓存”与“有未落盘本地编辑”，把远端快照当全量真值直接替换，还 `dirtyEnvIds.delete(id)` 抹掉了重试依据。
- **修复方式**：
  - `loadProjectEnvs` 遇到 `local && dirtyEnvIds.has(local.id)` 时，以 `savedEnvJson`（上次已保存快照，不含 `rev`）为 `base`、`local` 为本地版、`serverEnv` 为远端版做 `threeWayMerge` 三方合并，收下远端 `rev` 与新改动，同时保留本地未保存编辑；
  - 合并后快照与远端仍不一致的保持 `dirtyEnvIds` 并在 `nextTick` 调 `scheduleEntitySave()` 继续自动落盘；一致则清除脏标记；`applying` 计数保护避免合并过程被 watcher 当成用户新输入。
- **回归验证**：`R1`（远端改接口触发重拉后本地 `LOCAL_UNSAVED` 仍在且 `flushSave` 落库）、`R1b`（本地改 `k1` + 远端改 `k2` 合并后两个值都在，保存成功）。

### O1. 环境保存瞬时失败后，重试成功仍永久阻断后续发送与方案运行

- **文件/位置**：`frontend/js/store/persist.js` `flushSave`（699–717 行）、`flushEntities`（613–694 行）。
- **复现路径**：
  1. 改环境变量 → 触发一次 `PUT /api/environments/<id>` 网络抖动/500（或偏好保存失败）。
  2. 用户重试/手动保存使第二次 `PUT` 200 成功，`dirtyEnvIds` 已清空、数据已落库。
  3. 点击“发送”或运行方案 → 提示保存未完成/被拦截。隔离复现中第二次 PUT 成功后 `flushSave()` 连续两次返回 `false`。
- **根因**：`flushEntities` 失败时 `reportWriteError` 写入 `syncState.error`，成功路径只更新 `savedAt` **从不清空上一次的 `syncState.error`**；而 `flushSave` 末尾返回 `!syncState.error`，`send.js` 与方案运行入口又依赖 `flushSave()` 返回值和 `syncState.error` 放行请求，导致一次瞬时错误永久卡死发送链路。
- **修复方式**：`flushSave` 在确认环境/偏好与测试数据队列全部排空（`dataOk && envsOk && !(dirtyEnvIds.size || prefsDirty || syncState.pending)`）后，若非冲突态则清空残留的 `syncState.error` 并返回 `true`；仍有未落盘项时如实返回 `false`。同时保留 `tests/sync-badge.test.js` 锁定的代码片段契约。
- **回归验证**：`O1`（第一次 PUT 500 返回 `false` 且有 error，第二次重试成功返回 `true`、`syncState.error === ''`、后端数据一致）。

### O2. 环境三方合并数组分支双向吞掉删除，本地已删变量被复活并重新写库

- **文件/位置**：`frontend/js/store/persist.js` `threeWayMerge` 数组分支（约 744–787 行）。
- **复现路径**：本地删掉变量 `k2`（尚未防抖保存）→ 后端因执行请求写回变量（`applyBackendPatch`）或另一窗口保存环境触发合并 → `k2` 又出现在环境变量列表里，随后自动保存把 `k2` 重新写进库。
- **根因**：原数组合并逻辑对「一边没有、另一边有」的元素无条件保留存在的那一侧：本地删了（`!inL && inS`）把服务端旧项留下（复活本地删除）；服务端删了（`inL && !inS`）把本地旧项留下（忽略远端删除）。合并时没区分“这是删除操作”还是“本地/远端本来就删了别的项”。
- **修复方式**：引入 `baseMap` 判断相对基线是否改过该项：
  - `inL && !inS`：只有本地相对 base 改过该项才保留本地版本，否则尊重服务端删除；
  - `!inL && inS`：只有服务端相对 base 改过该项才保留服务端版本，否则尊重本地删除（不复活）。
- **回归验证**：`O2`（本地删 `k1` 不复活、远端删 `k2` 被尊重、本地改 `k3='local3'` 保留）。

### O3. 脚本 `env.set` / 变量提取的写回落点与变量读取优先级不一致

- **文件/位置**：`backend/var_store.py` 模块 docstring 与 `_apply_set`（131 行起）；测试 `tests/test_var_store.py` 18 项全部保持通过。
- **复现路径**：
  1. 脚本提取变量生成了 `shared` 存进运行时组 `g-script`（读取时 `runtime.groups` 最后覆盖，生效值来自 `g-script`）。
  2. 环境里手配组或账号信息里恰好也有同名 `shared`（或之后又把同名 key 写进 `user.vars`）。
  3. 脚本执行 `env.set('shared', 'new')` 返回写回成功，但下次请求 `{{shared}}` 读到的仍是旧值。隔离复现中 `_apply_set` 报写 `env.groups`/`user.vars` 成功，`vars_of_state` 仍读 runtime 旧值。
- **根因**：原 `_apply_set` 落点查找顺序为 `user.vars` → `env.groups` → `runtime.groups`，而 `vars_of_state` 读取覆盖顺序为 `env.groups` → `user.vars` → `runtime.groups`：两边顺序不一致，且优先级更高的 `runtime.groups` 被放到最后才写，造成“改了低优先级层，读的是高优先级旧值”。
- **修复方式**：`_apply_set` 按“读取优先级从高到低”定位同名项就地改写：`runtime` 非保留组同名项 → `g-script`/`g-extract` 保留组同名项（保留原有“换来源搬家”契约）→ `user.vars` 同名项 → `env.groups` 非自动组同名项 → 都没有才新建进对应保留组。保留了全部既有测试契约（含“同 key 换来源在 runtime 分区内搬家”“手动组同名就地改”等 18 项测试），无用户时仍不写 runtime。
- **回归验证**：`test_review_fixes.py` 中 `TestO3VarWriteBack` 2 项 + 既有 `test_var_store.py` 18 项全过。

### O4. 模板字符串扫描不解析 `${...}` 嵌套，变量值可突破字面量边界执行 JS（沙箱注入）

- **文件/位置**：
  - 扫描器：后端 `backend/engine/jsscan.py`（`scan_js` 40 行起及模板扫描辅助）、前端 `frontend/js/jsscan.js`（`scanJs` 72 行起）。
  - 插值：后端 `backend/engine/vars.py` `interpolate_script`（234 行起）、前端 `frontend/js/api.js` `interpolateScript`（428 行起）。
  - 前后端改动保持完全同步（`run_contract.py` 的插值一致性契约通过）。
- **复现路径**：
  - 注入用例：前置脚本写 `` const a = `outer ${ `inner {{k}}` }`; ``，变量 `k` 的值为 `` x`; globalThis.__pwn = 1; // ``。`jsscan` 遇到外层 `` ` `` 后把 `${ ... }` 里的嵌套 `` ` `` 误当字符串结束符，对 `k` 未按模板字符串转义反引号，替换后生成的 JS 在 QuickJS 沙箱里真的执行了 `globalThis.__pwn = 1`（实测 `__pwn` 从 `'0'` 变 `'1'`）。
  - 语法错误用例：模板内 `${ {"k":"{{a}}"} }` 之类嵌套对象/双引号字符串里的 `{{a}}` 被当成普通单双引号字符串或代码处理，值含 `"` 时生成 SyntaxError，导致整个前置脚本执行失败。
- **根因**：模板字面量只做了首尾反引号配对的单层扫描，不支持 `${...}` 表达式块（含嵌套反引号模板、引号字符串、`//`、`/* */` 注释及花括号深度计数），因此不能准确标记 `{{var}}` 到底处在“模板文本”“单双引号字符串”还是“JS 代码位置”；而插值器靠 token 文本首尾字符反推引号上下文，嵌套场景必然推断错。
- **修复方式**：
  - `jsscan.py` / `jsscan.js`：新增递归模板扫描（从 `` pos + 1 `` 起扫，跳过开场反引号自身），支持转义符、`${...}` 代码块（括号深度计数、注释跳过、单双引号字符串、递归嵌套模板）；`var` token 直接附加 `quote` 元数据（模板文本内为 `` '`' ``、单/双引号字符串内分别为 `'`/`"`、代码位置为 `None`/不附带）；模板的所有非变量文本片段合并为相邻 `string` token，保持普通无变量模板 `` `a ${b} c` `` 仍是单个 `string` token（兼容既有高亮测试与 token 拼接逐字还原源码）。
  - `interpolate_script` / `interpolateScript`：改为直接读 `token.quote` 判断上下文——字符串/模板内按分隔符做字面量转义（模板转义 `` ` `` 与 `${`），代码位置仍按原规则插入 JSON 字面量或字符串字面量。
- **回归验证**：后端 `TestO4ScriptInterpolation` 3 项 + 前端 `O4(前端)` 1 项 + `js-scan` / `contract-script-interp` / `run_contract.py` 契约对拍全部通过。

### O5. 断言类型判断对超大整数抛 `OverflowError` 丢响应；每条断言重复 `json.loads`

- **文件/位置**：`backend/engine/assertions.py` `type_name`（48 行）、`_cached_body`/`_actual_of`/`_read_from`（284 行附近）、`run_assertions`（331 行）、`run_extracts`（402 行）。
- **复现路径**：接口返回的 JSON body 含超过 309 位的大整数（如 `{"n": <10^400>}`，Python `json.loads` 原生能解析为任意精度 `int`）→ 断言配置“类型为 integer”或脚本提取/断言遍历该字段 → `type_name` 调用 `float(value)` 抛 `OverflowError` → `/api/execute` 走 500 分支，明明上游返回了 200 和完整响应，前端却收不到响应。
- **根因**：Python 3 对超出 double 范围的大整数做 `float(10**400)` 直接抛 `OverflowError`；同时每条断言/每条提取规则各自调用一次 `parse_body(response)`，N 条 JSON 断言就把整份 body 重复解析 N 次。
- **修复方式**：
  - `type_name` 对 `int`（非 `bool`）直接返回 `'integer'`；`float` 用 `math.isfinite(value) and value.is_integer()` 判断。
  - 新增 `_cached_body(response, cache)`，`run_assertions` 与 `run_extracts` 各建共享 `body_cache` 传给 `_actual_of` / `_read_from`，整轮只解析一次 JSON。
- **回归验证**：`type_name(10**400) == 'integer'`；含 400 位整数 body 的 `/api/execute` 返回 200 且 `out.response` 完整保留、断言通过；mock `json.loads` 验证 3 条 JSON 断言只解析 1 次。

### O6. 网络异常重试的 400ms 退避 sleep 在持有全局并发槽期间执行

- **文件/位置**：`backend/engine/plan_runner.py` `_send_step`（340–383 行）。
- **复现路径**：方案并发跑多个步骤，目标服务出现连接重置等网络故障（`proxy.ProxyError`）→ 多个步骤同时进入重试退避 `job.sleep(RETRY_GAP_MS)`（400ms）→ 故障风暴时 32 个全局并发槽全被正在“睡觉等待重试”的任务占满，新请求/其它方案拿不到槽位。隔离复现用容量 1 的信号量验证：`job.sleep` 期间非阻塞 `acquire` 失败。
- **根因**：`job.acquire_slot()` 后进入 `try`，`except proxy.ProxyError` 里先检查预算、再 `job.sleep(...)` 后 `continue`，`finally: job.release_slot()` 只在跳出本次 `try` 时才执行——也就是说 sleep 期间槽位一直被当前重试任务攥在手里。
- **修复方式**：引入 `slot_held` 标记：`ProxyError` 分支**先 `job.release_slot()` 并置 `slot_held = False`**，再做重试预算判断与 `job.sleep`；`finally` 仅在 `slot_held` 为真时释放。5xx/429 HTTP 重试分支原本就在 `finally` 释放后才 sleep（在 `try` 外），行为正确未变。只调用既有 `Job` 方法，`FakeJob` 兼容。
- **回归验证**：`TestO6RetryReleasesSlot`（sleep 期间别的任务能抢到容量 1 的全局槽；预算耗尽抛错后 acquire/release 严格配对、零槽位泄漏）。

### O7. 抓包唯一事件处理线程内同步 `cdp.call` 拉取 body，队列满后静默丢包

- **文件/位置**：`backend/capture.py` `__init__`（53 行）、`_open_cdp`（120–128 行）、`start`（361 行）、`_reset_locked`/`_shutdown_pool`/`_run_action_guarded`（429–465 行）、`stop`（528–558 行）、`on_cdp_event`（641–665 行）。
- **复现路径**：开启抓包并访问响应较慢/正文较大的页面 → 每个 `Network.loadingFinished` 产生的拉 body 动作都在唯一的 CDP `processor` 线程里同步执行 `_run_action` → `cdp.call` 单次最长阻塞 5–10 秒 → 浏览器推送的事件在队列堆积，超过 10000 容量后丢弃新事件（表现为抓包漏请求/漏响应）。
- **根因**：耗时 IO（CDP `getResponseBody` 等往返）与事件状态机消费跑在同一线程上，慢 IO 直接卡死事件消费；同时会话停止/重启时后台慢任务若晚到，可能把旧 body 写进新会话。另发现 `_open_cdp` 原先在 `cdp.start()` 后才赋值私有属性 `cdp._on_close`，启动极早期断开可能漏通知（竞态）。
- **修复方式**：
  - 新增有界 `ThreadPoolExecutor(max_workers=4, thread_name_prefix='capture-body')`（随 `start()` 创建，随 `stop()`/`_reset_locked` 清理），`on_cdp_event` 中状态机 `handle_event` 仍在原线程快速完成，产出的拉取 action 提交到线程池异步执行；队列/关闭阶段 `RuntimeError` 安全忽略。
  - `_run_action_guarded` 执行前持锁复核 `self._session_gen == gen and self.running and self.cdp is cdp`，会话已停止或已重启时丢弃过期任务，杜绝串写新会话。
  - 未 `start()` 的单测直调场景（`_body_pool is None`）保持同步执行，兼容既有 164 项抓包测试。
  - `_open_cdp` 改为通过构造函数 `on_close=` 回调传入闭包，不再事后改私有属性 `_on_close`。
- **回归验证**：`TestO7CaptureBodyOffloaded`（慢 action 阻塞 2s 时 `on_cdp_event` 耗时 <0.2s 立即返回；提交后才过期的代次任务被 `_run_action_guarded` 丢弃；teardown 正常关闭线程池）+ 既有 `test_capture_*.py` 164 项全过。

### O8. 方案运行每次轮询都把全部步骤响应体深拷贝一遍再丢弃

- **文件/位置**：`backend/jobs.py` `_clone_step_no_resp`/`_clone_steps_list`/`_clone_holder_no_resp`/`_snapshot_without_responses`（211–256 行）及 `Job.snapshot`、`start_plan_run`、`get_run`、`active_for` 4 处调用点。
- **复现路径**：方案里跑几步返回大响应（例如几步各几 MB JSON），运行中前端轮询任务状态（非 `include_responses`）→ 每次状态变化都深拷贝完整 `run`（含全部 `response.body`）再删掉 body。实测 20MB 响应单次 `json_clone` 约 96ms，运行页频繁轮询持续占用 CPU 并制造大量临时对象/GC 压力。
- **根因**：为了“省内存”而裁剪 `response` 时，顺序写反了：先 `json_clone` 整棵大树（最贵的一步），再用 `_strip_responses` 把刚拷贝出来的大 `body` 丢掉。
- **修复方式**：新增 `_snapshot_without_responses` 系列辅助函数，先按 `k != 'response'` 过滤掉 `response` 再 `json_clone` 其余步骤字段；仅非 `ok` 且含 `request` 的失败步骤单独 `json_clone({'request': ...})` 保留复现信息。输出结构与旧 `json_clone` + `_strip_responses` 完全等价；`include_responses=True` 路径不变。
- **回归验证**：`TestO8SnapshotWithoutResponses`（构造含 ok/failed/pending 步骤、rows/shared/setup/teardown 及不可 JSON 序列化的 `body` 哨兵对象，证明快照完全不触碰 body 且结果与旧逻辑逐字节相等）。

### O9. 方案测试数据自动保存不串行化、失败不重试，且每次落库触发其它窗口整包重拉

- **文件/位置**：
  - 前端 `frontend/js/store/persist.js`：`planDataSyncStates`/`enqueuePlanDataSync`/`runPlanDataSync`/`syncPlanData`/`flushPlanDataSaves`/`applyRemotePlanDataChanges`/`hasUnsentLocalPlanData`（约 970–1110 行）、`flushSave`（699–717 行）、`applyChanges`（1180–1270 行）、`startPersistence` 数据 watcher（1300 行附近）。
  - 前端 `frontend/js/store/repo.js`：新增 `getPlan`（62 行）。
  - 后端 `backend/repo/plans.py` `save_plan_data` 与新增 `get_plan`、`backend/routes_data.py` 新增 `@app.get('/api/plans/<plan_id>')`（172 行）。
  - 测试辅助 `tests/helpers/fake-api.js` 同步对齐。
- **复现路径与根因（三个相互纠缠的问题）**：
  1. **乱序覆盖**：`PATCH /api/plans/<id>/data` 是整份 `data` 覆盖写，后端刻意不 bump `rev`（防止和正文编辑撞 409）。原前端 250ms 防抖后无队列直接并发发请求：慢的旧请求晚于新请求到库，就会把用户最新输入覆盖回旧值。
  2. **失败丢失**：单次 PATCH 失败只弹个错，批次直接丢弃不重试；用户切走标签页或运行方案时库里还是旧测试数据。
  3. **跨窗口放大与打断**：`save_plan_data` 原本记 `entity='plan'` 变更，其它窗口收到后走 `needProject=true` 整包重拉 `loadProjectData`（连带 `loadProjectEnvs`），既放大流量又容易打断本地编辑。另外实测发现 `persist.js` 的数据 watcher 在“切换标签页导致 `planDraft` 引用变化”时也会误排程一次保存。
- **修复方式**：
  - **按方案串行合并队列**：每个 `planId` 对应 `{ busy, pending, promise }`，同一时刻最多 1 笔 PATCH 在飞；发送期间的新输入合并覆盖 `st.pending`（整份快照天然包含前序改动），当前笔完成后再发最新 `pending`。
  - **失败保留待重试**：失败时 `if (!st.pending) st.pending = batch` 保留未发批次、跳出循环不死循环刷错；`flushPlanDataSaves`（由 `flushSave` 调用，运行方案/发送前都会走）会自动重试残留批次并排空在飞请求，返回真实落库结果。`live.data` 只对齐“真正落盘成功的那一批”，不拿未发送草稿冒充已保存。
  - **独立 `plan_data` 变更类型**：后端 `save_plan_data` 写变更改为 `entity='plan_data'`（数据未变仍不写库不记变更，幂等）；新增 `GET /api/plans/<id>` 拉单方案。前端 `applyChanges` 收集 `plan_dataIds` 走 `applyRemotePlanDataChanges`，只调 `getPlan` 局部更新该方案 `live.data` 与打开标签页的 `draft.data/dataLimit`（不再整包 `loadProjectData`、不碰环境变量，不触发本地自动保存回声）；若本地正处于 250ms 防抖窗口或队列未发完的本地测试数据编辑期，则跳过远端覆盖、以本地为准，最终收敛且 `draft.data` 不计入 `draftRev` 脏标记，所以即使正文（名称/步骤）有未保存草稿也不会被冲掉或误变干净。
  - **watcher 修正**：用 `lastWatchedDataDraft` 区分“切换标签页换了 draft 引用”（只更新引用不排保存）与“在当前标签页真正改了测试数据”；远端同步写 draft 时通过 `applying` 保护不排程本地回写。
- **回归验证**：`O9a`（挂起慢请求后再改数据并保存，断言最大并发 PATCH 数为 1 且最终落库最新值）、`O9b`（首次 500 返回 false，第二次无需编辑直接重试成功）、`O9c`（不整包重拉项目、正文脏草稿不受影响、最终无跨窗口回声死循环）+ 后端 `test_plan_data_change_entity_and_get_plan`（验证 `plan_data` 变更类型与未变更幂等不记变更）。

---

## 三、🟡 建议项的处置（S1–S6 全部处理）

| 编号 | 处置 | 位置与修复方式 | 复现/验证要点 |
|---|---|---|---|
| **S1** 非有限 `sort` 引发 HTML 500 | **已修** | `backend/repo/common.py:12` 新增 `finite_sort`（拒绝 bool、NaN、±inf）；`tree.py` 的 `create_dir`/`create_request` 非有限 `sort` 回退 `_next_sort`，`update_dir` 非有限抛 400 `ApiError('sort 必须是整数')`，`update_request` 回退原 `sort`；`plans.py` `create_plan`/`save_plan` 与 `imports.py` `_sort_of` 同样走 `finite_sort`。另在 `backend/app.py:192` 加 `@app.errorhandler(Exception)`：`/api/` 路径未捕获异常统一返回 JSON `500 {'error': '后端处理异常，请稍后重试'}` 并记日志（`HTTPException` 回对应状态码的 JSON），不再回 HTML 错误页。 | 修复前 `POST /api/projects/<pid>/dirs`、`requests`、`plans` 带 `NaN`/`Infinity`/`1e400` 返回 500 `text/html`；现在返回正常 JSON 201 或 JSON 400，永不返回 HTML 500。`TestS1SortAndJsonErrors` 2 项验证。 |
| **S2** `meta()` 全表扫 `size`；备份无互斥且挂在热路径 | **已修** | `backend/storage.py:75` `meta()` 去掉 `SUM(LENGTH(doc_json))` 全表扫描，`size` 固定为 `0`（保留 `revision`/`mtime`/`size` 键形状；前端 `checkRemote` 只读 `revision`）；`:92-102` 新增 `_BACKUP_LOCK` 非阻塞锁 `acquire(blocking=False)`，已有一个备份在跑时其它并发请求立即跳过不排队。 | 100MB 表上原先每次轮询 ~77–92ms 全表扫 BLOB；现在为 O(1)。`TestS2MetaAndBackupLock` 验证锁占用时第二次调用 <50ms 直接返回且只执行 1 次备份。 |
| **S3** `plan_from_row` 逐方案查 `plan_steps` N+1 | **已修** | `backend/repo/common.py` 新增 `plans_with_steps(conn, plan_rows)`：一次 `WHERE plan_id IN (...)` 按 `plan_id, sort, id` 批量查出步骤分组，再复用 `plan_from_row(conn, row, steps=...)`（`steps` 可选参数向后兼容单方案调用）；`backend/repo/projects.py` `get_project_bundle` 改用 `plans_with_steps`。 | 4 个方案只执行 1 次步骤查询，结果与逐个 `plan_from_row` 完全一致（含步骤排序）。`TestS3BatchPlanSteps` 验证。 |
| **S4** 沙箱变量容器普通 `{}` 导致 `__proto__` 丢失 | **已修** | `backend/engine/sandbox.js`：`var changes = Object.create(null)`；`env.all()` 输出容器同样用 `Object.create(null)` 并用 `Object.keys(changes).forEach` 拷贝（替代 `Object.assign` 触发原型 setter 吞值）。`env.get/has` 原本已用 `hasOwnProperty.call`。 | 修复前 `env.set('__proto__', 'v1')` 写入被静默吞掉。现在 `changes.__proto__ === 'v1'`、`env.all().__proto__ === 'v1'` 且 `env.has('toString') === false`。`TestS4SandboxProtoKey` 验证。 |
| **S5** `plan_runs` 信任载荷 `projectId` 串项目 | **已修** | `backend/plan_runs.py` `_row_of` 增加 `project_id` 参数并同步写入 `run_json` 内的 `projectId` 字段；`record_run` 与 `merge_import_in_tx` 均以 `plan_row['project_id']`（方案真实所属项目）强制覆盖列值和 JSON 字段，去掉“非空就信任”分支。 | 传入 `planId` 属于 `p1` 而 `projectId: 'p2'` 的运行记录（含 `record_run` 与 `merge_import` 两路）后，SQL 列与 `run_json` 都归正为 `p1`，按 `p2` 查 `list_runs` 查不到。`test_record_run_and_import_force_plan_project` 验证。 |
| **S6(a)** `contract.test.js` 引用已删文档崩溃 | **已修** | `tests/contract.test.js`：文档存在才读取（`existsSync`），不存在时跳过针对该文档代码块内容的断言，保留前后端 `AUTO_HEADERS`/`AUTO_PREFIXES` 常量互相对拍。 | 原先 `npm test` 因 ENOENT 整文件加载失败；现 `npm test` 871/871 全绿。 |
| **S6(b)** `capture_store.create` docstring 误导 | **已修** | `backend/capture_store.py` `create` docstring 改为“同 sourceItemId / savedId 已存在时不覆盖旧内容，直接复用返回旧记录（created=False）”。仅改注释，不动被测试锁定的刻意契约行为。 | 既有 `test_capture_store.py` 等测试全过。 |
| **S6(c)** 依赖 `tao 0.37.1` Linux X11 漏洞提示 | **不修代码，说明原因** | 该告警（`RUSTSEC-2026-0717`）仅在 **Linux 无 X11 display** 下触发；本项目为 Windows 桌面/本机使用，当前 Tauri 依赖链不支持单独安全升级 `tao` 而不动整个 Tauri 版本，强升反而有兼容性风险。未改 `Cargo.toml`/`Cargo.lock`（Rust 代码零改动）。若未来发布 Linux 桌面版再随 Tauri 大版本升级处理。 | — |
| **S6(d)** 5xx 异常文本直接回传 API | **已修** | `backend/app.py` `/api/execute` 与 `/api/script` 通用 `except Exception` 分支不再把 `f'后端处理出错：{e}'`（可能含内部路径/SQLite 细节）放进响应体，改为通用提示 `'后端处理出错，请稍后重试'` 并保留 `app.logger.exception` 在服务端日志记录完整堆栈；配合全局 `handle_unexpected_api_error` 覆盖其它未捕获异常。 | 测试全量通过，无测试依赖该异常原文。 |

---

## 四、刻意保留的产品/代码契约（防止误以为漏改）

- **`save_plan_data` 不 bump 方案正文 `rev`**：这是刻意设计，避免测试数据每 250ms 自动落盘和用户编辑方案正文互相制造 409；前端通过串行队列 + `plan_data` 局部同步解决一致性问题，不需要额外引入 `dataSeq`。
- **抓包重复 `sourceItemId` 保留旧记录不覆盖**：测试锁定的幂等契约，只修正了误导性 docstring。
- **变量“同 key 换来源在 runtime 分区内搬家”**：保留原规则，只把查找顺序改成与读取生效顺序一致，因此 `test_var_store.py` 无需修改即全部通过。
- **用户提出的第 3 条（同名优先级）默认规则**：若后续你希望“脚本 `env.set` 一律只写运行时组、不就地改 `user.vars` 或环境分组”，属于另一套产品策略，当前代码在 `_apply_set` 里集中易改。

## 五、本次修改的业务文件清单（不含审查报告/测试）

- 前端：`frontend/js/store/persist.js`、`frontend/js/store/repo.js`、`frontend/js/jsscan.js`、`frontend/js/api.js`
- 后端：`backend/var_store.py`、`backend/engine/jsscan.py`、`backend/engine/vars.py`、`backend/engine/sandbox.js`、`backend/engine/assertions.py`、`backend/engine/plan_runner.py`、`backend/jobs.py`、`backend/capture.py`、`backend/capture_store.py`、`backend/repo/plans.py`、`backend/repo/common.py`、`backend/repo/projects.py`、`backend/repo/tree.py`、`backend/repo/imports.py`、`backend/routes_data.py`、`backend/plan_runs.py`、`backend/storage.py`、`backend/app.py`
- 测试：新增 `tests/test_review_fixes.py`、`tests/review-sync-fixes.test.js`；适配 `tests/helpers/fake-api.js`、`tests/contract.test.js`。

> 说明：工作区在本轮修复前就存在大量未提交的历史改动与 `docs/` 文档删除，本次未触碰、未回退任何与本次问题无关的既有改动。
