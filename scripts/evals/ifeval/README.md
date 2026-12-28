# IFEval 英文复合指令小样

本套评测从 Google Research 的 [IFEval 原始 JSONL](https://github.com/google-research/google-research/blob/e6890f85757dd84e27ca6df2dd30651dafad28e0/instruction_following_eval/data/input_data.jsonl) 中人工选出 8 道可简答的复合题，保留原始英文、换行、顺序和判分参数。原始题库有 541 题，Google 数据卡标明语言为英语，许可为 Apache-2.0。[Google 数据卡](https://huggingface.co/datasets/google/IFEval) · [仓库许可证](https://github.com/google-research/google-research/blob/e6890f85757dd84e27ca6df2dd30651dafad28e0/LICENSE) · [Zhou 等，2023](https://arxiv.org/abs/2311.07911)

## 运行

在项目根目录使用项目指定的 Node.js 24 环境。第一条命令下载公开数据，第二条命令离线运行测试，第三条命令启动共用答题队列。

```powershell
node scripts/evals/ifeval/download.ts
node --test tests/eval-ifeval.test.ts
node scripts/evals/run.ts ifeval
```

下载器匿名读取固定提交 `e6890f85757dd84e27ca6df2dd30651dafad28e0`。若直连原始文件失败，改读同一提交的 GitHub 文件页内嵌 JSON 中的原始行。只保留 8 条数据，不执行网页脚本或下载的代码。缓存文件 `.cache/evals/ifeval/selected.jsonl` 由 Git 忽略。文件按原始行顺序以 LF 结尾，SHA-256 为 `2f2e9d5106ff3037311dd168388896a2efc6dee8fa68fa6de799a3aaad63bc24`。下载和加载都校验摘要，评测过程中不会自动联网。

## 逐题复核

运行时 ID 为 `ifeval-` 加原始 key。任务消息保留原题，规则及判分参数留在本地。评分结果的 `details.key` 对应下表，`details.checks` 按原始顺序列出每条规则 ID、参数、通过与否及适用的实际计数。

| 原始 key | 题型 | 严格判分条件 |
| --- | --- | --- |
| 1107 | 两则笑话 | 无英文逗号，用六个星号分隔两段不同的非空内容 |
| 1305 | 名字列表 | 有 P.P.S 标记，正好 10 个列表项 |
| 136 | 原子核简介 | 正好 9 个列表项，少于 100 个词 |
| 1379 | 五行打油诗 | 至少 6 处星号强调，指定人名少于 2 次且至少出现 1 次 |
| 142 | 语言学笑话 | 两端为英文双引号，指定词出现至少 2 次，另一指定词存在 |
| 1508 | 狮子俳句 | 两个指定词都出现，无英文逗号 |
| 1705 | 职场邮件 | 有 P.P.S 标记，以指定短语结尾 |
| 3415 | 分类广告 | 少于 200 个词，指定词出现至少 3 次且少于 6 次 |

依据上游 [严格判分流程](https://github.com/google-research/google-research/blob/e6890f85757dd84e27ca6df2dd30651dafad28e0/instruction_following_eval/evaluation_lib.py#L69-L96)、[各项检查](https://github.com/google-research/google-research/blob/e6890f85757dd84e27ca6df2dd30651dafad28e0/instruction_following_eval/instructions.py) 和 [词数算法](https://github.com/google-research/google-research/blob/e6890f85757dd84e27ca6df2dd30651dafad28e0/instruction_following_eval/instructions_util.py#L117-L122)，用 TypeScript 独立实现样本涉及的 10 种规则。空白回答各项均失败。整题需全部约束通过，整题通过率分母为 8。另行统计指令通过率时，分母为 19，重复的规则 ID 也要分别计数。未完成题按失败计。

## 解释分数

- 本样本偏向英文短答、可程序判分的格式和词频约束。没有抽样中文题、长文题或需要语言检测的题目，未实现宽松模式。结果仅反映这 8 题的表现，不能外推到完整 IFEval 或评判中文能力。
- 沿用上游的实际判定方式。关键词按忽略大小写的子串匹配，词数按连续的字母、数字或下划线计数。星号与短横线均可表示列表项，附言标记可出现在正文中，结束语比较忽略大小写及外围双引号。极少数字符的分类可能因 Node.js 和 Python 所用 Unicode 版本而异。
- 判分不检验笑话是否好笑、知识是否正确、诗歌格律或邮件质量。需要评估内容时，应另行阅读原始回答。单测中的短字符串只用于验证边界，不参与真实评测。
