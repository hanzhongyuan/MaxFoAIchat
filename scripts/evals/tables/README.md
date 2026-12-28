# TableEval 中文表格问答

考查答题者能否经由项目 Harness 读取当前题的表格、辨认表头和单位、按条件筛选数据并计算结果。从 2,325 条测试记录中人工选取八道具有唯一数值答案的中文单轮题。原表涵盖简体和繁体中文，每题使用不同的表格。作答前已独立查表或验算，确认八项标注与原表一致并固定题序。

## 数据来源

采用 [Zhu 等的 TableEval 论文](https://arxiv.org/abs/2506.03949) 和[作者仓库](https://github.com/wenge-research/TableEval/tree/67ee785c2ccd364892e021ccc3e32cd23fe6344d)公开的测试集。作者的[仓库许可](https://github.com/wenge-research/TableEval/blob/67ee785c2ccd364892e021ccc3e32cd23fe6344d/LICENSE)及[数据卡](https://huggingface.co/datasets/wenge-research/TableEval/tree/12a8eb64156e9fe28c74c07ef91ac0f652f24a8d)均标注 Apache-2.0。项目仅提交加载器、评测适配和测试，不随代码分发表格、题目及参考答案。

| 项目 | 固定值 |
| --- | --- |
| GitHub 提交 | `67ee785c2ccd364892e021ccc3e32cd23fe6344d` |
| 原始文件 | [data/TableEval-test.jsonl](https://github.com/wenge-research/TableEval/blob/67ee785c2ccd364892e021ccc3e32cd23fe6344d/data/TableEval-test.jsonl) |
| 文件字节数 | 30061624 |
| [作者公布的 SHA-256](https://huggingface.co/datasets/wenge-research/TableEval/blob/12a8eb64156e9fe28c74c07ef91ac0f652f24a8d/TableEval-test.jsonl) | `621931a1fe9d2fed6d7d910bb67070b08b0bf368b715f843911a062d33a4b0f5` |

## 复现

使用项目指定的 Node.js 24，在仓库根目录执行。

```powershell
node scripts/evals/tables/download.ts
node --test tests/eval-tables.test.ts
node scripts/evals/run.ts tables
```

准备脚本仅在缺少有效缓存时联网，匿名分段读取 GitHub 仓库中的固定文件。GitHub Contents 下载失败时再试同一提交的原始文件地址。校验通过后原子写入 Git 忽略的 `.cache/evals/tables/TableEval-test.jsonl`。正式加载时重新校验长度和 SHA-256。无需执行作者代码、安装依赖或调用外部模型。没有缓存时单元测试跳过真实数据校验，正式评测会提示先准备数据。

最后一条命令创建本轮评测目录。让独立答题者按轮次读取 `requests/` 内的 JSON 请求，向 `answers/` 写入同名文件。首轮先请求调用只读工具，收到数据后再交最终回答。汇总见本轮目录下的 `summary.md`。

## 样本与题序

| 原题 ID | 原表 ID | 结构 | 核查内容 |
| ---: | ---: | --- | --- |
| 34 | 143 | 层次 | 读取指定类别的环比变动 |
| 496 | 124 | 层次 | 交叉定位月份和关键词 |
| 1119 | 358 | 层次 | 按股东类型筛选并合计持股量 |
| 1129 | 271 | 简洁 | 计算两项排放浓度的比值 |
| 1131 | 463 | 简洁 | 按学历门槛筛选并合计人数 |
| 1134 | 381 | 简洁 | 按地区、物业类别及时间计算收入占比 |
| 1146 | 169 | 矩阵 | 计算指定年度月度指数的平均值 |
| 1156 | 452 | 垂直 | 计算指定年龄段占全年流失人数的比例 |

## 与原评测的差异

- 仅采用原始 `question_list` 的单个问题，附加读取工具、单位和作答格式要求。工具 `read_table` 不接收参数，只返回该题的 `context.context_markdown`，包含原表和随表上下文。答题者不能通过该工具查询别的题、读取文件或联网。原始消息、提示模板与参考答案留在宿主。
- 宿主核对本题成功读表的操作记录，再与 `golden_answer_list` 中的唯一标注比较。要求整个回答只有一个十进制数，容许首尾空白、全角数字及符号、规范的千分位、冗余零及题目指定的单位后缀。按十进制文本规范化后精确比较，不用浮点容差，不从解释中截取数字。比值、均值及计算所得百分数四舍五入到小数点后两位。第 1146 题按原表的百分数单位作答。
- 每题通过得 1 分，未成功取表、数值错误或格式不符均得 0 分。这里没有使用官方 SEAT 的模型抽取和分项 F1 评分。小样本结果仅描述这八题的工具使用与数值问答表现，不代表整套 TableEval 的分数。
