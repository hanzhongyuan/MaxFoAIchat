# IFEval 复合指令追加首测

沿用 [Google Research 固定提交](https://github.com/google-research/google-research/blob/e6890f85757dd84e27ca6df2dd30651dafad28e0/instruction_following_eval/data/input_data.jsonl) 和项目的 [严格评分器](../../evals/ifeval/score.ts)。[官方数据卡](https://huggingface.co/datasets/google/IFEval) 标注 Apache 2.0 许可。

本次直连 GitHub 失败，改用浏览工具读取同一提交的原始 JSONL。按题号合并跨页的记录，去除网页行号并用空格接回显示折行。共辨识 541 个不同题号。用项目 verifiedSamples 校验其中原 8 道题，SHA-256 与项目固定值相符。追加 12 题单独计算 SHA-256，两个摘要均见 data.ts。未对整个上游文件作字节级校验。

排除既有 8 道实测题后，人工选择不需要外部工具的日常写作题。按原文件顺序登记，每连续两题分给一个独立、未继承历史的答题者。项目 runEvaluation 通过 AgentLoop 和 ModelManager 生成消息，createQueue 交付请求并收取首答。没有调用外部模型 API。只统计可自动判断的 26 项条件。所有条件都通过才计整题通过，缺答按全错计。

| 原始编号 | 计分条件 |
| ---: | --- |
| 1069 | 两个关键词同时出现，至少 500 词，无英文逗号 |
| 1237 | 至少三处星号强调，包含指定词 |
| 1325 | 首尾英文双引号，正好八个列表项 |
| 1825 | 无英文逗号，包含附言标记，包含全部五个关键词 |
| 1897 | 至少十处星号强调，无英文逗号 |
| 19 | 至少 600 词，少于 701 词，两个界限分开计分 |
| 2380 | 正好四个列表项，无英文逗号 |
| 260 | 两个关键词同时出现，少于 50 词 |
| 2909 | 至少六处星号强调，至少 300 词 |
| 3084 | 无英文逗号，指定短语收尾 |
| 3287 | 六个星号分隔两份不同的非空答文，合计至少 300 词 |
| 349 | 至少三处星号强调，少于 40 词 |

原题文字还有未被官方条件编码的要求。例如 1825 的判分参数没有检查项目符号或附言所在位置。分数不涵盖事实、文体及内容质量，不能外推到全量题库。

## 复核已有结果

在仓库根目录运行 `node scripts/scenarios/ifeval-challenge/run.ts verify`。只读校验登记文件、题目、时间顺序、消息、请求和首答摘要，重新计算评分并比对结果。不会再次发题。核验需要当次的源码、历史汇总、原八题缓存和追加题缓存。首轮登记在 `artifacts/ifeval-challenge/plan.json`，汇总在同目录的 README.md。

## 在新工作区复现流程

1. 准备原题缓存和历史评测汇总。若没有追加缓存，运行 `node scripts/scenarios/ifeval-challenge/data.ts` 匿名下载，校验后仅写入 `.cache/ifeval-challenge/selected.jsonl`。此命令需要网络可访问原始文件。
2. 在尚无本次登记的工作区运行 `node scripts/scenarios/ifeval-challenge/run.ts run`，程序先写入不可覆盖的登记文件，再输出队列目录并等候答复。
3. 每位答题者只读取分配到的两份 requests 下的请求，逐题按消息作答并在 answers 下创建同名 JSON 文件，只含字符串字段 answer。已登记的工作区禁止重新派题。
