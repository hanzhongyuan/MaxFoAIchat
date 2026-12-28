# LongMemEval 记忆检索与独立代答

这个场景只检查已逐条确认的对话如何被检索、装入上下文和用于回答。它使用作者发布的 oracle 历史，未测试自动记忆提取、长期保存、完整干扰会话或线上模型能力。样本按用途定向选取，结果不能换算成官方分数。

## 数据和抽样

[作者说明](https://github.com/xiaowu0162/LongMemEval#-dataset-format)列出 oracle 的排序规则和证据字段。同一作者已将[原数据集](https://huggingface.co/datasets/xiaowu0162/longmemeval)标为弃用，推荐[清理版](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned)。两者的 oracle 文件在此次核对中具有相同的长度和 SHA-256。只下载该 JSON 及说明、版本和文件清单。没有运行上游脚本。

| 字段 | 固定值 |
| --- | --- |
| 作者版本 | `98d7416c24c778c2fee6e6f3006e7a073259d48f` |
| 本地输入 | `.cache/longmem/longmemeval_oracle.json` |
| 字节数 | 15,388,478 |
| SHA-256 | `821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c` |
| 文件内顺序，从 1 起算 | 105、124、173、193、197、235、398、460 |

先排除敏感题材、长篇主观评价和难以客观核对的多解回答，再定向选择两组知识更新及其同源信息不足变体、两道跨会话计数、一道时间计算和一道先前助手回复回忆。按源文件顺序冻结编号和 ID，运行前校验。两对变体语境相近，八题并非八个相互独立的随机样本。未按召回结果删题或替换题目。

## 处理和评分

1. `data.ts` 按日期升序重排每题会话，保留会话内发言顺序。问题 ID、题型、答案、证据轮标记和证据会话 ID 留在评分端。交给 Harness 的字段仅包括提问、提问时间、时间戳、角色、正文及本地顺序号。
2. 每题独立建立临时账号和内存 SQLite 库。授权账号对所有用户和助手发言逐条调用 `MemoryManager.propose` 和 `confirm`，逐条复核来源、确认人、状态和记录版本。日期与说话人保存在正文前，未人为添加关键词、事实摘要、优先级或替代关系。知识更新题考查旧新信息同时存在时的回答。
3. 以原问题调用 `MemoryManager.lookup`，沿用宿主的前 10 条限制和内置中英文词表。无有效查询向量时保留软件的关键词降级与提示。向量有值也可能没有正余弦候选。`rankHybrid` 仅复核分项分数和排序，不能替换实际检索结果。
4. `AgentManager` 绑定任务，`AgentLoop` 经 `ContextBuilder` 和 `ModelManager` 发起一次请求。模型传输在进程内截取，只公布 `messages` 与 `tools`。无网络后备、付费模型、工具执行或用户账号。代答人依据分工只读所分配的文件，此隔离依靠独立会话和任务约束，未设置操作系统级的逐文件访问权限。
5. `score.ts` 按短答案精确计分，统一大小写、句点和 0 至 20 的英文数字，计数按指令使用无单位数字。官方 `_abs` 变体只接受 `UNKNOWN`，不列入可答题证据分母。按官方 `has_answer` 统计具体发言覆盖，按 `answer_session_ids` 另计会话覆盖。实际送达只计算输入清单标为完整且与请求正文相符的消息。缺少标注和回答错误同时出现时单列检索缺口，这项标记本身不能证明因果关系。

## 复现

在仓库根目录使用项目的 Node.js 24 环境和内置词表。缺少输入时可从[固定版本的作者文件](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_oracle.json)取得 JSON，保存到上表位置。运行器本身不联网。

```powershell
node --test scripts/scenarios/longmem/scenario.test.ts
node scripts/scenarios/longmem/run.ts
```

运行器新建 `.cache/longmem/run-XXXXXX/qN/request.json`，每份请求交给一个从未见过此题和其他请求的独立代答人。代答人在同一题目录新建 UTF-8 的 `answer.json`，只写 `{"answer":"..."}`。单次等待上限为 30 分钟。原始问答只保留在本机缓存，报告在 `artifacts/longmem/run-XXXXXX/`。请勿公开原题和对话。

```powershell
node scripts/scenarios/longmem/run.ts --top20
node scripts/scenarios/longmem/verify.ts run-tKUidL
node scripts/scenarios/longmem/audit.ts run-tKUidL
node scripts/scenarios/longmem/compare.ts run-tKUidL run-M2W1XK
```

`--top20` 仅对首轮第 1 题扩大候选并要求新代答，结果独立保存。下方三条命令使用本次运行目录名，其他运行需使用相应的新目录名。`verify.ts` 用已有回执在空库重建请求，核对文件摘要、写入、排序、上下文、模型回执和计分，不产生新的独立成绩。`audit.ts` 在核对后比较纯 BM25 和去除日期前缀的离线排序。`compare.ts` 检查两次测试的提示、题目、工具、历史写入和前十条记忆是否一致。后两条可追加 `--save` 首次写入审计文件，已有文件不会覆盖。
