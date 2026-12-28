# ToolQA Coffee Hard 的八道历史表格题

本组检验根据日期查询历史表格、选取统计量、合并分块统计并按指定格式回答的能力。[本机结果与复核记录](../../../artifacts/toolqa-extra/README.md)保留全部首轮题目。测试仅使用本机只读表格，未调用交易服务或付费模型。

## 来源与限制

[ToolQA 官方说明](https://github.com/night-chen/ToolQA)列出 130 道 Coffee Hard 题和 5,746 行咖啡日价。[原题](https://github.com/night-chen/ToolQA/blob/acf55534d6dcd81df84df7b5d01ebdd14508367a/data/questions/hard/coffee-hard.jsonl)和[生成规则](https://github.com/night-chen/ToolQA/blob/acf55534d6dcd81df84df7b5d01ebdd14508367a/dataset_generation/hard_questions/hard_coffee.ipynb)固定在同一个 [Apache-2.0 许可提交](https://github.com/night-chen/ToolQA/blob/acf55534d6dcd81df84df7b5d01ebdd14508367a/LICENSE)。生成笔记只作文本核对，从未执行。

上游列出的 [Kaggle 日价表](https://www.kaggle.com/datasets/psycon/daily-coffee-price)匿名访问返回 403。本轮使用[注明同一 Kaggle 来源的公开副本](https://github.com/jihli/Time-Series-Analysis-Coffee-Price-Prediction-Between-2000-and-2022)，覆盖 2000-01-03 至 2022-06-03，共 5,683 个不同日期，少于上游所列行数。没有验证完整原表的逐行一致性或副本的再分发许可，仅在本地使用。上游代码许可不自动涵盖这张表。

本机缓存位于 `artifacts/toolqa-extra/sources/`，三个文件名、固定网址、长度和 SHA-256 见 [source.ts](source.ts)。迁移时使用有权访问的同版文件。程序仅离线核验，缺失或哈希不符会停下。不要分发本机原始数据、题库及队列。

## 选题和判定

[history.ts](history.ts)读取四次历史队列的摘要和题目首行，按上游 ID 与去除标点、空格和大小写差异后的题干去重，共排除 19 道旧题，包含之前的 SciREX 挑战组。这里的留出只针对本项目历史记录。无法证明公开问题从未出现在模型训练中。

预选 8 种统计任务。每类限定起止日均有记录，取区间内日记录最少的一题，相同长度取较小题号。这使题组偏向短区间。入选题的首尾日期均按原题计入，按历史表格复算若与官方标签不符即停止。公式、题号、分组和源文件指纹在首次发题前冻结。

[run.ts](run.ts)使用已有 AgentLoop、工具目录和[文件队列协议](../../evals/README.md)，每题上限 12 轮、48 次调用。提交给答题端的第一条消息保留原英文问题，补充两个工具名称、必要的统计口径和回答格式。首轮仅展示目录工具。答题端需按需加载业务工具，打开准确的起止日期，随后对全部数据块选用相应的列和统计操作。每块上限为 128 行或全区间行数除以 3 向上取整，两者取小。每次返回分块统计，不返回整段结论。均值应使用总和与观测数。隔日涨跌以区间内上一条记录为准，跨块时保留前一条，首日无比较值。

[评分器](case.ts)检查实际打开记录、各块参数、输出和相符的操作回执。最终答案仅去除首尾空白，与原标签严格比对。错误或未完成计零分，首轮全轨迹分和仅业务分均以八题为分母。四名代答者各答两道题，分组为 1 与 6、2 与 8、3 与 4、5 与 7。文件队列能检查消息内容和调用轨迹，无法证明账户级别的阅读隔离。

## 复核

在项目根目录使用 Node.js 24 运行下列只读命令。保留历史队列、同版引擎和首轮缓存。

```powershell
node scripts/scenarios/toolqa-extra/verify.ts round-T2UxJ8
```

[复核脚本](verify.ts)核对发题前冻结清单，逐轮比对已保存消息、工具可见性、答复、回执和得分，并用[独立 SQLite 计算](reference.ts)从日价恢复整段答案与每块统计。复核在内存里模拟错误答案、遗漏数据块、回执不符等反例，不发送模型请求。首次生成审计文件时在命令末尾加 `--save`，仅允许新建。后续只读复核要求归档哈希和计算结果都一致。

首次队列由 `node scripts/scenarios/toolqa-extra/run.ts` 启动。若已有冻结记录，该命令会停止，防止重复运行覆盖首轮。该组只反映已指定工具、附加口径和本地短区间样本下的表现。
