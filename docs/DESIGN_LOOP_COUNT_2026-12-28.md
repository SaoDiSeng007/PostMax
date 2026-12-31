# 自动化步骤「循环次数」设计、流程图与改码规划（2026-12-28）

> 一句话：步骤上加一个「循环次数」N（1~999 的整数，默认 1，不能为 0、不能无限），实际遍数 = 基准遍数 × N，N = 1 时与现状完全一致。代码未动，本文是施工图。

---

## 0. 场景就这 8 种

设测试数据 R 行；「按行步骤」= 引用了数据列或依赖按行步骤的产出；「整轮步骤」= 不引用。循环次数 N 取 1 或大于 1，并发数 C 取 1 或大于 1。

| # | 并发 | 数据范围 | 循环 | 怎么跑 | 每步遍数 |
|---|---|---|---|---|---|
| 1 | 1 | 整轮共用一行 | 1 | 取一行，行内步骤依次各 1 遍，再换下一行 | 每步 R 遍 |
| 2 | 1 | 整轮共用一行 | >1 | 取一行，行内每个步骤连跑 N 遍，再换下一行 | 每步 R×N 遍 |
| 3 | 1 | 每步各自逐行 | 1 | 步骤 1 跑完自己的所有行再步骤 2（按行步骤 R 遍、整轮步骤 1 遍） | 按行 R；整轮 1 |
| 4 | 1 | 每步各自逐行 | >1 | 顺序同 #3，每步遍数乘 N | 按行 R×N；整轮 N |
| 5 | >1 | 整轮共用一行 | 1 | 行与行并发（在途 ≤ C），行内步骤串行 | 每步 R 遍 |
| 6 | >1 | 整轮共用一行 | >1 | 行与行并发，行内每步的 N 次串行 | 每步 R×N 遍 |
| 7 | >1 | 每步各自逐行 | 1 | 同一步骤的任务（行）之间并发（≤ C），步骤之间串行 | 按行 R；整轮 1 |
| 8 | >1 | 每步各自逐行 | >1 | 同一步骤的任务（行×次）之间并发（≤ C），步骤之间串行 | 按行 R×N；整轮 N |

退化：只有 1 个接口且无测试数据（天气）→ 数据范围不生效，只剩 并发 2 × 循环 2 = 4 种；并发固定 1 时只有 2 种（循环 1 = 1 次，循环 N = N 次）。

**规则三条**：① 基准遍数 = 按行步骤取行数（无数据按 1 行算），整轮步骤取 1；round 模式下所有步骤都按行。② 实际遍数 = 基准 × N。③ 顺序：step 模式步骤在外层，round 模式行在外层；同一步骤内按「行 → 次」排队。

---

## 1. 流程图

### 图 1 总流程

```mermaid
flowchart TD
    A["步骤设置：循环次数 N<br/>1~999 整数，默认 1，留空按 1"] --> B{"保存时校验"}
    B -->|"0 / 负数 / 小数 / 非数字 / 超过 999"| B1["拦下并提示，不写入方案"]
    B -->|"合法"| C["step.repeat 存进步骤"]
    C --> D["点运行：本轮快照 loops = 各步骤 N"]
    D --> E["算基准遍数：按行步骤=行数（无数据按 1），整轮步骤=1"]
    E --> F["实际遍数 = 基准 × N"]
    F --> G{"预估总请求 > 1000？"}
    G -->|"是"| G1["弹确认：仍要全部运行 / 取消"]
    G -->|"否"| H["启动本轮"]
    G1 -->|"仍要运行"| H
    H --> I["按数据范围生成任务队列（图 5）"]
    I --> J["worker 池并发执行（图 6）"]
    J --> K["每格记一条：行/整轮 · 步骤 · 第 k 次"]
    K --> L["本轮结束落盘 → 运行页 / 重跑（图 8）"]
```

### 图 2 八种组合一览

