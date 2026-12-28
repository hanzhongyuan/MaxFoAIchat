# CRUXEval-O 代码阅读补充样本

这组题检查相同提示词和评分器在另外 8 个 Python 函数上的表现。数据来自 [CRUXEval 的 test 集](https://huggingface.co/datasets/cruxeval-org/cruxeval)，使用 [Meta 公开的原始 JSONL](https://github.com/facebookresearch/cruxeval/blob/190faf16d175b5847b0af05d937872b1fb395942/data/cruxeval.jsonl)，版权归 Meta（2023）。[MIT 许可原文](../coding/LICENSE.cruxeval)随原评测保留。

## 离线复现

直接复用 [coding 的数据读取器](../coding/source.ts)。它会在读取 `.cache/evals/coding/cruxeval.jsonl` 时检查 186873 字节的文件长度及 SHA-256 摘要 `8368b81047dc5014e4caf5a2f97604eff7644e0ecd7415e3ceeb184bbc2e0c96`。缺少缓存时依赖源数据的测试会跳过，评测会报错。缓存准备方法见 [coding 说明](../coding/README.md)。

```powershell
node --test tests/eval-codetransfer.test.ts tests/eval-coding.test.ts
node scripts/evals/run.ts codetransfer
```

运行后，作答者只读取分配给自己的 `requests/NNNN-01.json` 中的 `messages` 和 `tools`。每题独立推断一次，将完整回复作为 `answer` 字符串写入 `answers/` 下同名文件。作答者不得查看缓存、测试和评分文件或用工具求解。评测器只处理文本，不导入或执行题目代码或提交的回复。

## 选题方法

1. 从 800 条记录排除 [coding](../coding/index.ts) 已用的 8 个 ID。要求代码匹配正则 `\b(?:for|while) `，输入列长度最多 100，输出列长度介于 2 和 100。长度均按原始字段的 UTF-16 代码单元计。
2. 仅保留 [原评分器](../coding/index.ts) 能解析且原始输出字段未逐字出现在题面中的记录。下表中列表的输出以 `[` 开头，字符串以单引号开头，整数只含十进制数字。
3. 按下表顺序各取一条尚未选用的记录。代码须包含指定文本，且返回类型符合表中条件。优先取输入较长者，长度相同时优先取代码较长者，再按原文件顺序取首条。[抽样测试](../../../tests/eval-codetransfer.test.ts)独立从原文件重建题号并检查每道题的消息。

| 顺序 | 代码包含 | 返回类型 | 原始 ID | 阅读要点 |
| --- | --- | --- | --- | --- |
| 01 | `.insert(` | 整数列表 | `sample_444` | 先连续取出元素再按下标插入 |
| 02 | `.remove(` | 字符串 | `sample_112` | 遍历中删除首个匹配值 |
| 03 | `.rindex(` | 整数列表 | `sample_129` | 从右查找并截短文本 |
| 04 | `.swapcase(` | 字符串 | `sample_113` | 对指定位置切换大小写 |
| 05 | `.translate(` | 字符串 | `sample_671` | 创建和应用字符映射 |
| 06 | 两边各带一个空格的 `in` | 整数 | `sample_640` | 在后缀中查找重复字符并累加 |
| 07 | `.pop(` 且含后带空格的 `while` | 整数列表 | `sample_545` | 循环索引与列表长度同时变化 |
| 08 | `.find(` | 字符串 | `sample_167` | 查找计数后批量替换 |

## 计分与适用范围

请求只用 `codetransfer-01` 至 `codetransfer-08` 作为编号。题面原样保留 `code` 和 `input`，把输入放入 `f(...)`。与 coding 相同，每题仅接受一个 JSON 值，长度上限为 4096 个 UTF-16 代码单元。字符串须用双引号，数值须为十进制安全整数，列表须为一维整数数组。参考列中无转义的单引号字符串仅在评分端去掉外层引号。值和类型都一致得 1 分，字符串中的空格和大小写、列表中的顺序和重复项均参与比较。调用工具、遗漏、附带解释、代码围栏或其他格式错误得 0 分。

这是按操作类型和输入长度挑选的公开题，每题占 12.5 个百分点。没有与 coding 重用题号，仍可能与模型训练数据重叠。该结果仅描述这 8 题的逐题首次提交情况，无法直接估算全部 800 题的成绩或工程编程能力。
