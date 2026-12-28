# 本地盲答评测

**17 组共 120 道不同的公开样本题**，包括首批 11 组 84 题和新增 6 组 36 题。其中 12 组 80 题提供业务工具，5 组 40 题只需文本作答。“留出”仅指与本项目先前选题不重复，无法证明模型未见过公开题。成绩只描述这些样本在本地规则下的表现，不能换算成上游官方榜单分数。

每次运行选一组，由项目的 AgentLoop 逐轮发出请求，独立答题端写回 JSON，宿主执行模拟工具并判分。**运行器不会自动答题，也不会调用外部模型、付费 API 或真实业务系统。**

## 先跑通一题

在仓库根目录使用 [package.json](../../package.json) 指定的 Node.js 版本（≥ 24.15.0 且 < 25）。新环境先用 `npm ci` 安装项目依赖。以下示例使用仓库自带的 `workflows` 快照，装好依赖后即可离线运行。

在第一个 PowerShell 终端启动队列，等它打印运行目录和 `requests/0001-01.json`。

```powershell
node scripts/evals/run.ts workflows --limit 1
```

在第二个 PowerShell 终端运行下面的示例，粘贴刚打印的**完整运行目录**。这次只验证收发和汇总，故意跳过业务操作。预期结果为已完成 1 题、通过 0 题、未完成 0 题。请把这次试跑排除在正式成绩之外。

```powershell
$run = Read-Host '本次运行目录'
Get-Content -LiteralPath (Join-Path $run 'requests/0001-01.json') -Raw -Encoding UTF8
New-Item -ItemType File -Path (Join-Path $run 'answers/0001-01.json') -Value '{"answer":"Queue smoke test."}'
```

第一个终端结束后，在第二个终端查看单次汇总，或用本次目录名试生成一份独立报告。

```powershell
Get-Content -LiteralPath (Join-Path $run 'summary.md') -Raw -Encoding UTF8
node scripts/evals/report.ts --first (Split-Path -Leaf $run)
```

## 选择题组和准备数据

题组名链接到来源、抽样、许可和评分说明。表中列出固定提交的短标识，完整版本和 SHA-256 见相应数据提供组的 `source.ts`，其中 `ifeval` 使用 [data.ts](./ifeval/data.ts)。除特别注明外，缓存路径相对于仓库根目录下的 `.cache/evals/`。

### 首批 11 组 84 题

| 题组 | 题数 | 固定版来源 | 运行前所需数据 | 本地检查内容 |
| --- | ---: | --- | --- | --- |
| [bfcl](./bfcl/README.md) | 8 | BFCL V4 Multiple `6ea57973` | `bfcl/BFCL_v4_multiple.json` 和 `bfcl/possible_answer/` 下的同名文件 | 恰好一次调用、函数及参数 |
| [callmix](./callmix/README.md) | 8 | BFCL V4 混合题 `6ea57973` | 共用 `bfcl/`，含 Multiple、Parallel、Parallel Multiple、Irrelevance 四份题及前三份对应的评分文件，共 7 份 | 零次、单次或多次调用，逐项匹配 |
| [retail](./retail/README.md) | 5 | τ²-bench Retail v0.2.0 `f8de30c2` | `retail/retail-v0.2.0.json` 和 `retail/LICENSE` | 核对顾客身份、查看订单后实际生效的变更 |
| [dbbench](./dbbench/README.md) | 8 | AgentBench DBBench `d1e4a10d` | `dbbench/dev.jsonl` | 内存 SQLite 只读查询结果与最终数组 |
| [dbhard](./dbhard/README.md) | 8 | AgentBench DBBench 留出题 `d1e4a10d` | 共用 `dbbench/dev.jsonl`，没有单独下载器 | 私有表查询证据或插入、更新后的整表状态 |
| [tables](./tables/README.md) | 8 | TableEval `67ee785c` | `tables/TableEval-test.jsonl` | 成功读表并返回指定格式的数值 |
| [toolqa](./toolqa/README.md) | 5 | ToolQA `acf55534` 和 SciREX `7daad660` | `toolqa/scirex-hard.jsonl` 和 `toolqa/release_data.tar.gz` | 检索并读取全部相关实验，比较方法 |
| [workflows](./workflows/README.md) | 8 | Apple ToolSandbox `c8571d78` | 随仓库提供 `scripts/evals/workflows/` 下的 `scenarios.json` 与 `LICENSE`，无需缓存 | 模拟设备状态、提醒、操作顺序及回执 |
| [planning](./planning/README.md) | 10 | BIG-bench `092b196c` | `planning/` 下两类任务各有三档规模，保留 [6 个 task.json 的相对路径](./planning/source.ts) | 无工具，状态追踪和逻辑推断，答单个字母 |
| [ifeval](./ifeval/README.md) | 8 | IFEval `e6890f85` | `ifeval/selected.jsonl`，仅含选定的 8 行 | 无工具，每题所有指令约束均须满足 |
| [coding](./coding/README.md) | 8 | CRUXEval-O `190faf16` | `coding/cruxeval.jsonl` | 无工具，预测一个 JSON 返回值，不执行代码 |

