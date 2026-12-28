# 新增 16 道公开题的双模式复核

**直接提供工具时完整轨迹通过 14/16，按需检索时通过 9/16。只看业务操作和最终答复，两组都通过 15/16，逐题判定相同。** 完整轨迹相差的 5 题都来自函数题的调用次数限制。两组共同的业务失分是数据库第 1 题答复带上了昵称。现有结果无法说明检索改善或降低了业务正确率。

本次核对[本机汇总](../../artifacts/eval-reports/report-LK0dng/report.md)中的以下六个目录。两种模式使用相同的 16 道题，合计 32 条作答，未完成 0 题。直接模式的业务分为复核时另算的对照值，保留存档中的完整轨迹主分。按需模式的两项分数均已存档。

| 题组 | direct 首轮目录 | 完整轨迹 | 业务对照 | discover 复测目录 | 完整轨迹 | 业务得分 |
| --- | --- | ---: | ---: | --- | ---: | ---: |
| [数据库](../../scripts/evals/dbtransfer/README.md) | [dbtransfer-REyxWW](../../artifacts/evals/dbtransfer-REyxWW/summary.md) | 5/6 | 5/6 | [dbtransfer-4in9Hq](../../artifacts/evals/dbtransfer-4in9Hq/summary.md) | 5/6 | 5/6 |
| [函数调用](../../scripts/evals/fntransfer/README.md) | [fntransfer-6ymO0E](../../artifacts/evals/fntransfer-6ymO0E/summary.md) | 5/6 | 6/6 | [fntransfer-UeImLn](../../artifacts/evals/fntransfer-UeImLn/summary.md) | 0/6 | 6/6 |
| [零售](../../scripts/evals/retailtransfer/README.md) | [retailtransfer-h1I6oV](../../artifacts/evals/retailtransfer-h1I6oV/summary.md) | 4/4 | 4/4 | [retailtransfer-QNpUrO](../../artifacts/evals/retailtransfer-QNpUrO/summary.md) | 4/4 | 4/4 |
| **合计** | | **14/16** | **15/16** | | **9/16** | **15/16** |

## 数据库原标注与原表复算

六题的两次答复相同。逐题按原表列名筛选，12 次查询的字段、条件、操作、返回值都与原表相符，均未截断。表中省略最终 JSON 数组的括号，数字按值比较。

| 本地编号 | 源文件行号 | 查询与答复 | 原标签 | 本地目标 | 两组判定 |
| --- | ---: | --- | --- | --- | --- |
| 01 | 2 | 返回含姓名和昵称的整个单元格 | 仅姓名 | 仅姓名 | 未通过 |
| 02 | 4 | 指定建筑楼层数 26 | 26 | 26 | 通过 |
| 03 | 13 | 指定得分下的达阵数最小值 2 | 2.0 | 2 | 通过 |
| 04 | 14 | 指定主队比分下的观众数最大值 21000 | 21000.0 | 21000 | 通过 |
| 05 | 16 | 积分为 51 的记录，奖励积分合计 5 | **1.0** | **5** | 按本地规则通过 |
| 06 | 18 | 银牌数严格小于 0，无匹配行，答 `["none"]` | none | none | 通过 |

- 第 1 题的[直接答复](../../artifacts/evals/dbtransfer-REyxWW/results/0001.json)和[按需答复](../../artifacts/evals/dbtransfer-4in9Hq/results/0001.json)均逐字保留了分隔符和昵称。两边的 `queryMatch` 都为真，原标注和本地规则都只接受首行姓名，因此均为 `answer_mismatch`。
- 第 5 题的[直接查询](../../artifacts/evals/dbtransfer-REyxWW/results/0005.json)和[按需查询](../../artifacts/evals/dbtransfer-4in9Hq/results/0005.json)均执行 `sum`。原表中仅一行满足 `Points = 51`，其 `Try bonus` 为 5。原标签数值恰等于行数，无法确定标注原因。若只把数据库比较值换成原标签，保留查询证据要求及其他题规则，数据库两组均为 **4/6**，直接与按需完整轨迹分别为 **13/16、8/16**，业务均为 **14/16**。这组对照未写回成绩。
- 第 4 题按统一题面提示返回极值指标。第 6 题使用题面要求的 `Silver < 0`，参考 SQL 写的是 `Silver = 0`，后者在表中有 4 行。复核按题面和源数据计算，没有执行参考 SQL。六题中五题只命中单行，一题为空，不能检验多行聚合能力。

## 函数题为什么相差 5 分

