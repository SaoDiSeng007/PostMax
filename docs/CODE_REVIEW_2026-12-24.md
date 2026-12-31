# PostMax 代码审查报告（2026-12-24，只读分析）

## 0. 基线、范围与验证方法

- **审查基线**：`HEAD = d2b9583`（`修复与加固：代码审查问题全量落地（R1/O1-O9/S1-S5）...`）。仓库根原有的 `CODE_REVIEW_REPORT.md` / `CODE_FIX_REPORT.md` 记录了上一轮已修复的 R1、O1–O9、S1–S5，本报告将其作为已修复基线，**不重复把已修复项当作当前缺陷上报**，重点放在仍存在的存量问题和上一轮修复新引入的问题。
- **测试基线**（审查时实测）：
  - `npm test`：871 项通过、0 失败。
  - 项目 venv 运行 `python -m unittest discover -s tests -p "test_*.py" -t tests`：`Ran 505 tests ... OK (skipped=14)`，退出码 0；跳过项主要是未设 `CONTRACT_*` 环境变量的跨语言契约比对（需显式跑 `python tests/run_contract.py`，实测该脚本 23 项通过）。测试 stderr 有多处 `ResourceWarning`（未关闭的文件、socket）。
  - **结论：现有测试全绿，但下列问题大多恰好落在测试未覆盖的跨模块交互上**（例如只测了导出函数 `cleanVars` 的输出形状，没测「导出包 → 导入后变量还能不能用」）。因此不能只靠现有测试绿来判断安全。
- **验证方式**：标注「已实证」的条目，均使用一次性脚本在系统临时目录（mock `config.base_dir`）或前端内存假后端（`tests/helpers/fake-api.js`）上真实跑过对应函数/路由，未改动仓库业务代码。标注「代码确认」的条目，已核对完整调用链。
- **路径约定**：下文中相对路径均以仓库根目录为基准。

---

## 一、🔴 严重问题（核心流程失效、数据丢失/污染、启动阻断、OOM 风险）

### 1. 项目包导出再导入后，全部环境变量和账号变量永久失效（`enabled` 在导入时被丢弃）【已实证】

- **位置**：
  - `frontend/js/store/envTransfer.js:34-44`：`cleanVars` 面向导出文件格式，启用行只写 `{key, value}`、刻意省略 `enabled`。
  - `frontend/js/store/envTransfer.js:112, 124`：导入函数 `mergeBundleEnvironments` 也直接调用 `cleanVars` 生成内部存储行，没有再补上 `enabled: true`。
  - `frontend/js/components/EnvPage.js:70-83`：环境页恢复启用的 watcher 只修 `if (v.enabled === false) v.enabled = true`，**不修缺失的 `undefined`**；且界面已无启用/停用复选框。
  - `frontend/js/store/env.js:97, 123, 127` 与 `backend/engine/vars.py:429, 455`：前后端变量表都按 `v.enabled` / `v.get('enabled')` 真值判断生效。
- **影响**：只要通过 UI 导出 `.posmax.json` 再导入（「导入成新项目」和「并入当前项目」两条路都走 `mergeBundleEnvironments`），落库后的变量行全部形如 `{"key":"baseUrl","value":"..."}`（无 `enabled`）。前端 `vars.value` 与后端 `vars_of_state` 都不读它们，`{{baseUrl}}`、账号 token 原样占位符发出。问题还会写进 SQLite，且环境页只把 `=== false` 修成 `true`、认不出 `undefined`，**即使用户打开环境页也救不回来**，只能手工重建变量。
- **实证**：用 `bundleEnvironments` 构造导出包调 `importAsNewProject` 后，`env.groups[0].vars` 为 `[{"key":"baseUrl","value":"https://api.example.com"}]`，前端 `vars.value` 实测为 `{}`。
- **改进建议**：
  1. 文件格式清洗与内部行构造分离：导入侧使用独立的 `toVarRow`，统一写 `enabled: v.enabled !== false`。
  2. `persist.js` 的 `normalizeEnvironments` 做读盘兼容：`v.enabled = v.enabled !== false`，让已经落库的坏数据在读取/下次保存时自愈。
  3. 补端到端回归测试：导出 `buildProjectBundle` → `importAsNewProject` / `importIntoProject` → 断言 `vars.value` 与后端 `vars_of_state` 都能取到变量值。

### 2. 方案测试数据自动保存：跨方案共享单一计时器导致编辑静默丢失，且 `flushSave` 误报成功、永久屏蔽远端更新；干净草稿也会被无条件盲写覆盖【已实证】

- **位置**：`frontend/js/store/persist.js:975-1065`（`planDataSyncStates` / `dataEditPendingIds` / `flushPlanDataSaves`）、`:1033-1038`（`syncPlanData` 才删 `dataEditPendingIds`）、`:1322-1341`（全局共用一个 `dataSyncTimer`，`clearTimeout(dataSyncTimer)` 清掉别的方案排程但不清理其 `dataEditPendingIds`）、`:1067-1075`（`hasUnsentLocalPlanData` 为 true 时跳过远端同步）；调用方 `frontend/js/store/send.js:170`（每次发送请求前都 `flushSave`）。
- **影响**（两个独立缺陷）：
  - **A. 计时器互踩丢数据 + 同步卡死（已实证）**：在方案 A 改一格测试数据（watcher 排 250ms 定时器并 `dataEditPendingIds.add('A')`），250ms 内切到方案 B 并在 B 输入：B 的 watcher 执行 `clearTimeout(dataSyncTimer)` **把 A 的定时器清掉了**，随后只覆盖为 B 的定时器。结果 A 从未进入 `planDataSyncStates` 的发送队列，却永远残留在 `dataEditPendingIds` 中：
    1. A 的本地修改永远不会自动落盘；
    2. 调用 `flushSave()`（只入队当前激活 tab B，并遍历已有的 `planDataSyncStates`）**返回 `true` 声称已保存**，A 仍是库里的旧值；
    3. `hasUnsentLocalPlanData('A')` 因 `dataEditPendingIds` 永久残留恒为 `true`，之后其它窗口对 A 测试数据的任何远端修改都被本窗口永久忽略。
    - 实测输出：服务端 A 保持 `'a0'`、只收到 B 的 PATCH、`flushSave()` 返回 `true`、远端把 A 改成 `REMOTE_A` 后本地仍停留在 `a-EDITED`。
  - **B. 干净草稿无条件盲写覆盖远端**：`flushPlanDataSaves`（`persist.js:1046-1050`）每次被调（每次发送普通请求、运行方案前都会触发）都不判断测试数据是否脏，直接把当前激活方案的 `draft.data` 塞进 PATCH 队列。后端 `save_plan_data`（`backend/repo/plans.py:159-185`）是整份 `data` 无版本覆盖写。如果另一窗口刚改了测试数据、本窗口还没拉到 `plan_data` 变更（60ms 增量拉取窗口内），本窗口发一个无关的普通请求就会把远端新数据覆盖回旧值。
- **改进建议**：
  1. 不要维护独立的 `dataEditPendingIds` 集合；排程防抖时直接 `enqueuePlanDataSync(draft, plan)` 写入对应 `st.pending`（天然按方案隔离），`dataSyncTimer` 改为每方案独立 timer 或统一 timer 只触发所有 `st.pending` 的排空。
  2. `flushPlanDataSaves` 只排空已有 `pending` 或防抖到期的队列，**绝不无条件把未改动的当前草稿重新 enqueue**。
  3. 后端 `save_plan_data` 增加轻量并发保护（如单独递增的 `data_seq` 或客户端携带 `baseDataHash`，不一致时返回当前值让前端合并），避免 `rev` 与测试数据完全脱节带来的盲写。

### 3. 方案运行内存驻留与收尾/落盘全量深拷贝大响应体，叠加断言 `actual` 不截断 → 极易 OOM、秒级锁阻塞、单条 `run_json` 超 SQLite 上限【已实证/量化】

