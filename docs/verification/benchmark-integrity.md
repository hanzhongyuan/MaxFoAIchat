# 盲答评测跨组核验

**[report-C3CsZn](../../artifacts/eval-reports/report-C3CsZn/report.md) 的汇总与本机存档一致。** direct 首轮通过 80/84（95.24%）。discover 复测按完整轨迹通过 34/50（68%），只看业务轨迹通过 48/50（96%）。未发现本轮把目录查询当成业务操作、漏记失败或仅凭答复文字认定已执行必需操作。两组的总题数和判分范围不同，不能据此声称工具检索提高了正确率。

## 同题比较

复测 7 组 50 题的题号和用户消息与首轮对应题逐一相同。另 34 题只参加首轮，包括 coding、ifeval、planning 和 workflows。两组共 134 条作答记录，覆盖 84 道题。

| 范围 | 答题轮次 | 目录查询 | 其中返回空列表 | 加载定义 | 模拟业务调用 | 完整轨迹通过 | 仅业务通过 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| direct 首轮全部 | 181 | 7 | 4 | 0 | 142 | 80/84 | 未设此项 |
| direct 同题子集 | 123 | 1 | 0 | 0 | 116 | 47/50 | 48/50，审计对照 |
| discover 复测 | 241 | 91 | 29 | 77 | 116 | 34/50 | 48/50 |

同题子集的业务对照采用原答复，在隔离的内存场景中依次执行原业务操作，核对每项输出，再用原裁判评分。**两组逐题的业务通过与否完全一致。** 对照不写回首轮。复测多出 118 轮答题和 167 次目录操作。业务总次数相等，retail 少一次，dbhard 多一次。

- 首轮同题子集只有 [callmix task-02](../../artifacts/evals/callmix-JqsrnB/results/0002.json) 在排除目录后由失败变为通过。原规则要求零次调用，完整轨迹会计入目录查询。两次作答均未调用天气函数，都说明无法核实时刻。[复测 task-08](../../artifacts/evals/callmix-h4f9kP/results/0008.json) 则直接追问缺失的原价，没有查询目录。两道零调用题均通过业务评分，其余 48 道需要业务操作的题通过 46 道。
- 复测有 14 题在排除目录后通过，分别是 BFCL 7 题和 callmix 7 题。两套裁判都核对调用次数。BFCL 另有一题 [multiple_7](../../artifacts/evals/bfcl-TYKquZ/results/0008.json) 在完整轨迹下先报调用次数不符，去掉目录后仍选错函数。另一道业务失败题 [dbbench-dev-005](../../artifacts/evals/dbbench-ALKLkx/results/0001.json) 两次均把场次数量理解为编号之和。
- 首轮的另一处失分见 [workflows W07 复核](workflows-audit.md)。另见 [BFCL 复核](bfcl-audit.md)、[callmix 复核](callmix-audit.md) 和 [DBBench 复核](dbbench-audit.md)。这些歧义均保留预设判分。

## 如何理解成功调用

首轮 149 次、复测 284 次，均是宿主记录的 `succeeded` 数。它表示操作正常返回，可以返回空列表、布尔值 `false`、模拟登记结果或与题意不符的数据。不能由此推断检索命中率、答对题数或外部系统成功率。

| 核查点 | 原始证据与结论 |
| --- | --- |
| 目录查询 | direct 有工具的 58 题首轮也提供 `find_tool`。7 次查询来自 callmix task-02 和 workflows [W05](../../artifacts/evals/workflows-ieic54/results/0005.json)、[W06](../../artifacts/evals/workflows-ieic54/results/0006.json)，后两题各 3 次，各 2 次返回空列表。两题没有查重工具，答复已说明无法查重。得分依据是时间处理和实际新增的提醒，不能证明完成了查重。 |
| 空目录结果 | discover 共 91 次查询，62 次返回至少一项，29 次为空。另有 77 次按 `ref` 加载定义。空列表中 1 次来自 [callmix task-02](../../artifacts/evals/callmix-h4f9kP/results/0002.json)，其余 28 次均来自 dbhard。该组 8 题非空查询全部未命中，每题都靠空字符串列出候选，随后加载并调用。见 [dbhard-05](../../artifacts/evals/dbhard-mcwRKN/results/0005.json)。这组 8/8 不能证明自然语言检索有效。 |
| 空数据库结果 | 仅有两个题目在两种模式下各返回一次未截断的空值列表。[dbbench-dev-010](../../artifacts/evals/dbbench-7403j9/results/0003.json) 的目标行恰等于 9.626，不满足严格小于，回答 `[]`。[dbhard-08](../../artifacts/evals/dbhard-a9Nz9v/results/0008.json) 中 2001 年前战绩恰为 5-1 的两行都打了 6 场，不满足少于 6 场，回答 `["none"]`。两题的筛选条件、空值和原表均相符。 |
| 模拟业务结果 | 两组各有 22 次 BFCL 与 callmix 业务调用只返回模拟登记标志。题目评价函数、参数或应否调用，不提供真实价格、天气等结果。retail 依据实际应用的模拟订单变更，dbhard 写入题依据表的最终状态，workflows 变更题核对设备状态。通过不能保证最终文字的每个细节都经裁判核实。 |