### 新增 6 组 36 题

| 题组 | 题数 | 固定版来源 | 运行前所需数据 | 本地检查内容 |
| --- | ---: | --- | --- | --- |
| [dbtransfer](./dbtransfer/README.md) | 6 | AgentBench DBBench 开发集 `d1e4a10d` | 共用 `dbbench/dev.jsonl` | 只读查询的字段、条件、完整结果与最终数组，保留原标签对照 |
| [fntransfer](./fntransfer/README.md) | 6 | BFCL V4 混合题 `6ea57973` | 共用 `callmix` 的 7 份文件 | 相近函数、并行调用与无适用函数时的零调用 |
| [retailtransfer](./retailtransfer/README.md) | 4 | τ²-bench Retail v0.2.0 `f8de30c2` | 先备齐 `retail`，另需仓库根目录下的 `scripts/evals/retailtransfer/.cache/retail-v0.2.0.json` | 多订单取消、退换与改址的授权、回执和终态 |
| [plantransfer](./plantransfer/README.md) | 6 | BIG-bench `092b196c` | 共用 `planning` 两类任务的 `seven_objects/task.json` | 无工具，七对象状态追踪与逻辑推断各 3 题 |
| [codetransfer](./codetransfer/README.md) | 8 | CRUXEval-O `190faf16` | 共用 `coding/cruxeval.jsonl` | 无工具，推断含循环的 Python 函数返回值及类型，不执行代码 |
| [tabletransfer](./tabletransfer/README.md) | 6 | TableEval `67ee785c` | 共用 `tables/TableEval-test.jsonl` | 成功读取中文表格，完成 5 道查询和 1 道计数 |

另可运行 [strictflow](./strictflow/README.md)。它复用 `workflows` 的 8 条请求和快照，改变了时间约定、工具约束与最终答复检查。[严格版 8/8 和原协议 7/8](../../docs/verification/workflows-followup.md) 分开报告，原协议 W07 仍计失败，严格版不增加独立题数。

### 准备缓存

**联网准备**须在获准访问和使用对应数据时进行。单组可执行 `node scripts/evals/<题组>/download.ts`。没有下载器的组沿用表中对应的下载器，例如 `fntransfer` 用 `callmix`，`dbhard` 和 `dbtransfer` 用 `dbbench`。`workflows` 和 `strictflow` 无需下载。`retailtransfer` 须先备齐 `retail` 再运行自己的下载器。以下 9 个下载器可备齐全部数据，`callmix` 已包含 `bfcl` 所需的两份文件。

```powershell
foreach ($suite in 'callmix','retail','retailtransfer','dbbench','tables','toolqa','planning','ifeval','coding') {
    node "scripts/evals/$suite/download.ts"
    if ($LASTEXITCODE -ne 0) { throw "数据准备失败 $suite" }
}
```

**离线准备**可将已获授权、校验通过的缓存原样复制到相同相对路径，保留目录、文件字节和许可。`ifeval` 使用选取后的文件，两组零售题使用各自的精简快照，直接把上游原始数据改名放入缓存会校验失败。