- **位置**：
  - `backend/engine/plan_runner.py:505`：每个步骤 `entry['response'] = result` 原样保存完整响应（单条 body 上限 `proxy.MAX_BODY_BYTES` = 10MB，`backend/proxy.py:36`）。
  - `backend/jobs.py:24, 615-627`：`MAX_KEPT_FINISHED = 5`，`_on_finished` 只按个数淘汰旧任务，**从不清除已完成任务 `job.run` 里成功步骤的 `response.body`**；`include_responses=True` 时（`jobs.py:476`，前端每次跑完都会调 `fetchFull`，见 `store/planRunner.js:210-218, 258`）还会全量克隆一次。
  - `backend/engine/plan_runner.py:819-833`：收尾在持有 `job.lock` 时 `base_snapshot = plan_runs.json_clone(run)` 深拷贝整棵含全部响应体的大树，随后 `record_run` 又精简一遍。
  - `backend/plan_runs.py:78-109`：`slim_run` 第 82 行先 `out = json_clone(run)`（全量 `json.dumps`+`json.loads`），再在 `slim_step` 里把成功步骤的 `response` 丢掉——与上一轮 O8 批评的「先深拷贝再丢」是同一反模式，但只修了轮询路径，没落盘路径。
  - `backend/engine/assertions.py:350-356` 与 `backend/plan_runs.py:18-24, 45-57`：断言结果里的 `actual` 原样保存完整值（若 JSON 路径指向大数组/大对象，单个 `actual` 可达数 MB），而 `slim_step` 的 `STEP_KEEP` 原样保留 `assertions` 不裁剪。
- **影响与量化**：
  - 100 行数据 × 10 个每行步骤 × 5MB 响应体，仅 `job.run` 常驻内存就有约 **5GB**；保留最近 5 个已完成任务使峰值常驻翻倍，极易直接打爆 Python 进程内存。
  - 实测 22 步 × 5MB（约 110MB body）：单次 `json_clone` 约 **493ms**，`slim_run` 约 **562ms**。收尾时两者叠加（约 1 秒以上）还发生在 `job.lock` 临界区附近，阻塞所有轮询和控制请求，并制造 2–3 倍瞬时内存峰值。
  - 断言 `actual` 实测：一个指向约 1.5MB 数组的 `path: 'items'` 断言，单条结果 JSON 就有 **1.46MB**；10 个成功步骤各带一条这种断言，`slim_run` 后单行仍有 **14.6MB**。100 行数据落库 `run_json` 超过 1GB，会触发 SQLite 单字符串上限错误，导致 `record_run` 失败（界面只显示 `persistFailed`）。
- **改进建议**：
  1. `job.run` 在步骤成功时就直接剥离 `response.body`（或只保留有严格总行数/总字节预算的最近 N 份响应供在线查看，结束时强制裁剪），不要等落盘才丢。
  2. `slim_run` 改为按 O8 的方式「先构造不含大字段的结构再 `json_clone`」，不要在内存里先克隆完整 run；`run_job` 收尾直接用精简器生成落盘快照。
  3. 断言结果的 `actual` 统一做大小上限截断（例如超过 4KB 字符串化预览 + `actualTruncated: true`），展示端同步支持截断提示。

### 4. 旧 JSON 迁移与 v1→v2 升级对脏引用/重复步骤 id/非对象元素零清洗 → 迁移失败、后端拒绝启动【已实证】

- **位置**：
  - `backend/repo/common.py:277-388`：`insert_project_tree` 直接照抄旧数据的 `parentId`（`:304-309`）、`dirId`（`:328-333`）、`groupId`（`:369-374`）做 `UPDATE`；步骤循环 `:359-368` 不去重 `step.id`、遇到非 dict 跳过但不告诉调用方预期条数变化。
  - `backend/migrate_sqlite.py:461-467`（直接调用 `insert_project_tree`）、`:508-540`（`_verify` 用原始 `len(plan.get('steps'))`、未清洗的 `dirs`/`requests` 长度核对条数）。
  - `backend/migrate_v2.py:84`：v1→v2 升级同样直接调 `insert_project_tree`，且 `dst` 开了 `PRAGMA foreign_keys = ON`。
  - `backend/db.py:516-526`：`ensure_ready` 在迁移返回 `ok=False` 时直接抛 `RuntimeError`，应用启动失败。
- **影响与实证**：虽然迁移代码对 `environments`、历史、运行记录、抓包记录做了孤儿过滤（`migrate_sqlite.py:677-696`），却漏掉了 `projects` 树内部的 `parentId`/`dirId`/`groupId` 和步骤数组清洗。实测以下三种在旧存档里很常见的脏形态：
  1. 某请求 `dirId: "dir-gone"`（目录早已删）→ `FOREIGN KEY constraint failed`；
  2. 方案 `steps: [None]`（或混有非对象项）→ `plan_steps 条数不一致：库 0，应 1`；
  3. 两个步骤带相同 `id` → `UNIQUE constraint failed: plan_steps.plan_id, plan_steps.id`。
  三者结果都是 `migrate` 返回 `ok=False`，随后 `db.ensure_ready()` 抛 `RuntimeError` **阻断启动**。每次重开都重复失败，桌面用户表现为软件永远打不开。前端 `normalizeProject` 本来有断环/修悬空指针逻辑，但迁移根本没过它。
- **改进建议**：在 `insert_project_tree` 前加一层纯函数 `sanitize_project_tree(project)`（迁移与旧适配共用）：过滤非 dict / 无 id 行、把悬空 `parentId/dirId/groupId` 归 `None`、检测并断开目录环、步骤 id 缺失或重复时用确定性新 id 重生成；让入库循环与 `_verify` 的预期计数都基于清洗后的同一份数据。迁移不可恢复时也不要只留命令行提示，启动失败页/日志里给出明确的备份位置与修复指引。

### 5. 冲突横幅「重新读取 / 载入磁盘」处理是死循环：承诺丢弃未保存草稿，实际保留旧草稿和旧 `baseRev`，保存立刻再撞 409【已实证】

- **位置**：
  - `frontend/js/components/SyncAlert.js:62-88, 106`：对 `request` / `plan` 等实体冲突 `canKeepMine` 为 false，只提供「重新读取」按钮；有未保存内容时弹确认文案「本窗口还有没保存的改动…载入后会被丢弃」，然后调 `reloadFromDisk`。
  - `frontend/js/store/persist.js:941-969`：`reloadFromDisk` 只收掉源已删除的标签页（`:954-957`），对存活的标签页**既不更新 `draft`/`baseline`/`savedRev` 以丢弃本地改动，也不更新 `baseRev`/`planRev` 到最新服务端版本**。
  - `frontend/js/store/tabs.js:129-133`、`frontend/js/store/plan.js:368-372`：下次保存仍拿旧的 `tab.baseRev` / `tab.planRev` 做乐观锁。
- **影响与实证**：接口 r1（rev=1）在本窗口改了 `draft.body='LOCAL_DRAFT'`，另一窗口把它改成 rev=2；本窗口保存 → 409 弹冲突横幅。按横幅点「重新读取」并确认丢弃本地修改后：实测 `tab.draft.body` 仍是 `'LOCAL_DRAFT'`、`tabIsDirty` 仍为 true、`tab.baseRev` 仍是 1；紧接着 `saveTabNow` **再次返回 false 并再次触发 409 横幅**。用户按照界面提示操作完全无法脱困，只能手工关掉每一个脏标签页重开。「磁盘上的数据比这一页新」横幅里的「载入磁盘上的」按钮同样走这条路径，且 `SyncAlert.hasUnsaved`（`SyncAlert.js:62-64`）漏算了 `planTabs` 的脏草稿。
- **改进建议**：给 `reloadFromDisk` 明确两种模式：
  - `discardLocal: true`（对应现有「丢弃后载入」文案）：对每个存活的 `tab` / `planTab` 用后端新行替换 `draft` 与 `baseline`，对齐 `savedRev = draftRev`、`baseRev` / `planRev` 为新 rev；
  - 若产品本意是保留草稿，则修改横幅文案为「保留草稿，仅同步版本基准」，同时更新 `baseRev/planRev`，并提醒下次保存会覆盖远端修改。
  同时把 `planTabs` 脏状态计入 `hasUnsaved`。