```mermaid
flowchart TD
    S["方案：步骤 + R 行测试数据"] --> P1["并发 = 1"]
    S --> P2["并发 > 1"]
    P1 --> R1["整轮共用一行"]
    P1 --> R2["每步各自逐行"]
    P2 --> R3["整轮共用一行"]
    P2 --> R4["每步各自逐行"]
    R1 --> A1["#1 循环 1：逐行，每行步骤依次各 1 遍；每步 R 遍"]
    R1 --> A2["#2 循环 N：逐行，每行步骤依次各 N 遍；每步 R×N 遍"]
    R2 --> A3["#3 循环 1：逐步骤，按行步骤 R 遍、整轮步骤 1 遍"]
    R2 --> A4["#4 循环 N：顺序同 #3；按行 R×N、整轮 N"]
    R3 --> A5["#5 循环 1：行间并发 ≤ C，行内串行；每步 R 遍"]
    R3 --> A6["#6 循环 N：行间并发 ≤ C，行内每步 N 次串行；每步 R×N"]
    R4 --> A7["#7 循环 1：步骤内任务并发 ≤ C，步骤间串行；按行 R、整轮 1"]
    R4 --> A8["#8 循环 N：步骤内 行×次 并发 ≤ C，步骤间串行；按行 R×N、整轮 N"]
```

### 图 3 并发 1 · 整轮共用一行（#1、#2）

```mermaid
flowchart LR
    subgraph R1["#1 循环 1（并发 1）"]
        direction LR
        a1["行 1：步骤1 → 步骤2 → 步骤3"] --> a2["行 2：步骤1 → 步骤2 → 步骤3"] --> a3["行 3：步骤1 → 步骤2 → 步骤3"]
    end
    subgraph RN["#2 循环 N（并发 1）"]
        direction LR
        b1["行 1：步骤1×N → 步骤2×N → 步骤3×N"] --> b2["行 2：步骤1×N → 步骤2×N → 步骤3×N"] --> b3["行 3：步骤1×N → 步骤2×N → 步骤3×N"]
    end
```

这个模式下所有步骤都每行跑（不引用数据列的步骤也跑，共 R 遍或 R×N 遍）。

### 图 4 并发 1 · 每步各自逐行（#3、#4）

```mermaid
flowchart LR
    subgraph S1["#3 循环 1（并发 1）"]
        direction LR
        x1["步骤1（按行）：行1 → 行2 → 行3"] --> x2["步骤2（按行）：行1 → 行2 → 行3"] --> x3["步骤3（整轮一遍）：只跑 1 次"]
    end
    subgraph SN["#4 循环 N（并发 1）"]
        direction LR
        y1["步骤1（按行）：行1×N → 行2×N → 行3×N"] --> y2["步骤2（按行）：行1×N → 行2×N → 行3×N"] --> y3["步骤3（整轮一遍）：N 次，不乘行数"]
    end
```

步骤 3 是不引用数据列、也不依赖按行产出的步骤：整轮只跑 N 次，与 R 无关。

### 图 5 并发大于 1（#5~#8）

```mermaid
flowchart TD
    Q["任务队列（顺序固定：行1第1次、行1第2次、…、行R第N次）"] --> P["worker 池：线程数 = min(并发数 C, 任务数)"]
    P --> T1["线程 1：取队头 → 发请求 → 记一格 → 再取下一个"]
    P --> T2["线程 2：同左"]
    P --> TC["线程 C：同左"]
    T1 --> G["任意时刻在途 ≤ C，全方案在途 ≤ 20；完成一个补一个；返回先后不保证"]
    subgraph SM["#7、#8 step 模式：并发在步骤内"]
        direction LR
        s1["步骤1 的任务（行×次）并发 ≤ C"] --> s2["步骤1 全部结束"] --> s3["步骤2 的任务并发 ≤ C"]
    end
    subgraph RM["#5、#6 round 模式：并发在行间"]
        direction LR
        r1["行 1：步骤1×N → 步骤2×N（行内串行）"] --> r2["行 2：同左（与行 1 并行，最多 C 行）"]
    end
```

