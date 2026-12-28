# CRUXEval-O 代码阅读小样本

[CRUXEval 项目](https://crux-eval.github.io/)和[论文](https://arxiv.org/abs/2401.03065)将给定 Python 函数和输入、预测返回值的任务称为 CRUXEval-O。[官方数据卡](https://huggingface.co/datasets/cruxeval-org/cruxeval)列出 test 共 800 条，许可为 MIT。版权归 Meta（2023），[上游许可](https://github.com/facebookresearch/cruxeval/blob/190faf16d175b5847b0af05d937872b1fb395942/LICENSE)的副本保存在 [LICENSE.cruxeval](./LICENSE.cruxeval)。

## 数据和复现

从 [facebookresearch/cruxeval 的原始 JSONL](https://github.com/facebookresearch/cruxeval/blob/190faf16d175b5847b0af05d937872b1fb395942/data/cruxeval.jsonl)读取。固定提交为 `190faf16d175b5847b0af05d937872b1fb395942`。文件长度为 186873 字节，SHA-256 为 `8368b81047dc5014e4caf5a2f97604eff7644e0ecd7415e3ceeb184bbc2e0c96`。

在项目根目录执行以下命令。仅第一步需要联网。若本地已有对应缓存，可从第二步开始。

```powershell
node scripts/evals/coding/download.ts
node --test tests/eval-coding.test.ts
node scripts/evals/run.ts coding
```

下载器只保存 `.cache/evals/coding/cruxeval.jsonl`。下载和读入时都校验文件长度和摘要。原始数据含答案，作答者只应读取评测器发出的请求。缺少缓存时测试跳过依赖原始数据的一项，评测命令则明确报错。

## 选题和计分

评测前按操作类型人工选题并固定 ID。只选输入明确、返回值可用字符串、整数或一维整数列表表示的函数，覆盖字符串切分与重组、列表插入与原地修改、下标访问和基本算术。题面逐字保留 `code` 和 `input`，将输入放入 `f(...)`。题目顺序如下。

| 原始 ID | 阅读要点 |
| --- | --- |
| `sample_41` | 反转与中间插入 |
| `sample_75` | 首次命中下标与负下标 |
| `sample_128` | 按下标分组与大小写转换 |
| `sample_158` | 遍历时删除列表元素 |
| `sample_185` | 嵌套循环中的交换 |
| `sample_201` | 提取数字字符并逆序拼接 |
| `sample_220` | 字符串切片、拼接与逆序 |
| `sample_575` | 重复扩展列表并求和 |

题目不提供工具。评测器只把代码当作字符串，不导入或运行上游程序，也不执行模型回复。每题一次提交，答对计 1 分。回复限 4096 个 UTF-16 代码单元，须为一个 JSON 值。整数采用十进制整数写法，字符串用双引号。参考列中的简单 Python 单引号字符串只在本地去掉外层引号。比较时保留类型、大小写、字符串内部空格、列表顺序和重复项。调用工具、缺答、额外解释和代码围栏均计 0 分。

本组 8 题只占原集的 1%，每题影响 12.5 个百分点。选题偏向可直接判分的短函数，排除了元组、字典等返回类型。自定义提示词和严格的 JSON 格式会将部分推理正确但格式不同的回复判错。公开题也可能已进入模型训练数据。结果只适合观察同一流程下这些题的表现，不能用来估算完整题库得分、与官方榜单直接比较或衡量工程编程能力。
