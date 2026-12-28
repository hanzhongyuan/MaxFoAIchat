# 记忆检索与首答配对检查

[首次报告](../../../artifacts/memory-pairs/run-5XD7di/summary.md)包含六题各两版的完整答复、证据、请求与模型调用记录。四个差异题根据已知排序选定，对照覆盖相同输入与双证据重排。结果只说明这几题的检索差异是否落实到答复中。冻结的 [protocol.json](protocol.json) 先于本次答复写入，列出所需事实、拒答规则及答题分配。

在仓库根目录运行 `node scripts/scenarios/memory-pairs/verify.ts run-5XD7di` 可复核首次结果。复核重建检索和输入，检查请求、答复与调用记录的对应关系，重新计算分组计数。语义判断保存在逐条审阅记录中，程序只核对所引文字和判分规则。复核不会再次派发请求。

## 独立重做一次

1. 使用项目支持的 Node 版本和已有的 `artifacts/zh-normal/details.json`。若新工作副本没有原始排名，先执行 `node scripts/scenarios/zh-normal/run.ts` 生成。不要覆盖需要留作历史比对的原件。
2. 运行 `node scripts/scenarios/memory-pairs/run.ts`。进程会创建新的 `artifacts/memory-pairs/run-XXXXXX`，先写计划，再并行发出 12 个请求，等候答复。每次请求模型预算为 1，工具预算为 0，最长 30 分钟。后续命令用实际运行目录名替换 `run-XXXXXX`。
3. 六名答题者分别接收对应 d1 到 d6 的两份请求。例如第一人只接收 `requests/d1a-01.json` 和 `requests/d1b-01.json` 中的 messages，按顺序分别回答。使用空会话，禁止其他工具或资料，不提供组别、答案、排名和评分规则。每人原样返回两个字符串组成的 JSON 数组。
4. 在另一个终端将每人的首次 JSON 数组以 UTF-8 从标准输入交给 `node scripts/scenarios/memory-pairs/receive.ts run-XXXXXX d1`，依次替换 d1 到 d6。接收器保存原数组，再通过项目文件桥投递。已收到的答复不可重复写入。
5. 按本次计划中的必要事实逐项核对首答，在运行目录写入 `review.json`，以 d1a 到 d6b 为键。`facts` 按计划顺序填写每项事实对应的首答原文摘录，缺失填 null。`unsupported` 记录是否出现无依据的断言，`reason` 说明证据充分性和判定。核查是否有等价来源或额外断言，勿把缺证据的猜测计为有据回答。
6. 运行 `node scripts/scenarios/memory-pairs/verify.ts run-XXXXXX --write-report` 首次创建报告。之后去掉 `--write-report` 进行只读核验。

本次以提问所问的剪辑决定判断 QP3。将“删掉了”作已执行的严格解读时，该题的附加断言没有执行凭证，新组的有据正确数会从 6/6 降到 5/6。首次主判定与歧义说明均完整保留。