---

## 二、🟠 中等问题（逻辑错误、状态不一致、反馈误导、明显性能与运维隐患）

### 6. 前置/后置脚本执行失败后，其报错前的部分 `env.set` / `unset` 仍被写入共享环境库并持久化【已实证】

- **位置**：
  - `backend/engine/sandbox.js:232-235, 262-265`：`__run` 的 `catch` 分支 `done({ ok: false, error: message })` 仍然把已累积的 `changes` / `removals` 放进返回 JSON。
  - `backend/engine/executor.py:51-55, 175-181, 222-228`：先 `_apply_changes(pre_run, vars_now)` / `_apply_changes(post_run, vars_now)` 再判断 `ok`；`app.py:344-367` 的 `_execution_ops` 同样只看 `out.pre/post` 里的 changes 不筛 `ok`。
  - `backend/app.py:419-428`（`/api/execute` 不判断 `out['ok']` 就调 `_write_back` 落库）和 `:501-515`（`/api/script/run` 同样失败也写回）。
  - 方案引擎同样如此：`backend/engine/plan_runner.py:306-315` 先把 changes/removals 写进 `sink` / `removed`，`:331` 才判失败；`:455-459` / `:515-519` 跳过当前步但**保留已写进 `sink` 的部分变量**，影响同一行后续步骤。
- **影响与实证**：脚本写 `env.set('token', 'half-baked'); throw new Error('boom')`，前置直接失败、请求根本没发出去，但 `'token = half-baked'` 已经被真实写入 SQLite 并返回 `writeStatus.persisted = true`（已用 Flask test client 实测，数据库 `user.runtime` 里出现了该值）。后续其它请求或并发窗口会读到失败脚本留下的半成品状态，且界面只显示「前置脚本执行失败」，用户不会想到环境已经被改了。
- **改进建议**：统一语义为「脚本失败不产生副作用」——最小改动是在 `scripts.py:run_script` 当 `data.get('ok')` 为假时把 `changes` 归 `{}`、`removals` 归 `[]`（或在 `sandbox.js` 的 `catch` 里不输出这两个字段），这样单次发送、单独运行脚本、方案运行三条链路同时生效，既有「脚本内部已 `env.set` 后抛错」的测试需要同步核对。

### 7. 变量写回失败时界面反馈严重失真：提取结果只看「取到值」就标绿「已写入」，丢弃 `writeStatus`，过滤掉 extract 写入项

- **位置**：
  - `backend/engine/assertions.py:423-429`：`run_extracts` 的 `ok` 只代表「从响应里成功取到值」，与是否写进环境无关。
  - `backend/app.py:314-342`：后端其实已经算出了准确的 `writeStatus`（`persisted` / `applied` / `message`）和带 `stage: 'extract'` 的 `writes`。
  - `frontend/js/store/send.js:146-160`（`out` 根本不接收 `data.writeStatus`）、`:217-218, 253`（`out.writes` 只保留 `stage` 为 `pre`/`post` 的项，把 `'extract'` 全滤掉）。
  - `frontend/js/components/ResponsePanel.js:353`：提取变量页徽章写死 `{{ x.ok ? '已写入' : '没取到' }}`；`:206-209`：脚本跑了但 `writes` 为空时提示「脚本里要有一句 `env.set('名字', 值)` 才会写」。
  - 放大因素：`frontend/js/store/persist.js:806-874` 的 `applyBackendPatch` 替换 `state.environments` 后不调用 `ensureActiveUserValid()`。若另一窗口删掉了当前账号，`state.activeUserId` 悬空，前端 `activeUser`（`core.js:84`）回落显示 `users[0]`，后端写回（`var_store.py:121-125`，`strict_target` 非空 userId 不回退）却因显式指定失效用户而拒写。
- **影响**：
  - 环境里没有用户（运行时数据按规则不落盘）、数据库只读、写库失败、或当前账号刚被另一窗口删除时：提取页每行照样绿标「已写入」，下一个请求 `{{token}}` 却取不到值；
  - 脚本明明写了 `env.set('x', 1)` 但没写进库时，界面反倒提示「脚本里要有一句 `env.set`」，把用户往完全错误的方向引导。与 README 宣称的「值到底写没写…都有明确反馈」相反。
- **改进建议**：`sendThrough` 透传 `writeStatus` 并把 `landed` 里 `stage === 'extract'` 的落点也关联到 `extracts` 结果（按 `key` 匹配），模板徽章改为区分「已写入环境 / 已取到值但未写入（原因）」；脚本零写入行优先展示 `writeStatus.message`；`applyBackendPatch` 末尾调 `ensureActiveEnvValid()` 与 `ensureActiveUserValid()`。

### 8. 「保存到公共脚本」只更新了列表行，未同步已打开的引用标签页 → 其它已开请求继续执行旧脚本，下次保存必撞 409【已实证】

- **位置**：`frontend/js/store/publicScript.js:160-179`（`commitPublicScript` 只改 `project.requests` / `project.plans` 及列表行的 `rev`，没动 `state.tabs` / `state.planTabs` 里的 `draft.scriptDrafts`、`baseline` 和 `tab.baseRev`/`tab.planRev`）。对照同文件 `removePublicScript:296-315` 用 `quietDraftEdit` 同步了打开的标签页，此处漏了。
- **影响与实证**：请求 B 开着标签页且 `preScriptId = 'ps1'`，在请求 A 里修改公共脚本 `ps1` 并点「保存到公共脚本」。后端事务已把 B 的 `scriptDrafts` 和新 `rev` 都写进库（服务端 `rev` 变 2），但 B 的已开标签页 `tab.draft.scriptDrafts.ps1` 仍是 `'OLD_SCRIPT'`、`tab.baseRev` 仍是 1（已用 Node 实测）。由于发送走 `scriptSourceOf` 草稿优先（`backend/script_source.py:16-19` 后端也是草稿优先），在 B 标签页点「发送」跑的还是旧脚本，而用户以为「保存到公共脚本」已经全局生效；B 一旦编辑保存则因 `baseRev=1` 必然 409。
- **改进建议**：`commitPublicScript` 在成功返回后：
  - 遍历 `state.tabs` 与 `state.planTabs`（后者遍历 `draft.steps[].request`），对引用 `id` 的位置用 `quietDraftEdit` 更新 `scriptDrafts[id] = latestScript`（并同步 `baseline` 对应字段）；
  - 用响应里已返回的 `res.requests`（完整对象含 `rev`）与 `res.plans` 的 `rev` 刷新对应标签页的 `tab.baseRev` / `tab.planRev`；
  - 顺带在 `removePublicScript` 的 `unlink` 里同时删除 `draft.scriptDrafts[id]`（及 `baseline` 里对应项），与后端 `_unlink_doc`（`backend/repo/scripts.py:133-136`）保持一致。

### 9. 项目包「并入当前项目」后未刷新打开的 `planTabs`：刚导入的新测试数据会被下一次 `flushSave` 用旧草稿覆盖回滚，正文保存撞 409

- **位置**：`frontend/js/store/projectTransfer.js:567-588, 594-617`（`importIntoProject` 覆盖同名方案 `hit` 的 `data` 和 `steps`，写库并回填 `project` 后，未触碰任何 `state.planTabs`）；`frontend/js/store/projectImport.js:39-41, 61-76`（只拿 `touchedRequestIds` 刷新请求 tab，没有方案的刷新逻辑）；与 `persist.js:1046-1049` 无条件把当前 `planDraft.data` 推入 PATCH 队列叠加触发。
- **影响**（代码确认）：
  1. 方案 P 开着标签页，`tab.draft.data` 是旧测试数据；导入项目包更新了同名方案 P 的步骤与新测试数据，落库成功、`project.plans` 里的 `live.data` 已是新值。
  2. `tab.draft.data` 仍是导入前的旧值，且 `data` 不计入方案脏标记（`tabIsDirty` 仍为 false）。
  3. 用户随后随便发一个请求触发 `flushSave` → `flushPlanDataSaves` 把旧的 `tab.draft.data` PATCH 回 `/api/plans/P/data` → **刚导入的新测试数据被静默改回旧数据**。
  4. 同时 `tab.planRev` 还是导入前的旧 rev（`_sync_plans` 在 `backend/repo/imports.py:301-307` 已 bump `rev`），下次保存方案正文必 409。
