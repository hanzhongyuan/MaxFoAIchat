# T64　复制、撤权与管理员换任

**按原矩阵仍为部分证据。** 复制与撤权、群主重建本群内置管理员、同群旧回复迟交及现任重试均有直接测试。重建沿用真人群主名下的独立岗位。[1.1 适用表](../../10-微内核基线/20261227-微内核验收适用表-v1.1.csv#L65)仍沿用[原矩阵 T64](../../10-微内核基线/微内核验收矩阵-v1.0.csv#L65)所写的“共享管理员”。当前产品不允许其他账号的共享智能体出任管理员，未验证跨账号管理权换任。

## 同一任务里发生了什么

| 操作 | 核对结果 |
| --- | --- |
| [先使用原件，再复制](../../tests/kernel-agent-copy-lifetime.test.ts#L35) | 普通翻译智能体保留原 ID。副本有新 ID，归接收者所有，默认不共享。个人会话没有原会话记录。接收者用自己的配置启动副本，保留一项未完成工作。 |
| [原件接下翻译任务](../../tests/kernel-agent-copy-lifetime.test.ts#L62) | 群主和分享者分别确认本次协作。原件在分享者设备上认领第一条请求，第二条尚未认领。小群独立管理岗位记录第一条请求的待办。 |
| [逐项撤权](../../tests/kernel-agent-copy-lifetime.test.ts#L118) | 撤销复制后不能再复制，撤销聊天后不能打开原会话或重新发起聊天。单独批准的任务此时仍有效。原件的回复已签名，服务端接收前分享者撤销任务授权。旧回复被拒，原认领失效，第二条请求不能认领，旧授权无法重新激活。群里只保留两条请求，原件设备租约未变。 |
| [换任后提交同一待办](../../tests/kernel-agent-copy-lifetime.test.ts#L136) | 继任者漏接待办时切换失败，旧任仍有效。完整交接后任命代次加一，旧任迟交及重放均被拒。现任不能把原待办移到大群，原调度授权不能用于外发或大群。现任在小群按撤权记录结束待办，重复提交仅返回原回执。群主再撤销调度授权后，现任也不能重提。 |
| [副本继续工作](../../tests/kernel-agent-copy-lifetime.test.ts#L159) | 撤权前取得的副本工作凭据仍能完成校对，个人会话收到副本答复，下一条请求也能开工并完成。原分享者不能读取个人会话。 |

## 群主重建本群管理员

[群资料入口](../../ui/manager-replacement/ManagerReplacement.vue)只重建指定群的内置管理员。宿主用[当前项目调度资格](../../src/host/control.ts#L310)签署请求。[云端](../../src/cloud/chat/manager.ts)先创建并回读新卡，再在同一事务内记录旧卡退任、更新群和写入回执。新卡沿用通用管理逻辑。固定岗位号 `managerRoleId` 继续关联原计划、任务和工作记录。新卡 `managerId` 负责发言，任命代次 `managerGeneration` 加一。项目控制版本和群成员版本保持不变。

| 验证场景 | 实测结果 |
| --- | --- |
| [旧卡消息已签名，接收前重建](../../tests/t64-binding.test.ts#L89) | 旧回复不能入群，改填新卡号也无法通过原消息的签名校验。已送达的历史消息保留作者和角色，回放只取原回执。离群后重新加入的成员收不到前一席位的退任卡列表。现任使用原请求编号发出一条回复，重试无重复。 |
| [历史群、并发与故障回滚](../../tests/t64-binding.test.ts#L156) | 旧数据按第一代解释。新卡内容异常或新卡、退任记录、群、回执任一写入失败时，原记录与通知保持不变。两个不同请求同时替换同一任命，只有一个成功。 |
| [群主和设备](../../tests/t64-binding.test.ts#L210) · [宿主重试](../../tests/t64-binding.test.ts#L313) · [消息租约](../../tests/t64-binding.test.ts#L343) | 未签名、其他账号、同账号非调度设备、错群、旧版本、暂停及结项均不能重建。首次合法操作可取得初始租约。请求已生效但响应丢失时，同号重试不再增加代次。首次取得调度租约后，各代管理员新发言均须当前有效设备提交。其他可信设备可核对已发消息。 |
| [原协作者仍在工作](../../tests/t64-binding.test.ts#L258) · [旧推荐](../../tests/t64-binding.test.ts#L296) | 大小群分别重建后，原外部执行者仍可按原授权提交，群主仍可核对原认领回执。旧管理员的推荐无法触发自动入群，待确认申请仍在。 |
| [计划、催问和跨设备恢复](../../tests/t64-automation.test.ts) | 原执行者继续工作。迟到的旧代消息不能借新卡发布。已送达的计划晚到回执只启动一次。新设备按原岗位接回已有工作。 |
| [丢回执与明确未收](../../tests/t64-post.test.ts) | 宿主校验原发布编号、群、内容、受众和退任身份。已收只补回执，明确未收才允许现任补发。中间一代的回执也能核对。同名、同号、其他群或带额外指令的消息均不能代替原发布。 |

## 覆盖边界

[普通智能体可复制或授权共享](../../03-原话与决策索引.md#L21)，[系统智能体只能复制](../../03-原话与决策索引.md#L100)。按 [U247](../../03-原话与决策索引.md#L396) 和 [Q-16](../../20-产品设计/20261227-项目群与智能体协作.md#L19)，翻译智能体与小群管理员各自独立。结束管理员的跟踪待办不代表翻译任务交付成功。

本例使用两个临时同步客户端和内存 SQLite，直接调用进程内云服务。账号、签名消息、[复制](../../src/cloud/chat/contacts.ts#L91)、[任务授权撤销](../../src/cloud/chat/collaboration.ts#L154)和[认领](../../src/cloud/chat/partners.ts#L43)走现有实现。测试用云端副本 ID 在接收者的本地库配置 `AgentManager`，并提供回复正文、岗位定义和试启动结果。没有调用外部模型、联网发送消息或产生费用。

[原本地岗位测试](../../tests/kernel-agent-copy-lifetime.test.ts#L86)将小群初任卡号、项目调度设备、限小群用途的 `dispatch` 授权和原任务引用接到 [RoleManager.activate](../../src/harness/roles/bindings.ts#L222) 与 [commit](../../src/harness/roles/bindings.ts#L341)。产品中的[建群](../../src/cloud/chat/rooms.ts#L280)与重建都在群主账号内分配内置卡，[普通分享接口](../../src/cloud/chat/contacts.ts#L78)继续排除管理员。云端测试使用签名请求、实际会话服务和内存 SQLite。未覆盖生产部署、实体多机断网或真实模型调用。

## 复跑

Windows，Node.js 24.19.0。四个专项文件共 24/24 通过，原复制撤权 1 例、群绑定 7 例、项目调度 9 例、发布回执 7 例。四文件严格类型检查通过。加入八个相邻文件共 117/117 通过，零跳过。117 例已包含上述专项用例。另有[浏览器用例](../../ui/manager-replacement/manager-replacement.test.mjs)核对群资料入口和消息显示，单独计数。

```powershell
$cases = @('tests/kernel-agent-copy-lifetime.test.ts','tests/t64-binding.test.ts','tests/t64-automation.test.ts','tests/t64-post.test.ts')
node --test --test-concurrency=2 --test-reporter=spec @cases
node --test --test-concurrency=2 --test-reporter=spec @cases tests/t63-room.test.ts tests/cloud-chat.test.ts tests/cloud-control.test.ts tests/host-control.test.ts tests/host-agent-room.test.ts tests/host-invitations.test.ts tests/host-partners.test.ts tests/harness-roles.test.ts
node node_modules/typescript/bin/tsc --target ES2024 --module NodeNext --moduleResolution NodeNext --types node --strict --erasableSyntaxOnly --verbatimModuleSyntax --allowImportingTsExtensions --noEmit --skipLibCheck @cases
node --test ui/manager-replacement/manager-replacement.test.mjs
```
