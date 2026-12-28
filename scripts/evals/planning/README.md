# BIG-bench 多步推理小样本

本组 10 道英文单选题检查交换后的状态追踪和根据约束推断顺序。题目通过项目的 AgentLoop 交给答题端，每题单轮作答，不提供工具。成绩仅描述这组样本，不能说明智能体能否执行开放式规划或联网搜索，也不能与官方综合成绩直接比较。

## 来源与抽样

固定使用 [Google BIG-bench 提交 092b196](https://github.com/google/BIG-bench/tree/092b196c1f8f14a54bbc62f24759d43bde46dd3b)。仓库标注 [Apache-2.0](https://github.com/google/BIG-bench/blob/092b196c1f8f14a54bbc62f24759d43bde46dd3b/LICENSE)。[Tracking Shuffled Objects](https://github.com/google/BIG-bench/tree/092b196c1f8f14a54bbc62f24759d43bde46dd3b/bigbench/benchmark_tasks/tracking_shuffled_objects) 由 James Simon 编写。[Logical Deduction](https://github.com/google/BIG-bench/tree/092b196c1f8f14a54bbc62f24759d43bde46dd3b/bigbench/benchmark_tasks/logical_deduction) 由 James Simon 和 Chandan Singh 编写。

原始数据没有独立题号。每题 ID 由任务名、难度目录、文件名和 `examples` 的原始下标组成，下标从 0 开始。每个任务覆盖五种情境，每种取一题。按原文件内情境顺序，设情境序号为 1 至 5，在该情境记录块的中点下标上加情境序号。样本和题序在答题前固定。

| 任务 | 难度目录 | 原始下标 | 情境 |
| --- | --- | --- | --- |
| tracking_shuffled_objects | three_objects | 76 | 传球 |
| logical_deduction | three_objects | 31 | 书架 |
| tracking_shuffled_objects | five_objects | 377、628 | 礼物、球场位置 |
| logical_deduction | five_objects | 152、253 | 鸟的位置、高尔夫名次 |
| tracking_shuffled_objects | seven_objects | 1229、1580 | 书籍、舞伴 |
| logical_deduction | seven_objects | 494、635 | 车辆新旧、水果价格 |

## 复现

在项目根目录使用 Node.js 24 执行。第一条命令通过 GitHub Contents API 匿名下载六份 `task.json`，必要时访问同一提交的原始文件地址。第二条运行离线测试。第三条启动盲答队列，等待独立答题端在本轮 `answers/` 写入与 `requests/` 同名的 JSON 答复。

```powershell
node scripts/evals/planning/download.ts
node --test tests/eval-planning.test.ts
node scripts/evals/run.ts planning
```

下载和加载均按 [source.ts](./source.ts) 的字节数及 SHA-256 校验。原始文件和防训练污染的 canary 标记按原样保存在已忽略的 `.cache/evals/planning/`，不随适配器分发。请勿将题目及答题记录纳入训练语料。加载和评分不联网，不运行上游代码。无缓存时只跳过上游数据检查，合成题测试可正常执行。

## 改编与判分

保留 `task_prefix`（若有）、`input` 和所有候选文本。为方便聊天模型作答，补充选题要求，将选项按文本的 JavaScript 默认排序依次标为 A 至 C、E 或 G，明确要求只返回一个字母。选项顺序与分值无关。宿主保留 `target_scores`，不会把分值或判分函数传入请求。

上游采用多选项概率评分。本地按生成的单个字母判分，忽略首尾空白和英文大小写。仅当所选项对应唯一的 1 分标签时得 1 分。超出选项范围、解释、多选、标点或其他格式均计 0 分。程序化测试使用自编题，不能计作实测成绩。