- **改进建议**：`importIntoProject` 在摘要里返回 `touchedPlanIds`；导入成功后对所有引用这些方案的打开 `planTab`，更新 `tab.planRev` 为最新 `plan.rev`，对干净 tab 刷新 `draft`/`baseline`，对脏 tab 至少通过 `quietDraftEdit` 局部刷新未被本地编辑的 `data`/`dataLimit` 或显式提示冲突。配合第 2 条「干净草稿不自动 PATCH」可彻底消除回滚链。

### 10. `db.reading()` 无事务快照（每条 SELECT 独立快照）且不限制只读；`bootstrap()` 最后才读 `change_seq`，把不一致快照当成基线游标 → 其它项目变更永久漏拉【已实证】

- **位置**：
  - `backend/db.py:326-332`：`reading()` 只 `connect()` 后 `yield conn`，无 `BEGIN`、无 `PRAGMA query_only = ON`；连接 `isolation_level=None`（`:279`）为 autocommit。实测 `with db.reading() as conn: conn.in_transaction` 为 **`False`**。
  - `backend/repo/projects.py:24-43`：`bootstrap()` 先分别 SELECT `projects`、`environments`、`prefs`，**最后**才 `SELECT change_seq` 作为 `seq` 返回。
  - `frontend/js/store/persist.js:413-415`：`applyBootstrap` 注释明确假设这是「全量基线快照」，直接 `state.sync.seq = baseSeq`。之后 `checkRemote`（`:1276`）和 `BroadcastChannel`（`:1353`）都用 `msg.seq > state.sync.seq` 判断是否拉增量。
- **影响**：假设当前 `seq=199`，窗口打开时 `bootstrap()` 读完 `projects` 后、`SELECT change_seq` 前，另一窗口新建了项目 C（seq=200）并提交。本窗口返回的 `projects` 里没有 C，但 `boot.seq = 200` 被直接写进 `state.sync.seq`。此后 `applyChanges(since=200)` 拉不到 C 的事件，`checkRemote` 判 `200 > 200` 也不成立 → **新项目 C 在本窗口的项目列表里永久缺失**，直到手动刷新页面或触发 `reloadFromDisk`。同理，在 `bootstrap` 期间被删的项目/被改的环境摘要也会因游标跨过对应事件而无法靠增量流自愈。（`get_project_bundle` 返回的 `seq` 因前端只调 `noteKnownSeq` 不推进游标、只推进到已拉取的 `batchEnd`，暂未造成同样跳号，但多语句读撕裂与 `storage.load()` 导出快照不一致的问题依然存在。）
- **改进建议**：`db.reading()` 在 `yield` 前执行 `conn.execute('PRAGMA query_only = ON')` 与 `conn.execute('BEGIN')`（WAL 下 deferred 读事务从第一条 SELECT 起固定快照，不阻塞并发写），`finally` 里先 `conn.rollback()` 再 `conn.close()`；事务内最后读 `change_seq` 即成为一致基线。补一个在两步 SELECT 之间注入并发提交的回归测试（本次审查用包装 `plans_with_steps` 的方法已验证多语句快照确实可撕裂）。

### 11. 抓包启动收尾时二次清空会话映射，重新引入「同一页面开多个 `Network` 会话、请求重复抓取」【已实证】

- **位置**：`backend/capture.py:142-145`（`_init_targets` 开头重置并在 `:183-215` 的 `_register_page_session` 中填充 `_page_sessions`、`_target_to_session`）与 `backend/capture.py:361-364`（`start()` 在 `_open_cdp(cdp)` 已完成 `_init_targets` 之后，又把 `self._page_sessions = set()`、`self._target_to_session = {}` 清空）。
- **影响与实证**：`_init_targets` 先手动 attach 全部现有 page（`:162`）再开启 `Target.setAutoAttach`（`:174`），代码自己在 `:192-195` 注释里写明「同一个页面已经由别的会话在抓了…两个会话都开 Network.enable 的话，每个请求会被上报两遍」。而 `setAutoAttach` 触发的 `Target.attachedToTarget` 事件会排在 `cdp.events` 队列里，等 `_start_processor`（`:364`）启动后才被消费——此时去重用的 `_target_to_session` 已被 `:362-363` 清空，于是对同一 `targetId` 注册第二个 `sessionId` 并再次调用 `Network.enable`。
  用假 CDP 模拟该时序实测：同一个 target `T1` 产生了两次 `Network.enable` 调用（`sess-A` 和 `sess-B` 各一次），去重防线失效。
- **改进建议**：删除 `start()` 里的 `self._page_sessions = set()` 和 `self._target_to_session = {}` 两行（重置只在 `_init_targets` 开头、解析新连接之前做）；同时确认 `_page_sessions` 操作都在 `self.lock` 内（`_init_targets` 里对两者的赋值已在锁内，但循环里 `_register_page_session` 逐个调用 OK）。补一条模拟「手动 attach 后队列里再吐 `attachedToTarget`」的启动测试。

### 12. 数据库「损坏自愈」路径把锁/IO 错误当损坏改名、非原子分离主库与 WAL、自动建空库顶替并轮转掉好备份【代码确认】

- **位置**：
  - `backend/db.py:493-505`：`except sqlite3.DatabaseError` 一律走 `_corrupt_rename(path)` 并 `_init_file` 建空库。Python 中 `sqlite3.OperationalError`（含 `database is locked`、瞬时 disk I/O error 等）**是 `DatabaseError` 的子类**（已验证）。
  - `backend/db.py:425-442`：`_corrupt_rename` 在循环里先移 `''`（主库文件）再移 `'-wal'`、`'-shm'`，整个循环共用一个 `try/except OSError`。若主库 `os.replace` 成功、移 `-wal` 时因句柄占用抛 `OSError`，则主库已被改名移走、WAL 留在原地 → 随后 `_init_file` 在原路径建一个全新空库，`.bad` 主库还与它未 checkpoint 的 WAL 数据分离。
  - `backend/storage.py:21-22, 122-165`：自动备份每 5 分钟最多一份、只保留最近 10 份；`backup_if_due` 挂在写请求上正常触发。
- **影响**：一次短暂的并发写锁/IO 抖动或 `-wal` 文件被别的句柄占用，就可能让健康的库被改名成 `.bad-时间戳` 并换成一个**全空的新库启动**。前端 `/api/bootstrap` 正常返回空项目列表，界面没有任何「原库被隔离、当前是空库」的告警横幅；用户继续使用或自动保存后，每 5 分钟生成的新空库备份会在约 **50 分钟内把保留的 10 份旧好备份全部轮转覆盖掉**，把可恢复的数据彻底变不可恢复。另外 `migrate_sqlite.py:642-657` 在 `--force` 时也是先把现有 `db_path` 改名移走再生成新库，新库若后续失败则原路径无库（只能从 `data/backups` 手动找回）。
- **改进建议**：
  1. 用 `e.sqlite_errorcode` 精确判断：只有 `SQLITE_CORRUPT`(11)、`SQLITE_NOTADB`(26) 才进入损坏隔离分支；`SQLITE_BUSY`(5)/`LOCKED`(6)/`IOERR`(10) 等一律重试或直接报错，绝不改名删库。
  2. 确需隔离损坏库时，**优先中止启动并在界面/错误页明示原因与备份位置**，而不是悄悄换空库顶替；移动文件时先处理 `-wal`/`-shm`，任何一步失败就回滚已移文件并中止。
  3. 隔离重建库时立即暂停自动备份轮转（或将旧备份目录标记保护），避免空库覆盖好备份。