- `node scripts/evals/retail/download.ts --from <目录>` 从同一目录下的 `tasks.json`、`db.json`、`LICENSE` 生成缓存。
- `node scripts/evals/retailtransfer/download.ts --from <目录>` 在基线准备好后从同一目录的两份 JSON 生成新增 4 题快照。
- `node scripts/evals/workflows/verify.ts --from <ToolSandbox 根目录>` 按上游目录结构核对快照和许可。省略 `--from` 时会联网核对。这是可选复核步骤。

运行器只读本地数据，缺失或校验不符时停止，不会自动下载。`--limit` 在加载整组后才截取前 N 题。用 `node --test "tests/eval-*.test.ts"` 运行离线回归测试。部分原题检查在缺少缓存时会跳过，需同时查看 `skipped`。测试回放不计入盲答。

## 正式运行与答复协议

[运行器](./run.ts) 用法为 `node scripts/evals/run.ts <题组> [--limit N] [--discover]`，也可写成 `npm run eval -- <题组> [--limit N] [--discover]`。N 为正整数，省略 `--limit` 即运行该组全部固定样本。例如，`node scripts/evals/run.ts workflows --discover` 会以按需检索模式运行全部 8 道设备与提醒题。

[文件队列](./queue.ts) 每次新建 `artifacts/evals/<题组>-<六位随机后缀>/`，最多 10 题同时等待答复。[执行器](./engine.ts) 为每题设置 12 轮模型请求、48 次工具请求和 20 分钟活跃时间的预算。

1. **只交付本轮请求。** 答题端只读本次 `requests/` 内的请求。`0001-01.json` 表示第 1 题第 1 轮，文件包含 `suite`、`id`、`turn`、`messages`、`tools`。缓存、源码、测试、评分文件与历史答复留在评测端。队列本身无法证明答题者身份或隔离其文件权限。
2. **同名写回一次。** 请求发布后才创建 `answers/0001-01.json`，用 UTF-8 编码的普通文件，最多 1 MiB，不用链接。每轮只选下表的一种对象，不加其他字段。可先写临时文件，再在同一目录改为目标名。
3. **根据新消息继续。** 调用后等 `requests/0001-02.json`，查看 `messages` 中的实际工具结果和当轮 `tools`，再写同名答复。不要自行生成回执或工具输出。即使题目主要检查工具，也要以非空 `answer` 收尾。

| 类型 | JSON 形式示例 | 约束 |
| --- | --- | --- |
| 请求调用 | `{"calls":[{"name":"find_tool","args":{"query":"example"}}]}` | `calls` 为非空数组。每项仅含工具名和对象类型的 `args`，参数按当前请求的工具定义填写 |
| 最终答复 | `{"answer":"示例文本"}` | `answer` 必须是非空字符串。题目要求 JSON 数组时也要装进字符串，例如 `{"answer":"[101,202]"}` |

`results/0001.json` 保存逐题答复、实际操作轨迹和判定。整组结束后查看 `summary.json` 和 `summary.md`。每题通过计 1 分，答错及未完成均计 0 分。无效答复、超时或中止可能导致未完成。存在未完成题时运行器返回非零退出码，单纯答错仍可正常退出。

## 工具交付方式与计分

- **direct 为默认模式，首轮完整轨迹得分为主分。** 有工具的题目直接展示业务定义和 `find_tool`。所有操作都会送入原题评分器，目录调用也保留。无工具题在两种模式下均收到空工具列表。
- **discover 需显式加 `--discover`。** 有工具时最初只展示 `find_tool`。先以 `{"query":"检索词"}` 查询摘要，再以 `{"ref":"返回的原始引用"}` 调用同一目录工具加载定义。等下一轮 `tools` 中出现业务工具后，方可按其参数调用。查询和加载各计一次目录请求，都不会执行实际业务。
- **discover 同时报告两种分数。** `score` 按完整轨迹应用原规则。`businessScore` 仅用业务操作和同一最终答复应用原规则。目录记录无效会使两项均为零。业务操作未成功或回执与操作编号不符时，业务分为零。无需业务调用的题仍按原题规则判定。两种分数均以本次总题数为分母。