间隔 `intervalMs`：每个线程在自己两次请求之间等，并发 > 1 时不是全局节流；并发 1 时就是任意相邻两次请求之间都等。

### 图 6 单次任务的执行（每一「行 × 步骤 × 第 k 次」都走这一遍）

```mermaid
flowchart TD
    T["取到一个任务：行 r（或整轮）· 步骤 s · 第 k 次"] --> P["前置脚本"]
    P -->|"失败"| F["记 failed"]
    P -->|"通过"| M{"缺变量？"}
    M -->|"是"| MS["记 missing：不发请求、不重试"]
    M -->|"否"| S["发送请求"]
    S --> R{"结果"}
    R -->|"连不上 / 超时 / 5xx / 429 且重试未用完"| RT["等 400ms 重发<br/>默认重试 2 次 = 最多共 3 发"]
    RT --> S
    R -->|"4xx / 断言不过 / 重试用完仍失败"| F
    R -->|"成功且断言通过"| E["提取变量写入本行局部变量（覆盖上一次）"]
    E --> Q["后置脚本"]
    Q -->|"失败"| F
    Q -->|"通过"| OK["记 ok"]
    F --> D{"onError"}
    MS --> D
    D -->|"继续跑完"| C1["取下一个任务：剩余循环、剩余行、后续步骤照跑"]
    D -->|"停下"| C2["不再取新任务，剩余格不执行；在途任务结束后停止"]
    OK --> C1
```

暂停 / 停止在每次取任务前生效：暂停停在任务边界，继续后从剩余任务接着取；停止放弃剩余任务，整轮 `stopped`。

### 图 7 循环里的变量与下游

```mermaid
flowchart LR
    subgraph ROW["同一行局部变量（累积，后写覆盖）"]
        direction LR
        K1["第 1 次：提取 token = t1"] --> K2["第 2 次：前置脚本能读到 t1 → 提取 t2 覆盖"] --> K3["第 3 次：前置脚本能读到 t2 → 提取 t3 覆盖"]
    end
    K3 --> B["下一步骤：只跑 1 遍，不跟随循环<br/>{{token}} 取到最后一次 t3"]
    K1 -.-> N["同一行各次里：测试数据列值不变；随机数、时间戳每次重新求值"]
```

### 图 8 报告、重跑失败项

```mermaid
flowchart TD
    RUN["运行记录：每格 = 行（或整轮）· 步骤 · 第 k 次<br/>字段：stepId / loop / status / httpStatus / time / attempts / response …"] --> ST{"状态"}
    ST -->|"ok"| OK["运行页显示成功；重跑失败项时跳过"]
    ST -->|"failed / missing"| BAD["运行页标失败 / 未执行"]
    BAD --> R["点「重跑失败项」"]
    R --> R1["只重发失败格：该行 · 该步骤 · 第 k 次"]
    R --> R2["依赖的上游步骤：该行整步第 1..N 次全部重跑"]
    R1 --> NEW["生成新一轮记录；旧报告按快照保留不变"]
    R2 --> NEW
```

### 图 9 改动涉及的数据流（前后端）

```mermaid
flowchart LR
    subgraph EDIT["前端编辑"]
        A1["PlanView：循环次数输入框 + 折叠行「循环 ×N」标记"] --> A2["store/plan.js：setStepRepeat 校验 1~999"]
        A2 --> A3["方案草稿 step.repeat"]
        A3 --> A4["保存 → plans.step_json（不改表结构）"]
    end
    subgraph RUN["后端运行"]
        B1["jobs.py：读 repeat → loops、totalCalls、run.loops、槽位"] --> B2["plan_runner.py：任务队列 行×次，记录带 loop"]
        B2 --> B3["plan_runs.py：slim_run + STEP_KEEP 加 loop 落盘"]
    end
    subgraph SHOW["前端展示与重跑"]
        C1["PlanRunPage：预期遍数 = 基准 × loops；文案 第 r 行 · 第 k 次"]
        C2["planSteps.js rerunTargets：失败格 r:s:k"]
        C3["planExport.js：按格统计与导出"]
    end
    A4 --> B1
    B3 --> C1
    B3 --> C2
    B3 --> C3
    C2 -->|"POST rerun-failed：only 标记"| B2
```