### 13. 历史记录请求体无上限且双份落库、列表接口每次进项目返回全量详情；导入载荷非有限数触发未捕获数值异常

- **位置**：
  - `backend/proxy.py:400-408`：响应里的 `request.body` 原样回显完整已发请求体（无长度上限）。
  - `backend/app.py:437-455`：历史条目同时存 `'request': snapshot`（含完整请求 body）与 `'detail': response`（其中 `detail['request']['body']` 又是同一份 body）。
  - `backend/history.py:38-56`：`clip_result` 只截断 `detail['body']`（响应体 256KB），完全不截请求体、断言 `actual`；`:65-88` 的 `entry_json` 是未压缩 TEXT 列；`:149-158` `list_entries` 无分页/摘要模式，把每行 `detail_z` 全部 zlib 解压并组装完整 JSON 返回。
  - `frontend/js/store/nav.js:36-37` 与 `frontend/js/store/history.js:101-124`：每次进入项目 `openProject` 都会立刻 `loadHistory` 拉取这最多 200 条完整详情到前端内存（即使用户根本没点开历史栏）。
  - `backend/history.py:59-62, 83-84` 与 `backend/plan_runs.py:131-134`：`_at_of` 及 `status` 字段直接 `int(value)` / `float(value)` 而未检查 `math.isfinite`，JSON 里传 `1e400`（解析为 `inf`）或 `NaN` 会抛 `OverflowError` / `ValueError`（已实测）。
- **影响与量化**：
  - 用户粘贴一个 1MB 的 body（上传接口调试很常见）发送一次，库里 `entry_json` 未压缩地存了约 2MB 请求体；200 条历史在单项目内就是数百 MB 未压缩文本。每次切换进该项目都全量传输并 `JSON.parse` 这份大响应，造成浏览器主线程卡顿和后端内存峰值。
  - 项目包导入时 `history` / `planRuns` 中某条 `at: 1e400` 或 `status: 1e400` 会在 `merge_import_in_tx` / `record_run` 抛 `OverflowError`，被全局兜底转成 HTTP 500 并让整批导入回滚（上一轮 S1 只修了 `sort` 的有限性，漏了这里）。
- **改进建议**：列表接口只返回轻量摘要字段（`id, projectId, at, requestId, name, method, url, status, time`），详情点开时按 `GET /api/history/<id>` 单条拉取；请求 body 落盘也设截断上限（且 `request.body` 与 `detail.request.body` 不必存两份，可只留一份或给 `detail.request.body` 单独截断）；`_at_of` / 数值列统一走 `math.isfinite` 校验，非有限值给默认值或明确 400。

### 14. 历史、方案运行记录、抓包保存记录的增删不进变更流 → 多窗口看到的数据长期不一致

- **位置**：
  - `backend/history.py:98-111`（`add` 不写 `changes`）、`:161-168`（`clear` 不写 `changes`）；`backend/app.py:627-635` 清空历史后其他窗口无感知。
  - `backend/plan_runs.py:247-266`（`delete` 不写 `changes`）；`jobs.py` 的 `delete_runs` 直接调它。
  - `backend/capture_store.py:470, 503, 519-523, 542`：`capture_records` 的增改删都不写 `changes`；前端抓包页只轮询内存抓包事件 `/api/capture/events`（`frontend/js/store/capture.js:362`），不刷新 `saved` 列表。
  - `frontend/js/store/history.js:118-124`：`loadHistory` 里 `keep` 会保留本地有、本次拉取结果里没有的同项目历史条目（本意是保留拉取途中刚发送的记录，但在后端发生清空/裁剪后手动重拉也会把已删旧记录继续留在列表里）。
- **影响**：两个窗口开同一项目，A 窗口发请求、清空历史、清空运行记录或保存/删除抓包记录，B 窗口界面上的这些列表一直不更新；B 看到已被清空的历史并点开/重发时，刷新后又凭空消失。README 宣称「多窗口通过变更流增量同步」，实际只覆盖了项目树/环境/偏好等主表。
- **改进建议**：给 `history`、`plan_runs` 的清空/新增以及 `capture_records` 的写操作各记一条实体级变更（如 `entity='history'`, `entityId=projectId`，不需要每条记录一行），前端 `applyChanges` 收到后对历史只拉轻量摘要列表（配合第 13 条）；若担心高频发送产生变更噪音，可用按秒合并或带 TTL 去重的轻量信号，`loadHistory` 的 `keep` 限制为只保留最近几秒内刚产生且服务端尚未回传的本地条目。

### 15. 引擎与输入处理中的多处独立逻辑缺陷（均已定位/实证）

- **a) Schema `required` 在空对象 `{}` 或空数组 `[]` 上被跳过（已实证）**
  - 位置：`backend/engine/assertions.py:186-194`：`if isinstance(required, list) and value and isinstance(value, (dict, list)):`。Python 里 `{}` 和 `[]` 为 falsy，而 JS 里 `{}`/`[]` 是 truthy。
  - 影响：响应返回 `{}`，配置 schema `{"type":"object","required":["id"]}` 实测返回 `{'ok': True}`，缺必填字段却判断言通过（`ok` 直接绿）。
  - 建议：去掉 `and value`，只保留 `isinstance(value, (dict, list))`；补 `{}`/`[]` 用例到契约 fixture。

- **b) 断言 `lt` / `gt` 遇到响应中的超大整数仍抛 `OverflowError` 并丢掉整份响应（上一轮 O5 只修了一半）【已实证】**
  - 位置：`backend/engine/jsutil.py:75-76`：`js_number` 对 `(int, float)` 直接 `float(value)`，400 位的 Python int 会抛 `OverflowError: int too large to convert to float`；`backend/engine/assertions.py:321, 323` 的 `lt`/`gt` 调用它且没有 `try` 保护，异常一路穿透 `executor.py:198` 的 `run_assertions`（无单条保护），由 `app.py:413-415` 兜底成 HTTP 500。
  - 影响与实证：响应 JSON 里某个数字字段值超过 308 位，只要配了一条 `gt` 或 `lt` 断言，正常 HTTP 200 响应整体丢失（500「后端处理出错，请稍后重试」），断言、提取、历史全部落空——和 O5 的症状一模一样。直接调用 `executor.execute_request` 已复现 `OverflowError`。
  - 建议：`js_number` 对 int 用 `try: return float(value) except OverflowError: return math.inf if value > 0 else -math.inf`；同时 `run_assertions` 循环里对单条 `_apply_op` 包 `try/except Exception` 转成该条断言 `ok: False` 带原因，绝不让一条坏规则毁掉整个响应。

- **c) 后置脚本报错会把已拿到的 HTTP 200 响应体整页藏掉；断言失败原因 `reason` 从不渲染**
  - 位置：`backend/engine/executor.py:224-228`（post 失败时保留 `response` 但设 `out.error`）；`frontend/js/store/send.js:254, 526`（把 `data.error` 写进 `state.error`）；`frontend/js/components/ResponsePanel.js:237-240`（`v-else-if="error"` 分支在 `:247` 的 `<template v-else>` 响应区之前）与 `:338-342`（断言只渲染 `a.ok`/`a.label`/`a.actual`，不渲染后端算好的 `a.reason`）。
  - 影响：接口明明返回了 200 和 Body，只因后置脚本里有个语法错/抛错，响应区就变成整页红框「发送失败」，用户看不到 Body、Headers、断言和提取结果，难以判断到底是接口挂了还是脚本挂了。另外正则写错（后端 `regex_js` 报错放在 `reason` 里）、schema 非 JSON、类型名写错时，界面只显示「失败」和 `实际：...`，完全不显示原因。
  - 建议：模板在 `response` 存在时始终渲染页签区（`error` 只在 `!response` 时占满整页）；有响应但脚本/流程有错误时，在页签上方单独放一条醒目的琥珀/红色提示条；断言列表每行增加 `v-if="!a.ok && a.reason"` 的原因文本。