例如，若题目严格要求一次调用，先检索、再加载、最后正确调用一次业务工具，完整轨迹有 3 次请求，可能因次数不符失分，业务轨迹只有 1 次，仍可能通过。不同评分器对次数的要求不同。统计中的 `calls` 包含被拦截和未完成的请求，`succeededCalls` 只计 `succeeded`，工具成功也不保证整题通过。

## 合并首轮和复测

将下例中的虚构目录名换成 `artifacts/evals/` 下的实际**目录名**。假设前两个目录分别是两种模式的首轮，第三个是 direct 复测。第一条命令分栏合报，第二条只接受 discover 目录。

```powershell
node scripts/evals/report.ts --first workflows-Ab12Cd workflows-Ef34Gh --retest workflows-Ij56Kl
node scripts/evals/report.ts --discover --first workflows-Ef34Gh
```

每次运行的 `attempt` 都从 1 开始，由评测者明确指定 `--first` 和可选的 `--retest`。同一题组、同一模式只能指定一次首轮，目录不能重复。复测按次单列，不回填首轮。两种模式分别按总通过题数除以总题数计算，已完成的错题和未完成题都保留在分母内。合报 JSON 中的 `first` 和 `retest` 只含 direct 记录，按需检索记录另见 `discover.first` 和 `discover.retest`。

[汇总器](./report.ts) 核对 `summary.json` 与 `results/` 的逐题记录，在 `artifacts/eval-reports/report-<随机后缀>/` 新建 `report.md` 和 `report.json`。它不联网、不重判、不改写原始成绩。报告中的来源链接取自当前适配器，历史运行记录未保存数据版本。复现实验时请另记项目版本、数据版本、模式、样本范围和答题端信息。缓存和运行记录可能包含原题、评分依据及答复，均留在已忽略的本地目录中。

## 复核本机 120 题归档

[总报告](../../artifacts/eval-reports/report-fqFdfx/report.md) 的 **direct 首轮主分为 113/120（94.17%）**，含[首批 80/84](../../docs/verification/benchmark-integrity.md) 和新增 33/36。新增 3 道失分分别为 `dbtransfer-01` 最终结果不符、`fntransfer-03` 调用次数不符、`codetransfer-02` 返回值或类型不符。全部 7 道失分保留原判。

另有 12 组 discover 记录，全部对应已计入主分的 80 道工具题。其余 40 道无工具题只做 direct，通过 39 题。29 个运行目录共 200 条作答记录，按题组和 ID 配对，并核对题号和用户消息。总报告把这 12 组列入 `discover.retest`，`discover.first` 为空。标签不保证实际运行先后顺序。

| [同题对照](../../docs/verification/paired-evals.md) | 完成 | 完整轨迹通过 | 仅业务通过 | 答题轮次 | 目录请求 | 业务请求 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| direct 首轮工具题 | 80/80 | 74/80 | 76/80 | 215 | 12 | 208 |
| discover 同题复测 | 79/80 | 55/80 | 75/80 | 404 | 310 | 208 |

- direct 的业务分由审计另算，不替换主分。两边都完成的 79 题中，业务判定逐题一致，各通过 75 题。完整轨迹相差 19 题，其中 18 题因计入目录操作后超过规定的调用次数。
- 另 1 题 `tabletransfer-04` 首次按需运行时读取答复遇到 `EBUSY`，缺少业务回执和最终答复，按未完成计零分。[表格专项报告](../../artifacts/eval-reports/report-4Gq9sO/report.md) 将首次 5/6 和后续复测 6/6 分列，后者不回填上表。
- [dbtransfer-05](../../docs/verification/transfer-audit.md) 按原表复算值 5 判分，上游标签为 1.0。若只改用该标签，direct 主分为 112/120。此对照不改写存档。

在仓库根目录执行 `node tests/audits/paired-evals.mjs` 可[只读复核](../../tests/audits/paired-evals.mjs)总报告的 Markdown 和 JSON、逐题记录与配对统计。需保留上述本机总报告、29 个运行目录、表格专项报告的 `report.json`，以及 `bfcl/BFCL_v4_irrelevance.json` 和 `dbbench/dev.jsonl` 两份缓存。脚本不发起新答题，也不逐轮重放全部答复。
