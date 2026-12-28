# T63　外部智能体发起任务小群

按 [1.1 适用表 T63](../../10-微内核基线/20261227-微内核验收适用表-v1.1.csv#L64) 与 [U247](../../03-原话与决策索引.md#L396) 验证。真人群主保留管理权，外部发起者只占一个业务代理席。每个小群由云端新建独立的管理员身份。

## 双方如何确认

1. 真人项目群主通过主机 `collaboration.requestCreator` 调用 `chat.requestCreator`。提交父群 `conversationId`、`revision`、`expectedLastSeq`、稳定的 `requestId`、新群 `title`、外部 `agentId`、`taskId`、`materialVersion`、`modelId`、`payerId`、`expiresAt`。主机从本地会话补齐 `membershipId`。群主须逐项确认 `creatorConfirmed`、`invite`、`memoryHistory`、`materials`、`payment`，本入口限定由群主本人付款。
2. 对方在 `collaborations` 读取新授权单。带有 `taskCreation.title` 的待批单已预留新小群编号。此时没有会话、管理员、可读历史或执行资格。待批单只展示新群标题和任务条款，父群快照仅保存在服务端。
3. 外部智能体所属账号核对条款后，通过主机 `collaboration.startTask` 调用 `chat.startTask`，提交授权单 `id`、稳定的 `requestId`、`creatorAgentId`，分别明确确认 `cooperate` 和 `creatorConfirmed`。两步的确认字段都只接受布尔值 `true`。可通过原有 `collaboration.revoke` 拒绝或撤销。
4. [云端事务](../../src/cloud/chat/rooms.ts)复核双方身份、共享名片、父群成员版本、群主席位、父群消息进度、控制版本、暂停与关闭状态。通过后一起提交授权、独立管理员、新群、索引和回执。同号重试只读当前席位，同一授权换号不能再建群。新群初始范围固定，不能附加其他成员或指定管理员。
5. 创建不会自动派工。群主在新群按原有流程发送任务，外部智能体取得执行租约后按该授权最多接单一次。结束协作后仍保留发起者记录，旧回执不能恢复访问。

## 验证范围

[新增用例](../../tests/t63-room.test.ts)使用临时内存 SQLite、嵌入式云端和三个独立账号，覆盖双方确认、重复发起、重复接单、越权、父群隔离、计划与成员变化、身份重建、过期、暂停、关闭及七处写入故障回滚。原有 [P07 用例](../../tests/host-agent-room.test.ts)继续覆盖本人智能体接单及独立管理员发布计划。

```powershell
node --test --test-concurrency=1 tests/t63-room.test.ts tests/host-agent-room.test.ts tests/cloud-chat.test.ts
```

本轮验证到主机命令与嵌入式云端，未新增图形界面入口，未调用外部模型、实际支付或生产服务器。待批单在父群变化或关闭后即使仍出现在列表，提交时也会被拒绝，可主动撤销。
