# DBHard 留出组

本组从 [AgentBench DBBench 开发集](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/data/dbbench/dev.jsonl)选取 8 道原题。按本地顺序对应原文件第 6、31、3、47、7、25、50、9 行，从 1 开始编号。与[首批 8 题](../dbbench/README.md)无交集。“留出”仅指未参加本项目首批 DBBench 评测，无法排除模型训练时见过公开数据。样本有目的地覆盖多行计数、日期与文本匹配、严格边界、带格式的整行录入和多列多行更新。难度未经统计标定。

## 复现

在仓库根目录运行。已有缓存可跳过第一条，后两条只使用本地数据。最后一条启动独立答题队列。

```powershell
node scripts/evals/dbbench/download.ts
node --test tests/eval-dbhard.test.ts
node scripts/evals/run.ts dbhard
```

[共用加载器](../dbbench/source.ts)核验提交 `d1e4a10db08c87075c78972e48ecc182be03e2d5` 的 188,018 字节原文件，SHA-256 为 `eb941c58a7a5651357b19e46aa05070f6cd5a7d83ce70cefd24aa3581e1e1130`。缺失或校验失败时，正式加载会报错。缺缓存时只有依赖原题的回归测试跳过。原表及答案留在本地缓存。

答题端只读本轮请求并提交调用或最终答复。题号映射、缓存、测试、源码与评分记录均留给评测端。所有题统一提供 `db_select`、`db_insert`、`db_update`，工具定义只随表头变化。每题私有字符串数组模拟表，不执行原始 SQL、初始化脚本或模型提交的代码，不连接文件、外部模型或实际数据库。插入必须给出全部字段，更新必须指定条件。查询最多 6 个条件，最多返回 16 个值。检索保留原文，等值筛选沿用首批的数字及短横线处理，另支持忽略大小写的子串匹配。

## 评分范围

- [官方任务](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/task.py#L55-L60)对查询采用 `label`，对变更采用 `answer_md5`。本地额外核对成功调用的参数、结果和顺序与当前题私有记录一致。仅凭文字声明或其他题的记录无法得分。
- 查询必须保持原表不变，最终 JSON 数组和至少一次未截断的查询结果均须匹配标签。工具返回空列表时按无结果标记转换，提交时使用 `["none"]`。依据[官方比较器](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/result_processor.py#L21-L72)，单项或多项纯数字按绝对误差 ≤ 0.01 逐项消耗匹配，保留重复次数。其余按区分大小写的文本集合比较，保留不同横线。按[原处理顺序](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/result_processor.py#L112-L152)处理引号、百分号、逗号及特殊值。`["none"]` 可与 `[0]` 相等，`[]` 与两者不同。仅支持扁平 JSON 数组及常规十进制数字，不解析 Python 字面量、元组或表达式。相同结果并不能证明筛选语义完全正确。
- 变更题只检查非空确认和最终表。按[原表初始化](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/task.py#L228-L248)逐格保留文本，按[原摘要规则](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/src/server/tasks/dbbench/result_processor.py#L77-L109)将每行用逗号拼接，取其 MD5 前 5 个十六进制字符，排序后再用逗号拼接并计算 MD5。逗号、空格、大小写和横线都可能影响计分。该摘要仅供兼容原评测，不能证明两表逐格完全一致。
- [回归测试](../../../tests/eval-dbhard.test.ts)逐题独立检查。查询按题意检索原表后直接核对原标签，变更只在测试中将参考语句的文字常量提取为结构化参数，核验最终表摘要。部分原始参考 SQL 的列名或条件与表格不符，例如第 6 行的参考语句筛选登记名称，题意对应市镇字段，按市镇复算可得到原标签。保留原题和标签，不将这些参考 SQL 当作判题依据。

结果只描述本地结构化工具下的 8 题。未运行官方 MySQL 环境，也未评测任意 SQL 编写。程序化回归与独立首轮盲答分开记录。来源、许可与数据缓存方式见[首批说明](../dbbench/README.md)和 [AgentBench 数据目录](https://github.com/THUDM/AgentBench/tree/d1e4a10db08c87075c78972e48ecc182be03e2d5/data/dbbench)。
