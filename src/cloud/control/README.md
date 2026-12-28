# 云端共享执行控制

宿主通过已登录并解锁的 `SyncClient.call` 访问。每次调用只指定一个 `projectId` 或 `agentId`。项目、智能体、工作区保管和实际付款各自核对。服务端从认证会话确定账号与设备，按当前成员关系、身份版本和设备信任检查。客户端在发送前对写入请求签名，渲染进程不能直接请求签名。服务端的 `allowTestMessages` 只供隔离测试使用，模拟账号不能发放委托或放行外部动作。

## 取得与交接执行权

首次派工先查看 `control.status`。同一请求重试复用同一请求号和原参数，收到的是当前状态。只在写者仍是本人本机、代次符合预期且无相关阻塞时继续。

```ts
const lease = await client.call('control.acquire', {
  projectId, expectedFence: 0, requestId, confirmed: true,
})
await client.call('control.check', {
  projectId, fence: lease.fence, expectedRevision: lease.revision,
  expectedParentRevision: lease.parentRevision,
})
```

- 初始租期五分钟。到期前按原代次 `renew`，换主时递增 `fence`。旧端仍可用时，新端确认接管会先登记 `transfer`，旧端停止新工作，完成最后同步后用 `handoff` 交接。旧端失联则等资格失效，再由授权设备取得新代次。`setBackup` 仅用于预先指定项目备用端。
- 用户预览在途工作后，`acquire` 应带上预览时的 `expectedHeadHash`。此前没有快照就显式传 `null`。若确认前同步进度已更新，即使代次和控制版本都没变，也会拒绝这次接管，须重新预览。
- 新端按 `deletions`、`pending`、`sync` 和当前政策核对恢复内容，验证本地契约、摘要和完整性后才能发 `confirmRecovery`。服务端只能核对当前代次、控制版本、删除位置及清单摘要，不能解密或检查本地工作内容。跨机恢复不会迁移工作区保管权。
- 正式 `pause` 申请先限制新增放行。调度端 `acceptPause` 后才显示已暂停。已指定的各执行端用 `ackPause` 拿出停工确认。申请人可 `withdrawPause` 撤回本端未决申请，恢复执行另用 `resume`。其他未决申请仍生效。

## 重建本群管理员

群主在群资料中选择“重建管理员”并确认。宿主沿用项目调度设备，首次操作可领取初始租约。给任务小群重建时仍传大群的 `projectId`，另用 `conversationId` 指定小群。请求由当前可信设备签名，核对目标群的席位、成员版本和在任卡。项目或目标小群暂停、交接未完成或已结项时不能重建。

```ts
await client.call('control.rebuildManager', {
  projectId, fence: lease.fence, expectedRevision: lease.revision,
  conversationId: room.id, membershipId: room.membershipId, revision: room.revision,
  expectedManagerId: room.managerId, expectedManagerGeneration: room.managerGeneration,
  requestId, confirmed: true,
})
```

在同一事务内，服务先创建并回读群主名下的全新内置卡，再将旧卡退任、更新本群任命和写入请求回执。失败时保留原任。重试须复用原请求号和参数，响应返回项目当前状态。再读 `chat.room` 或 `chat.state` 取得现任。重建不改变项目控制版本、群成员版本、群主或独立执行者的授权。其他账号的智能体不能通过这个入口出任管理员。见[管理员重建测试](../../../tests/t64-binding.test.ts)和[旧回执核对](../chat/README.md#管理员消息与旧回执)。

## 委托与一次性外部执行

`grant` 绑定账号、设备、动作、对象、用途和到期时间，要求提供当前 `expectedRevision`。跨账号或非群主再委托还需当前群修订 `audienceRevision` 和接收方身份版本 `targetIdentityVersion`。子委托不得增加动作、更改对象或扩大期限。通过 `checkGrant` 验证实际依赖链。撤销、身份改变或退出后重新入群会使对应旧路径失效。

共享外部动作只支持同一权威端能决定的范围。调用 `approve`、`prepare`、`release` 时提交同一份动作、主体、操作号、效果号、目标、输入版本、参数摘要和内容摘要。准备和实际放行均需指定一个可按稳定业务键核查的出口。准备不会消费批准。仅第一次放行成功的响应含 `maySend: true`，调用方还须先在本地持久认领本次尝试。任何回执丢失都应先查 `decision`，已放行的动作不自动重发。未见原请求时，`abort` 写下不可逆中止记录，防止迟来的准备重新占用许可。最终用 `receipt` 按原操作、效果和尝试记录证据。真实服务的去重和回执能力需另验。

迟到回执可由仍受信任的原发送端提交，也可由任务所有人在其他认可设备上核实后明确确认。两者分别标记来源。提交内容需与原端点、接收人、正文摘要相符，拒收结果还要求确认上游已封闭原请求号。云端只核对绑定和签名，出口适配器负责验证上游凭据的真实性。

## 加密恢复流

单个分片最多 256 KiB，采用标准 Base64。小批次可以 `append`，一次最多 1 MiB。大批次逐片 `stage`，按索引顺序收集 SHA-256 摘要，最后以 `commit` 提交最多 512 片。缺片、同号异文、过期代次或非连续位置均不能推进。每代 `commitSeq` 从 1 开始，第一笔链接前代最后的完整清单摘要。跨代按 `position` 分页，超大对象按 `chunk` 取回并逐片核验。删除后只有携带最新删除水位的干净快照可重新开启读取，旧分片不能混入新快照。

验证用例见 [云端控制测试](../../../tests/cloud-control.test.ts)、[服务端集成测试](../../../tests/cloud-server.test.ts)和[设备交接测试](../../../tests/host-control.test.ts)。
