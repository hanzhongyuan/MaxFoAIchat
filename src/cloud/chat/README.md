# 云端会话服务

客户端通过 [SyncClient](../../app/sync/index.ts) 调用。入口 [handleChat](index.ts) 接收服务端认证得到的会话。账号、设备、发言身份、群成员和消息序号由服务端核实。业务数据类型见 [types.ts](types.ts)，可运行示例见 [会话测试](../../../tests/cloud-chat.test.ts)。

## 客户端的调用顺序

| 场景 | 操作与必要字段 |
| --- | --- |
| 刷新 | `chat.state` 提供当前好友、申请、智能体名片、可见会话、互聊关系、协作授权和身份变更。WebSocket 只通知有变化。重新读取状态后再显示获准内容 |
| 查找好友 | 受信设备登录后，用 `chat.searchFriend` 提交完整的 `username`。只做精确查询，不发申请或通知。账号不存在或任一方已拉黑时只返回 `{ status: 'notFound' }` |
| 真人加好友 | 确认后用 `chat.request` 按准确的 `username` 或名片 `accountId` 发起。任一方已拉黑时无法申请。`chat.respond` 由接收人发送 `requestId, accept`。拒绝时可以一并设置 `block` |
| 智能体 | `chat.createAgent` 设置 `name, role, shared`。可选的 `templateId` 仅记录内置模板来源，随复制继承，不授予岗位权限。共享名片后，主人可通过 `chat.grantAgent` 分别授予或取消 `chat` 和 `copy`。复制时只带公开资料，生成新的智能体身份，授权和私有资料分别管理 |
| AI 互聊 | 智能体主人发起 `chat.requestAgent`，另一位主人通过 `chat.respondAgent` 同意。任一主人可用 `chat.revokeAgent` 撤销。获准交流后仍须另行申请项目协作 |
| 会话与群 | `chat.create` 按 `kind` 建立真人私聊、人与 AI 对话、AI 互聊、真人群、项目群或小群。成员用 `memberIds` 与 `agentIds`。小群另填 `parentId`，只允许一层。项目群与小群各有一个独立管理员身份 |
| 重建管理员 | 真人群主在当前项目调度设备上调用签名的 [`control.rebuildManager`](../control/README.md#重建本群管理员)。只更换指定群的内置管理员卡，不能从通讯录选人或共享管理员 |
| 群成员 | `chat.invite` 和 `chat.remove` 由群主操作。项目群新增真人需确认 `memoryHistory`。其他人的智能体通过协作授权入群。改动后重取 `revision` |
| 群公告 | 群主用 `chat.announce` 固定同群 `messageId`，传 `null` 取消。服务只保存引用，新成员收不到加入前的公告原文 |
| 改变身份 | `chat.state` 中各会话的 `staleMemberIds` 列出须重新确认的真人账号。身份公钥重建后，通过可信渠道核实指纹并调用 `auth.verifyIdentity`。对方或群主用 `chat.renewMember` 逐会话确认新的身份版本，旧代理授权不自动恢复 |

查到账号时，[`chat.searchFriend`](../../../tests/chat-friend-search.test.ts) 返回 `accountId`、`username` 和 `status`。状态区分本人 `self`、已是好友 `friend`、可申请 `available`、已发申请 `outgoing` 和收到申请 `incoming`。只有 `incoming` 会附带 `requestId`，供接收人直接处理已有申请。

推荐给每次创建、授予、取消与公告携带稳定的 `requestId`，重试同一个操作时复用。群操作还应携带当前 `conversationId`、`revision` 和本人 `membershipId`。成员资格变化时丢弃旧接收游标和未获准副本。

真人项目群主可在 `chat.create` 建任务小群时委托父群中的自有普通智能体发起。除 `kind: 'task'`、`parentId` 和标题外，须提交稳定的 `requestId`、父群当前成员版本 `parentRevision`、`creatorAgentId`、`creatorConfirmed: true` 与 `memoryHistory: true`。`agentIds` 必须包含发起者，且只选父群中自己的普通智能体。`memberIds` 只选父群中仍是好友的真人成员。小群沿用真人群主，另配独立管理员。返回的 `creatorAgentId` 只记录发起者，退群后重放原请求不能恢复席位。代建不派工，不发放执行权，也不复制父群材料与授权。

## 发送与恢复

- 发送前用 `chat.room` 读取成员和权限版本。客户端把会话、原始消息号 `clientId`、发言者、版本、用途、附件和收件人绑定到签名信封。服务端核对接收范围和签名。只有隔离测试可启用无公钥样例。服务可见路由元数据，正文只在授权设备解密。
- `chat.send` 的 `agentId` 代表实际发言者。真人点名分配工作的对象放在加密正文里。附件先完成上传，再提交 `attachmentIds`。附件绑定、序号、消息和回执同事务写入。一次发送只有一个 `clientId`。响应丢失时先查 `chat.receipt`。
- `chat.messages` 的 `after` 和 `next` 属于当前成员。客户端先核验连续消息，保存后通过 `chat.received` 更新本设备位置。`chat.read` 推进该账号已读位置。`chat.archive` 只修改本人的列表。单个会话更新的已读位置不会改变其他会话状态。
- `chat.private` 返回同账号独享的个人存档，独立于普通列表。`chat.archiveHistory` 仅供个人历史入库。`chat.forward` 只允许明确确认后转入本人有权发送的摘要。两种消息均不能认领执行。

## 管理员消息与旧回执

每个项目群和任务小群分别保存固定的岗位号 `managerRoleId`、本次发言卡 `managerId` 和从 1 开始的任命代次 `managerGeneration`。老群缺少新字段时，沿用初任卡号作为岗位号。重建只替换本群的发言卡，当前 `agentIds` 中只有一张管理员卡。成员可见历史中的先前管理员用 `previousManagerIds` 标记，仅用于显示。

管理员发布新消息时，服务核对当前发言卡、真人群主及项目限制。项目首次领取调度租约后，只有仍持有效租约的设备可以发布。首任和后来各任执行同一规则。旧卡已经送达的消息保留原作者、内容和回执。旧卡尚未提交的签名消息不能在重建后入群。

群主核对待发计划时，先按原 `clientId` 查回执。通过 `chat.isRetiredManager` 提交本群的 `conversationId`、`membershipId`、`revision` 和待核对的 `agentId`，返回 `{ valid: boolean }`。结果只说明此卡曾担任本群管理员。宿主还要核对原发送账号、正文、会话和受众。已送达只补回执，结果未知时不重发。明确未收到且原授权仍有效时，现任才能按原编号重试。见 [同号重试测试](../../../tests/t64-post.test.ts)。

## 外部智能体协作

1. 群主在目标小群发出 `chat.requestCollaboration`，指定智能体、任务、材料版本、模型、付款方和截止时间。
2. 各方分别通过 `chat.authorize` 确认。群主处理邀请、群记忆及历次修订、材料。智能体主人处理协作，付款方处理付款。拒绝或失效后须重新申请。
3. 群主通过 `chat.activate` 再次核对权限和版本。成员从加入后的第一条消息开始接收。群记忆历史须由授权端另发，发放前用当前资格复核。原聊天和附件继续按原范围处理。
4. 持有智能体当前执行资格的设备用 `chat.claimPartner` 按原消息和任务授权认领一次。调用模型和回复前用 `chat.checkPartner` 复核，回复以 `replyTo` 关联原消息。提交时再次核对设备、执行代次、父项目暂停状态和授权范围。认领后中断时保留记录，不凭超时重新执行。
5. 验收前，群主可用 `chat.partnerReceipt` 提交 `conversationId, membershipId, revision, agentId, messageId, replyId, grantId`，核对回复是否来自原派工的受托智能体。提交群主当前成员号和当前群版本，服务只返回 `{valid: boolean}`。受托人交付后租约到期或其他成员退出，仍可核验原回复。原授权已失效则不再通过。
6. 群主验收后用 `chat.finish` 结束本次授权，临时成员退出。长期合作只可在原小群、原双方、原模型与付款人、有效期限内复用合作意愿。材料、记忆、付款和邀请分别确认。`chat.revoke` 使依赖该授权的后续协作失效。

当前同一小群中，每个账号只有一个接收身份。如果对方已作为真人或另一名外部智能体加入，此群会拒绝给同一账号叠加另一套外部权限。

### 付款人与受托人不同

原有五项授权继续生效。付款人须在每台准备代发的受信设备上按本次授权单独启用。群主另行确认本次摘录与回信的披露。付款人不因代发获得小群成员资格。本人自付的受托智能体沿用原流程。

1. 付款人调用 `chat.allowRelay`，将本次申请与当前会话的设备、本机对话模型配置版本绑定。另一个设备需要单独同意。`chat.state` 只列本设备获准的申请和是否有待领工作。
2. 群主发出派工时，`chat.send` 在同一事务保存单独签名的摘录密文。原消息的收件人不变。缺少独立披露许可的旧派工不能触发代发。
3. 受托设备收到 `chat.claimPartner` 回执并通过 `chat.checkPartner` 后，才用同一参数调用 `chat.queueRelay`。付款设备通过 `chat.claimRelay` 原子认领一次。只有领取成功的设备拿到摘录密文，调用前再经 `chat.checkRelay` 复核。
4. `chat.completeRelay` 只接收同一设备向原受托方签名加密的回信。`chat.failRelay` 将未确认的在途调用标为待核对，不能覆盖已经收到的答复。原受托端通过 `chat.relayResult` 取回结果，再复核执行权并用原 `replyTo` 回复。失去设备许可、原执行代次或项目权限均阻止新放行。
5. 云端领取时清除该单的摘录密文，受托回复落库时清除中继答复密文。显式撤销或结束会清理本次授权的未交付密文。被动过期和身份失效会阻止读取，不会在读取状态时删除数据。具体复验见 [P31 付款设备代发](../../../docs/verification/p31-roundtrip.md)。
