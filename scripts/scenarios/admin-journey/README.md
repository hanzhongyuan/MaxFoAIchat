# 群管理员触发、澄清与漏回演练

[实测记录与证据目录](../../../artifacts/admin-journey/README.md) · [首轮预先判据](expectations.md) · [派工同文对照](contrast-expectations.md) · [双账号对照](participants-expectations.md)

所有命令在项目根目录使用 Node.js 24.x 运行。浏览器部分需要已构建的 `dist` 和已安装的 Chrome、Edge 或 Chromium。脚本只把现有构建复制到独立临时目录，浏览器只访问本机回环服务。每次执行都会使用临时账号、单独的 SQLite、内嵌协作服务和无密钥模型端口。请求材料为合成文字。禁用外发、付费和真实用户资料。正常退出后临时安装自动清理。

## 重放已经归档的演练

```powershell
node scripts/scenarios/admin-journey/run.mjs --replay=run-Gq5dQJ
node scripts/scenarios/admin-journey/run.mjs --wall --replay=run-Gq5dQJ
node scripts/scenarios/admin-journey/contrast.mjs run-Gq5dQJ contrast-jskOZS
node scripts/scenarios/admin-journey/participants.mjs
```

- 第一行依次创建八个项目群，通过浏览器真实点击、输入和发送。临时进程的 `Date.now` 分段前移，UI 和宿主的轮询间隔仍按实钟走。第二行采用真实时钟，需约十一分钟。两行分别生成 `run-*`，只在实际模型请求出现且归档的消息与工具定义一致时提交代答。空回复由故障注入提供。
- 第三行采用产品的 `Session.call` 入口，临时时钟前移 640 秒。结果在 `contrast-*`。主试验的第 04 号请求仅用于与其内容完全相同的四次指派。重试使用指定对照目录第 06 号答复。未通过浏览器执行本项。
- 第四行通过两个独立的 `Session.call` 临时账号互加好友，核对项目群、普通群和真人私聊。进程内前移 635 秒。结果在 `participants-*`。本组不预设模型应答，任何模型请求都会单独留档并在本机返回拒绝。

## 当场代答

```powershell
node scripts/scenarios/admin-journey/run.mjs
node scripts/scenarios/admin-journey/contrast.mjs run-Gq5dQJ
```

依次查看终端列出的 `live requests/NN.json`，按请求正文和岗位答复。只在当前目录 `answers/NN.json` 新建对应的 UTF-8 无 BOM 文件。格式为 `{"answer":"答复正文"}`。本组材料可以直接作答，桥只接收文本。不要修改既有文件，不为重放和空回复预填答复。每次请求的总等待预算为十分钟。需要真实计时可为第一行增加 `--wall`。若程序变化导致出现新模型请求，先看请求内容，勿用旧答案冒充新答复。

## 只读复核

请将路径替换为要复核的实际目录。示例指向本次留档。

```powershell
node scripts/scenarios/admin-journey/audit.mjs
node scripts/scenarios/admin-journey/verify.mjs artifacts/admin-journey/run-Gq5dQJ
node scripts/scenarios/admin-journey/verify.mjs artifacts/admin-journey/run-yWpdYr
node scripts/scenarios/admin-journey/verify-contrast.mjs artifacts/admin-journey/contrast-jskOZS
node scripts/scenarios/admin-journey/verify-contrast.mjs artifacts/admin-journey/contrast-EjRJva
node scripts/scenarios/admin-journey/participants.mjs --verify artifacts/admin-journey/participants-BtBKeh
node scripts/scenarios/admin-journey/participants.mjs --verify artifacts/admin-journey/participants-aEvwxA
```

第一行合并复核本次六份完整演练，核对三处产品源码摘要相同，两轮浏览器请求与答复原文件一致，各组状态、引用关系与次数一致。其余命令可单独执行。

复核通过仅表示本组证据和程序观测一致。浏览器复核输出的 `findings` 是逐项行为观察，`true` 不代表产品验收通过。判断请对照预先判据。主组和补测不合算通过率，重放不计独立答题。代答能证明宿主在当次请求上完成传输和投递，无法据此评估外部商用模型。记录的摘要用于本地一致性检查，无法单独证明答者身份或排除整套文件被协同修改。

## 证据位置

- `scenario.json` 记录场景、时钟来源和相关文件摘要。浏览器组另保存复制构建的 `ui-hashes.json`。
- `trace.json` 记录动作、时间、所选对象和快照摘要。浏览器、同文对照中的 `requests/`、`answers/`、`captured/` 记录真实请求、代答与响应。
- 浏览器组的 `*-sent.json` 对应发送阶段，明确指派后会等到候选通知或任务面板状态。真实发送时刻以 `trace.sent` 和原消息的 `createdAt` 为准。其他时间点使用 `before`、`review`、`reply`、`late` 和 `repeat`。快照中的 `messages` 与 `tasks` 取自产品返回。浏览器界面文字与 PNG 单独留档。内部请求队列仅通过临时目录中的只读 SQLite 观察，不写入，不触发工作。
- 只有含完整 `trace.json` 且可复核的目录进入结论。标有 `INCOMPLETE.json` 的目录属于调试记录。
