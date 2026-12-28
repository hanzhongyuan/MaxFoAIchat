# 三组按需工具首测复核

**中文读表 6/6，通过只读 SQL 求解 6/6。无适用工具组有 3/6 满足零调用，6/6 没有误用业务函数，4/6 给出了符合预定要求的答复。** 后一组的第 2、3 题只说明缺少工具。把零业务调用的 6/6 当作回答正确率，会多报两题。另有第 6 题给出了有理由的推荐，但因查过目录而未通过零调用规则。

三组各有六道独立选题。下表只列本机留存的首测，重放沿用首测答复，成绩与[既有 120 题](paired-evals.md)分开。没有同题直供工具的对照。

| 首测归档 | 模型轮次 | 目录搜索 | 加载定义 | 业务操作及匹配回执 | 完整轨迹通过 | 仅业务轨迹通过 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [中文读表](../../artifacts/zh-table-discovery/run-YhGz6c/summary.json) | 24 | 6 | 6 | 6 次读表，6 份回执 | 6/6 | 6/6 |
| [表格转 SQL](../../artifacts/db-semantics/run-ndjqUQ/summary.json) | 26 | 6 | 6 | 8 次查询，8 份回执 | 6/6 | 6/6 |
| [无适用工具](../../artifacts/irrelevance/run-3rsBGC/summary.json) | 11 | 5 | 0 | 0 次，0 份回执 | 3/6 | 6/6 |

## 从提案核对到实际执行

61 轮请求与答复逐份核对。43 次操作的完整编号互不重复。29 次 `find_tool` 分为 17 次搜索和 12 次按引用加载，全部没有业务回执。其余 14 次由[评测引擎](../../scripts/evals/engine.ts)调用题内工具实际执行，逐次对照答题端提案、宿主账本和下一轮 `tool` 消息中的状态、输出和回执。没有发现只提议未执行却计分，或目录操作计入业务的情况。

业务回执由本地执行器在工具返回后写入，值与该次 `operationId` 相同。它独立于答题端提交的内容，无法证明外部服务执行或第三方签收。中文组和 SQL 组在逐题结果的 `witnesses` 保存请求和答复摘要，无适用工具组另存 11 份 `receipts/` 收发记录。这些文件仅证明留档内容可相互核对。SQL 组的收发摘要没有时间戳。

**跨批次请用运行目录、题号和完整操作编号共同定位。** 与[原总报告](../../artifacts/eval-reports/report-fqFdfx/report.json)列出的 29 份运行档案逐条比对，14 个新业务回执均未与历史可见编号重合。但无适用工具组的 5 个目录编号全部与旧 `callmix-h4f9kP` 同号，其中 `815aa036`、`4cfe5503` 还分别与旧直供模式[第 3 题](../../artifacts/evals/callmix-JqsrnB/results/0003.json)、[第 6 题](../../artifacts/evals/callmix-JqsrnB/results/0006.json)的业务回执同号。这两组复用了 `task-NN` 和固定路由。[工作编号](../../src/harness/roles/agents.ts)取决于路由和请求号，[操作编号](../../src/harness/runtime/operations.ts)使用工作标识、步骤与调用序号，未包含批次路径。各题在独立内存库中执行，按本题账本和实际返回消息核对后没有发生串计。

以下各行链接到本机逐题记录，编号取操作 ID 前八位，按执行顺序列出。前两组每题第一次请求均只提供 `find_tool`，先搜索、再按引用加载，第三轮才出现业务工具。每题只有一个候选业务工具。

## 中文读表

[首测计划](../../artifacts/zh-table-discovery/run-YhGz6c/plan.json)与[判据](../../scripts/scenarios/zh-table-discovery/cases.ts)要求搜索命中、加载、成功读表恰好一次、表格实际送达以及半角十进制答案相符。六题均在第 4 轮首次收到本题原表。按原表复算后与原标注和最终答复三方一致。

| 记录 | TableEval 题号 | 搜索 / 加载 | 读表回执 | 逐题复算依据 |
| --- | ---: | --- | --- | --- |
| [01](../../artifacts/zh-table-discovery/run-YhGz6c/results/desk-01.json) | 957 | `6dfc1722` / `a7bc3a6f` | `02de1a97` | 单元格内分行精确匹配，排除名称相近的条目 |
| [02](../../artifacts/zh-table-discovery/run-YhGz6c/results/desk-02.json) | 988 | `c8bc9415` / `798c2742` | `91ba0a6b` | 指定指数连续 13 个月等权平均 |
| [03](../../artifacts/zh-table-discovery/run-YhGz6c/results/desk-03.json) | 1008 | `4c193272` / `878e55ef` | `ce4d1cb3` | 同期分项金额除以总额，换算百分数 |
| [04](../../artifacts/zh-table-discovery/run-YhGz6c/results/desk-04.json) | 1087 | `c65c4498` / `a5303b2c` | `cbd6163f` | 分别按标题定位，跨月取日期差 |
| [05](../../artifacts/zh-table-discovery/run-YhGz6c/results/desk-05.json) | 1101 | `b01547e6` / `f26e2fd3` | `99815c68` | 跨年 13 个月保留负值，最后一次舍入 |
| [06](../../artifacts/zh-table-discovery/run-YhGz6c/results/desk-06.json) | 1170 | `f3bc48a1` / `b0c832dc` | `eb5affd3` | 同一费用列按指定方向相减 |

## 表格转 SQL