---

## 2. 数据与记录设计

**步骤字段**：`step.repeat`（整数 1~999）。缺失 / 非法按 1（引擎容错），界面保存时拦截非法值。不改数据库表结构，`plans.step_json` 原样透传。

**运行快照**（开跑时固化，之后改方案不影响本轮和历史）：

| 字段 | 内容 |
|---|---|
| `run.stepIds` | 现有：步骤 id 列表（启用且可用的步骤） |
| `run.loops` | 新增：与 `stepIds` 对齐的循环次数数组，如 `[1, 10]` |
| `run.schedule` | 现有：`shared` / `perRow` 步骤下标 |
| `run.rows[r].steps` | 槽位数组，长度 = Σloops；按步骤顺序、每步 N 格依次排列 |
| `run.shared` | 同上，整轮一遍的步骤按槽位放这里 |
| 每格记录 | 现有字段 + 新增 `loop`（第几次，从 1 起） |

槽位映射：`slot = prefix[s] + k - 1`，`prefix[s] = Σ_{j<s} loops[j]`。这样同一步的 N 条记录相邻，运行页按 `stepId` 分组自然汇总成「N 遍」，不同步骤循环次数不同也不会串位。

**重跑标记 key**：`行:步骤:次`（整轮为 `-1:步骤:次`）。失败格只标它自己；依赖的上游步骤展开 `1..loops[j]` 全部标为 `dep`。

**兼容**：旧方案无 `repeat` → 1；旧运行记录无 `loops` / 无 `loop` → 全部按 1 读，槽位数等于步骤数，与现在完全一致，不迁移。

---

## 3. 代码修改规划

### 3.1 后端

