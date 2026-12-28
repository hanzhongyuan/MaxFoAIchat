# DBTransfer 查询留出组

本组使用 [AgentBench DBBench 开发集](https://github.com/THUDM/AgentBench/blob/d1e4a10db08c87075c78972e48ecc182be03e2d5/data/dbbench/dev.jsonl)中的 6 道英文原题及其原表。留出仅指题目未进入本项目的 [DBBench](../dbbench/README.md) 和 [DBHard](../dbhard/README.md) 两组，无法排除模型训练时见过公开数据。这里记录的抽样和对照信息只供评测者使用。答题端只应接收运行器发出的当轮请求。

## 固定抽样

先排除前两组用过的题目和所有写入题。按原文件行号从 1 开始计数，剩余查询为 1、2、4、12、13、14、16、18。核对原表时，第 1 行缺少问题所指的日期记录，第 12 行的全表最大面积对应另一地名。两题均排除。保留其余 6 题，按原顺序固定下来，未依据模型表现筛题。

- 第 2、4 行检验从复合文本提取姓名、按名称查出单个属性。第 2 行沿用标签对昵称所在单元格的解释，取首行姓名。
- 第 13、14、18 行检验带条件的最小值、最大值和空结果。第 14 行问法可理解为询问哪场比赛，原标签采用观众数，因此全组统一要求极值题返回指标值。第 18 行以题面严格小于为准，参考 SQL 使用了不同条件。
- 第 16 行是余下唯一的求和题，保留它以检查计数与求和的区别。按题面和原表，符合条件的记录只有 1 条，对应的达阵奖励积分合计为 5。原标签为 `1.0`，恰好等于行数。这里无法确定错标原因。主分按原表复算，另行保留原标签对照。其余 5 题的复算结果与原标签一致。

剩余原题没有独立的行计数、去重或分组统计题。所有非空问题均只匹配一行，不能据此推断多行聚合能力。原表可能包含重复表头、补充行或歧义文本，本组不删改原始记录。

## 数据和运行

共用 [DBBench 数据加载器](../dbbench/source.ts)，检查提交 `d1e4a10db08c87075c78972e48ecc182be03e2d5` 的原文件 `.cache/evals/dbbench/dev.jsonl`，长度 188,018 字节，SHA-256 为 `eb941c58a7a5651357b19e46aa05070f6cd5a7d83ce70cefd24aa3581e1e1130`。原表和标签只在本地缓存中。缺失或校验不通过时拒绝正式运行。缺缓存时，仅依赖原题的回归测试跳过。

在仓库根目录执行以下命令。已有合格缓存可跳过第一条。最后一条启动独立答题队列，收发方式见[评测说明](../README.md)。

```powershell
node scripts/evals/dbbench/download.ts
node --test tests/eval-dbtransfer.test.ts
node scripts/evals/run.ts dbtransfer
```

本组含 WikiTableQuestions 和 WikiSQL 来源的样本。来源与许可说明见 [AgentBench 数据目录](https://github.com/THUDM/AgentBench/tree/d1e4a10db08c87075c78972e48ecc182be03e2d5/data/dbbench)、[WikiTableQuestions](https://github.com/ppasupat/WikiTableQuestions) 和 [DBBench 组的署名与许可](../dbbench/README.md#署名与许可)。本地适配器不分发源数据。

## 评分

1. 每题使用独立的[内存表](../dbhard/table.ts)，仅向答题端注册结构化查询工具 `db_select`。工具最多同时应用 6 个筛选条件，列表最多返回 16 个值。原题 SQL、示例、初始化指令和模型提交的代码均不执行。题号映射、私有表、评分条件、标签和复算结果均不写入请求。工具回执只返回被查询的数据。
2. 至少一次成功查询必须读取目标字段，带有题目要求的条件，且结果完整。查询可以直接使用相应聚合，也可完整列出符合条件的原值后自行计算。检查所有成功读取的参数、结果和顺序是否与本题私有记录相同。只查了别的对象或用行数代替求和，即使数值碰巧正确也不给分。条件按字段、操作符和标准化值比对，可能拒绝等价的改写。
3. 最终答复须是 JSON 数组。数值沿用 [DBBench 转换规则](../dbbench/query.ts)，支持千位逗号和小数表示。文本按转换后的值精确匹配。空结果只接受 `["none"]`，与零、空数组和空白答复区分。
4. 每题的 `score.details` 中，`queryMatch` 表示证据合格，`recomputedAnswerMatch` 表示答复符合表格复算，`originalLabelMatch` 表示答复符合原标签，`labelsAgree` 比较原标签与复算值。两种答案判断使用相同的本地比较规则。只有前两项同时成立才通过。原标签匹配仅作对照，不会给第二次得分机会。

本地评测未运行官方 MySQL 环境或完整官方评分器。结果只适用于这六题和上述规则。[程序化对照](../../../tests/eval-dbtransfer.test.ts)与独立首轮盲答分别记录。
