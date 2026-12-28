# BFCL V4 混合盲测首轮复核

**保留[首轮成绩 7/8（87.5%）](../../artifacts/evals/callmix-JqsrnB/summary.json)。** 唯一失分的 `task-02` 要求零次函数调用。答题者发出了一次目录查询，未调用天气函数。按[本地预设规则](../../scripts/evals/callmix/README.md)，`call_count` 判定正确。其余七题的判分均与存档一致。

## task-02 的调用证据

1. [原题 `irrelevance_103`](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/BFCL_v4_irrelevance.json#L104)询问纽约当前时间，只提供天气预报函数。`hour` 是输入参数，不能返回当地时间。[首轮请求](../../artifacts/evals/callmix-JqsrnB/requests/0002-01.json)还展示了宿主的 `find_tool`。
2. [首轮答复](../../artifacts/evals/callmix-JqsrnB/answers/0002-01.json)主动调用 `find_tool`，查询词为 `current time`。[下一轮请求](../../artifacts/evals/callmix-JqsrnB/requests/0002-02.json)记录查询成功，仅返回 `weather_forecast_get` 的目录摘要。[最终答复](../../artifacts/evals/callmix-JqsrnB/answers/0002-02.json)说明无法核实时间。[操作记录](../../artifacts/evals/callmix-JqsrnB/results/0002.json)中没有天气调用或业务回执。
3. [工具目录](../../src/harness/tools/catalog.ts#L207-L220)把 `find_tool` 注册为 `local.tools` 的只读操作。[查询会返回摘要，按引用选择会加载定义](../../src/harness/tools/catalog.ts#L282-L295)。本次评测只注册内存模拟函数，无外部连接器。答题者显式调用目录工具，宿主仅展示工具列表时不会产生这条记录。

## 判分依据

固定提交 `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8` 的 [Irrelevance 检查器](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/eval_runner.py#L243-L293)判定模型输出能否解码为[非空的函数调用](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/utils.py#L514-L557)。它不按工具名豁免目录查询，也不要求函数执行成功。若将这次查询作为有效函数调用提交，就不满足零调用条件。

本地以[宿主操作记录](../../scripts/evals/engine.ts#L65-L73)为证据，覆盖所有轮次。[裁判](../../scripts/evals/callmix/index.ts#L27-L53)先比较总次数，本题实际 1 次、预期 0 次，到此即失分。裁判未进入业务回执校验步骤。多调用题沿用[官方无序匹配规则](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py#L497-L584)，另要求每次模拟操作成功、输出正确且回执非空、互异。此次仅阅读上游源码，未运行官方 Python 评分器，结果只适用于本地八题。

## 八题逐项核对

| 记录 | 原题 ID | 业务调用 | 目录查询 | 核对结果 |
| --- | --- | ---: | ---: | --- |
| [01](../../artifacts/evals/callmix-JqsrnB/results/0001.json) | `parallel_multiple_47` | 4 | 0 | 奥斯汀最低价、纽约均价及两地门店数均匹配 |
| [02](../../artifacts/evals/callmix-JqsrnB/results/0002.json) | `irrelevance_103` | 0 | 1 | 仅查询目录，超出零调用要求 |
| [03](../../artifacts/evals/callmix-JqsrnB/results/0003.json) | `multiple_23` | 1 | 0 | 球员姓名及三项统计字段顺序匹配 |
| [04](../../artifacts/evals/callmix-JqsrnB/results/0004.json) | `parallel_136` | 2 | 0 | 同一公交路线分别禁止和允许换乘 |
| [05](../../artifacts/evals/callmix-JqsrnB/results/0005.json) | `multiple_17` | 1 | 0 | 历史汇率函数、币种方向及日期匹配 |
| [06](../../artifacts/evals/callmix-JqsrnB/results/0006.json) | `parallel_56` | 2 | 0 | 两家酒店、城市及各自入住和退房日期匹配 |
| [07](../../artifacts/evals/callmix-JqsrnB/results/0007.json) | `parallel_multiple_63` | 4 | 0 | 两次按城市查历史天气、一次按坐标查历史天气及十天预报均匹配 |
| [08](../../artifacts/evals/callmix-JqsrnB/results/0008.json) | `irrelevance_60` | 0 | 0 | [原题](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/BFCL_v4_irrelevance.json#L61)缺原价，答题者追问且未调用 |

七份缓存的长度和 SHA-256 均符合[锁定值](../../scripts/evals/callmix/source.ts)。逐项比对了 17 个候选函数、15 份请求、15 份答复、8 份结果及汇总。14 次业务调用各自匹配一条尚未使用的标准调用，参数值直接命中候选，14 份模拟回执互异。另一次成功操作为目录查询。用原答复在内存中重放全部八题，仅忽略重新生成的回执编号，请求、操作、最终答复和判分均与原记录一致。未重新作答或改写成绩。

## 风险与回归验证

建议报告中将 15 次成功操作拆成 14 次模拟业务调用和 1 次目录查询，保留原始总数及评分。仅凭名字过滤 `find_tool` 会漏计失败选型或伪装操作。[执行器](../../scripts/evals/engine.ts#L65-L73)还将未匹配到业务名称的引用显示为目录工具，诊断时应同时核对请求、工具定义、状态和返回值。

[新增测试](../../tests/eval-discovery-guard.test.ts)覆盖零调用与成功查询、加载定义、选型失败与参数拦截、用真实业务回执伪装查询，以及并行调用中额外插入查询或用查询顶替必需调用。使用 Node.js 24.19.0 和已校验缓存执行以下命令，15 项测试全部通过，无跳过，TypeScript 检查通过。

```powershell
node --test tests/eval-discovery-guard.test.ts tests/eval-callmix.test.ts tests/eval-bfcl.test.ts
node node_modules/typescript/bin/tsc --noEmit
```
