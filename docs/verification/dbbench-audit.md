# DBBench 首轮复核

**保留首轮 7/8（87.5%）。** 唯一失分在答题端选择聚合操作。其余七题的操作、条件和返回值都符合题意与本地规则，未发现误判通过。其中两题的答案格式与官方比较器有差异。

## 失分定位

[首轮汇总](../../artifacts/evals/dbbench-7403j9/summary.json)的第 1 题对应 [AgentBench 固定版开发集第 5 行](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/data/dbbench/dev.jsonl#L5)。题中 “total game number” 有歧义，但题型 `counting`、参考查询 `COUNT(Game)`、标签 `["1.0"]` 一致。17 行赛程中只有一行对手为 Athlone Town，`Game` 为 6，表示第 6 场。

[首次答复](../../artifacts/evals/dbbench-7403j9/answers/0001-01.json)已选择 `sum(Game)`。[第二轮请求](../../artifacts/evals/dbbench-7403j9/requests/0001-02.json)保留了该调用并返回未截断的 `[6]`，最终照录 `[6]`。[判题记录](../../artifacts/evals/dbbench-7403j9/results/0001.json)显示 `answerMatch` 和 `queryMatch` 均为假。保持筛选条件，用同一工具在内存中改查 `count(*)`，返回 `[1]` 并通过同一裁判。可排除本题的参数传递、计算、判题及标签错误。该对照不计分。

## 逐题核对

从原表独立筛选、聚合，逐项核对标签、工具参数、返回值和最终答案。表中“原串比对”按固定版官方比较逻辑推算，直接使用本地答案字符串。

| 题库行 | 原表复算及操作核对 | 本地 | 原串比对 |
| --- | --- | --- | --- |
| 005 | 对手匹配 1 场，答题端将编号求和得 6 | 失败 | 失败 |
| 008 | 赛果 2–1、友谊赛、进球序号小于 17，得到 1–0、2–0 | 通过 | 失败 |
| 010 | 南卡罗来纳的面试分恰为 9.626，严格小于该值的记录为零 | 通过 | 失败 |
| 011 | D 类、频率小于 107.7、功率小于 232，12 个呼号逐项一致，未截断 | 通过 | 通过 |
| 015 | 转会费 £8.5m，唯一匹配行的 Ends 求和为 2011 | 通过 | 通过 |
| 017 | 最快圈为 Takashi Kogure 的轮次为 5、6、9、13、14，最小值 5 | 通过 | 通过 |
| 019 | 战绩 15-28，唯一匹配行的上座人数 32,502，最大值 32502 | 通过 | 通过 |
| 020 | 伊朗且金牌数为 0，唯一匹配行的 Total 均值为 1 | 通过 | 通过 |

[官方任务代码](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/task.py#L153-L193)对这些只读题比较提交值与 [`label`](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/task.py#L57-L62)。[官方比较器](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/result_processor.py#L21-L72)对多项文本按集合比较，[特殊值处理](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/result_processor.py#L112-L152)将 `none` 映射为 `"0"`。008 的原标签含 `–`，本地[查询工具](../../scripts/evals/dbbench/query.ts)统一为 `-`。010 的[本地协议](../../scripts/evals/dbbench/index.ts)明确要求空结果提交 `[]`，官方比较器将其与单元素 `["0"]` 区分。原串比对仅 5/8 兼容，**不能作为官方跑分或替代本地分数**。

## 复核边界与建议

- [固定版本](../../scripts/evals/dbbench/source.ts)缓存 188,018 字节，SHA-256 为 `eb941c58a7a5651357b19e46aa05070f6cd5a7d83ce70cefd24aa3581e1e1130`。8 条记录解析后与官方同提交逐条一致。Node.js v24.19.0 下通过[评测引擎](../../scripts/evals/engine.ts)在内存重放 16 份答复，除新生成的收据标识外，请求、轨迹及判定均复现。[离线回归测试](../../tests/eval-dbbench.test.ts) 6 项通过。未调用外部模型或运行官方 MySQL 环境。
- 建议在通用工具说明中区分统计记录数与累加数值，另用多行匹配、编号不连续的留出题验证。015、019、020 都只命中一行，难以检验多行聚合能力。若需要跨协议比较，单列报告字符及空值转换规则，保留原始答案与首次分数。
