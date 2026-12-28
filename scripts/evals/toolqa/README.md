# ToolQA 论文实验比较

这组评测检查智能体能否查找论文、逐篇读取实验记录、比较分数并准确返回方法名。固定抽取 ToolQA 的 SciREX Hard 子集 5 题。每题要求实际调用工具，至少读两篇论文。

## 运行

在仓库根目录使用项目所需的 Node.js 24 版本执行以下命令。

```powershell
node scripts/evals/toolqa/download.ts
node --test tests/eval-toolqa.test.ts
node scripts/evals/run.ts toolqa
```

仅准备脚本在缺少有效缓存时联网下载数据。原文件留在 Git 忽略的 `.cache/evals/toolqa/`。加载器会再次核对大小和 SHA-256，缺失或损坏时停止。测试中的确定性应答器只验证评测流程，正式评测通过独立队列收集盲答。缺少缓存时，单元测试仍运行，原题集成测试会跳过。

## 数据版本与许可

- [Zhuang 等，ToolQA，NeurIPS 2023](https://proceedings.neurips.cc/paper_files/paper/2023/hash/9cb2a7495900f8b602cb10159246a016-Abstract-Datasets_and_Benchmarks.html) 的 [SciREX Hard 原题](https://github.com/night-chen/ToolQA/blob/acf55534d6dcd81df84df7b5d01ebdd14508367a/data/questions/hard/scirex-hard.jsonl) 含 100 道题及答案。固定提交 `acf55534d6dcd81df84df7b5d01ebdd14508367a`，采用 [Apache-2.0](https://github.com/night-chen/ToolQA/blob/acf55534d6dcd81df84df7b5d01ebdd14508367a/LICENSE)。
- [Jain 等，SciREX，ACL 2020](https://github.com/allenai/SciREX/tree/7daad660fe94f504433590b7a781cfabe1e179c6) 发布的 [原始标注包](https://github.com/allenai/SciREX/blob/7daad660fe94f504433590b7a781cfabe1e179c6/scirex_dataset/release_data.tar.gz) 对应提交 `7daad660fe94f504433590b7a781cfabe1e179c6`，仓库采用 [Apache-2.0](https://github.com/allenai/SciREX/blob/7daad660fe94f504433590b7a781cfabe1e179c6/LICENSE)。缓存不随本项目分发。

| 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| scirex-hard.jsonl | 17418 | `e8a75061c877b33796efb334f54c527f80d18a85b27bd135e5867d0bdc70e9d2` |
| release_data.tar.gz | 7318844 | `05165985c20a969609b9a088039d2a4b0c5a78d20d3635800210b78d42116839` |

脚本在内存中解压校验过的语料，按固定 TAR 字节区间读取 train、test、dev 三份 JSONL，共 438 篇论文、2,148 条实验关系。只保留文章标识和 `n_ary_relations`，不解包到磁盘，不执行上游代码。换版本时需同时核对文件指纹、成员区间和样本依据。

## 抽样与判分

人工选取五道要求比较最高分的原题，覆盖不同任务、百分数和小数。每题的全部候选分数单位一致，最高值唯一。加载时独立计算最高值，若与原答案不符则停止，不替换标准答案。

| 原题 ID | 任务 | 论文数 | 实验条数 |
| --- | --- | ---: | ---: |
| hard-scirex-0002 | 语义分割 | 4 | 4 |
| hard-scirex-0003 | 链接预测 | 2 | 2 |
| hard-scirex-0006 | 视频超分辨率 | 3 | 4 |
| hard-scirex-0032 | 节点分类 | 5 | 5 |
| hard-scirex-0085 | 问答 | 3 | 6 |

题干沿用原文，附加查证和回答格式说明。根据题干的任务、数据集和指标在全部关系中精确匹配，保留所有匹配方法，保持语料顺序。每题独立创建两个只读工具，不能访问网络、文件系统或外部程序。

1. `find_papers` 接收 task、dataset 和 metric，返回论文标识及各自的实验条数。标识取原文档 ID 前 8 位，已校验唯一性。
2. `read_results` 根据 paper 读取一篇论文的匹配方法和原始分数。它不接收任意查询语句。索引、工具定义和返回值都不标记正确答案。
3. 评分器检查本次运行中的成功检索和随后的全部论文读取记录，核对参数与输出。最终答案去除首尾空白后须与原始方法标识完全一致。两项均满足得 1 分，否则得 0 分。

本地适配以结构化标注检索替代论文全文向量检索，额外要求读取所有相关论文并精确回答。这五题集中测量跨记录比较，结果只适用于本子集，不能据此推断 ToolQA 整体表现或直接与原论文成绩比较。