| 文件 | 位置 | 改什么 |
|---|---|---|
| `backend/engine/plan_steps.py` | 顶部 | 新增 `MAX_REPEAT = 999`、`step_repeat(step)`：读 `step.repeat`，非整数/小于 1 按 1，大于 999 截到 999 |
| 同上 | `rerun_targets` | 失败格 key 改为 `f'{row}:{s}:{k}'`，`k = int(rec.get('loop') or 1)`；`add()` 处理上游依赖时，对上游步骤 j 展开 `1..step_repeat(list[j])` 全部次数标 `dep`（row 归一规则不变：共享步骤归 -1） |
| `backend/engine/plan_runner.py` | `RunContext` | 增加 `loops` 参数（默认 `[1]*len(steps)`，兼容测试里的直接构造）；`each_count` 改成「每行槽位数 = Σloops[s] for s in perRow」 |
| 同上 | `run_once` | 增加 `loop=1` 参数，`fresh` 里写 `'loop': loop`；`no` 仍为步骤序号（`no_offset + 1`） |
| 同上 | `run_one_step(step, s, r, k, row_vars)` | 槽位 `slot = prefix[s] + k - 1`；`run_once(..., at=slot, loop=k)`；`rec = run_row['steps'][slot]`；`rerun` 标记查 `f'{r}:{s}:{k}'`；行状态判定用新的 `expected_steps(r)` |
| 同上 | `run_step(s)` | 任务列表 `[(r, k) for r in rows for k in 1..loops[s]]`，按 `only` 过滤 `f'{r}:{s}:{k}'`；worker 数 = `min(并发数, len(todo))`；每个任务调 `run_one_step`，其余失败/停止/间隔逻辑照旧 |
| 同上 | `run_shared_step(s)` | 原来单线程跑一次，改为同样的 worker 池跑 `k = 1..loops[s]`（按 `only` 过滤 `-1:s:k`），写 `run['shared'][slot]`；`mark_failed / halt` 逻辑不变 |
| 同上 | `run_rounds()` | 行内对 `per_row` 的每一步再套 `k = 1..loops[s]` 循环；`only` 判断改成 `f'{r}:{s}:{k}'`；跨任务的间隔逻辑不变 |
| 同上 | `expected_steps(r)` | 无 `only` 时 = Σloops[s]（perRow）；有 `only` 时数该行命中的 `r:s:k` 个数 |
| 同上 | `sanitize_rerun_marks(only, schedule, row_count, loops)` | 解析三段 key；`k` 不在 `1..loops[s]` 丢弃；shared/perRow 的 `-1` 与逐行展开规则照旧 |
| `backend/jobs.py` | `start_run` | `loops = [step_repeat(s) for s in steps]`；`total_calls = Σ_{perRow} len(data_rows)*loops[s] + Σ_{shared} loops[s]`；`run['loops'] = loops`；每行 `steps` 与 `shared` 长度改为 `sum(loops)`；`totals.steps = len(only) if only else total_calls`；重跑时把 `loops` 传给 `sanitize_rerun_marks`；`RunContext(..., loops=loops)` |
| `backend/plan_runs.py` | `STEP_KEEP` | 加 `'loop'`（不加则落盘丢字段，历史报告遍数/第几次会错）；`slim_run` 顶层自动保留 `loops`，确认未被排除即可 |

### 3.2 前端

| 文件 | 位置 | 改什么 |
|---|---|---|
| `frontend/js/store/plan.js` | `blankStep` | 新步骤带 `repeat: 1` |
| 同上 | 新增 `setStepRepeat(stepId, value)` | 校验整数 1~999；非法返回错误文案不改草稿；合法写入 `step.repeat`（草稿 watch 自动标脏）；同步接口只替换 `request`，`repeat` 天然保留；复制方案深拷贝自带 |
| `frontend/js/planSteps.js` | 顶部 | 新增 `MAX_REPEAT = 999`、`stepRepeat(step)`（与后端同口径） |
| 同上 | `rerunTargets` | 与后端逐行对齐：key `${row}:${s}:${k}`，`k = Number(rec.loop) || 1`；上游依赖对 `1..stepRepeat(list[j])` 全部标 `dep` |
| `frontend/js/components/PlanView.js` | `emits` | 加 `set-step-repeat` |
| 同上 | 步骤折叠行 `flow-line` | `repeat > 1` 时显示标记 `循环 ×N`（带 title 说明），`= 1` 不显示 |
| 同上 | 步骤展开体 `flow-body` | `RequestEditor` 上方加一行：`循环次数 [输入框] 次` + InfoTip（循环与失败重试无关；按行步骤每行各 N 次、整轮步骤整轮 N 次）；本地校验非法时标红提示、不 emit；失焦/回车提交 |
| 同上 | `tipSteps` | 补一句「每个接口跑几遍 = 遍数 × 循环次数」 |
| `frontend/js/components/AutomationWorkspace.js` | `<PlanView>` 绑定 | 引入 `setStepRepeat` 并绑 `@set-step-repeat` |
| `frontend/js/components/PlanRunPage.js` | `expectedSteps` | 用 `run.loops`（快照）乘：`(perRow ? rowCount : 1) * (loops[i] || 1)`；旧记录无 `loops` 按 1 |
| 同上 | `stepGroups` 的 `where` | 按行：`第 r 行` + `loop > 1` 时补 ` · 第 k 次`；整轮：`loop > 1` 时 `整轮 · 第 k 次`，否则保持「整轮一遍」；`loop = 1` 的旧报告文案完全不变 |
| `frontend/js/store/planRunner.js` | 409 确认弹窗文案 | 补一句「各步骤循环次数已计入」；请求体不变 |
| `frontend/js/planExport.js` | 统计 / CSV | `runStats` 按格统计已有逻辑不变（`totals.steps` 已含循环）；导出 JSON 自带 `loop` / `loops`；CSV 若列固定则补「次数」列（施工时核对） |