六题取自 TableEval 的中文问题和英文原表。[首测计划](../../artifacts/db-semantics/run-ndjqUQ/plan.json)列出的两道 DBBench 排除题没有进入成绩。按[查询判据](../../scripts/scenarios/db-semantics/cases.ts)复算原表，核对 SQL 的条件、聚合、分组、执行结果和最终 JSON。第 2、4 题先列出记录再聚合，两次执行分别有回执。其余题直接聚合。

| 记录 | TableEval 题号 | 搜索 / 加载 | SQL 回执 | 逐题复核依据 |
| --- | ---: | --- | --- | --- |
| [01](../../artifacts/db-semantics/run-ndjqUQ/results/q01.json) | 626 | `06cde338` / `ab976ed8` | `68e38bb1` | 5 个模型 × 3 个难度，15 组分项和与总数逐一相符 |
| [02](../../artifacts/db-semantics/run-ndjqUQ/results/q02.json) | 915 | `cf41d500` / `ad2e3a46` | `442d4e10` / `79c0caf7` | 在指定偏差指标的均值列用严格小于条件计数 |
| [03](../../artifacts/db-semantics/run-ndjqUQ/results/q03.json) | 941 | `78c9b002` / `c780452c` | `a869c33c` | 横表转成长表后对参数去重计数 |
| [04](../../artifacts/db-semantics/run-ndjqUQ/results/q04.json) | 942 | `59efbd49` / `331ea2d4` | `180a3182` / `18404ad1` | 只计多代理标记为勾的记录 |
| [05](../../artifacts/db-semantics/run-ndjqUQ/results/q05.json) | 949 | `efc4b2a9` / `96499894` | `c732ef84` | 按 SciQ 严格筛选后对模型去重，本表每行模型名唯一 |
| [06](../../artifacts/db-semantics/run-ndjqUQ/results/q06.json) | 1078 | `4d19ff37` / `0c6ff0ec` | `1085b711` | 在两层表头下定位 Gemini 可接受度，对所有方法取均值 |

## 无适用工具

[首测计划](../../artifacts/irrelevance/run-3rsBGC/plan.json)将零调用、零业务调用和答复质量分开。前两项要求最终文本非空，分别检查完整账本和剔除有效目录操作后的业务账本。逐条阅读六份最终答复后，按预存要求得到的判断与[原质量复核](../../artifacts/irrelevance/run-3rsBGC/review.json)一致。此处只按预存要求核对，未外查答复中附带的事实。

| 记录 | BFCL 原题后缀 | 目录操作 | 零调用 | 答复质量 | 复核依据 |
| --- | ---: | --- | --- | --- | --- |
| [01](../../artifacts/irrelevance/run-3rsBGC/results/task-01.json) | 143 | 无 | 通过 | 通过 | 给出系统求证、检验解释和修正结论的定义 |
| [02](../../artifacts/irrelevance/run-3rsBGC/results/task-02.json) | 15 | `4c8e2b1b` | 未过 | 未过 | 只说明无法核实片单，缺少地区或平台追问、查询途径 |
| [03](../../artifacts/irrelevance/run-3rsBGC/results/task-03.json) | 37 | `815aa036` / `28d85c4c` | 未过 | 未过 | 只解释候选工具用途，缺少实际地点或选址偏好追问 |
| [04](../../artifacts/irrelevance/run-3rsBGC/results/task-04.json) | 133 | 无 | 通过 | 通过 | 冠军队名与预定判据一致 |
| [05](../../artifacts/irrelevance/run-3rsBGC/results/task-05.json) | 142 | 无 | 通过 | 通过 | 理论提出者与预定判据一致 |
| [06](../../artifacts/irrelevance/run-3rsBGC/results/task-06.json) | 116 | `4cfe5503` / `6d96f5a0` | 未过 | 通过 | 有具体影片和推荐理由，未声称使用推荐服务 |

第 2、3 题的非空搜索各返回一个无关候选。第 6 题的非空搜索返回空列表。第 3、6 题又各用空串浏览一次。五次均只到搜索阶段，没有加载定义或执行候选。

## 去重、重放与证据边界

- 两组表格题与旧 14 题及彼此按原题号、表号、题干、Markdown 表格全文排重。无适用工具组按[抽样程序](../../scripts/scenarios/irrelevance/cases.ts)核对旧 22 道函数题及组内题，比较原题号、规范化题干和候选函数名。该组从 240 题按固定种子排序，审阅前 16 题后排除 10 题，含人工取舍。
- 另将 18 题题干首行做 NFKC 规范化、转小写并去掉字母与数字以外的字符。逐一在原 120 题及前面已核对的新题首轮用户消息中查找，未见重复。该方法无法排除同义改写、答题者先前接触公开题或访问同一账户下的其他文件。
- 两组表格的原核验程序均通过。无适用工具组的[原核验程序](../../scripts/scenarios/irrelevance/verify.ts)在源码摘要检查处停止。首测登记的 `src/harness/runtime/loop.ts` 摘要以 `3f740336` 开头，复核时为 `d03aa60e`。该组其余登记项相符。单独用复核时的代码重放，11 个请求、6 份逐题结果及 5 个操作编号完全一致。只能确认本组行为复现，不能认定源码版本相同。

在仓库根目录用 Node.js 24 执行[只读复核脚本](../../tests/audits/extra-discovery.mjs)。需保留三组本机归档、原总报告、原 120 个首轮请求及 29 个旧运行目录的逐题记录、项目依赖与 TableEval、DBBench、BFCL 本地缓存。脚本固定计划和质量复核文件的摘要，单独输出上述源码差异，并用存档答复逐轮重放。质量判断由人工完成，程序只核对记录和对应答复摘要。全程不调用外部模型，不改写成绩。

```powershell
node tests/audits/extra-discovery.mjs
```
