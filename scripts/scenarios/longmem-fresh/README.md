# LongMemEval 新题与首答复核

在项目根目录使用 Node 24.19.0 和内置词表，保留本机 .cache/longmem、旧检索登记、[v2 格式规则](../../../artifacts/verification/longmem-pairs-v2/formats.mjs)及本轮原始请求和答卷。以下命令复核已有答卷，无须新答者。

```powershell
node scripts/scenarios/longmem-fresh/replay.mjs
node scripts/scenarios/longmem-fresh/diagnostic.mjs
node scripts/scenarios/longmem-fresh/tables.mjs
```

1. [replay.mjs](replay.mjs) 在本轮产物目录下创建一次性副本。共享 scripts/review/bridge.ts 在并发运行中发生变化，副本取登记版本的字节，核对原摘要和唯一依赖的 writeNew 函数。原版 [verify.ts](verify.ts) 未改动，仍检查全部登记哈希、时序与分组，并在临时数据库重建每题请求、首答、两套分数和标注名次。新增版本的其他流程不在此验证范围内。
2. [diagnostic.mjs](diagnostic.mjs) 单独重建查询和上下文。它验证默认前 10 与已发请求完全相同，另测前 20、40、60、全排名、会话补齐和作者筛选。其余列没有新答复。只在首次生成时使用 --save，文件采用排他新建。
3. [tables.mjs](tables.mjs) 根据固定摘要的诊断 JSON 重建逐题表，与保存的 Markdown 全文比较。

首测登记见 [plan.json](../../../artifacts/longmem-fresh/run-XaKQRH/plan.json)，[原版结果](../../../artifacts/longmem-fresh/README.md)与[逐题诊断](../../../artifacts/longmem-fresh/diagnostic/README.md)分别保留。

独立运行同题可使用 `node scripts/scenarios/longmem-fresh/run.ts`。程序会在 artifacts/longmem-fresh 新建唯一目录，登记后生成 12 个 local/qN/request.json。按 blindGroups 将三份请求交给一名独立答者，每人只读分到的原始文件，以英文回答每份请求内的最后一问。每组只收一份以题号为键、首答字符串为值的 JSON，将原文经 UTF-8 标准输入传给 `node scripts/scenarios/longmem-fresh/receive.ts <新目录名> <组号>`。四组到齐后自动封存评分。对新目录用 `node scripts/scenarios/longmem-fresh/verify.ts <新目录名> --save` 首次生成核验，之后去掉 --save。勿发布原始会话或新建覆盖已有答卷。

## 同会话补入用户发言的可选配对实验

对照脚本与首测脚本分开。对照重新按原始缓存写入 474 条发言，调用默认的 lookup 得到前 10。在相同权限的已确认记录中，按原始会话时间和发言序号，追加前 10 涉及的各会话其余用户发言。选取过程中不读参考、标注或旧答。发出前将系统、原前 10、最后问题和工具列表逐项与首测请求比较。新建独立账号及任务，经原 ContextBuilder、AgentLoop 和 ModelManager 发送，答者只接触新请求。送达顺序见回执的 top，原始排名为 retrievalRank，补入来源标作 session-user。

复核同一次配对用以下命令，均不会再请答者做题。

```powershell
node scripts/scenarios/longmem-fresh/plus-verify.ts plus-1VH45J
node scripts/scenarios/longmem-fresh/compare.mjs
```

前一条以 12 份冻结对照首答重放场景。后一条检查两个批次与诊断表的摘要、配对、实际请求字符数与容量，逐项计算改善和退步。首次生成记录才需要 --save。若独立新建同题配对，使用 plus-run.ts 和 plus-receive.ts，组别和输入方式与上文相同。新答者须与先前各组分开，比较脚本只对应本轮的两个固定目录。