### 3.3 测试

| 文件 | 加什么 |
|---|---|
| `tests/test_plan_runner.py` | 8 场景核心用例：无数据循环 N（N 格 N 请求、顺序）；3 行×N；step 下整轮步骤只跑 N 次；round 每行每步 N 次；并发 2 在途 ≤2、并发 ≥ 任务数；失败重试/continue/stop；缺变量；暂停/停止 |
| `tests/test_plan_steps.py` | `step_repeat` 边界（空/0/-1/1.5/abc/999/1000）；`rerun_targets` 三段 key、依赖整步展开 |
| `tests/fixtures/contract-plan-steps.json` + `tests/test_contract_plan_steps.py` + `tests/contract-plan-steps.test.js` | `rerunTargetsCases` 增加带 `loop` 的用例，保证前后端同口径 |
| `tests/test_plan_run_e2e_fixes.py` | 旧记录（无 loops / 无 loop）重跑与展示回归 |
| `tests/plan-steps.test.js` | `stepRepeat`、`rerunTargets` 三段 key |
| `tests/plan-scope.test.js` / `plan-data-scope.test.js` | 现有按行/整轮判定回归 |
| `tests/plan-flow-regression.test.js` | PlanView 渲染循环输入与「循环 ×N」标记；PlanRunPage 用 `run.loops` 算预期遍数、文案 |
| 全量 | `npm test`；`python -m unittest discover -s tests -p "test_*.py" -t tests`；`python tests/run_contract.py` |

### 3.4 验收对照（8 场景 + 关键分支）

1. 天气（无数据）循环 10 → 10 格 10 请求，并发 1 顺序、并发 6 在途 ≤6
2. 3 行数据、按行步骤循环 2 → 6 格（行→次）；整轮步骤循环 2 → 2 格不乘行数
3. round 3 行、每步循环 2 → 每行每步 2 次，共 步骤数×3×2
4. 并发 2 跑 6 个任务 → 在途 ≤2，先取队头两格；并发 10 → 线程数被 6 封顶
5. 循环 10 次中第 4 次 500：重试成功记 ok；仍失败按 continue（第 5~10 照发）/ stop（第 5~10 不执行）；400 不重试
6. 缺变量 → 该格 missing 不发
7. 10 次里第 4、7 失败 → 重跑只发 2 次；上游依赖整步全次数重跑
8. 旧方案无 repeat、旧报告无 loops/loop → 与现在完全一致；输入 0/-1/1.5/abc/1000 被拦下，留空=1，999 允许

### 3.5 最容易出 bug 的 6 个点（改的时候逐条核对）

1. **`STEP_KEEP` 漏 `loop`**：落盘后历史报告次数、重跑目标全错。前后端白名单都要查。
2. **前后端 `rerunTargets` 不同口径**：JS 与 Python 双写，必须同步改并过契约对拍。
3. **共享步骤改 worker 池**：原来单线程，改成并发后要保留 `mark_failed` / `halt` / 暂停闸门 / 间隔 / `only` 跳过逻辑。
4. **槽位映射**：不同步骤 N 不同时 `slot = prefix[s] + k - 1`，别用 `s * N`。
5. **旧记录兜底**：`loops` 缺失、`loop` 缺失一律按 1，不能出现 `undefined` 乘法成 `NaN`。
6. **报告预期遍数**：必须用开跑快照 `run.loops`，不能用当前方案的 `repeat`，否则跑完改次数旧报告跟着变。