- **d) curl 导入解析器漏认带值参数导致 URL 取错，且 `applyCurl` 保留旧请求头和旧 `bodyType`【已实证】**
  - 位置：`frontend/js/curl.js:6-12`（`normalize` 把所有换行——包括单/双引号内的 body 换行——全部替换成空格）、`:106`（`if (token.startsWith('-')) continue;` 未处理 `-u`/`--user`/`-b`/`--cookie`/`--url` 等带值选项，也不认 `-XPOST` 紧凑写法或 `--data=x`）；`frontend/js/components/RequestEditor.js:244-252`（`if (parsed.headers.length)` 才覆盖 headers；完全不改 `bodyType` / `bodyForm`）。
  - 影响与实证：
    - `curl -u admin:secret https://api.example.com/users` 解析出的 `url` 实测是 `'admin:secret'`（认证参数被当成 URL，真正的 URL 被丢弃）；
    - 当前请求是 `form` 类型（`bodyForm` 里有 `oldField=oldVal`、`Authorization: Bearer OLD`），粘贴导入 `curl -d '{"name":"new"}' https://.../new` 后，`bodyType` 仍是 `'form'`、`headers` 也留着旧 Authorization——点发送时发的是旧的 `oldField=oldVal` 和旧的认证头，粘贴的 JSON 完全没发出去（`buildBody` 对 `form` 类型只读 `bodyForm`）。
  - 建议：`parseCurl` 增加常见带参短/长选项表（跳过其参数值）、支持 `--opt=val` 与 `-XPOST` 紧凑形式、引号内的换行不做全局替换（只合并引号外未转义的续行）、识别 JSON 时给出建议 `bodyType`；`applyCurl` 无条件替换 `headers` 为 `parsed.headers`（空数组也覆盖），显式重置 `bodyForm` 并按 curl 内容/Content-Type 设置 `bodyType`。

- **e) Query 参数值不做 URL 编码直接拼进 URL，含 `&` / `#` 时请求串语义被破坏**
  - 位置：`frontend/js/api.js:57-66`（`buildQuery` 直接 `${key}=${value}` 拼接，注释 `:51-52` 解释「不做 URL 编码：值里可以写 {{变量}}，编码得等替换之后才能做」）；但发送链路 `backend/engine/vars.py:312-314` `final_url` 完成变量插值后**并没有任何编码步骤**，直接把字符串交给 `requests`（`backend/proxy.py:342-349`）。表单 `buildFormBody` 反而做了 `encodeURIComponent`，两者不对称。
  - 影响：查询参数值里含 `&`（如 `a=1&b=2` 作为单个值）会被拆成两个 query 参数，含 `#`（如带锚点或某些 token）会让 `#` 后面的所有参数被当作 fragment 而根本发不到服务端。注释承诺「等替换之后再编码」，实现里却漏了这一步。
  - 建议：编辑器输入框保留可读原文，但在 `final_url` / `build_payload` 插值完成后（或发送前预处理）对 query 段的 key/value 按 `urllib.parse.quote` 做编码（保留已合法的 `%XX` 转义避免二次编码），前端预览/curl 与后端同规则。

### 16. 性能与并发热点（非单点崩溃，但大负载下明显放大）

- **a) 单次转发每次新建 `requests.Session` + 新建独立线程，零连接复用**：`backend/proxy.py:264`（每次有 `client_check`/`cancel_event` 都 `threading.Thread` 起一个 `postmax-upstream` 线程）、`:337-393`（每次 `forward` 都新建 `Session()`、挂两个新 adapter，`finally` 里 `session.close()`）。方案按数据跑几千行时，每次都重新 TCP/TLS 握手、不复用 keep-alive，Windows 下大量短连接迅速堆积 TIME_WAIT socket，可能耗尽临时端口导致后续请求随机失败。建议：用 `threading.local()` 按执行线程复用 Session/连接池（`live` 通过上下文参数或线程局部传递给 adapter 而不是每次重建池），并复用有限的 worker 线程池代替每请求建线程。
- **b) 并发槽位提前释放 + 同步备份卡在写请求线程里**：
  - `backend/app.py:170, 397-410`：`execute_sem`（16）在 `executor.execute_request` 返回后就 `release()`，随后的变量写回 `apply_var_ops` 和 `history.add` 不受并发上限约束，高并发下几十上百个线程同时抢 SQLite `BEGIN IMMEDIATE` 写锁（`db.py:279` `busy_timeout` 10s），超时后 `_write_back` 捕获异常只返回 `persisted: False` 静默丢变量写回。
  - `backend/app.py:225-230` + `backend/storage.py:95-166`：`backup_if_due` 虽然在 S2 后加了非阻塞锁（别的请求不排队），但**抢到锁的那个用户写请求仍然同步执行 `src.backup(dst)`**，大库每 5 分钟卡住一次正常操作（含 `/api/execute` 前的请求）。建议改成交由单线程后台调度器在写后异步执行，且备份期间不对前台请求造成 IO 争抢尖峰。
- **c) 变量写回每次深拷贝全部环境两遍**：`backend/repo/envs.py:130-131` 把所有环境的完整 `env_from_row` 结果 `copy.deepcopy` 一遍存 `originals`；`backend/var_store.py:289` 的 `apply_ops` 内部又把 `envs` 完整 `deepcopy` 一遍存 `original`（`envs.py` 传进去的列表被 `apply_ops` 原地改，所以外面那份 `originals` 是防比较用的，结果同一份数据在一笔写回里做了两次全量深拷贝 + 全列表深度 `!=` 比较）。环境/账号/变量较多时，每次 `/api/execute` 哪怕 `env.set` 只改了一个值都付出 O(全部环境大小) 的拷贝成本。建议只深拷贝目标环境（或只对 `ops` 涉及的 envId 克隆并比较变更）。
- **d) 前端同一响应重复 `JSON.parse` 4 次且无缓存**：`frontend/js/jsonText.js:10-17` `parseJsonText` 每次直接 `JSON.parse`（实测两次调用返回的对象引用不相等，无 memo）。渲染一份响应时：`BodyView.js:42`（`parsed`）、`BodyView.js:46` → `jsonView.js:30`（`prettyJson` 内再 parse 一次）、`BodyView.js:48` → `jsonView.js:42`（`tooLargeForJson` 内又 parse 一次）、`ResponsePanel` 的 `useJsonSearch.js:56`（第 4 次 parse）各自独立调用。1–10MB 的 JSON 响应仅解析就在主线程重复做 4 遍（实测约 0.94MB JSON 连续 4 次 parse 约 23ms，大响应/低端机更久，另加一次全量 `JSON.stringify` 格式化）。建议给 `parseJsonText` 加一个单槽缓存（记录上一次 `text` 与解析结果引用）或把 `parsed` 作为参数传给 `prettyJson`/`tooLargeForJson` 复用。
- **e) `scriptVars` 合并逻辑有误且全仓库无人消费（死代码 + 潜在错误逻辑）**：`backend/engine/plan_runner.py:317-329` 把 pre 和 post 的脚本变更合并成 `entry['scriptVars']`，其中 `merged_removals` 只是 `prev.removals + removals` 的并集——若 pre `env.unset('x')`、post `env.set('x', 1)`，`merged_removals` 仍含 `'x'`（同时 `merged_changes` 也有 `x`，若按 `_merge_vars` 先合 changes 后删 removed 的规则消费，post 新设的值会被删掉）。但 grep 全前端与导出模块没有任何代码读取 `scriptVars`（只被 `plan_runs.py:23` 的 `STEP_KEEP` 白名单保留落盘）。建议确认无人消费后直接从 `STEP_KEEP` 与引擎中删除，减少每步深拷贝与落库负担；若要保留作为重跑依据，则需修正 changes/removals 互斥关系并补测试。

### 17. 抓包生命周期与沙箱边界的遗留风险