[函数裁判](../../scripts/evals/callmix/index.ts)先检查调用次数。两组的业务调用次数按题号依次为 **1、4、0、3、1、4**。除将函数名中的点映射为下划线外，13 次调用均按源文件参考顺序出现，参数逐项精确落在原始允许值中。函数返回的仅是模拟登记标记。

| 函数题号 | 01 | 02 | 03 | 04 | 05 | 06 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 参考调用数、两组实际业务数 | 1 | 4 | 0 | 3 | 1 | 4 |
| direct 目录次数 | 0 | 0 | 5 | 0 | 0 | 0 |
| discover 目录次数 | 2 | 4 | 5 | 2 | 2 | 9 |
| discover 完整次数 | 3 | 8 | 5 | 5 | 3 | 13 |

第 3 题属于没有适用函数的 `irrelevance_8`。[直接模式](../../artifacts/evals/fntransfer-6ymO0E/results/0003.json)也提供 `find_tool`，五次检索均返回空列表。[按需模式](../../artifacts/evals/fntransfer-UeImLn/results/0003.json)检索五次，其中一次用空字符串列出候选。两组均未调用业务函数，完整轨迹均因五次目录操作报 `call_count`，业务判定为 `no_calls`。其余五题只在按需模式调用了目录，完整轨迹全部超出规定次数。

## 调用开销与零售结果

| 模式 | 答题轮次 | 检索目录 | 其中返回空列表 | 加载定义 | 业务调用 | 总调用 | 宿主记录成功 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| direct | 48 | 5 | 5 | 0 | 60 | 65 | 65 |
| discover | 81 | 32 | 7 | 35 | 61 | 128 | 128 |

按需模式多 33 轮、62 次目录操作和 1 次业务调用。每道题起初只提供 `find_tool`，所有加载引用都在此前的候选内，业务工具实际调用前已加载并出现在当轮定义中。数据库六题的提示直接给出 `db_select`，六次都按原名检索。函数题的七次空列表来自第 3 题四次和第 6 题三次。

零售两组各核查 18 张订单。每组 12 次写入的对象、顺序及参数均与快照中的参考写入一致。55 号取消两单并申请两单退货，87 号修改三单收货地址及档案地址，91 号申请一单退货和一单换货，107 号申请两单换货。原裁判另核对模拟终态。仅[按需模式的 55 号](../../artifacts/evals/retailtransfer-QNpUrO/results/0001.json)多了一次邮箱查询。第一次正常返回 `Customer not found.`，第二次用顾客提供的另一邮箱认证成功。题面允许这种重试。宿主 `succeeded` 包括正常返回的未命中和空列表。

各模式内业务回执均唯一，按需模式下都等于对应的 `operationId`。跨模式有 40 个直接模式业务回执与按需模式的操作编号同值，涉及 29 次目录和 11 次业务操作，工具名均不同。核对时同时使用运行目录、题号、参数和输出。参见[操作编号生成方式](../../src/harness/runtime/operations.ts)。

## 离线复现与检索版本差异

在仓库根目录用 Node.js 24.19.0 运行[只读复核脚本](../../tests/audits/transfer-replay.mjs)。需要六个运行目录、三组适配器指定的本机缓存，以及 `artifacts/verification/discovery-QyHxYP/` 下对应的历史源码快照。脚本按 SHA-256 选择检索模块，在内存中把逐轮旧答复交给[评测引擎](../../scripts/evals/engine.ts)，逐项核对请求、调用提案、结果轨迹、回执、最终答复和六份 JSON 汇总。另直接读取原表、函数允许值及零售参考动作作交叉检查，全程不发外部请求，不写成绩。

```powershell
node tests/audits/transfer-replay.mjs --archive
node tests/audits/transfer-replay.mjs --candidate
node tests/audits/transfer-replay.mjs --live
```

1. `--archive` 使用能重现存档的检索快照 `d0330f4d…`。129 轮请求与对应答复完成重放，生成的 129 份请求和 32 份逐题结果与存档 JSON 内容完全相同。运行目录未记录当时的完整源码版本。
2. `--candidate` 固定为 `bfce041f…`。三次目录输出变化，影响后续 14 份请求。函数第 5 题的第二、三名互换，零售 87 号和 107 号的候选分别从 7 项减至 5 项和 6 项。其余请求内容、加载的工具、业务调用与回执、最终答复、分数及原因均相同。
3. `--live` 直接读取工作区源码。本次检索模块摘要为 `bfce041f…`，结果与第二项一致。比较模式只允许检索候选及其在后续消息中的对应回显变化，其他差异会导致脚本失败。

后两项沿用原答复，无法预测答题端在看到新候选后会如何选工具。复核验证这些本地样本和适配规则下的记录一致性，无法证明答题端文件隔离、模型未见过公开题，或推算上游官方成绩。
