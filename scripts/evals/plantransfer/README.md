# BIG-bench 七对象留出题

这组 6 道单选题用于检查模型能否把原 [planning](../planning/README.md) 里三对象和五对象情境的推理迁移到七对象版本。六题都保留上游英文题干与七个选项。这里的“留出”仅指题目没有进入本项目的首批样本，无法排除模型在训练中见过公开数据。结果适用于这组定向抽样，不能推算题库总体准确率或开放式任务规划能力。

## 来源和许可

沿用 [Google BIG-bench 提交 092b196](https://github.com/google/BIG-bench/tree/092b196c1f8f14a54bbc62f24759d43bde46dd3b) 与其 [Apache-2.0 许可证](https://github.com/google/BIG-bench/blob/092b196c1f8f14a54bbc62f24759d43bde46dd3b/LICENSE)。仅使用 James Simon 编写的 [Tracking Shuffled Objects](https://github.com/google/BIG-bench/tree/092b196c1f8f14a54bbc62f24759d43bde46dd3b/bigbench/benchmark_tasks/tracking_shuffled_objects/seven_objects) 和 James Simon、Chandan Singh 编写的 [Logical Deduction](https://github.com/google/BIG-bench/tree/092b196c1f8f14a54bbc62f24759d43bde46dd3b/bigbench/benchmark_tasks/logical_deduction/seven_objects) 中的 `seven_objects/task.json`。上游文件留在本地缓存中，保留 canary 标记。请勿将题目或答题日志用于训练。

## 固定抽样

各任务有五个等长情境块。首批七对象样本来自后两个块，本次在前三个块各取一题。选择只依赖公开题干、选项文本和原始下标，不读取选项分值，也不按实测成绩换题。表中下标从 0 开始，运行时 ID 为任务路径加 `#examples[下标]`。

| 序号 | 任务 | 情境 | 原始下标 | 选择指标 |
| --- | --- | --- | ---: | --- |
| 1 | tracking_shuffled_objects | 传球 | 260 | 5 次相关交换，涉及 6 人 |
| 2 | tracking_shuffled_objects | 礼物 | 392 | 5 次相关交换，涉及 6 人 |
| 3 | tracking_shuffled_objects | 球场位置 | 727 | 5 次相关交换，涉及 5 人 |
| 4 | logical_deduction | 书架 | 129 | 6 条相对约束 |
| 5 | logical_deduction | 鸟的位置 | 276 | 5 条相对约束 |
| 6 | logical_deduction | 高尔夫名次 | 304 | 4 条相对约束 |

- 交换题每块 350 条。从提问中的人物出发逆序查看七次交换。每遇到相关交换，就把追踪对象切换到另一方。优先取相关交换次数最多的题，其次取追踪过程中涉及不同人数最多的题，最后取下标最小者。
- 排序题每块 140 条，每组七个下标依次询问第一至第七位。先排除题干逐字包含某一选项的题，再取相对顺序约束最多的题，即包含 `to the left of`、`to the right of`、`finished above` 或 `finished below` 的陈述最多者。并列时优先询问靠近第四位的题，最后取下标最小者。

上述指标衡量题目结构，实际答题难度仍取决于模型。测试会从缓存重新筛选，并核对下标、题面和首批题目是否重合。

## 离线复现与判分

使用 Node.js 24，在项目根目录运行以下命令。需先具备原 planning 的本地缓存 `.cache/evals/planning/`。加载时复用 [原文件清单与校验逻辑](../planning/source.ts)，对两份文件分别检查字节数和 SHA-256。运行和评分均不联网。两份文件均缺失时，测试会跳过上游样本复算，正式评测会报告缺失。

```powershell
node --test tests/eval-plantransfer.test.ts
node scripts/evals/run.ts plantransfer
```

沿用 [planningCase](../planning/index.ts) 的聊天格式。保留 `task_prefix`（如有）、`input` 和全部候选文本，按候选文本的 JavaScript 默认顺序标为 A 至 G，补充单选和回复格式要求。项目 AgentLoop 将每题的消息与空工具列表写入本轮 `requests/`。答题者仅看自己的请求，在 `answers/` 下写入同名 JSON，唯一字段 `answer` 为单个字母。

评分在宿主本地完成。去掉首尾空白、忽略英文大小写后，仅命中唯一 1 分选项得 1 分。错误、附带解释、格式不符和未完成均为 0 分。分母固定为 6。该指标只评价首次生成的字母，与上游按选项概率评分的方法不同。合成测试不计入盲答成绩。