- **a) 按 PID + exe 强杀浏览器不校验用户目录，PID 复用时可能强杀用户日常 Chrome**
  - 位置：`backend/browser.py:588-610`（`terminate_recorded_pid` 只校验 `process_exe(pid)` 与记录的 `exe` 路径相等，然后 `taskkill /PID ... /T /F`）及 `:627-642`（`close_browser_gracefully` 在等 `wait` 秒后超时即调它）；调用点 `backend/capture.py:300-304`（`session.json` 的调试端口连不上时先走这条强杀路径）。
  - 影响：抓包 Chrome 自己关掉后，若原 PID 恰好被用户日常使用的另一个 `chrome.exe` 进程复用（同一个二进制文件路径），而原调试端口已无人监听，`start()` 复用失败分支会在 0.5 秒后把用户日常 Chrome 的整棵进程树 `/F` 强杀，导致用户日常浏览器未保存的表单/会话丢失。
  - 建议：杀进程前额外核对命令行里含 `--user-data-dir=<本工具 capture/profile 路径>`（Windows 可用 WMI `Win32_Process.CommandLine` 或在 CDP 连接可用时用 `Browser.getBrowserCommandLine`）；无法确认是该 profile 时只清理 `session.json` 不强杀。
- **b) `sweep()` 30 秒超时把仍在传输的流式响应/长轮询判死并移出 `pending`，迟到完成事件不再拉 body**
  - 位置：`backend/capture_parse.py:933-955`（只要 `_hadResp` 且距收到响应头满 `response_timeout_ms=30000` 就把 `item` 标 `done` 并 `self.pending.pop(key)`）与 `:785-790`（`loadingFinished` 只在 `self.pending` 里找得到才处理）；`_on_response_received` 只对 `type in ('websocket','eventsource')`（`:70, 757`）走流式收尾，fetch 包装的 SSE（CDP `type` 常为 `Fetch`/`XHR`）和 >30s 长轮询不在其中。
  - 影响：通过 `fetch` 读取的 SSE 流或长轮询请求在第 30 秒被强制标为 `incomplete`、body 标记缺失；等它真正结束触发 `loadingFinished` 时因不在 `pending` 被直接忽略，响应体永远抓不回来。
  - 建议：`mimeType` 含 `text/event-stream` 时不走普通 30s 超时；超时收尾的条目保留 `by_request` 映射并在迟到 `loadingFinished` 到达时仍尝试补拉一次 body（不覆盖用户已看到的终态时间，只补全 body）。
- **c) CDP WebSocket 接收无消息大小上限**：`backend/cdp.py:154-195`（分片 `fragments` 无限累加）与 `:237-269`（`_recv_frame` 信任 64 位 length，`_recv_exact(n)` 不检查 `n` 上限就循环 `recv` 拼到 `bytearray`）。如果连接的本地端口被非预期进程占用或被伪装（`session.json`/`probe_version` 只校验返回里有 `webSocketDebuggerUrl`），伪造超大帧长度声明可让后端持续吃内存。建议单帧/单条消息加合理上限（如 128MB，覆盖大响应拉取即可）并在超限时关闭连接。
- **d) 沙箱 `env.get` 会读到 `Object.prototype` 属性，与 `env.has` 不一致（S4 漏网）【已实证】**
  - 位置：`backend/engine/sandbox.js:174-185`：`env.get` 在 `changes` 没有时直接 `return alive(name) ? vars[name] : undefined;`，没做 `hasOwnProperty` 判断；而下一行 `env.has` 用了 `hasOwnProperty.call(vars, name)`。
  - 影响与实证：脚本里 `env.get('toString')` 在未定义该变量时返回 `function`（实测 `typeof` 为 `'function'`，同时 `env.has('toString')` 为 `false`），`env.get('constructor')` 返回 `Object` 构造函数。之前 S4 修了 `changes` 和 `env.all()` 的 `__proto__`，漏了 `env.get` 的 `vars` 原型链读取。
  - 建议：`vars` 在进入 `__run` 时转成 `Object.create(null)` 副本（或 `env.get` 判断 `alive(name) && Object.prototype.hasOwnProperty.call(vars, name)`），并加 `constructor`/`toString` 回归测试。
- **e) 前端 `getByPath` 与 `joinBodyPath` 对 `$` 开头键和原型键自洽性不足**：`frontend/js/assert.js:20-22` 正则 `^\$\.?` 会把键名开头的 `$`（即使没有点，如 `$id`）剥掉；`joinBodyPath`（`:40-51`）的 `BAD_KEY = /[.\[\]]/` 不拦 `$`，于是给键 `$id` 拼出路径 `'$id'`，再用 `getByPath` 取却找 `'id'`（测试 `wb-tools.test.js:858` 标题写着「getByPath 认得 joinBodyPath 拼出的路径」，fixture 里没放 `$` 开头的键）。同时 `assert.js:30` 前端用 `current[key]` 而 Python `jsutil.js_get` 用 `dict.get`，遇到 `a.toString` 这种原型键时前端拿到函数、后端拿到 `undefined`。建议前缀剥离只认 `^\$(?:\.|$)`（即只剥独立根符号 `$` 或 `$.`），`BAD_KEY` 或编码规则覆盖 `$` 开头的根键特殊情形，读属性限定 own property。

---

## 三、🟡 较低问题与可读性 / 可维护性 / 工程治理

### 18. Tauri 桌面外壳与启动链路

- **关窗口用 `child.kill()` 强杀后端，跳过 WAL checkpoint 和抓包收尾**：`packaging/src-tauri/src/main.rs:394-403` 在 `RunEvent::Exit` 直接 `child.kill()`（Windows `TerminateProcess`）。Python 进程被强杀后，`run.py:281-285` 的 `finally: db.checkpoint()` 与 `atexit` 的 `capture.shutdown()` 都不会执行。后果：桌面便携版每次正常关软件都留下 `postmax.db-wal/-shm`（README 说「正常退出时自动合并回主库…拷走文件夹就是完整数据」在桌面版并不成立），抓包 Chrome 窗口也会被遗留在后台。建议先通过带令牌的本地 HTTP 接口（如 `POST /api/shutdown`）让后端自己优雅退出（跑完 checkpoint、关抓包），超时 3–5 秒未退再 `kill()`。
- **启动阶段无窗口反馈、传 `--port` 绕过单实例探测、端口存在 TOCTOU**：
  - `tauri.conf.json:10` `windows: []`，`main.rs:307-386` 等后端端口就绪（最长 30 秒）后才创建窗口，`splash.js` 只在报错时才显示（与提交说明「桌面打包启动页」的观感有差距）。单文件 exe 首次解包慢时用户双击后几十秒毫无反应，很容易再双击一次启动第二个外壳。
  - `run.py:234-246` 只有在 `not port` 时才调 `find_running_instance()`；桌面外壳传了 `--port <n>`，因此**跳过单实例检测**，两个后端进程并发写同一个 `data/postmax.db`，各自持有独立的任务管理器与抓包状态（`jobs._manager` / `capture._manager` 都是进程内单例）。
  - `main.rs:36-41` `free_port()` 绑定临时端口后立刻关闭 socket，再传给后端去 bind，中间有窗口期会被其它进程抢走；一旦被抢，后端起不来，外壳只能干等满 30 秒报错，不会自动换端口重试。
  - `main.rs:203` `if std::env::var("POSTMAX_DEVTOOLS").is_ok()`：设 `POSTMAX_DEVTOOLS=0` 也会打开 9222 调试端口（与注释 `=1` 不符）。
  - 建议：启动即显示内置窗口（加载/进度页），后端就绪后切换 URL；桌面启动也做基于 `dataFile` 的健康实例探测（或检测已就绪实例后直接把现有窗口/浏览器指过去）；后端 bind 端口失败时自动换端口重试数次并回报给外壳；`POSTMAX_DEVTOOLS` 判断值是否为 `'1'`/`'true'`。

### 19. 打包组装与推送脚本风险

