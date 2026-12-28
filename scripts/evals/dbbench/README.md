# DBBench 只读开发集

本评测检查智能体能否理解英文问题、调用查询工具并完整返回结果。取自 [THUDM/AgentBench 的 dev.jsonl](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/data/dbbench/dev.jsonl)，固定第 5、8、10、11、15、17、19、20 行，从 1 开始编号。8 题均标为 WikiSQL，覆盖计数、多个条件、空结果、求和、极值、平均值。筛选时已逐题根据表格复算，排除标签与表格冲突的题目。这是有目的的抽样，成绩仅描述这 8 题。

## 数据和复现

从仓库根目录执行以下命令。第一条仅下载数据，第二条运行离线回归测试，第三条启动盲答队列并等待独立答题端在 `answers/` 写入与 `requests/` 同名的 JSON 文件。

```powershell
node scripts/evals/dbbench/download.ts
node --test tests/eval-dbbench.test.ts
node scripts/evals/run.ts dbbench
```

下载器只请求同一提交的 GitHub API 或原始文件地址，校验后才写入 `.cache/evals/dbbench/dev.jsonl`。加载时再次校验。若无法联网，可将[同一提交的原始文件](https://raw.githubusercontent.com/THUDM/AgentBench/d1e4a10db08c87075c78972e48ecc182be03e2d5/data/dbbench/dev.jsonl)按原字节放在该路径。无缓存时，测试仍可用本地构造的样例检查调用链，实际题库拒绝运行。

| 项目 | 固定值 |
| --- | --- |
| 提交 | `d1e4a10db08c87075c78972e48ecc182be03e2d5` |
| 文件大小 | 188,018 字节 |
| SHA-256 | `eb941c58a7a5651357b19e46aa05070f6cd5a7d83ce70cefd24aa3581e1e1130` |

## 与原评测的差异

- [AgentBench 使用 MySQL 8](https://github.com/THUDM/AgentBench/tree/d1e4a10db08c87075c78972e48ecc182be03e2d5)。这里每题建立独立 SQLite 内存库，导入原表后开启只读。题库中的初始化脚本、示例和 SQL 均不执行。首轮只展示题目、表名、列名、工具定义和答题格式，标准标签留在宿主。
- 工具 `db_select` 仅支持单列检索、计数和数值聚合，每次最多 6 个条件，要求同时满足。列名映射到内部序号，运算符受枚举限制，值均绑定为参数。每次至多返回 16 个值并标明是否截断。文本等值匹配忽略 ASCII 大小写，数字识别千位逗号和末尾小数点，短横线统一为 `-`。
- 通过要求最终 JSON 数组和至少一次成功且未截断的实际查询结果均匹配原始 `label`。比较忽略顺序与英文大小写，保留重复项并统一数值表示。无匹配行用空数组。评分按本表上的结果进行，多种查询可能得到相同结果，无法据此证明查询语义在其他数据上也正确。
- 未覆盖写入、更新、任意 SQL 编写及完整测试集。不要将该成绩与官方榜单对比。程序化回归测试也不能计入独立答题成绩。

## 署名与许可

来源见 Liu 等人的 [AgentBench 论文附录 C](https://arxiv.org/html/2308.03688v3#A3) 及 Zhong、Xiong 和 Socher 的 [Seq2SQL 论文及 WikiSQL 数据说明](https://github.com/salesforce/WikiSQL)。AgentBench 仓库标明 [Apache-2.0](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/LICENSE)，WikiSQL 仓库标明 [BSD-3-Clause](https://github.com/salesforce/WikiSQL/blob/master/LICENSE)。[DBBench 数据目录](https://github.com/THUDM/AgentBench/tree/d1e4a10db08c87075c78972e48ecc182be03e2d5/data/dbbench)未列单独的数据许可。原始表格和标签仅在本地缓存，未随本适配器分发。
