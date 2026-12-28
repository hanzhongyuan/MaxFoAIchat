# LongMemEval 留出对照

[逐题报告](../../../artifacts/lme-holdout/README.md)记录 24 题检索和 12 题三种策略的独立首答。数据及答卷只在本地。场景没有修改宿主源码、历史分数或全局设置。

[生产接口与基准边界](session-boundary.md)说明这项测试如何利用数据集的会话坐标补查已确认记忆，以及为什么不能据此读取项目复盘原话。独立封装可用 `node --test scripts/scenarios/lme-holdout/session-fixture.test.mjs` 验证。

## 复核本轮

在仓库根目录使用 Node 24.19.0 和内置词表，保持 MAXFO_VECTORS_FILE 为空。沿用本地 .cache/longmem/longmemeval_oracle.json、旧检索抽样登记、[既有格式评分](../../../artifacts/verification/longmem-pairs-v2/formats.mjs)以及 artifacts/lme-holdout 下的本轮文件。以下命令都不写入答卷、不联网、不派新题。

```powershell
node scripts/scenarios/lme-holdout/audit-packets.mjs
node scripts/scenarios/lme-holdout/verify.mjs
node scripts/scenarios/lme-holdout/tables.mjs
```

1. [audit-packets.mjs](audit-packets.mjs) 核对不可替换的[计划](../../../artifacts/lme-holdout/plan.json)、原始数据、题族及本地依赖。逐题重建已确认记忆，分别核对默认 lookup、完整排序和每条渲染字符数。再用实际产品链路重新组装 96 个报文，逐项核对内容和摘要，在答复前终止进程内传输。最后重算[覆盖统计](../../../artifacts/lme-holdout/coverage.json)。共 84 种不同报文。
2. [verify.mjs](verify.mjs) 默认复核 run-ZNm9vy。它核对 36 个请求、4 份实收答卷、分组、收发时间、首答摘要和独立任务标识。只用原首答重放整条 AgentLoop，核对请求以及去除每次随机分配标识后的记录，再按 [score.ts](../longmem/score.ts) 和 [assessment.ts](../longmem-fresh/assessment.ts) 重算[配对分数](../../../artifacts/lme-holdout/run-ZNm9vy/report.json)。
3. [tables.mjs](tables.mjs) 根据固定摘要的首答报告和重算的检索统计重新生成 Markdown，在内存中整篇比对。

[冻结计划](plan.ts)在筛选时丢弃新题的参考和标签。排除原始 longmem、additional、unseen、fresh、120 道压力题及另 100 道已登记题，也排除两批压力测试的干扰会话。全量史料只用于生成候选，不将数据集题号、参考或证据标注发给答者。24 道题中预先指定 12 道进行盲答，单会话、双会话、至少三次会话各 4 道，逐题轮换 4 个读者。每人各见 3 道默认、3 道补用户、3 道扩 K，没有同题重复。

[retrieve.mjs](retrieve.mjs) 在读新题证据前记录所有报文摘要。三组共用内置向量、k=5 余弦加权和完整默认前缀。补用户组按会话时间和轮次追加已命中会话中其余用户发言。扩 K 组在逐题相同字符上限里沿原始排序取最长完整前缀，另保留再放一条的敏感性检查。[coverage.mjs](coverage.mjs) 将未标注占比作为噪声代理，同时单列缺失轮、标注会话、部分送达与未花完的字符。

登记与实跑之间，src/host/library.ts 的文件摘要由 e9e27927 开头变为 92a2cd23 开头。场景直接调用 MemoryManager，仅通过该宿主文件核对默认融合参数。[registration.mjs](registration.mjs) 锁定原始计划 SHA-256，重算样本和分组，逐一核对其他登记文件，单独检查宿主配置并输出变化。旧的 plan.ts 与 retrieve.mjs 仍保留最初的全文件摘要断言，当前工作树使用上面的独立重建命令。没有重写早期登记。

## 新建同题复测

运行 `node scripts/scenarios/lme-holdout/run.mjs` 会新建唯一目录。脚本只读取冻结的候选和报文指纹，用原 [默认引擎](../longmem-additional/engine.ts)、[补用户引擎](../longmem-fresh/plus-engine.ts) 及其同配置的 [可指定 K 引擎](budget.ts) 生成请求，所有请求与冻结指纹核对通过后输出 READY。

将新目录 local/G1 至 G4 下的 requests 分别交给四位没有先验答案的独立答者，每人只处理自己组内的九个请求。逐份遵守报文系统提示，只依据本份记录回复最后一问。每组一次性以 UTF-8 写入组目录的 answers.json，单个对象的键为文件名去掉 .json，值为不加说明的首答字符串。程序采集原始答卷副本并封存，未收齐前不读参考。新目录首次生成评分使用 `node scripts/scenarios/lme-holdout/verify.mjs run-XXXXXX --save`，将目录名换成实际值。以后去掉 --save 即可核对。报告生成器只绑定本轮原目录。