- **打包脚本会捡旧后端 exe，且新鲜度检查只看前端不看 Python**：`packaging/backend-exe.mjs:24-32` 的候选第三位是 `dist/PostMax-...-portable/postmax-backend.exe`（之前组装好的便携包里的旧文件），`findBackend` 按 mtime 挑最新的后可能直接拿旧 dist 里的 exe 再组装一遍；`warnIfStale`（`:62-74`）只比较 `frontend/` 最新 mtime 与 exe 的 mtime，改了 `backend/**/*.py` 或 `run.py` 而没改前端时**完全不会警告**。建议在组装脚本里只接受本次 `build-backend` 输出目录的 exe（或显式指定路径），新鲜度同时遍历 `backend/` 和 `run.py`，最稳妥是构建时写入 git commit hash 并在 `make-portable` 时比对当前 `git rev-parse HEAD`。
- **`推送两端.sh` 无 `set -e` 下关键 git 命令不判错，污染工作区**：`推送两端.sh:46-67`：
  - `git checkout --orphan "$SNAP" main >/dev/null 2>&1` 失败（例如 index 锁、工作区状态冲突）时脚本继续往下走，在当前分支（`main`）上执行 `git commit`，把快照提交直接提交到本地 `main` 分支，后续推 gitee 也会带上；`git checkout -q main` 同样未判成败。
  - `git checkout github/main -- LICENSE` 会直接覆盖本地同名未跟踪 `LICENSE` 文件，最后 `rm -f LICENSE` 把它永久删掉；且 `tests/push-script.test.js:40-46` 用正则把 `rm -f LICENSE` 钉成了必须保留的契约，重构时会被测试阻拦。
  - 建议：快照生成改用临时 worktree（`git worktree add --detach <tmpdir> main`）或纯 plumbing（`git read-tree`/`commit-tree`）在独立临时 index（`GIT_INDEX_FILE` 指向临时文件）中完成，完全不碰当前工作区与当前分支；每步关键 git 操作单独判错（不要求全局 `set -e`，但 orphan/commit/checkout 失败必须跳过本次 github 推送并清理临时分支）；同步更新 `push-script.test.js` 的断言为「使用临时 worktree / 不直接 `rm -f` 工作区文件」。

### 20. 测试体系与双写代码的可维护性

- **前后端双写纯逻辑面较大，默认测试入口跑不到契约比对**：`api.js`/`vars.py`、`planSteps.js`/`plan_steps.py`、`jsscan.js`/`jsscan.py`、`vartoken.js`/`vartoken.py` 等多处双实现，目前靠 fixture 契约测试维持一致（本次 `run_contract.py` 全过）。但默认 `npm test`（`package.json:7` 只跑 `node --test tests/*.test.js`，其中契约测试只算 JS 单侧自洽）和 README 给的 `unittest discover`（默认跳过 14 项 `CONTRACT_*` 测试）都**不会自动跑跨端对拍**；根 `package.json` 也没有 `test:backend` 或 `test:all` 脚本。新人改完前端或后端一边直接跑日常命令，很容易出现两边语义悄悄分叉而测试全绿。建议：加一条统一的一键测试入口（例如 `python tests/run_all.py` 或 npm script `test:all`）串起前端全量 + 后端全量 + `run_contract.py`，并在发布/打包脚本里强制执行。
- **测试隔离与整洁**：后端测试 stderr 有大量 `ResourceWarning`（未关闭的文件句柄、`socket`），说明部分测试或测试辅助代码打开了资源没关（在 Windows 上会加剧临时目录删不掉、文件被锁的问题，测试输出里也可见多次 `test_migrate_sqlite.py` 和 `threading.py` 的告警）。建议修复测试里的 `open()` 直接用上下文管理器、假 socket server 显式 `close()`，消除测试自身的环境抖动源。
- **三处高价值业务链路缺集成回归测试（本次实证的漏洞都能穿过 871+505 测试）**：
  1. `envTransfer` 只测了导出文件形状和合并计数，没测「导入后实际变量表能取值」；
  2. `persist.js` 的 O9 测试只测了同一方案内的串行 PATCH 和冲突，没测「跨方案快速切换编辑」与「`flushSave` 时空闲草稿是否被重发」；
  3. `reloadFromDisk` / `SyncAlert` 没有测试「request/plan 冲突点重新读取后再次保存能否成功」。建议把本报告中对应实证脚本直接固化为仓库回归测试，防止再退化。

### 21. 过时或自相矛盾的注释、轻微代码卫生问题（增加维护误导）

- `frontend/js/store/tree.js:312-314, 337` 注释写着批量删除会「随之清空的目录一并收走」「空目录一并收走」，但后端 `backend/repo/tree.py:345` 明确注释并执行相反逻辑「绝不连带清理项目里其他空目录或父目录」（且前端只传了显式勾选的 `dirIds` 而非 `doomedDirs`）。用户按「全选删除」删完所有请求后会剩下一堆空目录壳，而读前端注释的人会误以为有空目录清理逻辑。需统一产品预期（要么后端清理本次受影响父目录下的空目录，要么改掉前端注释和确认文案）。
- `frontend/js/components/RequestEditor.js:194-210` 注释自相矛盾：一边说「params 才是查询串的真身」，一边又说「发送时用的又只有 URL」，并声称「OpenAPI 导入的接口 query 参数只放在 params 里、URL 上没有 `?`（见 openapi.js）」。实际 `frontend/js/openapi.js:255-263` 早已把 query 拼进了 `url` 且注释写明「query 参数必须同时拼进 URL」。过时注释会诱使后人按错误前提改同步逻辑。另 `RequestEditor` 的 `syncParamsFromUrl` 在每次编辑 URL 时会把 `params` 全量重建成 `enabled: true` 的新数组，导致导入进来的「停用 query 参数」（`openapi.js:257-263` 的 `enabled: false` 行）在用户随便改一下 URL 后静默丢失，建议至少保留不在 URL 中的停用行或明确提示。
- `frontend/js/store/history.js:4, 98`、`frontend/js/store/nav.js:36`、`frontend/js/store/planRunner.js:6` 注释仍写「存在后端独立文件里」「data/history.json」「后端从 data.json 读权威数据」，实际已全部切到 SQLite v2 实体表，陈旧描述容易让新维护者去改错存储层。
- `frontend/js/store/projects.js:97-105` 删除当前项目时直接 `state.planTabs = []` 而没有调用已有的 `resetPlanTabs()`（未逐个 `unwatchDraft` 停掉方案草稿的 `flush:'sync'` watch）；在 `state.view === 'projects'` 列表页删项目时，`project.dirs` / `project.requests` / `project.plans` 可能只是启动摘要里的空数组，`dirCount`/`reqCount` 确认文案和本地 `planIds` 缓存清理依赖这些空数组（`loadedProjects` 没载入整包时清理不到实际有的 `planRunCache` 项）。建议统一走 `resetPlanTabs()` 并按 `planId`/`projectId` 过滤清理缓存而非依赖摘要里的 `project.plans`。

---

## 四、建议的落地顺序

1. **第一批（核心数据正确性，优先热修 + 补回归测试）**：#1（项目包导入变量 `enabled`）、#2（测试数据计时器互踩/盲写）、#5（冲突重新读取死循环）、#6（失败脚本副作用落库）、#7（写回失败却显示已写入）、#15a/#15b（schema `required` 与 `lt/gt` OverflowError）。这几项改动面小、根因集中，能直接消除用户最容易遇到的「数据悄悄不对」。
2. **第二批（结构与资源安全）**：#3（方案响应体内存驻留与 `slim_run` 裁剪）、#4（迁移脏数据清洗）、#10（读事务快照 + `query_only`）、#11（抓包会话映射二次清空）、#12（损坏隔离与备份保护）、#13（历史列表瘦身与字段截断）。
3. **第三批（体验、并发与工程治理）**：#8/#9（跨模块草稿同步一致）、#14（附属表变更事件）、#15c–e、#16–#21（连接复用、桌面外壳优雅退出、推送脚本隔离、统一测试入口与注释清理）。
