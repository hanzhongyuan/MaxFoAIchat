# BBH 日期推断与时间安排盲测

本轮用 12 道英文单选题测试日期推断和日程空档判断。每题运行一次项目的 [AgentLoop](../../evals/engine.ts)，使用独立的内存数据库和本地模型回调。无业务工具和外部模型请求。四个独立的 Codex 答题会话各接收三题。每道题单独建立上下文，同一组答者能看见本组三题。结果只描述本轮首答，不能推算整个 BBH 表现、模型训练时是否见过题目或开放式智能体的任务完成率。

## 题源和许可

使用 Suzgun 等人发布的 [BIG-Bench Hard](https://github.com/suzgunmirac/BIG-Bench-Hard/tree/9ee07bd481feebf959a6b59d61ea57bdcf30964d/bbh) 中的 [日期题](https://github.com/suzgunmirac/BIG-Bench-Hard/blob/9ee07bd481feebf959a6b59d61ea57bdcf30964d/bbh/date_understanding.json) 和 [时间安排题](https://github.com/suzgunmirac/BIG-Bench-Hard/blob/9ee07bd481feebf959a6b59d61ea57bdcf30964d/bbh/temporal_sequences.json)。[MIT 许可](https://github.com/suzgunmirac/BIG-Bench-Hard/blob/9ee07bd481feebf959a6b59d61ea57bdcf30964d/LICENSE) 的版权人为 suzgunmirac，年份为 2022。参考 [BBH 论文](https://arxiv.org/abs/2210.09261) 和 [BIG-bench 论文](https://arxiv.org/abs/2206.04615)。

原始 [BIG-bench 日期任务](https://github.com/google/BIG-bench/tree/main/bigbench/benchmark_tasks/date_understanding) 作者为 Xinyi Wu、Zijian Wang。[时间安排任务](https://github.com/google/BIG-bench/tree/main/bigbench/benchmark_tasks/temporal_sequences) 作者为 Hannah Kim、James Zheng、Ian Ng、Jeremy Kim、Oliver Zhang、Rhythm Garg、Rohan Sikand、Ryan Chi、William Zhang、Trenton Chang、Jillian Tang 和 Ethan Chi。原仓库附 [Apache-2.0 许可](https://github.com/google/BIG-bench/blob/main/LICENSE)。

[本地源文件](../../../artifacts/bbh-dates/source/)保留两个题库的原始字节、禁止用于训练的 canary、上游任务说明及 MIT 许可全文。题库和所有运行记录均放在 Git 忽略目录，请勿将题库、提示和答复用于训练。此轮下载来自 GitHub Contents API，逐文件对照同一提交的 Git 树。复核时按 [download.ts](./download.ts) 里的 SHA-256 验证许可与说明，按 [selection.ts](./selection.ts) 验证两份题库。

## 抽样与评分

两份文件各 250 条，以零为起点，按 `floor((2k+1) × 250 / 12)` 取六个等距分段的中点，k 从 0 到 5。抽样只用下标和原始题面，不按正确选项分布选题。日期题下标 145 缺少第五个结婚周年日 1963-01-02，对照候选后在发题前顺延一题。该筛除及替代已写入[冻结清单](../../../artifacts/bbh-dates/plan.json)。日期和时间两类交替排序，每连续三题为一组。

| 组别 | 请求文件 | 日期原始下标 | 时间安排原始下标 |
| --- | --- | --- | --- |
| 1 | q01 至 q03 | 20、62 | 20 |
| 2 | q04 至 q06 | 104 | 62、104 |
| 3 | q07 至 q09 | 146、187 | 145 |
| 4 | q10 至 q12 | 229 | 187、229 |

冻结前在其他运行的 `artifacts/**/requests/*.json` 中核对题号及忽略大小写和连续空白的题干。共核对 1,354 份本地请求，未发现重复，数量和摘要见[记录](../../../artifacts/bbh-dates/history.json)。这是本地可见记录范围，不能排除改写、翻译或外部试验中的同题。

每份请求仅含一条用户消息和空工具列表。原始 input 全文和选项顺序保留，只在末尾追加单个大写字母的回复要求。评分器留在宿主，按原始 target 去掉括号后精确匹配。计分只用各自的第一份答复，答错、格式异常、使用工具和未完成均为 0 分。答题端只读分配到的 `requests/qNN.json`，在 `answers/` 新建同名 UTF-8 JSON 文件，唯一字段 answer 是一个大写选项字母。不得查阅标签、脚本、其他组的记录或借助程序解题。

## 复核

在项目根目录用 Node.js 24 运行以下命令。首条命令只在源文件缺失时联网下载，文件已齐时仅校验。后两条仅用本地记录，不会产生第二次模型答复。

```powershell
node scripts/scenarios/bbh-dates/download.ts
node scripts/scenarios/bbh-dates/run.ts --verify
node --test scripts/scenarios/bbh-dates/audit.test.ts
```

首次建档在保留既往请求的独立副本中先下载，再执行 `--freeze` 和 `--start`。已有计划或请求目录时拒绝覆盖。离线复核会重新构造 AgentLoop 的请求，核验首答、结果和汇总的字节及摘要。[定向测试](./audit.test.ts)另行复算日期、空闲区间，并检验选项标签异常与计分是否分开。原始成绩和疑点见[本轮报告](../../../artifacts/bbh-dates/report.md)。
