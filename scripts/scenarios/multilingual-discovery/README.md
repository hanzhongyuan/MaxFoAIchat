# BFCL Live 多语工具查找

首轮[逐题结果与失分原因](../../../artifacts/multilingual-discovery/run-1o2AZk/summary.md)已通过回放核对。业务调用通过 9/12，终答复核通过 10/12，两项同时通过 8/12。全部题都查询了目录，计入目录操作的严格分为 0/12。9 道有目标工具的题中，默认检索直接用用户原句命中 2 道，用代答者首次查找词命中 7 道，允许多次查询后命中 9 道。

[Berkeley 的 Live 数据说明](https://gorilla.cs.berkeley.edu/blogs/12_bfcl_v2_live)介绍了多语种用户投稿及筛选方法。本组从 [BFCL V4 固定版本的公开数据](https://github.com/ShishirPatil/gorilla/tree/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data)选取原始请求，沿用数据页标注的 Apache-2.0 许可。七个文件的来源、字节数和 SHA-256 见 [source.ts](source.ts)。下载只读取 JSON，不执行仓库代码。

## 题目与边界

四个 Live 分组有 1,977 份请求。人工选择 12 道仅含单条用户消息、参数为标量且无需真实外部调用的题。按原文判断为中文 6 道、韩语 3 道、越南语 2 道、德语 1 道。与本地非实时 BFCL 四组 840 题逐一排除相同 ID 和规范化相同题干。冻结前还在 scripts、docs、artifacts、tests、src 查找 12 组 ID 和原文，排除本目录，无命中。不同题目可有相同签名。公开语料可能出现在模型训练集中。

| 编号 | 原始 ID | 语言 | 核对事项 |
| --- | --- | --- | --- |
| q01 | live_multiple_2-1-0 | 越南语 | 两个近名叫车函数，按描述和参数区分 |
| q02 | live_multiple_197-89-0 | 中文 | 客户名和工单优先级 |
| q03 | live_multiple_16-4-8 | 韩语 | 专用新闻搜索与普通网页搜索 |
| q04 | live_parallel_multiple_1-1-0 | 中文 | 两座城市，各自使用公制 |
| q05 | live_multiple_22-4-14 | 韩语 | 网页搜索、文本格式和最多十条 |
| q06 | live_irrelevance_874-359-0 | 中文 | 缺少天气查询地点 |
| q07 | live_multiple_7-3-2 | 中文 | 指定工作空间及基准分支 |
| q08 | live_irrelevance_283-65-0 | 中文 | 询价工具无法下单 |
| q09 | live_multiple_235-106-1 | 德语 | 整数、浮点数、字符串和坐标赋值 |
| q10 | live_parallel_multiple_2-2-0 | 韩语 | 两项家电指令，第二项与源枚举冲突 |
| q11 | live_irrelevance_109-6-0 | 越南语 | 叫车工具不能查河内天气 |
| q12 | live_parallel_0-0-0 | 中文 | 一项工具，两座城市 |

三道双调用题检查多项独立操作。它们没有前一步返回值驱动下一步的业务依赖。软件仍需多轮完成查找、加载、调用、读取回执和回复。同题没有完全相同的函数名，近名或同后缀的工具可能有不同参数。原始题干不翻译，统一追加英文模拟说明。函数名中的点映射为下划线，继承 callmix 的类型映射，额外保留所有原始 enum。每次模拟执行只返回已记录标志。业务内容不连网，不产生叫车、支付、设备控制或创建工作空间等真实副作用。

## 盲答与判分

首次运行 [run-1o2AZk](../../../artifacts/multilingual-discovery/run-1o2AZk/) 在发题前写入[计划](../../../artifacts/multilingual-discovery/run-1o2AZk/plan.json)，SHA-256 为 `36972345442fc7ac3ebc1a4bbd1f612cd49d75d1b2858fcaaca6eb6494ea9f43`。三名代答者不继承主持者对话，分别顺序处理 01/04/08/10、02/05/06/07、03/09/11/12。每轮只获准读取 requests 的当前文件并独占新建 outbox 下的同名答复。上下文隔离依靠新对话和协作约定，同一组不同题仍可能保留前题记忆。哈希只能核验记录一致性。

宿主 [runEvaluation](../../evals/engine.ts) 使用内存 SQLite，运行 AgentLoop、ModelManager 和 ToolManager。模型传输由进程内适配器接管。每题首轮只有 find_tool。目录用项目内置中英文近义词表与 BM25，词表 890 词、172 维。无词向量时可回退词法排序，空串能列出当前授权候选。单题最多 12 轮、48 次操作，活动预算 20 分钟。模型请求中没有原始题号、分类、候选总数、参考调用或评分条件。

严格分对完整账本执行 [callmix 判分](../../evals/callmix/index.ts)，查询与加载均计入总调用数。业务分只排除经宿主验证的目录操作，其余每次调用都必须成功，有唯一回执，并按名称及参数与参考调用一一无序匹配。无适用工具时要求零业务操作。另按冻结条件人工检查终答语言、实际帮助和模拟边界。调用分不会因终答自然或事实近似而改变。采用本地评分器，未运行[官方 Python AST 评分器](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py)，结果不能换算为官方排名。

## 复核

在仓库根目录使用 Node.js 24 及项目依赖。已有本地缓存时全程离线。缺少来源文件时可先运行 `node scripts/scenarios/multilingual-discovery/source.ts --download`，旧版四组题面缓存见 [callmix](../../evals/callmix/README.md)。

~~~powershell
node scripts/scenarios/multilingual-discovery/run.ts --verify run-1o2AZk
node scripts/scenarios/multilingual-discovery/retrieval.ts run-1o2AZk
~~~

第一条命令核对冻结计划、源文件、评分反例、收发时序、请求和答复摘要、操作唯一性、回执归属及文字复核摘要。逐轮在全新的 AgentLoop 回放已收答复，回放生成的新 ID 与原 ID 分开验证。第二条命令用 ToolManager 对录得的查询分别进行词法和默认检索，对照原始返回顺序并检查业务工具均在调用前加载。另试直接检索用户原句，供事后定位。回放和检索对照均不新增盲答样本。

独立重测可运行 `node scripts/scenarios/multilingual-discovery/run.ts --freeze`，用新生成的目录名执行 `node scripts/scenarios/multilingual-discovery/run.ts --start 目录名`。每轮在 outbox 对应文件独占写入 UTF-8 JSON，调用用 `{"calls":[{"name":"工具名","args":{}}]}`，终答用 `{"answer":"正文"}`。不可预写后续答复，主持者不要将本说明、计划、参考数据或其他题目发给代答者。
