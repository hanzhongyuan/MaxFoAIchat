# 青鹭导出 R4 知识精读场景

[首测报告和答复链接](../../../artifacts/knowledge-journey/README.md) · [预先固定的手册、步骤与验收规则](plan.json)

## 离线复核已完成的一轮

在仓库根目录使用项目支持的 Node 24 与已有依赖运行以下命令。两条命令只读取现场文件，重放的 SQLite 数据库在内存中。

```powershell
node scripts/scenarios/knowledge-journey/verify.ts run-Of8DJc
node scripts/scenarios/knowledge-journey/diagnose.ts run-Of8DJc
```

- `verify.ts` 对照冻结的计划、观察日志、请求传输编号、请求正文、答复及实收副本，复算原文位置、摘要、知识等级、分歧、推论轨迹及撤回后的可见性。还检查六个会话各自独立、聊天请求中没有先前助手回复，以及首答是否在产品内原样显示。最后将重算结果与 `audit.json` 比对。脚本只统计书名、章节和区间是否出现，事实归属与各题的语义判分见人工核对表。
- `diagnose.ts` 仅用于本次 B 的三个已捕获阶段。以同一份 B 的原始输入和回执调用生产知识组件，逐次断言请求体一致，再单独变更一个变量观察差异。仅统一两读的条件标签，或仅在内存副本中省去交叉核对的待查项。重算数据与 `diagnostics.json` 比对。后两组对照不改写原始回执，不属于新的首答。
- 运行起止摘要记录在 `start.json` 与 `end.json`，覆盖脚本和关键产品文件。文件摘要用于检查一致性，未引入外部时间戳服务。

## 开始新的现场轮次

```powershell
node scripts/scenarios/knowledge-journey/freeze.ts
node scripts/scenarios/knowledge-journey/run.ts <新建的run目录名>
node scripts/scenarios/knowledge-journey/verify.ts <新建的run目录名> --save
```

第一条创建独立的 `artifacts/knowledge-journey/run-XXXXXX`，复制计划、写入 SHA-256 并输出目录。用实际目录名替换命令里的占位符。第二条需要四个代答岗位，分别只能看到本轮 `extract`、`reread`、`cross` 或 `chat` 中一个岗位的 `requests`。运行时逐个检查新请求，依据其 `input.messages` 独立回答。将输出以 UTF-8 文本写入该岗位的 `answers`，文件名取请求中的 `reply`。前三个岗位输出纯 JSON，聊天岗位输出自然语言。收到 `DONE` 后结束。

请求通过现有 [InProcessModel 与 localAnswers](../../review/bridge.ts) 收发，不打开监听端口，不读真实账号目录。测试账号、嵌入式服务和会话的临时文件只放在本轮目录，运行结束后自动释放。知识模型授权仅覆盖聊天与知识，宿主使用内置词表。模型接口超时设为 20 分钟，产品自身的其他期限保持原值。单次导入只在明确的格式或位置拒绝时续读一次，保留被拒回执。

完整收齐本轮回执后，第三条首次生成 `audit.json`，后续复核省略 `--save`。若新一轮也复现相同的条件差异与交叉待查项，可运行 `diagnose.ts <新建的run目录名> --save` 生成单独对照。所有输出采用新建方式，不能在同一轮覆盖旧文件。现场结果会随答复变化。
