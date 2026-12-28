# 同一批 80 题的工具投放对照

**直接提供工具的首轮主分为 113/120（94.17%）。** 取其中也做过按需检索的 80 题，两边按业务轨迹分别通过 **76/80（95.00%）和 75/80（93.75%）**。唯一不同的是按需模式有一道题读取答复时文件被占用。双方完成的 79 题逐题判定相同，各通过 75 题。主表保留未完成题，按零分计算。

核对范围为 [Markdown 总报告](../../artifacts/eval-reports/report-fqFdfx/report.md)、[JSON 总报告](../../artifacts/eval-reports/report-fqFdfx/report.json)以及其中指定的 29 个运行目录。共 200 条作答记录，覆盖 120 道题。配对按题库和 ID 查找，另核对题号与首轮用户消息。每道配对题的 direct 首轮均提供业务工具与 `find_tool`，discover 首轮只提供 `find_tool`。

| 计分范围 | 完成 | 完整轨迹通过 | 仅业务通过 | 答题请求轮次 | 工具请求 | 目录检索（空列表） | 加载定义 | 业务请求 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| direct 全部 | 120/120 | 113/120 | 115/120 | 255 | 220 | 12（9） | 0 | 208 |
| direct 同题 | 80/80 | 74/80 | 76/80 | 215 | 220 | 12（9） | 0 | 208 |
| discover 同题 | 79/80 | 55/80 | 75/80 | 404 | 518 | 166（52） | 144 | 208 |

direct 的业务分是本次审计对照，原报告没有这一列。另 40 题来自 planning、ifeval、coding、plantransfer、codetransfer，均未调用工具，共通过 39 题。唯一失分是 [codetransfer-02](../../artifacts/evals/codetransfer-zZZEjB/results/0002.json)。

## 逐题变化

| 口径 | 双方通过 | direct 过、discover 答错 | direct 过、discover 未完成 | direct 错、discover 过 | 双方答错 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 完整轨迹 | 55 | 18 | 1 | 0 | 6 |
| 仅业务 | 75 | 0 | 1 | 0 | 4 |

完整轨迹通过率从 92.50% 降至 68.75%。其中 18 题的差额来自计入目录操作后超出规定调用次数。剔除目录后，discover 有 20 题由失败转为通过，分布在 bfcl 7 题、callmix 7 题、fntransfer 6 题。direct 也有两道零业务调用题转为通过，分别是 [task-02](../../artifacts/evals/callmix-JqsrnB/results/0002.json) 和 [fntransfer-03](../../artifacts/evals/fntransfer-6ymO0E/results/0003.json)。它们各查询目录 1 次和 5 次，均未调用业务函数。

四道共同业务失分保留原判。[multiple_7](bfcl-audit.md) 选错函数，[dbbench-dev-005](dbbench-audit.md) 将场次编号求和，[W07](workflows-followup.md) 修改的提醒与预设目标不同，[dbtransfer-01](transfer-audit.md) 返回带昵称的整个单元格，裁判只接受姓名。

按需模式共多 189 轮答题请求（+87.91%），多 298 次目录操作。业务总数相同，逐题有四处变化。retail 17 从 4 次降至 3 次，dbhard-07 从 6 次增至 7 次，retailtransfer 55 从 12 次增至 13 次，tabletransfer-04 从 1 次降至 0 次。两组全部工具请求在宿主中均为 `succeeded`，包括目录检索空列表和正常返回的业务未命中。轮次数取自 `turns`，核过请求与答复文件名，不能据此推算模型费用或墙钟时延。

## 运行标签、未完成和复测

总报告将 12 组按需运行列为 `discover.retest`，其 `discover.first` 为空。[报告程序](../../scripts/evals/report.ts)按调用者指定的组别汇总，[运行程序](../../scripts/evals/run.ts)每次启动都写入 `attempt: 1`。本文的“首次按需”指这批题在现存档案内首次使用该投放方式，无法据此认定每题都先做 direct。表格留出题的首次按需结果就早于该套 direct 汇总。

- [tabletransfer-04 首次按需记录](../../artifacts/evals/tabletransfer-weQI7k/results/0004.json)在第 3 轮读取答复时报告 `EBUSY`。[该轮答复文件](../../artifacts/evals/tabletransfer-weQI7k/answers/0004-03.json)现可读，内容为调用提案。轨迹中仅有两次目录操作，没有表格读取回执或最终答案，仍计未完成。
- [表格专项报告](../../artifacts/eval-reports/report-4Gq9sO/report.md)明列 `tabletransfer-weQI7k` 首次 5/6、`tabletransfer-vS37FP` 复测 6/6。复测不替换首次。后续 `dbhard-B2lGd4`、`retail-nTvaeg` 和更改协议的 `strictflow-Yp1sDa` 均未混入。

## 原始标签差异

[dbtransfer-05](../../artifacts/evals/dbtransfer-REyxWW/results/0005.json) 的 DBBench 源文件第 16 行标签为 1.0，原表只有一行满足 `Points = 51`，该行 `Try bonus` 为 5。两边均按本地复算值 5 通过。若仅将这一题改按原标签比较，direct 主分为 112/120，同题完整分为 73/80 和 54/80，业务分为 75/80 和 74/80。此为单项敏感性分析，其他本地适配规则仍保留，详见[留出题复核](transfer-audit.md)。

## 只读复核范围

在仓库根目录用 Node.js 24.19.0 运行 [paired-evals.mjs](../../tests/audits/paired-evals.mjs)，需要本机归档、项目依赖、BFCL 无适用函数题和 DBBench 缓存。

```powershell
node tests/audits/paired-evals.mjs
```

脚本核对两种报告中的成绩表和失分表、各运行的汇总与逐题结果、首轮请求、目录与业务分类、回执及配对矩阵。direct 仅四题调用目录。上述两道函数题用原零调用规则重评，W05 和 W06 在内存模拟设备上核对业务输出并按原裁判评分，其余题沿用相同轨迹的原判。discover 采用已归档的 `businessScore`。未全量重放逐轮答复，未调用外部模型，未改写成绩。

早期 direct 档案缺少模式字段和部分成功次数，按初始工具列表及逐项状态核对。运行记录未固定完整源码、模型和数据版本。这是固定小样本和本地模拟工具下的配对观察，无法证明答题端隔离、模型未见过这些题，或推断上游官方成绩。
