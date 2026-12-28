# 12 道新题的离线盲答

本轮使用本地清洗版 LongMemEval Oracle，原始文件位置与摘要见 [data.ts](../longmem/data.ts)。[预登记](../../../artifacts/longmem-unseen/run-LREq0C/plan.json)在第一次检索请求前固定 12 道题及配对、筛选范围、原始脚本摘要、正式内置词表参数和判分标准。核对本轮结果可直接运行以下命令。需要 Node 24、已有题库缓存和首轮检索、留出实验的本地登记文件，环境变量 `MAXFO_VECTORS_FILE` 需为空。

```powershell
node scripts/scenarios/longmem-unseen/verify.ts run-LREq0C
node scripts/scenarios/longmem-unseen/review.ts
```

复核会用原始首答在每题新建的内存数据库重放。逐题检查提议、确认、检索、实际消息、回执、时间、独立任务及严格判分。另算旧版 k60 与 BM25 的名次供诊断，两者没有额外答卷。[本轮结果](../../../artifacts/longmem-unseen/README.md)另列逐题证据复核。

第一轮登记的重放脚本生成核验文件后补充了组号的 TypeScript 类型。复核此轮时，原脚本摘要对照 [登记版本快照](../../../artifacts/longmem-unseen/run-LREq0C/verify.registered.txt)，其他文件按原登记核对。第二条命令单独核实本轮原脚本、现脚本、报告及人工判定的记录。它只适用于本轮，不能作为其他答卷的自动语义判分器。

## 入选范围

源文件中时间推理和知识更新的非拒答题共 199 道。排除最早 8 题、追加 6 题及同源版本，另排除两组检索实验的 120 和 100 道问题。去除未来历史、既有原生或干扰会话重复以及两条以上相同的长发言后剩 31 道。长发言按去首尾空格后至少 100 个 UTF-16 代码单元计。会话身份使用编号与发言序列摘要，任一重复即排除。

31 道均曾被历史检索实验的全会话英文关键词筛选排除。执行者在登记前仅为筛选核对题目主题和关键词语境，未读参考答案、未检索新题。人工排除疑似联系方式 7 道、当事人健康或支持经历 3 道、技术或金融主题 5 道、研究主题 2 道、近重复版本 2 道。保留的 12 道涉及日常问题，旧规则误筛的例子有鸟浴盆清洁、谈感情的图书、桌游角色和毕业卡片上的玩笑。按源文件顺序固定，每类 6 道。所有排除编号和保留理由均在预登记中。这项筛选有人工判断成分，样本不能当作全库随机抽样。

## 新建另一轮

运行 `node scripts/scenarios/longmem-unseen/run.ts` 会在 `artifacts/longmem-unseen/` 下创建唯一目录。复用 [AgentLoop 调用](../longmem-additional/engine.ts)，将每条发言逐条提议、确认后执行默认检索。每题只发送一次由软件组装的模型请求，传输通过进程内文件桥完成。

按新目录 `plan.json` 的 `blindPairs` 使用 6 名互不继承历史的独立答者。每人只读分配的两份 `local/qN/request.json`，禁止读取其他文件、联网、查看答案或修改任何文件。每组仅提供一次由题号映射到首答字符串的 JSON 对象。把首答按 UTF-8 原文传给 `node scripts/scenarios/longmem-unseen/receive.ts <新目录名> <组号>` 的标准输入。6 组全部返回后脚本才读取本轮参考答案，使用[原短答评分](../longmem/score.ts)生成严格分数。

首次复核运行 `node scripts/scenarios/longmem-unseen/verify.ts <新目录名> --save`，保存验证摘要，以后复核去掉 `--save`。新运行始终新建目录，避免写入已有登记、请求和答卷。请勿对外发布含原始会话的本地文件。
