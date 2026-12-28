# 文具领用单与重复派工核查

在仓库根目录使用 Node.js 24.x。两个场景各自创建独立账号和项目，先后执行。运行期间需要答题人按实际请求作答。

~~~powershell
node scripts/scenarios/triage-limit/run.ts
node scripts/scenarios/triage-limit/run.ts --role-control
~~~

程序在 `artifacts/triage-limit/` 打印当次目录。逐份查看 `requests/auxiliary-*.json` 的 `input.messages`，将回答以 UTF-8 纯文本写到 `answers/` 下由 `reply` 指定的文件。每个文件只写一次。收到要求 JSON 的核查请求时直接写 JSON 对象。测试采用[项目文件桥](../../review/bridge.ts)，只接收最终文本。

第一场景中第 11 项的普通执行请求可能晚于核查请求。先答普通执行请求，在 `steps/03-pending.json` 出现后再答第一次核查请求。第二次核查等到 `steps/08-matching.json` 出现再答。岗位开关场景的核查等到 `steps/03-pending.json` 出现再答。这些快照用于检查核查等待期间的进度。工作台会保持原来的任务状态。

## 实际路径

- [Session.call](../../../src/host/session.ts) 接受注册、设置、创建智能体、建群、发布计划、验收及本地交付命令。内嵌协作服务使用内存数据库。程序只向独立的临时工作区交付文具样本，禁用备份，正常结束后清理临时账号及工作区。
- [ProjectAutomation](../../../src/app/automation/index.ts) 将工作项送入实际调度器，由 [Desk](../../../src/host/desk.ts) 绑定 [HostDuplicates](../../../src/host/duplicates.ts) 和 [TaskReviewer](../../../src/harness/tasks/reviewer.ts)。用 Node 的 `mock.method` 记录原方法调用与返回的 Promise，未提供替代实现。快照直接取自被调用实例的 `groups`、`reports` 和调度器。
- [点名小禾](../../../src/host/intelligence.ts) 通过 `chat` 加载 [audit 模板](../../../src/app/defaults/index.ts)。自动核查使用宿主 `task.review` 的固定只读指令和 `review` 模型配置。新账号[默认岗位](../../../src/host/config.ts)不含 `review`。两种调用的推理强度分别指定为 low、high，便于核对请求。传输只在进程内转交本次答题人，未接外部模型，不能据此评估指定模型性能。

## 核查范围

主场景发布 10 项，重送同一操作并将 10 个候选逐个验收、本地交付。新增第 11 项后核查请求应带上前 10 个已完成项。随后重放同一派工，再发布 12 个独立行段和 12 份独立签核底稿，最后加入 6 份第 1–100 行和 5 份第 100–199 行工作。后两组只交叠一行。再加 5 份第 1–100 行工作，检查请求只含同范围的 11 个编号。后 40 项均等待第 11 项验收，仅验证真实派工、分组和报告，不声称完成出库表复核。

岗位场景保留新账号的原始岗位清单，只改接本地代答。向小禾派发一项分工核对和 11 项相同的后续工作。核对开启 `review` 之前、刚保存设置后、下一次发布无关工作后各自的唤醒记录。这一场景不测试演示模型的回答质量。

## 选定项目的单次补查

~~~powershell
node scripts/scenarios/triage-limit/run.ts --manual
~~~

适用于提供 `project.reviewDuplicates` 的版本。若宿主和调度入口都未找到此命令，脚本输出 `skipped: true` 并退出，不创建测试账号，跳过不算通过。

本项目有一项前置、11 项蓝笔盘点和 10 项回形针盘点，第二个项目有一项前置和 11 项打印纸入库任务。先后回答两项前置请求。开启审查岗位后，脚本只对本项目发送一次带确认的核查命令。收到核查请求后等到 `steps/03-pending.json` 再答复。为兼容串行窗口，该文件使用命令前的界面状态与核查进行中的实际调度快照。检查范围包括模型请求中的原始编号、未选项目的任务状态、核查进入的轮次和重送同一命令后的报告数。

## 离线复核

将命令参数换成运行目录名。无需重启协作台或再次代答。

~~~powershell
node scripts/scenarios/triage-limit/verify.mjs run-8UCW4B roles-KZT6kT
~~~

`traffic` 保存原请求体，`requests`、`answers` 和 `captured` 分别保存转交内容、答复和实收字节，`receipts` 保存传输编号、时间、摘要以及交还产品的响应。复核脚本校对请求、答复、报告、任务状态、调度统计及批次。摘要用于发现留存文件之间的不一致，无法独立证明答题人身份、盲测条件或模型版本。