**另作的负例检查**显示，[DBHard 兼容比较规则](../../scripts/evals/dbhard/result.ts) 在已有正确空查询时也接受 `[0]`、`[null]`、`["NaN"]`，拒绝 `["unknown"]`。DBBench 对照题只接受所测样例中的 `[]`。两套查询裁判都比较实际查询返回值和目标值，碰巧得到相同结果的错误筛选也有通过的可能。因此本次对两道空结果题又逐项核对了原始筛选条件。上述宽松规则没有改变存档中的判分。

## 回执和盲答边界

1. 逐项对照答复中的调用、下一轮请求里的 `tool_call_id`、工具输出和结果轨迹。142 次 direct 和 116 次 discover 业务操作均有回执。目录操作均无业务回执。没有 `unknown`、未结算、被拦截或输出错误对象的操作。discover 的业务操作都先加载过对应定义，回执等于该次 `operationId`。各组内部未发现编号重复。
2. **编号只在相应运行内使用。** 82 个首轮业务回执与复测的操作编号同值，其中 74 个对应复测目录操作，8 个对应复测业务操作，工具名称均不同。[运行时](../../src/harness/runtime/operations.ts) 依据工作编号、运行状态编号、步骤及批内位置生成操作编号。[评测引擎](../../scripts/evals/engine.ts) 为每道题新建隔离的内存库，用题号发起工作。跨运行核对时须同时保留运行目录、题号、工具引用、参数和输出。单独传入替换过编号的轨迹，部分单题裁判仍会接受。实际队列只接收答案或调用提案，回执由宿主生成。
3. 422 份请求均只提供题库、题号、轮次、消息和工具。结合出题代码、原始题面、函数和参数说明，未见参考答案、参考调用列表、正确选项标记或私有目标状态意外下发。ToolQA 的论文数据、TableEval 的原表属于执行后的题内证据。discover 每题第一轮的工具列表都只有 `find_tool`，但 [DBBench](../../scripts/evals/dbbench/index.ts)、[ToolQA](../../scripts/evals/toolqa/index.ts)、[TableEval](../../scripts/evals/tables/index.ts) 合计 21 题直接写出了所需函数名，26 次查询原样使用这些名字。该部分主要验证按名称加载与调用。
4. [汇总程序](../../scripts/evals/report.ts) 读取逐题结果和汇总字段，不重放答复。首轮 10 组旧记录缺少 `deliveryMode`，也不保存独立操作编号，按历史约定归入 direct。原始请求、答复与本机缓存足以重现本次判定，无法单独证明答题端未接触其他文件、未见过同题，或证明这些小样本能代表完整官方题库。上述结论限于本机适配规则和本次存档。

## 离线复核

在项目根目录用 Node.js 24.19.0 执行[增量测试](../../tests/eval-integrity-extra.test.ts)。第二条命令额外需要本机 `artifacts/eval-reports/report-C3CsZn`、相应的 18 个运行目录和题库缓存。它只读取本地文件，在内存中通过原引擎重放答复，不联网、不发起新答题、不保存成绩。

```powershell
node --test tests/eval-integrity-extra.test.ts
node tests/eval-integrity-extra.test.ts --replay-archive
```

本次含存档的 4 项检查通过。重放所得 422 份请求与 134 条逐题结果均与存档的 JSON 内容一致，包括操作编号、回执、工具输出、最终答复、判分与理由。两组完成数均等于总题数。
