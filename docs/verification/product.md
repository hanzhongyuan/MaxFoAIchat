# 首版产品 P01–P39 验收证据对照

**39 项已对照实现与证据，尚未完成整体验收。** 32 项已装配主要操作，5 项部分装配，P25、P26 需在目标环境验收。标有“待环境”的共 16 项，含已装配 9 项、部分装配 5 项。P23、P35、P38 仅验证模拟发件箱。[任务设置与补测](#近期补测)和[系统好友摘要导出](#系统好友的工作记录导出)不另计场景。未验证远程部署、真实扣费或对外投递。

以[首版总体方案](../../09-首版总体方案与验收.md)、[复核处理 Q-01 至 Q-20](../../11-首版方案与1.1复核处理.md)和[验收场景原表](../../20-产品设计/20261227-首版验收场景.csv)为准。按原编号列出 39 项，点击主题可回看原始前置条件、操作和通过判据。阶段沿用[总体方案的五个步骤](../../09-首版总体方案与验收.md#实施次序与放行依据)。复验栏的 Q 编号仅列出 11 号稿明确关联该场景的条目。

**本轮实测。** [P27 两人交付双语年报](#p27-联合复验时要串起的记录)已在同一次协作中核对原消息、唯一工作、受托验收、退群与第三端取回。译稿全年毛利错一分钱时，场景校验会中止验收。[P20 结项复验](../../tests/product-trace-extra.test.ts)曾发现小群有效委托漏列，修复后在同一张清单上核对临时委托、周期任务和未决消息。结项后受托端打不开小群，周期停止，迟到回执只汇报一次。

**返工复验。** [项目暂停、返工和改派](../../tests/project-goal-replay.test.ts)首轮失败的 5 例修复后全部通过。前置稿修订后保留所选模型与推理强度，更换服务需重新批准。原件无权访问或改派后缺原件许可时都会在请求模型前停止。预算变更后旧人工确认失效，须重新核对材料与批准。

**接管、撤权与恢复。** [P13 三端接管和 P37 同账号四端撤权](takeover-integration.md)已做本机 HTTP 复验。[跨账号接管端](p37.md#修复后复验)重登后可见未决操作。[P37 单文件协作](../../ui/file-text/FileText.vue)另在浏览器核对了单次写入和中断后恢复原件。[P17 换机](p17-restore.md)验证了过期委托、已删记忆、同名附件和正式成果备份。[单条摘录移除](p17-selective.md)后可按新快照接管，删除记录不明时仍停工。

**目录、知识与协作。** [P24 本群组件](component-set.md)切换后保留未完成的等待条件。[P36 工具与记忆](p36.md)修复了迟到的目录刷新、旧工具引用和撤权后的派生历史。[个人资料](../../ui/knowledge-sync/KnowledgeSync.vue)由首次启用的设备选定后发布，同账号其他设备联网刷新时自动接收只读副本。[批量撤回](../../tests/p36-withdraw-remainder.test.ts)中断后只补未完成的撤回。[P31 自付校对](p31-roundtrip.md)已从推荐联到验收，独立付款时，早期请求误由校对端发出。新增[付款设备代发](../../src/host/relay.ts)后，复测中仅明确同意的付款设备调用模拟模型。

**P09 与 P34 分开授权。** [本群交付](../../ui/directory-grant/DirectoryGrant.vue)只授权验收后自动新建。[文本合并](../../ui/patches/GrantSheet.vue)默认逐次批准，群主也可预授权替换指定子目录下已有的 `.md` 或 `.txt`。两种授权不能互用。[工作簿候选](../../ui/workbook-candidates/WorkbookCandidates.vue)已在浏览器和工作台联验，重登后可分别另存两版，原件未改动。[交付中断与恢复](delivery-recovery-integration.md)使用本机换目录模拟换盘。

## 怎样看证据

| 标记 | 判定依据 |
| --- | --- |
| 已装配 | 主要操作能从界面或无头入口追到实际实现。各项仍需对照原表，在指定环境下复验。 |
| 部分装配 | 只能完成部分步骤，或关键判据仅由分开的接口测试覆盖。 |
| 待环境 | 须另用目标设备、服务或特定故障条件验证。 |
| 模拟出口 | 操作、批准和回执保存在本机，发送结果只对模拟工具成立。 |

桌面从 [Electron](../../desktop/main.cjs)启动[独立宿主](../../desktop/host.cjs)。[Vue 请求](../../ui/host.ts)经[本机 HTTP](../../src/host/http.ts)进入[会话分派](../../src/host/session.ts)和[工作台命令](../../src/host/desk.ts)。测试栏指向可复查的断言，[复验方法](#复验方法)列出本轮实际执行范围。界面链接与模块测试不能单独证明全部判据通过。

## 逐项对照

5 项部分装配仍待复验其他删除类型与物理换机（P17）、实际扣费与离线工作区派工（P31）、多机清单交错更新（P36）、外部受托工具与实机写盘（P37）、跨端分块和错误流过滤（P39）。[P25 本机复测](#p25-协作回放与恢复)完成全部计划操作，控制时延仍超出观察线。P26 待独立安装环境验证。

| 编号 | 阶段 | 主题 | 接入程度 | 入口与实现边界 | 相关测试与复验脚本 | 关键复验 |
| --- | --- | --- | --- | --- | --- | --- |
| P01 | 1 | [无头启动](../../20-产品设计/20261227-首版验收场景.csv#L2) | 已装配 | [独立宿主](../../src/host/main.ts)可用内嵌服务或注入连接，[装配器](../../src/kernel/assembly/host.ts)可单独启动。无需 Electron 或真实模型。 | [可选依赖与切换](../../tests/kernel-assembly.test.ts) · [日志缺失与审计](../../tests/kernel-trace-extra.test.ts) · [窗口接口](../../tests/host-http.test.ts) | 无头启动后更换可选实现，再使其失效。核对无关服务仍能调用。 |
| P02 | 1 | [重送与补投](../../20-产品设计/20261227-首版验收场景.csv#L3) | 已装配 | [群内点名](../../ui/components/Composer.vue)后，[工作台](../../src/host/desk.ts)保留发送意图，直接送达与[补查回执](../../src/app/sync/index.ts)都按原消息编号派工。成员或会话版本已变时只保留历史。 | [同名执行者与待发箱](../../tests/outbox-assignee.test.ts) · [草稿点名与粘贴](../../ui/draft-assignment/draft-assignment.test.mjs) · [同文、丢回执与重启](../../tests/product-trace-extra.test.ts) · [撤权重邀](../../tests/host-receipt-replay.test.ts) · [观察者与计划回声](../../tests/app-projects.test.ts) · [任务引用](../../tests/app-automation.test.ts) · [原消息与返工](../../tests/project-goal-replay.test.ts) | 同一原消息重送及管理员回看只认同一工作编号。另发同文须另建一项，观察者和回声不能抢先接单。 |
| P03 | 1 | [多因暂停](../../20-产品设计/20261227-首版验收场景.csv#L4) | 已装配 | [任务等待面板](../../ui/waits/TaskWaits.vue)经[项目编排](../../src/app/automation/index.ts)按暂停编号和[条件版本](../../src/app/automation/waits.ts)逐项确认。材料项只记录人工确认，不上传文件。影响任务的项目记忆变更会使旧确认失效。压缩处返回工作号另由[内核流水线](../../src/kernel/work/pipeline.ts)验证。 | [压缩检查点](../../tests/kernel-work.test.ts) · [多次重启、旧批准与并发确认](../../tests/app-waits.test.ts) · [浏览器](../../ui/waits/waits.test.mjs) · [记忆版本重验](../../tests/app-wait-basis.test.ts) · [预算变更与旧确认](../../tests/project-goal-replay.test.ts) | 用同一工作号关联压缩检查点和项目任务，重启后倒序补齐材料、批准和人工恢复。旧批准不能解新条件，合法恢复仅一次。 [Q-03](../../11-首版方案与1.1复核处理.md#L17) |
| P04 | 1 | [账号隔离](../../20-产品设计/20261227-首版验收场景.csv#L5) | 已装配 · 待环境 | [退出与角标](../../ui/Workspace.vue)、[草稿](../../src/host/rooms.ts)、[设备凭据](../../desktop/host.cjs)和[通知](../../desktop/notifications.cjs)均有实现。浏览器窗口与 Windows 桌面须分别核对。 | [切号](../../tests/host-app.test.ts) · [延迟页面](../../tests/app-sync-recent.test.ts) · [系统密钥与通知](../../tests/desktop.test.ts) · [浏览器](../../ui/checks/browser.test.mjs) | 同一 Windows 配置登录甲、退出再登录乙。核对草稿、搜索、迟到响应、托盘角标和设备凭据均不串号。 |
| P05 | 3 | [账号重置](../../20-产品设计/20261227-首版验收场景.csv#L6) | 已装配 · 待环境 | [找回](../../ui/recovery/ForgotPassword.vue)、[审批与重建](../../ui/recovery/AccountRecovery.vue)调用[恢复服务](../../src/host/recovery.ts)。[身份变化提示](../../ui/recovery/IdentityNotices.vue)按[当前好友和群关系](../../src/host/identity-notice.ts)列出待核实联系人，[宿主](../../src/host/identity.ts)逐群重新许可。同群非好友重登可见，退群后不再显示。 | [好友和群成员提示](../../tests/identity-notice.test.ts) · [三窗口及逐群续权](../../tests/cloud-auth.test.ts) · [旧许可](../../tests/cloud-chat.test.ts) · [另一台设备须独立确认](../../tests/app-sync-recent.test.ts) · [历史解锁](../../tests/app-sync.test.ts) · [浏览器](../../ui/checks/browser.test.mjs) | 配测试管理员，分别用认可设备、一次性恢复码和无依据申请。重放临时口令，核实旧会话失效、历史仍锁定及重新授权。 [Q-18](../../11-首版方案与1.1复核处理.md#L42) |
| P06 | 2 | [默认模型](../../20-产品设计/20261227-首版验收场景.csv#L7) | 已装配 | [岗位默认值](../../ui/features/ModelPanel.vue)与[单任务覆盖](../../ui/features/TaskModel.vue)分开保存。[宿主](../../src/host/task-model.ts)保留同一执行者返工时的选择，任务已指定模型时，服务变化或接管后须重核绑定，改派不沿用原执行者配置。默认强度允许省略，明确拒收后按回执处理。[单任务提示词](../../ui/features/TaskPrompts.vue)另行确认，下次拼接生效。 | [设置说明](../task-settings.md) · [提示词切换](../../tests/host-task-prompt.test.ts) · [单任务换模与重启](../../tests/host-task-model.test.ts) · [断流与取消](../../tests/host-model-roundtrip.test.ts) · [拒收延时](../../tests/harness-model.test.ts) · [八秒等待](../../tests/harness-runtime.test.ts) · [换机重绑](../../ui/features/task-model.test.mjs) · [模型绑定与重做](../../tests/project-goal-replay.test.ts) · [重启与未知回执](../../tests/host-jobs.test.ts) | 已分别测试。仍需在同一任务串起八秒拒收、未知断流与换模。比对请求时间、次数和实际参数，核实其他岗位及用户默认值不变。 [Q-10](../../11-首版方案与1.1复核处理.md#L29) |
| P07 | 2 | [群内分工](../../20-产品设计/20261227-首版验收场景.csv#L8) | 已装配 | [建群页](../../ui/components/CreateSheet.vue)支持真人发起及群主确认由本人在父群内的非管理员智能体代建任务小群。[宿主](../../src/host/rooms.ts)传父群版本，[云端](../../src/cloud/chat/rooms.ts)绑定独立管理员。原发起者仍可接单，[发布计划](../../ui/components/PlanSheet.vue)后群友可立即同步。 | [代建、点名、计划和绑定回滚](../../tests/host-agent-room.test.ts) · [浏览器](../../ui/delegated-room/delegated-room.test.mjs) · [群主身份](../../tests/app-projects.test.ts) · [分工与重复核查](../../tests/host-duplicates.test.ts) | 模拟管理员和群索引分别写入失败，核对新群、角色、回执均回滚。同号重试只有一个群、一个直接任务和一条完整计划。 [Q-06](../../11-首版方案与1.1复核处理.md#L20) · [Q-16](../../11-首版方案与1.1复核处理.md#L40) |
| P08 | 2 | [停工影响](../../20-产品设计/20261227-首版验收场景.csv#L9) | 已装配 | 在[私聊](../../ui/components/PrivateTasks.vue)选中任务，[宿主](../../src/host/desk.ts)核对私聊归属后执行[暂停或经同意转达](../../src/app/automation/index.ts)。[任务栏](../../ui/components/Tasks.vue)展示依赖状态。 | [恢复项目后仍暂停本项](../../tests/product-trace-extra.test.ts) · [公开影响](../../tests/app-automation.test.ts) · [改派限制](../../tests/app-projects.test.ts) · [私聊和依赖](../../ui/checks/browser.test.mjs) | 暂停第三章后触发催办和回看，合稿等待、第二章继续。比对同意前后群内文本，核实私聊原文与原因均未公开。 |
| P09 | 2 | [正式提交](../../20-产品设计/20261227-首版验收场景.csv#L10) | 已装配 | [文本合并](../../ui/patches/PatchPanel.vue)读取不超过 512 KiB 的 UTF-8 文本。群主可逐次批准，或在[本群目录替换授权](../../ui/patches/GrantSheet.vue)中选定已有子目录及一种扩展名。群主仍须验收合并稿，[宿主](../../src/host/patches.ts)按[授权编号](../../src/host/patch-grants.ts)复核本群、目录和直属文件。[工作簿候选](../../ui/workbook-candidates/WorkbookCandidates.vue)手工指定原件与两个来源，[宿主](../../src/host/workbook-candidates.ts)保存两份完整 XLSX 并允许另存副本。 | [预授权与撤销](../../tests/p09-granted-patch.test.ts) · [文本合并界面](../../ui/patches/patches.test.mjs) · [基线与回执](../../tests/host-patches.test.ts) · [工作簿界面](../../ui/workbook-candidates/workbook-candidates.test.mjs) · [工作簿宿主](../../tests/p09-workbook-host.test.ts) · [早期工作区读回](p09-workbook.md) · [审批前人工修改](../../tests/p09-workbook-revision.test.ts) · [完整 XLSX](../../tests/p09-workbook.test.ts) · [移走原件时中断](../../tests/app-workspace-recheck.test.ts) · [新建与替换的恢复边界](../../tests/app-workspace-abandon.test.ts) | 未验收或基线变化时拒写。人工修改和候选保留，重读并重验后才可替换。[只有两份完整工作簿](../../20-产品设计/20261227-工作区与成果交付.md#L50)时分别保留，零覆盖。重登后另存的两版均与原候选逐字节一致。未自动合并、计算或核验公式。 [Q-17](../../11-首版方案与1.1复核处理.md#L41) |
| P10 | 2 | [专业结论](../../20-产品设计/20261227-首版验收场景.csv#L11) | 已装配 | [交期与复核](../../ui/goals/ReviewSheet.vue)可报告延期、申请独立复核和提交裁定。[宿主](../../src/host/rooms.ts)从本群真人原消息取证，[项目编排](../../src/app/automation/governance.ts)核对发言时间和复核人。修订后须重新验收。 | [双语冲突、复核与裁定](../../tests/app-governance.test.ts) · [预览和预授权](../../tests/app-workspace.test.ts) · [浏览器](../../ui/goals/goals.test.mjs) · [同名附件与争议返工](../../tests/project-goal-replay.test.ts) | 将未决分歧与目录预授权放入同一次交付，核对风险提示、两种语言、独立来源及真人裁定。裁定和重验前无正式写入。 [Q-17](../../11-首版方案与1.1复核处理.md#L41) |
| P11 | 3 | [邀请与披露](../../20-产品设计/20261227-首版验收场景.csv#L12) | 已装配 · 待环境 | 群主在[协作面板](../../ui/components/Collaborations.vue)单独确认[发布推荐](../../ui/invitations/Invitation.vue)。[工作台](../../src/host/invitations.ts)在推荐送达十分钟后复核主群和小群意见、目标、材料、人选及五项许可，[协作服务](../../src/cloud/chat/collaboration.ts)核准入群。[记忆发放](../../src/host/library.ts)另验当前资格。 | [断线、重排、异议与撤权](../../tests/host-invitations.test.ts) · [逐项缺权及旧备份](../../tests/product-trace-extra.test.ts) · [授权和译文](../../scripts/scenarios/annual/translation.ts) · [浏览器](../../ui/invitations/invitations.test.mjs) | 仅有互聊或缺邀请、协作、保留修订披露、资料、付款任一许可均不得自动入群。部署后复核真实时钟、重连和历史撤权。模拟付款许可不证明实际扣费。 [Q-18](../../11-首版方案与1.1复核处理.md#L42) |
| P12 | 3 | [接单后不动](../../20-产品设计/20261227-首版验收场景.csv#L13) | 已装配 | [改派面板](../../ui/reassign/ReassignTask.vue)接入[任务详情](../../ui/components/TaskDetail.vue)。[项目编排](../../src/app/automation/index.ts)先催问，待回执到达后由群主确认无法执行、从本群已授权的本人智能体中另选接任者。原执行资格随即失效。 | [回执、并发、原候选和接管](../../tests/app-reassign.test.ts) · [先催问再改派](../../tests/app-projects.test.ts) · [旧端迟交](../../tests/harness-tasks.test.ts) · [浏览器](../../ui/reassign/reassign.test.mjs) · [改派后原件授权](../../tests/project-goal-replay.test.ts) | 模拟已接单但无进度，催问后确认无法执行，合法改派一次。核对旧执行者提交进度和结果均被拒。 |
| P13 | 3 | [调度离线](../../20-产品设计/20261227-首版验收场景.csv#L14) | 已装配 · 待环境 | [项目调度面板](../../ui/components/ProjectControl.vue)接入[调度权检查](../../src/host/control.ts)与[快照恢复](../../src/host/control-snapshots.ts)。三端分别验证备用端自动接管和新端按快照确认接管。接任端先处理暂停，旧端[重验执行资格](../../src/app/automation/index.ts)后不再误发失败通知。 | [暂停与移交并发](../../tests/pause-pending-handoff.test.ts) · [主群与小群提示](../../tests/offline-policy-review.test.ts) · [接回新增小群](../../tests/takeover-freshness.test.ts) · [接管联测记录](takeover-integration.md) · [手动接管及迟到回执](../../tests/takeover-integrated.test.ts) · [备用端接管](../../tests/product-trace-extra.test.ts) · [多次暂停](../../tests/cloud-control.test.ts) · [调度与接管](../../tests/host-control.test.ts) · [浏览器](../../ui/checks/browser.test.mjs) · [数据库回环](cloud-roundtrip.md) | 撤回一项后仍暂停。模拟付费中止，已放行的发送仅核对原回执。恢复后第三章仍停工，旧端待发指令未发送，迟到答复未覆盖新稿。修复后，[等待移交和暂停尚未生效](#待发箱与离线协作)两项提示同时显示。仍需物理多机复验。 [Q-15](../../11-首版方案与1.1复核处理.md#L39) · [Q-16](../../11-首版方案与1.1复核处理.md#L40) |
| P14 | 3 | [待发箱](../../20-产品设计/20261227-首版验收场景.csv#L15) | 已装配 | [待发箱](../../ui/components/InboxSheet.vue)默认不选，核对中的消息禁选。[工作台](../../src/host/desk.ts)保留派工对象，逐项处理选发，[同步客户端](../../src/app/sync/index.ts)按原编号查回执。 | [重连时仅入箱](../../tests/offline-policy-review.test.ts) · [执行者与重启](../../tests/outbox-assignee.test.ts) · [待发箱界面](../../ui/outbox-review/outbox-review.test.mjs) · [在途自动消息](../../tests/outbox-system-message.test.ts) · [上传前复查](../../tests/outbox-before-upload.test.ts) · [管理席指派](../../tests/outbox-manager.test.ts) · [结项后重试](../../tests/outbox-retry-policy.test.ts) · [接收范围变化](../../ui/outbox-revision/outbox-revision.test.mjs) · [工作台离线选发](../../tests/product-trace-extra.test.ts) · [原编号核对](../../tests/app-sync.test.ts) · [消息与附件勾选](../../ui/checks/browser.test.mjs) · [附件续传](../../tests/cloud-files.test.ts) | 先让丙的回执查询超时，只勾甲，保留乙。重连核对甲丙各一条。点名消息另按 P02 确认有工作记录。[选发与按原编号重试](#待发箱与离线协作)均须复查当前权限。结项前已发出的附件指派只补回执。 |
| P15 | 3 | [个人问答](../../20-产品设计/20261227-首版验收场景.csv#L16) | 已装配 · 待环境 | [本人单聊](../../ui/components/Composer.vue)在已登录、受信且离线资格有效时可由[工作台](../../src/host/desk.ts)调用个人模型。[同步客户端](../../src/app/sync/index.ts)重连后按历史模式归档问答，保持回复指向。 | [问答与待发项并存](../../tests/offline-policy-review.test.ts) · [两份设备目录、一次模型调用和两条归档](../../tests/product-trace-extra.test.ts) · [过期](../../tests/cloud-auth.test.ts) · [双向归档](../../tests/app-sync.test.ts) · [历史无动作](../../tests/cloud-chat.test.ts) | 离线问答和手动选发的消息须[分开显示](#待发箱与离线协作)。在已安装客户端断开远端服务，保留个人本机模型。重连后两端问答应相同，模型只调用一次，未接管共享身份，过期后停止离线问答。 |
| P16 | 3 | [新设备](../../20-产品设计/20261227-首版验收场景.csv#L17) | 已装配 · 待环境 | [工作台](../../src/host/desk.ts)对落后超过 100 条的会话先取近期页，再补齐旧记录。[同步客户端](../../src/app/sync/index.ts)分开维护可见页和连续进度。[加载更早](../../ui/components/ChatWindow.vue)、[待办](../../ui/components/InboxSheet.vue)与本机阅读位置分别保存。 | [部分已读、草稿、阅读位置和待验收](../../tests/product-trace-extra.test.ts) · [215 条先取最后 100 条及缺页重试](../../tests/app-sync-recent.test.ts) · [已读跨端](../../tests/app-sync.test.ts) · [跨页计数](../../tests/cloud-chat.test.ts) · [首条与位置](../../ui/checks/browser.test.mjs) | 用多年历史新装登录，记录首屏前拉取量、旧消息可达性与耗时。另一端部分已读后比较未读、独立滚动位置和未决批准。 |
| P17 | 3 | [跨端撤权](../../20-产品设计/20261227-首版验收场景.csv#L18) | 部分装配 · 待环境 | 旧安装恢复后，已删项目记忆及其历史不可读，过期委托和旧派工不再触发认领。同名附件按原消息与文件编号补缺块。[批量恢复](../../ui/restore-inventory/BackupRestore.vue)仅处理正式成果备份，[宿主](../../src/host/backup-restore.ts)在确认时重查授权、本机版本和目录，向“换机恢复”目录补缺。新机显示备份记录的版本名或摘要。[临时副本](../../ui/temporary/CopySheet.vue)另可逐条移除[独立且完整的工作区摘录](../../src/host/temporary-removals.ts)。 | [旧机与新机记录](p17-restore.md) · [桌面会话](../../tests/p17-restore.test.ts) · [逐项冲突与撤权](../../tests/p17-restore-many.test.ts) · [批量恢复界面](../../ui/restore-inventory/restore-inventory.test.mjs) · [新版未备份](../../ui/restore-inventory/restore-inventory.test.mjs#L438) · [旧安装与重放](../../tests/product-trace-extra.test.ts) · [撤销原调度端](../../tests/p37-revocation.test.ts) · [控制域删除与旧安装](../../tests/p17-control-removal.test.ts) · [移除条件](p17-selective.md) · [浏览器取消与重登](../../ui/temporary/receipt-removal.test.mjs) · [单条移除与改派](../../tests/p17-selective-removal.test.ts) · [重启核对](../../tests/p17-temporary-resume.test.ts) · [旧快照](../../tests/cloud-control.test.ts) · [旧成员离线重入](cloud-roundtrip.md) | 保留同版和回执链证实的新版。撤销项跳过，冲突项经明确改名后方可另存。恢复文件不授予执行资格。[控制域删除](../../src/cloud/control/recovery.ts)未核对时，备用机与旧安装均停工。摘录删除已核对时可通过新快照接管并验收。离线副本须同步后清理。其他删除类型、满容量快照及物理换机仍待验。 |
| P18 | 3 | [文件恢复](../../20-产品设计/20261227-首版验收场景.csv#L19) | 已装配 · 待环境 | 从[成果备份](../../ui/features/BackupsPanel.vue)打开[换机清单](../../ui/restore-inventory/RestoreInventory.vue)。[宿主](../../src/host/recovery-inventory.ts)按原消息、交付回执和版本分列附件、正式备份、仅有交付记录的文件与需补回的原件。清单预览不下载。[批量恢复](../../ui/restore-inventory/BackupRestore.vue)只列可用的正式备份，最新交付可能尚未备份。附件单独取回，文字副本不能还原原表和公式。 | [清单、离群和缓存](../../tests/host-recovery-inventory.test.ts) · [原表与中英文稿](../../tests/product-trace-extra.test.ts) · [同名附件](../../tests/host-artifacts-trace.test.ts) · [浏览器](../../ui/restore-inventory/restore-inventory.test.mjs) | 在独立设备按版本取回中文备份和英文附件。核对未上传原表只保留 CSV 表头、含公式行缺失。确认缓存已核验不表示已写入正式目录。 |
| P19 | 3 | [交付与修订](../../20-产品设计/20261227-首版验收场景.csv#L20) | 已装配 | [任务详情](../../ui/components/TaskDetail.vue)展示交付历史。[受托验收](../../src/host/partners.ts)结束单次合作后，[群主纠错](../../src/app/automation/index.ts)创建由本人负责的新候选，需重新验收、交付和选择备份。 | [双账号、退群、改数与版本回读](../../tests/product-trace-extra.test.ts) · [回执丢失与修订](../../tests/app-automation.test.ts) · [工作簿修订与另存](../../tests/p09-workbook-revision.test.ts) · [旧批准、备份和外发](../../tests/app-workspace.test.ts) | 对新版重放旧批准和旧外发请求，比较两个文件、历史版本和备份目录。旧受托人不可重新入群或收到新材料。 |
| P20 | 3 | [项目结项](../../20-产品设计/20261227-首版验收场景.csv#L21) | 已装配 | [个人归档](../../ui/components/RoomInfo.vue)独立于[结项清单](../../ui/components/Tasks.vue)。[结项](../../src/app/automation/closure.ts)汇总主群与子群的[周期任务](../../src/host/schedules.ts)、[有效或待批准的协作](../../src/cloud/chat/project-grants.ts)和[未决回执](../../src/host/pending-close.ts)。按确认清单撤权、停止周期。群主可在结项后[核销原回执](../../ui/project-receipts/ProjectReceipts.vue)，项目保持关闭。 | [工作台结项](../../tests/product-trace-extra.test.ts) · [整批撤权与回滚](../../tests/project-close-grants.test.ts) · [未决与迟到](../../tests/host-pending-close.test.ts) · [群主补登记](../../tests/project-receipts.test.ts) · [结项后核对界面](../../ui/project-receipts/project-receipts.test.mjs) · [周期](../../tests/host-schedules.test.ts) · [浏览器](../../ui/schedules/schedules.test.mjs) | 先归档再确认结项。加入周期任务、临时协作和未决发送，核对清单过期拒绝、撤权、迟到回执只核对且不重启。 |
| P21 | 4 | [长任务与记忆](../../20-产品设计/20261227-首版验收场景.csv#L22) | 已装配 | [记忆修订](../../ui/features/MemoryPanel.vue)后，[宿主](../../src/host/impact.ts)比对候选的引用、章节和段落，[任务详情](../../ui/impact/MemoryImpact.vue)展示受影响范围。[交付检查](../../src/app/automation/index.ts)拦截旧验收，证据不足时扩大复核。 | [署名修订、汇总与全文回退](../../tests/host-impact.test.ts) · [前置任务及等待版本](../../tests/app-waits.test.ts) · [浏览器](../../ui/impact/impact.test.mjs) · [预算变更后重验](../../tests/project-goal-replay.test.ts) · [等待期间记忆变更](../../tests/app-wait-basis.test.ts) | 更新第三章依据后追查引用它的汇总。复用未变段落，歧义、截断及无法定位的整稿须扩大复核，并在重验前阻断旧稿。 [Q-11](../../11-首版方案与1.1复核处理.md#L30) |
| P22 | 4 | [知识与经验](../../20-产品设计/20261227-首版验收场景.csv#L23) | 已装配 | [资料检索](../../ui/features/KnowledgePanel.vue)经[知识管理](../../src/host/intelligence.ts)返回来源标题、等级和置信度。[经验归并](../../src/host/learning.ts)对符合条件的统计、固定栏位报告按独立案例起草技能，结果见[技能目录](../../ui/features/CatalogPanel.vue)。只有能独立验算的本机文本统计候选可记程序自评。 | [矛盾来源](../../tests/harness-knowledge.test.ts) · [检索降级提示](../../tests/host-knowledge-gaps.test.ts) · [修订归并](../../tests/host-learning.test.ts) · [自评与验收](../../tests/host-self-assessment.test.ts) · [经验排序](../../tests/host-experience-settings.test.ts) · [独立案例](../../tests/harness-skills.test.ts) · [技能库试用](../../tests/host-skill-library.test.ts) · [浏览器](../../ui/skills/skills.test.mjs) | 输入矛盾来源，复查来源、置信度和冲突标志。同版自评与验收不重复计成功。两次自评未启用技能，两个独立案例经人工验收和试跑后才启用。 |
| P23 | 4 | [工具与身份](../../20-产品设计/20261227-首版验收场景.csv#L24) | 已装配 · 模拟出口 | [模拟发件箱](../../ui/outbound/OutboundPanel.vue)经[宿主](../../src/host/outbound.ts)核实账号及操作快照。切换同名工具绑定后，包括切回原账号，旧批准不能沿用。只核对原账号的模拟回执。 | [两窗口换号与撤销](../../tests/host-outbound.test.ts) · [工具绑定](../../tests/harness-tools.test.ts) · [浏览器](../../ui/outbound/outbound.test.mjs) | 分别在批准前后、最终调用前切换绑定。重复点击和重登后只核对原回执，新账号收到零次。 |
| P24 | 4 | [组件更换](../../20-产品设计/20261227-首版验收场景.csv#L25) | 已装配 | 群主在[本群组件](../../ui/components-switch/ComponentSwitch.vue)确认切换。[工作台](../../src/host/desk.ts)按本机账号、群和成员资格，在同一事务内切换[加密记忆检索](../../src/host/library-components.ts)和[就绪任务顺序](../../src/app/automation/scheduling.ts)。方案可切回，接管不沿用原设备选择。 | [组件更换复验](component-set.md) · [工作台及签名记忆](../../tests/host-library-components.test.ts) · [调度及等待交接](../../tests/app-scheduler-components.test.ts) · [浏览器重开宿主](../../ui/components-switch/components-switch.test.mjs) · [子进程重启与回执](../../tests/host-component-set.test.ts) · [投影重建](../../tests/host-components.test.ts) | 小群切换、重开会话再切回，已确认的批准保留，材料和人工确认仍等待，大群不变。另核对早到回执只核销一次，旧删除项不复活，试启动或写入失败保留原方案。 [Q-12](../../11-首版方案与1.1复核处理.md#L31) |
| P25 | 5 | [容量与恢复](../../20-产品设计/20261227-首版验收场景.csv#L26) | 待环境 | 本机 SQLite 回环，100 账号、200 个逻辑设备每轮混跑 1,800 秒。[首轮](p25-live.md#增量缺口与请求对账)连接重置，增量 49,999/50,000 笔。[复测](p25-live.md#两轮对账与观察线)完成 50,000 笔，13 项计数均相符。暂停回执和排程延后仍超出 1 秒观察线。 | [30 账号轻载](#p25-轻载回放与恢复) · [回放说明](../../scripts/bench/README.md) · [脚本入口](../../scripts/bench/index.ts) · [本机报告汇总](../../scripts/bench/summary.ts) · [计划及短回放](../../tests/bench.test.ts) · [数据库条件用例](../../tests/cloud-server.test.ts) | 在[目标 PostgreSQL 部署](../../ops/cloud/README.md)预设验收时限，另接独立压测端，按 30、100、300 账号交叉三档完整负载，对比分散写入与热域。记录上下行、积压、锁等待、日志、库增长、恢复时长、水位及控制回执。 [Q-20](../../11-首版方案与1.1复核处理.md#L44) |
| P26 | 5 | [更新与还原](../../20-产品设计/20261227-首版验收场景.csv#L27) | 待环境 | 配置可信源后可从[托盘](../../desktop/main.cjs)检查更新，[下载模块](../../desktop/updates.cjs)核验签名和内容。[Windows 安装器](../../ops/desktop/Setup.cs)切换程序。[控制状态恢复](../../src/cloud/control/recovery.ts)需单独核对。 | [便携版隔离复验](../../ops/desktop/verify-bundle.mjs) · [便携 ZIP](../../tests/desktop-bundle.test.ts) · [离线仓库与安装器](../../tests/desktop.test.ts) · [分域恢复](../../tests/kernel-store.test.ts) · [对象损坏](../../tests/cloud-files.test.ts) | 在隔离 Windows 和测试服务中断安装、还原旧备份，再校验完整对象、控制状态和未决操作。满足条件前禁止旧资格恢复写入。 [Q-02](../../11-首版方案与1.1复核处理.md#L16) |
| P27 | 3 | [两人交付双语年报](../../20-产品设计/20261227-首版验收场景.csv#L28) | 已装配 · 待环境 | [同次年报流程](../../scripts/scenarios/annual/flow.ts)用两名临时用户和三个独立设备目录串起好友、源表点名、受托译稿、验收退群、双语交付及取回。[授权与历史](../../scripts/scenarios/annual/translation.ts)分别核验。除固定答复回归外，[另用两个独立作答者复验付款设备代发](#p27-联合复验时要串起的记录)。 | [联合场景及错一分钱反例](../../tests/annual-flow.test.ts) · [源表核算](../../scripts/scenarios/annual/report.ts) · [受托回执](../../tests/host-partners.test.ts) · [两人三端文件](../../tests/cloud-files.test.ts) | 在独立安装设备及拟部署协作服务上复演，保持材料范围与模型配置可追溯。核对中英文逐项金额、消息与工作编号、交付回执、备份摘要和外发记录。 [Q-09](../../11-首版方案与1.1复核处理.md#L28) · [Q-18](../../11-首版方案与1.1复核处理.md#L42) |
| P28 | 3 | [群切换与未读](../../20-产品设计/20261227-首版验收场景.csv#L29) | 已装配 | [未读分列](../../ui/components/ConversationList.vue)与[待办回跳](../../ui/components/InboxSheet.vue)有入口。按[桌面设计](../../20-产品设计/20261227-账号与桌面客户端.md)，[宽屏大群](../../ui/components/ChatWindow.vue)可见信息栏，小群默认收起任务栏。[草稿与位置](../../src/host/rooms.ts)按会话保存。 | [双端阅读位置与待验收](../../tests/product-trace-extra.test.ts) · [小群计数与归档](../../tests/cloud-chat.test.ts) · [群切换、草稿和任务](../../ui/checks/browser.test.mjs) | 大群 1 条未读与 2 个小群有新消息应分列。分别核对宽窄屏默认布局、待办回跳、草稿和滚动位置，以及新消息唤醒归档。 |
| P29 | 2 | [漏回与澄清](../../20-产品设计/20261227-首版验收场景.csv#L30) | 已装配 | [群主原消息](../../src/host/desk.ts)触发[规则回看与追问](../../src/app/automation/index.ts)。澄清时在[输入框](../../ui/components/Composer.vue)回复原消息并指定执行者。未点名的普通文字不会自动派工。 | [逐项澄清](../../tests/app-projects.test.ts) · [回看去重](../../tests/app-automation.test.ts) · [原请求绑定](../../tests/harness-tasks.test.ts) | 发送甲乙指向不清的要求，等回看后引用原话并指定甲的第三章。确认仅派一次，乙未改动，管理员回声不充当用户答复。 |
| P30 | 3 | [总目标冲突](../../20-产品设计/20261227-首版验收场景.csv#L31) | 已装配 | [目标变更面板](../../ui/goals/GoalSheet.vue)支持编辑授权、引用真人提案和群主裁定。[工作台](../../src/host/desk.ts)向[项目编排](../../src/app/automation/governance.ts)提供签名历史中的原文和作者。冲突冻结受影响的任务，保留已有证据。 | [双编辑者、交接与根群裁定](../../tests/app-governance.test.ts) · [浏览器](../../ui/goals/goals.test.mjs) · [冻结范围](../../tests/app-projects.test.ts) | 并发提交只交中文和保留双语两案。核对冲突期间只可预览，群主裁定后仍需双语，决定和版本均可追溯。 |
| P31 | 3 | [转派与付款](../../20-产品设计/20261227-首版验收场景.csv#L32) | 部分装配 · 待环境 | 翻译只能推荐。原派工方在[小群](../../ui/components/Collaborations.vue)指定付款人，待付款授权期间重登仍不派工。校对人自付时，[原派工方](../../src/host/rooms.ts)发出手工选定的摘录，[校对端](../../src/host/partners.ts)调用一次，验收后单次协作结束。独立付款时，群主在[输入框](../../ui/components/Composer.vue)确认披露本次摘录和回信，付款人在协作生效后另行[允许本机代发一次](../../src/host/relay.ts)。 | [推荐至验收](p31-roundtrip.md) · [跨账号 PostgreSQL 回环](../../tests/p31-relay-postgres.test.ts) · [不同付款配置](../../tests/p31-roundtrip.test.ts) · [两台付款设备与迟到答复](../../tests/p31-routed-assignment.test.ts) · [代发联测](../../tests/p31-relay-flow.test.ts) · [云端权限与回执](../../tests/p31-relay-cloud.test.ts) · [摘录与回信](../../tests/p31-relay-envelope.test.ts) · [改模型与旧回执](../../tests/p31-relay-choice.test.ts) · [双窗口撤销](../../tests/p31-relay-windows.test.ts) · [付款端模型](../../tests/p31-relay-model.test.ts) · [四账号与离线工作区](p31.md) · [付款未定与工作区重启](../../tests/p31-transfer-billing.test.ts) · [手工派工](../../tests/product-trace-extra.test.ts) · [工作区离线和权限](../../tests/app-projects.test.ts) · [授权范围](../../tests/cloud-chat.test.ts) | 工作台须指定付款人。付款人未定时保留推荐、拒绝派工只在项目服务验证。独立付款人两台设备均离线时不再调用。获准设备恢复后仅代发一次，校对端提交候选。已验模拟请求，未验实际扣费。[工作区离线等待、启用或改派](../../src/app/projects/remote.ts)仍需与派工联验。 [Q-16](../../11-首版方案与1.1复核处理.md#L40) |
| P32 | 3 | [回声和游标缺口](../../20-产品设计/20261227-首版验收场景.csv#L33) | 已装配 | [引用与发送](../../ui/components/Composer.vue)和[选发](../../ui/components/InboxSheet.vue)使用消息编号。[同步客户端](../../src/app/sync/index.ts)按连续序号推进游标，核对回声及原回执。 | [乱序、回声和重启](../../tests/app-sync.test.ts) · [近期页仍有缺口](../../tests/app-sync-recent.test.ts) · [去重](../../tests/cloud-chat.test.ts) · [旧资格](../../tests/host-receipt-replay.test.ts) | 从 10 注入 11、11、13，进度停在 11。补 12 并重启后，确认同文只发一条、留一条，引用仍指向原消息。 |
| P33 | 3 | [转发旧授权](../../20-产品设计/20261227-首版验收场景.csv#L34) | 已装配 | [转发摘要](../../ui/components/ForwardSheet.vue)仅可选择本人发出的消息，需逐次确认可见文字与接收范围。[宿主](../../src/host/forward.ts)复核来源和双方会话资格，[工作台](../../src/host/desk.ts)排除历史及转发消息的自动接单。 | [三种私聊间的引用和摘要](conversation-separation.md) · [双账号、重放、撤权与丢回执](../../tests/host-forward.test.ts) · [浏览器](../../ui/checks/browser.test.mjs) · [重新入群与再确认](../../tests/forward-rehire.test.ts) · [摘要无动作](../../tests/cloud-chat.test.ts) | 转发带旧批准、点名和私聊链接的受限摘要，重放两次。核对无权者不可打开源内容，也不入群、派工或沿用批准。 |
| P34 | 3 | [替换移动盘](../../20-产品设计/20261227-首版验收场景.csv#L35) | 已装配 · 待环境 | [本群交付](../../ui/directory-grant/DirectoryGrant.vue)按群、目录和类型授权。[验收并交付](../../ui/components/TaskDetail.vue)核对[授权编号](../../src/app/automation/delivery-grant.ts)及[目录和文件身份](../../src/app/workspace/paths.ts)。换入同名目录后保留验收，暂停自动新建，仍可撤销。中断与[备份](../../src/app/automation/delivery.ts)另测。 | [浏览器换目录](../../ui/directory-grant/directory-grant.test.mjs) · [授权范围与回执](../../tests/app-workspace-delivery-grant.test.ts) · [撤销、移交及结项](../../tests/automation-delivery-grant.test.ts) · [中断与恢复记录](delivery-recovery-integration.md) · [子进程中断、续传及清单](../../tests/delivery-recovery-integration.test.ts) · [同路径换目录](../../tests/product-trace-extra.test.ts) · [原件与预授权](../../tests/app-workspace.test.ts) · [放弃与恢复](../../tests/automation-abandon.test.ts) | 换成同名空目录时不写入、不上传、不丢原操作。同内容替身不能补回执，找回原文件才可续传验收版本。另用同盘符实体移动盘复验绑定、批准与备份。 |
| P35 | 4 | [提供方代执行](../../20-产品设计/20261227-首版验收场景.csv#L36) | 已装配 · 模拟出口 | [模拟请求](../../ui/outbound/RequestForm.vue)可选择建议、固定动作、逐笔拦截和仅事后通知。[本机发件箱](../../src/host/outbound.ts)依据父请求查询模拟效果，[提供方网关](../../src/harness/model/gateway.ts)另验动态提议。未接真实提供方代发。 | [断流、回执与未封闭清单](../../tests/host-outbound.test.ts) · [四种模式界面](../../ui/outbound/outbound.test.mjs) · [动态提议](../../tests/harness-model.test.ts) · [父请求](../../tests/harness-tools.test.ts) | 模拟建议、固定、动态及事后通知四种模式。换收件人或内容、首笔后断流重启，核对动态路径仅甲收到一次，其他路径为零，未封闭清单保留未知。 [Q-08](../../11-首版方案与1.1复核处理.md#L27) |
| P36 | 4 | [部分清单](../../20-产品设计/20261227-首版验收场景.csv#L37) | 部分装配 · 待环境 | [群记忆](../../src/harness/memory/view.ts)分三页，断线重登后保留未到项。[跨设备资料](../../ui/knowledge-sync/KnowledgeSync.vue)默认不选，仅首次启用的设备可通过[个人归档](../../src/host/knowledge-sync/index.ts)发布所选标题和正文，同账号其他已解锁设备联网刷新时自动接收只读副本。[本机工具](../../src/harness/mcp/index.ts)共用刷新批次，撤下或替换后旧引用不可用。 | [三类清单联测](p36.md) · [同一读端交错补页](../../tests/p36-concurrent-pages.test.ts) · [重叠历史清单](../../tests/p36-overlapping-manifests.test.ts) · [个人知识同步记录](p36-knowledge-handoff.md) · [个人资料交接](../../tests/p36-knowledge-handoff.test.ts) · [撤回中断恢复](../../tests/p36-withdraw-remainder.test.ts) · [重新授权](../../tests/p36-regrant-boundary.test.ts) · [双窗口共享库](../../tests/p36-shared-store.test.ts) · [旧回执与新授权](../../tests/p36-shared-regrant.test.ts) · [只读界面](../../ui/knowledge-sync/knowledge-sync.test.mjs) · [分页与刷新](../../tests/p36-catalog.test.ts) · [旧工具引用](../../tests/p36-loaded.test.ts) · [记忆历史](../../tests/p36-history.test.ts) · [双窗口](../../ui/p36-catalog/p36-windows.test.mjs) · [设置页](../../ui/p36-catalog/p36-catalog.test.mjs) · [三类索引](../../tests/harness-rag.test.ts) | 旧页迟到后，已撤回项仍不可读。接收副本不参与本机检索或模型提炼。撤回通知送达并核对后停用副本，已另存的明文和归档密文仍保留。同机两窗口共用 SQLite 时，迟到回执不会撤掉新授权，也不会清除新待办。工具白名单限本机。同一读端的三类清单交错补页已做本机联测。[新群员补齐历史](../../src/host/library.ts)时可还原连续修订，插入不含该项的旧清单也能保留修订。仍需在物理多机交错断线、撤权和补页。 |
| P37 | 3 | [旧设备与受托方撤权](../../20-产品设计/20261227-首版验收场景.csv#L38) | 部分装配 · 待环境 | [单文件协作](../../ui/file-text/FileText.vue)限主项目群真人和不超过 100 KiB 的已有 UTF-8 `.md`、`.txt` 文件。受托设备签名提交本人对群主的文字回复，群主在[工作台](../../src/host/file-text.ts)核对、验收并单独批准写入。独立读者只读获准版本。撤销[上游设备](../../ui/features/AccountPanel.vue)后，[控制服务](../../src/cloud/control/effects.ts)放行前重验[委托链](../../src/cloud/control/permissions.ts)。 | [单文件专项记录](p37.md#单文件专项复验) · [四端与三次拒绝](../../tests/p37-file-text.test.ts) · [单版分享](../../tests/p37-file-text-session.test.ts) · [浏览器写入和恢复](../../ui/file-text/file-text-browser.test.mjs) · [进程中断](../../tests/p37-file-text-recovery.test.ts) · [漏显复现及修复](p37.md#修复后复验) · [重登复验](../../tests/p37-revocation.test.ts) · [群主核销](../../tests/project-receipts.test.ts) · [回执界面](../../ui/project-receipts/project-receipts.test.mjs) · [四端联测记录](takeover-integration.md) · [已批准覆盖、两笔准备与撤销](../../tests/revocation-integrated.test.ts) · [先替换、撤权后三方拒写](../../tests/p37-workspace-roundtrip.test.ts) · [工作区三次拒写](../../tests/product-trace-extra.test.ts) · [授权来源](../../tests/cloud-control.test.ts) · [工具临执行重验](../../tests/harness-tools.test.ts) | 本机四端撤权后，旧端、受托端、只读端提交均被拒，正式文件不变。只读授权不跟随改稿。原件改名后进程退出，群主可在原设备核对并确认恢复。工具执行前撤权仅做模块测试，外部工具和物理多机写盘仍待联验。 [Q-15](../../11-首版方案与1.1复核处理.md#L39) |
| P38 | 4 | [批准后改收件人](../../20-产品设计/20261227-首版验收场景.csv#L39) | 已装配 · 模拟出口 | [模拟发件箱](../../ui/outbound/OutboundPanel.vue)区分草稿、待批准、执行及回执。[宿主](../../src/host/outbound.ts)在重启后重读原快照，核实过滤结果和最终参数。[运行循环](../../src/harness/runtime/loop.ts)另验模型末帧工具提议。 | [三轮快照和真实调用计数](../../tests/host-outbound.test.ts) · [浏览器](../../ui/outbound/outbound.test.mjs) · [模型末帧](../../tests/harness-runtime.test.ts) · [参数绑定](../../tests/harness-tools.test.ts) | 模拟工具末帧提出发送，批准前重连。分别改收件人、终止和原样放行，调用数为 0、0、1。只认模拟发送端对甲和指定版本出具的回执。 [Q-08](../../11-首版方案与1.1复核处理.md#L27) |
| P39 | 3 | [工具正文混入凭据](../../20-产品设计/20261227-首版验收场景.csv#L40) | 部分装配 · 待环境 | [宿主](../../src/host/intelligence.ts)两次调用统计工具，测试在第二次返回时加入虚构口令和普通校验串。模型输入及两端[副本](../../src/host/temporary.ts)中口令均已隐去，校验串仍在。接管后验收，交回后交付，[工作记录导出](#系统好友的工作记录导出)仅含摘要。两端重登时按[交付期限](../../src/host/control-snapshots.ts)清除四条临时正文，保留正式稿。 | [双端过滤、导出和到期](../../tests/p39-cross-device.test.ts) · [正文留存与清理记录](tool-copy.md#非调度端取得期限后的结果) · [返工和接管](../../tests/temporary-tool-integration.test.ts) · [交回调度权后重登](../../tests/temporary-resync.test.ts) · [双端交接](../../tests/product-trace-extra.test.ts) · [临时副本](../../tests/host-temporary.test.ts) · [逐字节分块](../../tests/harness-copies.test.ts) · [工具返回和日志](../../tests/harness-tools.test.ts) · [受限缺口](../../tests/harness-context.test.ts) | 联测限同机两个会话和一次合成口令字段。[逐字节分块过滤](../../src/harness/copies/guard.ts)另测。仍需在物理多机交叉测试正文与错误流中的跨块样本、同串不同字段、日志与提示，记录误扣和漏出。 [Q-19](../../11-首版方案与1.1复核处理.md#L43) |

## P25 轻载回放与恢复

**30 个账号、60 个逻辑设备完成 1,800 秒回放，13 项计划计数全部相符。** [本机回放](p25-live.md)于 2026 年 12 月 27 日 18:36 UTC 启动。Windows x64 单进程以 SQLite 3.53.3 和本地文件存储数据，客户端经 `127.0.0.1` 的 HTTP 和 WebSocket 连接。轻载按原尺寸生成，最多并发 8 个请求。模型和工具只回放合成的输入输出。未预设回执 p99 上限，`ok=true` 只表明本轮操作与一致性检查通过。

| 从开始请求到各检查点 | 样本数 | p95（毫秒） | p99（毫秒） | 最大值（毫秒） |
| --- | ---: | ---: | ---: | ---: |
| 暂停请求进入控制服务 | 1,800 | 188.543 | 450.815 | 1,573.887 |
| 调度端受理暂停 | 1,800 | 351.743 | 673.791 | 3,418.111 |
| 取得暂停回执 | 1,800 | 396.543 | 722.431 | 4,395.007 |
| 发送端查到消息回执 | 5,400 | 559.103 | 852.479 | 3,692.543 |
| 接收端分页核对消息 | 180,000 | 1,361.919 | 2,047.999 | 11,886.591 |
| 重连并补齐每端 10 MB 历史 | 30 | 13,213.695 | 13,459.455 | 13,459.455 |

三项暂停时延从同一起点计算。接收端按轮分页核对密文，含同群发送、排队与拉取时间。第 10 分钟 30 台设备同时重连，约 13.46 秒全部补齐。第 20 分钟起全员向同一大群发送。3,000 笔增量和 30 份快照中，2,020 笔分散提交，1,010 笔集中提交。混合回放未单独对比分散与热域两种负载。

测量阶段共 58,434 次请求。3,621 次拒绝均符合预期，包括暂停期间拦截 1,800 次、失效写者续权 1,800 次、缺片提交 20 次、旧游标要求快照 1 次。意外失败 0 次，重试 33 次，结束时积压为 0。JSON 上行约 361.10 MB、下行约 1,630.91 MB，数据库增长约 145.06 MB，WAL 峰值约 4.58 MB。以上采用十进制 MB，流量不含 HTTP 头与 WebSocket 帧。

原始报告留在本机 `artifacts/bench/p25-live30-1836.json`，不随源码分发。可运行 `node scripts/bench/summary.ts p25-live30-1836.json` 查看摘要。按[容量方案](../../20-产品设计/20261227-容量估算与压测方案.md)，仍需在独立压测端和目标 PostgreSQL 部署上预先设定时限，交叉复验三档账号与三档负载。

复现同一配置时使用新的报告名，避免覆盖原报告。

```powershell
node scripts/bench/index.ts --accounts 30 --seconds 1800 --profile light --domains mixed --loopback --concurrency 8 --payload-percent 100 --report p25-light-replay.json
```

## P27 联合复验时要串起的记录

[联合测试](../../tests/annual-flow.test.ts)在同一台主机上使用两个临时账号、三个独立设备目录和嵌入式协作服务。回归测试返回固定中英文答复。另一次[通过本机文件交接请求](../../scripts/scenarios/annual/files.ts)的复验中，两名隔离作答的子智能体分别撰写和翻译，直接合并首次答复。归档为 `artifacts/annual/round-Ou6Rej/first-pass-audit.json`。金额和文字判据由[场景校验脚本](../../scripts/scenarios/annual/report.ts)执行。测试不能证明任意模型会正确翻译，或普通聊天窗口会自动发现所有金额错误。

| 核对点 | 同一次协作中的断言 | 证据边界 |
| --- | --- | --- |
| 原表与派工 | [年报流程](../../scripts/scenarios/annual/flow.ts)按本人账号建立好友关系，点名小程读取[合成 CSV](../../scripts/scenarios/annual/ledger.csv)。重放后，工作编号仍唯一，交付记录能追到原消息。 | [附件读取](../../src/host/attachments.ts)仅支持单份、最多 32 KiB 的 UTF-8 文本、Markdown 或 CSV。未覆盖 Excel 公式。 |
| 协作与披露 | [小群流程](../../scripts/scenarios/annual/translation.ts)分别核实邀请、历史、资料、合作与付款。受托人仅可看翻译小群，可读两条记忆及其保留修订，不能读取源群、原附件或加入前的消息。 | 群主确认披露译稿所需的摘录与回信，并允许本机代发一次。[两次请求](../../scripts/scenarios/annual/flow.ts)均由付款群主林晓的设备发起，写作和翻译各一次。陈悦的受托端提交译稿，未发起模型调用。未发生真实扣费。 |
| 金额与验收 | [正反例](../../tests/annual-flow.test.ts)与[早期归档独立复算](annual-audit.md)核对季度及全年收入、成本、毛利、单位、小数位和最高收入季度。受托回复关联原消息，验收后单次授权结束，原小群和记忆不可再读。 | 代发复验时中英文各 15 个金额均相符。交付后逐个给副本的金额加一分，30 次均被脚本拒绝，原交付未改动。 |
| 交付与取回 | [交付链](../../scripts/scenarios/annual/flow.ts)拒绝旧版验收、未验收写入和未解锁下载。批准后本机文件与验收正文一致，第三端取回的备份逐字节相同，受托人不能下载。 | 三端待发箱均为空，模拟发件箱共 0 项。用实际安装客户端和部署服务复演时，另留设备、构建和回执记录。 |

## 复验方法

使用 [package.json](../../package.json) 规定的 Node.js 24。本轮使用 v24.19.0，在本机用临时账号、独立目录和合成材料复验。工作台模型测试使用注入答复或本机 HTTP 模拟服务。P37 早期工作区测试由测试程序衔接授权和文件命令，[近期补测](#近期补测)增加了四端窗口和中断恢复。未调用付费模型，未向外部发送。

| 运行范围 | 各批次结果 | 证据边界 |
| --- | --- | --- |
| 应用、工作台、协作服务及年报流程 | 51 个文件，438 例全部通过，跳过 0 例。 | 包含 [11 例联合场景](../../tests/product-trace-extra.test.ts)。沙箱内曾遇到本机 HTTP 注册失败和目录联接、硬链接检查受限。整批复跑时已允许本机回环及临时目录链接。 |
| P36、P39 与临时副本的原有模块测试 | 13 例全部通过，跳过 0 例。 | MCP 工具目录在沙箱内报 `NETWORK`，允许 127.0.0.1 回环后通过。[合成样本](../../tests/harness-copies.test.ts)共 1,402 种分块，敏感值漏出和普通值误扣均为 0。工具返回、模型输入和双端交接分别验证。 |
| [暂停与返工](../../tests/project-goal-replay.test.ts)、[邀请](../../tests/host-invitations.test.ts)、[换机清单](../../tests/host-recovery-inventory.test.ts)与[无头换件](../../tests/host-component-set.test.ts) | 7 个文件，45 例全部通过。 | 属于上面 51 个文件的子集。返工 5 例、等待条件 8 例、邀请 11 例、换机清单 4 例、无头组件切换 6 例及联合场景 11 例。 |
| [邀请](../../ui/invitations/invitations.test.mjs)、[换机清单](../../ui/restore-inventory/restore-inventory.test.mjs)与[模型重绑](../../ui/features/task-model.test.mjs) | 早期验证的 3 个文件共 5 例浏览器测试全部通过。 | 本机无头浏览器和临时构建。邀请用可控时钟推进十分钟，换机清单当时仅含 P18 一例，模型调用计数仅指模拟请求。 |
| [三端接管、四端撤权](takeover-integration.md)、[换目录恢复](delivery-recovery-integration.md)与[组件切换](component-set.md) | 7 个文件，28 例全部通过，跳过 0 例。 | P13 和 P37 各 1 例，实测关闭、重开本机回环监听，付费及发送只核对放行决定。P34 有 3 例，含 2 例工作台子进程中断和 1 例工作区批量授权。P24 有 23 例，覆盖工作台、调度、无头换件及回执。 |
| [本群组件浏览器测试](../../ui/components-switch/components-switch.test.mjs) | 2 例全部通过。 | 一例核对界面权限及过期版本，一例使用真实工作台会话。小群切换后关闭并重开宿主会话，再切回默认方案，仍有 2 项待确认。 |
| [工作区授权](../../tests/app-workspace-delivery-grant.test.ts)、[任务验收](../../tests/automation-delivery-grant.test.ts)、[交付中断](delivery-recovery-integration.md)、[文本合并](../../tests/host-patches.test.ts)与[工作区](../../tests/app-workspace.test.ts) | 5 个文件，46 例全部通过，跳过 0 例。 | 依次为 8、12、3、7、16 例。允许临时目录联接和硬链接后复跑，包含自动新建和单次覆盖两种流程。 |
| [本群交付](../../ui/directory-grant/directory-grant.test.mjs)、[文本合并](../../ui/patches/patches.test.mjs)与[放弃交付](../../ui/abandon/abandon.test.mjs) | 增加文本替换预授权前，3 个文件共 9 例全部通过。含 7 例浏览器操作和 2 例纯函数检查。 | 本群交付 5 例中，2 例模拟命令，3 例连接实际宿主会话。文本合并和放弃交付各 1 例浏览器操作，允许本机 HTTP 回环后通过。 |
| [P31 转派与付款](../../tests/p31-transfer-billing.test.ts) | 2 例全部通过。 | 四账号联测与远程工作区接口分开运行。前者核对付款绑定和模拟模型输入，后者重开 SQLite 后仍等待同一操作，能力版本与付款人相符时仅执行一次。 |
| [P36 三类清单](../../tests/p36-catalog.test.ts)、[已选工具](../../tests/p36-loaded.test.ts)、[MCP](../../tests/harness-mcp.test.ts)与[连接器](../../tests/host-connectors.test.ts) | 4 个文件，修复后 18 例全部通过。 | 初测迟到刷新仍返回 3 项。修复后旧批返回 `STALE_REFRESH`，新清单保留 2 项。撤下和替换旧工具时模拟调用各 0 次，保留原版时调用 1 次。 |
| [P36 派生记忆的修订历史](../../tests/p36-history.test.ts) | 首轮 2/6，修复后 6/6。 | 按派生时引用的来源版本检查权限。来源撤权后重建副本并交错补页，直接和间接摘录均不可查回。普通改稿仍允许有权者回看历史，独立获准的修订保留。 |
| [P36 设置页](../../ui/p36-catalog/p36-catalog.test.mjs)、[双窗口](../../ui/p36-catalog/p36-windows.test.mjs)与 [P37 项目回执](../../ui/project-receipts/project-receipts.test.mjs) | 3 个文件，5 例全部通过。含 4 例浏览器界面测试和 1 例双窗口 HTTP 测试。 | P36 设置页清除已撤记忆和知识命中。两个 HTTP 会话交错刷新，迟到页未恢复已下线工具。P37 共 3 例。1 例模拟权限变化与冲突，2 例接实际工作台，逐笔核销主群及小群回执，覆盖结项后补登记与应答丢失后只重读清单。 |
| [P17、P37 跨账号接管](../../tests/p37-revocation.test.ts)、[项目回执](../../tests/project-receipts.test.ts)与[同账号撤权](../../tests/revocation-integrated.test.ts) | 3 个文件，修复后 6 例全部通过。 | [重登漏显修复后](p37.md#修复后复验)，跨账号本机 HTTP 联测中重登首屏和预览均显示 1 项，核销后为 0，原尝试只获放行一次，原件字节未变。另用嵌入式服务验证 4 项群主核对操作，并复跑 1 项同账号四端撤权。 |
| [工具正文与副本清理](tool-copy.md)及 [U79 曾接管端重登](../../tests/temporary-resync.test.ts) | 4 个文件，修复后 24 例全部通过，跳过 0 例。 | 首轮曾接管端未取得交付期限，七天后仍留存正文。修复后重登取得原期限，无须再次接管。模拟时钟到期，原机离线，曾接管端重启后删除已交付摘录，保留进行中摘录，未导入新正文。 |
| [P09 替换预授权](../../tests/p09-granted-patch.test.ts)与[工作区提交](../../src/app/workspace/index.ts) | 7 个文件共 67 例通过，含新增 13 例。另复跑宿主 20 例及涉及目录联接、硬链接的 3 例，均通过。 | 首轮在记录写入意图后撤权、改动暂存副本两例失败。修复后在移动原件前重查授权、验收及副本。复跑覆盖了首轮受限的链接分支。 |
| [P09 文本合并界面](../../ui/patches/patches.test.mjs)及[工作区读回](p09-workbook.md) | 文本合并 5 例通过，含 2 例浏览器操作、3 例函数检查。[工作簿保留](../../tests/p09-workbook.test.ts)1 例通过，另用 openpyxl 读回三份工作簿的 6 个数值。 | 原稿变化后须重验，授权撤销后恢复逐次批准。工作区重开后，原件东、西区读数为 100、200，两份候选分别为 110、200 和 100、220。未启动 Excel 或 WPS。 |
| [P09 工作簿宿主](../../tests/p09-workbook-host.test.ts)和[工作簿界面](../../ui/workbook-candidates/workbook-candidates.test.mjs) | 宿主 7 例通过。界面 2 例通过，含 1 例路径、版本及回执检查和 1 例 Chromium 联通实际工作台会话。 | 仅导入工作区内每份不超过 32 MiB 的未加密 `.xlsx`，界面核对来源、字节数和文件摘要。重登后来源已变，仍可分别另存已存的两版。目标被占用时拒写，回执丢失后同号重试不重写。HTTP 传输由测试转接，未自动导入任务输出或启动办公软件。 |
| [P17 恢复逻辑](../../tests/p17-restore-many.test.ts)、[旧机及新机](../../tests/p17-restore.test.ts)与[换机界面](../../ui/restore-inventory/restore-inventory.test.mjs) | [初次合跑](p17-restore.md)6 例通过。后续定向回归中，5 例恢复逻辑和 2 例桌面会话均通过。浏览器 3 例通过，含 P17 两例、P18 一例。增加[最新交付可能尚未备份](../../ui/restore-inventory/BackupRestore.vue)提示后原组复跑仍通过。 | 旧机同名附件分别取回 0、1、1 块，重启后不再取块。新机预览不下载。界面首次确认只补 1 份，冲突的 2 份另经改名确认。文件名被占用不覆盖，写后应答丢失只重查。原机只备份首版，修订后未备份。新机仅见首版摘要，分块失败后再次确认，只取回首版，逐字节一致。 |
| [P17 未知控制域删除记录](../../tests/p17-control-removal.test.ts) | 加入该例后，3 个 P17 文件共 8 例通过，含前述 7 例。 | 另一已认证会话写入删除记录，独立删除项目记忆。备用机即使取得新调度资格也不导入旧任务，旧安装副本无法验收，已删记忆及历史不可读。未知删除记录仍阻止复工。下项仅对可核对的独立摘录验证恢复。 |
| [P17 单条移除](../../tests/p17-selective-removal.test.ts)、[删除记录核对](../../tests/p17-temporary-codec.test.ts)与[预览界面](../../ui/temporary/removal.test.mjs) | 合并后的临时工作区中，11 个文件共 49 例通过。含 P17 逻辑 38 例、Vue 组件逻辑 3 例、P36 撤回 6 例、会话同步和返工各 1 例。组件使用模拟宿主，未打开浏览器。 | 仅可选择完整、独立、可读的工作区摘录。核对来源、版本和原行号，逐条确认。同版两条只移除所选一条，原文件不变。新快照可接管、修订和验收。旧安装同步后清除该条正文，离线副本不会立即消失。 |
| [P17 分片与回滚](../../tests/p17-temporary-cloud.test.ts)、[中断后重查](../../tests/p17-temporary-resume.test.ts)及[受托任务](../../tests/p17-partner-removal.test.ts) | 均包含在上述 49 例。超过 1 MiB 的移除快照分片发布，错片或预览到期不提交。回执丢失后重启只查原快照。 | 同项目受托任务已认领且结果未定时不移除。改派交付后，旧端按原完成时间清理原执行者的剩余摘录。未知删除、记录缺页或旧代预览不能放行。 |
| P31 早期推荐至验收 | 早期按 P31 筛选的 14 例通过，含前述 2 例。新增 3 例另经本机 HTTP 回环复跑通过。推荐和小群派工界面另有 3 例通过。 | 两端都有同名模型且付款人独立时，校对端模拟路径收到 1 次请求，付款端 0 次。只有付款端有指定模型时，两端均为 0 次。浏览器场景由群主承担付款授权。 |
| [P31 早期独立付款及复验方法](p31-roundtrip.md#复验方法) | 旧版 4 例两轮均通过，验证了认领、回执核对和撤销。当时缺少付款设备代发，后续已改写这组用例。 | 3 例各有 1 次受托端模拟请求，含付款人两台设备都退出会话的情况。认领回执丢失的 1 例停在待核对，没有模型请求。调用中另一台付款设备撤销时，迟到结果未交付。重开受托端未重复调用。模型传输在内存中模拟，两台付款设备的请求均为 0 次。 |
| [P31 代发前后对照](../../tests/p31-roundtrip.test.ts)与[双设备](../../tests/p31-routed-assignment.test.ts) | 代发前与[四账号及工作区](../../tests/p31-transfer-billing.test.ts)合跑为 8/9。仅付款端有指定模型的一例误将项目名当会话编号，未找到等待记录。改按 `scopeId` 核对并接入代发后，三文件更新为 11 例，全部通过。 | 两端模型同名或仅付款端有指定模型时，获准的付款设备代发，付款人仍不能打开群聊。缺披露同意时未认领、未调用。付款人两台设备都离线时，受托端重开后仍等待。只有明确启用的 B 恢复后才调用一次，输入含获准摘录、无私有备注。调用中撤销或关闭不交付迟到答复。 |
| [P31 付款端模型](../../tests/p31-relay-model.test.ts) | [代发模型调用](../../src/host/relay-model.ts)单独验证 6 例通过。 | 正常调用只发送固定指令和获准摘录。模型或地址不符时未调用。回执不明时，重开后未重发。关机、撤权或配置变化后未交付迟到答复。只用模拟传输验证本机无密钥模型和演示模式，未接真实模型或产生费用。 |
| [P31 代发联测](../../tests/p31-relay-flow.test.ts)与[摘录、回信](../../tests/p31-relay-envelope.test.ts) | 11 例工作台联测及 4 例信封验证通过。 | 原消息未获披露许可时保持等待，同文另发且确认后只受理新消息。改动模型地址须重新批准。两台设备同时申请领取时只有一台获准调用。代发端断流后重开不补发。摘录和回信分别按账号加密，[设备领取资格](../../src/cloud/chat/relay.ts)另行核对，旧消息不会增添收件人。 |
| [P31 联合复跑](p31-roundtrip.md#复跑)及[云端权限与回执](../../tests/p31-relay-cloud.test.ts) | 当时 7 个文件 44 例全部通过，含上列更新后的 11 例、模型 6 例、代发联测 11 例、信封 4 例和云端 12 例。 | 原认领设备被撤销、父项目暂停后恢复、协作到期均不能再用原资格。未交付的摘录和回信在明确撤销时清除，被动到期不立即清除密文。用临时账号、嵌入式服务和内存模型传输联验，未验证真实扣费、远程部署或物理多机。 |
| [P31 跨账号数据库回环](../../tests/p31-relay-postgres.test.ts)与[打开会话时的迟到响应](../../tests/sync-focus-race.test.ts) | 全量运行时出现一次 `SYNC_STALE_ROOM`。补充场景断言并提前打开受托会话后，同一用例在临时库复跑 3 次均通过。另修复迟到响应，相关回归 27 例通过。 | 三个临时账号经本机 HTTP、WebSocket 和 PostgreSQL 协作。付款端只向本机模拟模型请求一次，受托端回复原消息，版本验收后单次授权结束。另测通知先行时保留两条消息，发请求前已落后的快照仍被拒绝。未配置本机隔离测试库时数据库用例跳过。 |
| [P36 个人资料交接](../../tests/p36-knowledge-handoff.test.ts)与[只读界面](../../ui/knowledge-sync/knowledge-sync.test.mjs) | [相关回归](p36-knowledge-handoff.md#复跑与范围)共 47 例通过，含新增 4 例工作台会话、2 例同步客户端与知识服务、3 例[私有历史设备来源](../../tests/private-device-origin.test.ts)，其余 38 例为原有回归。浏览器 3 例通过，含 1 例同账号两台临时设备、2 例模拟状态。 | 旧批只到第一页时，保留先前已核对的甲、乙、丙。独立撤回乙，再交错补页，最终仅见甲、丙、丁、戊。离线时隐藏接收清单和正文。未验证公网部署或物理多机。 |
| [P36 三类清单交错更新](../../tests/p36-concurrent-pages.test.ts) | 首轮 1/2。已有记录的读端通过，[新群员首次接收历史](../../tests/p36-concurrent-pages.test.ts#L330)时漏掉两次连续修订。修复后 2/2。与前述 6 例派生历史及 12 例[记忆库](../../tests/host-library.test.ts)一同复跑，共 20 例通过。 | 本机嵌入服务和模拟工具响应中，群记忆由 6 条减为 5 条，个人资料由 24 份减为 23 份再增至 25 份，工具由 96 个减为 95 个。撤回通知发送前断线，发布端重登补发后停用，旧页未恢复撤回项。新群员在前两页后分别重启。初测时补齐和重登后只见第 1 版。[工作台](../../src/host/library.ts)记下先到修订的消息位置，首批补齐后按原顺序重验。复测时补齐和重登后均见第 3 版，三版历史与群主一致。两笔删除均生效，迟到修订未恢复已删项。 |
| [P36 两份历史清单交错](../../tests/p36-overlapping-manifests.test.ts) | 初测 0/2。新群员补齐和重开记忆库后均只见第 1 版，群主已见第 2 版。修复后 2/2，与前述 20 例合跑共 22 例通过。 | 新清单共三页。第一页送达后，群主的另一设备确认一条修订，随后用不同操作号重发不含该项的两页旧清单，再补齐新清单。[修复后](../../src/host/library.ts)，旧清单首次或重复到齐都不会清除缺少原记录的修订。两例补齐和重开后均见第 2 版，历史与群主一致。未覆盖相同操作号的网络重试。 |
| [P36 换版与撤回](../../tests/p36-device-interleave.test.ts)、[中断恢复](../../tests/p36-withdraw-remainder.test.ts)和[重新授权](../../tests/p36-regrant-boundary.test.ts) | 3 个文件 8 例通过，含上列 49 例中的 6 例。 | 首笔发送前或第二笔送达前断网、首笔回执丢失，重登都只补尚未完成的撤回。新选资料不会随撤回自动发布。另一窗口已重新授权的资料仍可读，未确认或过期清单不会触发撤回。 |
| [P37 受托回复与实际文件](../../tests/p37-workspace-roundtrip.test.ts)及[撤销原调度端](../../tests/p37-revocation.test.ts) | 嵌入式服务合跑 2 例通过。前一例使用三个账号、四个同步客户端和临时目录。 | 测试直接连接授权检查与工作区。主人预览、验收、批准后将“基数 315”改为“基数 316”。撤销后旧端、受托端、只读端均无法提交新稿，只读端仍可读到 316。文件字节、文件标识及修改时间不再改变。未从桌面工具操作。 |
| [P39 工具正文、接管与导出](../../tests/p39-cross-device.test.ts) | 同账号两个临时工作台会话通过 1 例。工具第二次返回由测试补入虚构口令字段和普通校验串，模型及时间由测试模拟。 | 两端均能检索校验串，查不到虚构口令。第二份输出标为部分正文，并记录缺口。两端导出的五列摘要均无工具正文。交付满七天后，曾接管端和原机分别重登，四条正文从各自本机库清除，正式稿保留。 |

各批次有重复用例，结果不相加。表中保留当时的执行数量，部分文件之后新增了用例。下列命令用于按当前代码复跑，P31 的模型请求路径对照另见[回环复跑方法](p31-roundtrip.md#复跑)。

```powershell
$cases = @(
  'annual-flow', 'app-automation', 'app-defaults', 'app-governance', 'app-projects',
  'app-reassign', 'app-sync', 'app-sync-recent', 'app-wait-basis', 'app-waits', 'app-workspace',
  'app-workspace-abandon', 'app-workspace-recheck', 'automation-abandon', 'cloud-auth',
  'cloud-chat', 'cloud-control', 'cloud-files', 'host-agent-room', 'host-app',
  'host-artifacts-trace', 'host-attachments', 'host-component-set', 'host-components',
  'host-connectors', 'host-control', 'host-delete-guidance', 'host-duplicates', 'host-forward',
  'host-http', 'host-impact', 'host-invitations', 'host-jobs', 'host-knowledge-gaps',
  'host-learning', 'host-library', 'host-model-roundtrip', 'host-outbound', 'host-partners',
  'host-patches', 'host-pending-close', 'host-receipt-replay', 'host-recovery-inventory',
  'host-schedules', 'host-skill-library', 'host-task-model', 'host-temporary', 'identity-notice',
  'product-trace-extra', 'project-close-grants', 'project-goal-replay'
)
$files = $cases | ForEach-Object { "tests/$_.test.ts" }
node --test --test-concurrency=2 @files
node --test --test-concurrency=2 --test-name-pattern 'P36|P39|整份逻辑记录|备用端自动接管' tests/harness-copies.test.ts tests/harness-context.test.ts tests/harness-tools.test.ts tests/harness-rag.test.ts tests/harness-memory.test.ts tests/harness-knowledge.test.ts tests/host-temporary.test.ts tests/harness-mcp.test.ts
node --test --test-concurrency=2 tests/project-goal-replay.test.ts tests/app-waits.test.ts tests/app-wait-basis.test.ts tests/host-invitations.test.ts tests/host-recovery-inventory.test.ts tests/host-component-set.test.ts tests/product-trace-extra.test.ts
node --test --test-concurrency=1 ui/invitations/invitations.test.mjs ui/restore-inventory/restore-inventory.test.mjs ui/features/task-model.test.mjs
node --test --test-concurrency=1 tests/takeover-integrated.test.ts tests/revocation-integrated.test.ts tests/delivery-recovery-integration.test.ts tests/host-library-components.test.ts tests/app-scheduler-components.test.ts tests/host-component-set.test.ts tests/host-components.test.ts
node --test ui/components-switch/components-switch.test.mjs
node --test --test-concurrency=2 --test-reporter=spec tests/app-workspace-delivery-grant.test.ts tests/automation-delivery-grant.test.ts tests/delivery-recovery-integration.test.ts tests/host-patches.test.ts tests/app-workspace.test.ts
node --test --test-concurrency=1 --test-reporter=spec ui/directory-grant/directory-grant.test.mjs ui/patches/patches.test.mjs ui/abandon/abandon.test.mjs
node --test --test-reporter=spec tests/p31-transfer-billing.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/p36-catalog.test.ts tests/p36-loaded.test.ts tests/harness-mcp.test.ts tests/host-connectors.test.ts
node --test --test-reporter=spec tests/p36-history.test.ts
node --test --test-concurrency=1 --test-reporter=spec ui/p36-catalog/p36-catalog.test.mjs ui/p36-catalog/p36-windows.test.mjs ui/project-receipts/project-receipts.test.mjs
node --test --test-concurrency=1 --test-reporter=spec tests/p37-revocation.test.ts tests/project-receipts.test.ts tests/revocation-integrated.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/temporary-tool-integration.test.ts tests/temporary-resync.test.ts tests/host-temporary.test.ts tests/harness-copies.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/p09-granted-patch.test.ts tests/host-patches.test.ts tests/app-workspace.test.ts tests/app-workspace-recheck.test.ts tests/app-workspace-delivery-grant.test.ts tests/app-workspace-abandon.test.ts tests/app-maintenance.test.ts
node --test ui/patches/patches.test.mjs
node --test --test-concurrency=1 tests/p09-workbook.test.ts tests/p09-workbook-host.test.ts
node --test ui/workbook-candidates/workbook-candidates.test.mjs
node --test --test-concurrency=2 tests/p17-restore-many.test.ts tests/p17-restore.test.ts tests/p17-control-removal.test.ts
node --test --test-concurrency=1 tests/p17-selective-removal.test.ts tests/p17-temporary-cloud.test.ts tests/p17-temporary-codec.test.ts tests/p17-temporary-resume.test.ts tests/p17-partner-removal.test.ts tests/p17-control-removal.test.ts ui/temporary/removal.test.mjs tests/sync-focus-race.test.ts tests/rework-instruction.test.ts tests/p36-regrant-boundary.test.ts tests/p36-withdraw-remainder.test.ts
node --test ui/restore-inventory/restore-inventory.test.mjs
node --test --test-concurrency=1 --test-name-pattern 'P31' tests/p31-roundtrip.test.ts tests/p31-transfer-billing.test.ts tests/app-projects.test.ts tests/app-automation.test.ts tests/cloud-chat.test.ts tests/product-trace-extra.test.ts
node --test --test-concurrency=1 tests/p31-roundtrip.test.ts tests/p31-routed-assignment.test.ts tests/p31-transfer-billing.test.ts tests/p31-relay-cloud.test.ts tests/p31-relay-envelope.test.ts tests/p31-relay-flow.test.ts tests/p31-relay-model.test.ts
# 跨账号回环需将 MAXFO_TEST_DATABASE_URL 指向本机隔离的 PostgreSQL 测试库
node --test tests/p31-relay-postgres.test.ts
node --test --test-concurrency=1 tests/p36-knowledge-handoff.test.ts tests/private-device-origin.test.ts tests/harness-knowledge.test.ts tests/host-library.test.ts tests/host-knowledge-gaps.test.ts tests/host-knowledge-restart.test.ts
node --test --test-name-pattern="两端 Session 查同一知识清单" tests/p36-catalog.test.ts
node --test ui/knowledge-sync/knowledge-sync.test.mjs
node --test --test-concurrency=1 tests/p36-concurrent-pages.test.ts tests/p36-overlapping-manifests.test.ts tests/p36-history.test.ts tests/host-library.test.ts
node --test --test-concurrency=1 tests/p36-device-interleave.test.ts tests/p36-withdraw-remainder.test.ts tests/p36-regrant-boundary.test.ts
node --test --test-concurrency=1 tests/p37-workspace-roundtrip.test.ts tests/p37-revocation.test.ts
node --test tests/p39-cross-device.test.ts
node node_modules/typescript/bin/tsc --noEmit --pretty false
```

- 部分浏览器专项依赖 `dist`。复验全部界面前先执行 `npm run build`，准备本机 Chrome 或 Edge。[主界面](../../ui/checks/browser.test.mjs)和[设置](../../ui/features/settings.test.mjs)以外还有各功能目录的用例，运行 `node --test --test-concurrency=1 "ui/**/*.test.mjs"` 可一并选取。浏览器用例不计入上述 Node 模块测试数字。
- [桌面验证](../../ops/desktop/README.md)、[PostgreSQL 验证](../../ops/cloud/README.md)和[容量回放](../../scripts/bench/README.md)须分别记录构建、环境、输入、实得、证据路径及跳过项。真实外部工具和计费按总体方案 G3、G4 的放行顺序另行核实。

## 近期补测

下表分列本机实测与未验证范围。浏览器用例在独立工作目录运行，P17 在构建后单独重跑。其余为主目录定向复跑，既有批次见[复验方法](#复验方法)。各批次可能包含相同用例。

| 场景 | 实测结果 | 验证边界 |
| --- | --- | --- |
| P06 [任务设置](../task-settings.md) | [任务模型](../../tests/host-task-model.test.ts)与[提示词](../../tests/host-task-prompt.test.ts)、[版本保留](../../tests/prompt-upgrade-handover.test.ts)共 14 例通过。[提示词界面](../../ui/features/task-prompts.test.mjs)另有 1 例通过。取消或默认版已变不切换，确认后仅影响所选任务的下次生成。 | 已发请求、其他任务和已完成章节保持原样。模型答复为模拟数据。 |
| [通用设置](../../ui/features/PreferencesPanel.vue)与 P22 | [经验参数](../../tests/host-experience-settings.test.ts)、[重启计分](../../tests/experience-scoring-restart.test.ts)、[候选自评](../../tests/host-self-assessment.test.ts)和[原文范围](../../tests/host-demo-stats-input.test.ts)共 8 例通过。[设置界面](../../ui/features/settings.test.mjs)另有 1 例通过。调整 K 改变排序，成败记录不变。 | 只核对原文字符数、行数和 UTF-8 字节数。附件、普通报告、版本或权限不符时不记程序自评。界面核对 K 和重试次数的保存。[安全重试](../../tests/harness-tools.test.ts) 2 例、[嵌套与递归](../../tests/skill-call-boundaries.test.ts) 3 例另测，未串联设置变更与工具执行。 |
| P17 [摘录与恢复](p17-selective.md) | 8 个文件 45 例通过。[浏览器移除](../../ui/temporary/receipt-removal.test.mjs)另有 1 例通过。取消后重新核对，只移除第 2–3 行所在摘录，重登后第 4 行及原文件仍在。 | [未决回执](../../tests/p17-temporary-cloud.test.ts)、[已认领但未回复的协作](../../tests/p17-partner-removal.test.ts)或删除记录缺页会阻止移除或复工。离线旧设备可能仍保留正文，须在重连后清理。 |
| P17、P18 [同名附件](../../tests/attachment-labels.test.ts) | 编号检查 3 例及[浏览器](../../ui/checks/attachment-labels.test.mjs) 1 例通过。同名等长附件按会话内消息序号区分，刷新、换群、翻页后仍能下载对应原件。 | 原文件名和下载编号保留。分块补传另见[旧机恢复](p17-restore.md)。 |
| P36 [共用数据库](../../tests/p36-shared-store.test.ts)与[重新授权](../../tests/p36-shared-regrant.test.ts) | 5 个文件 13 例通过，含同设备两窗口共用 SQLite 的 5 例。旧撤回回执迟到时，新授权和新一轮待撤项均保留。 | 使用嵌入式服务。撤回须送达接收端并核对，未验证网络隔离时即时停用所有已存副本。 |
| P37 [单文件协作](../../src/shared/file-text.ts) | 工作台与恢复 17 例、[界面逻辑](../../ui/file-text/file-text.test.mjs) 11 例、[浏览器](../../ui/file-text/file-text-browser.test.mjs) 2 例通过。浏览器四端经本机 HTTP 联测，写入 1 次，撤销委托后读端仍可看原先分享的旧版。 | [上游设备撤销](../../tests/p37-file-text.test.ts)另测三方拒绝提稿，文件内容、标识和修改时间未变。[工具执行前撤权](../../tests/harness-tools.test.ts)另有 1 例通过。浏览器未接外部工具。 |
| P37 [写入中断](../../tests/p37-file-text-recovery.test.ts) | 包含在上一行。原件改名后中断，重新登录并结项，群主在原设备核对后单独确认，逐字节恢复原件，项目仍关闭。 | [原进程仍存活](../../tests/p37-file-text-publisher.test.ts)、原路径被占或受保护的原件被修改时均不写回。未模拟物理断电。 |
| P09、P19、P31、P33 | [工作簿修订](../../tests/p09-workbook-revision.test.ts) 1 例、[付款配置](../../tests/p31-relay-choice.test.ts)与[双窗口撤销](../../tests/p31-relay-windows.test.ts) 9 例、[重新入群](../../tests/forward-rehire.test.ts) 1 例通过。 | 工作簿遇人工改动须重验并另存。付款端迟到回执不能恢复旧批准。收件人重新入群须再确认。未调用办公软件或实际扣费。 |

```powershell
node --test --test-concurrency=2 --test-reporter=spec tests/p17-control-removal.test.ts tests/p17-partner-removal.test.ts tests/p17-restore-many.test.ts tests/p17-restore.test.ts tests/p17-selective-removal.test.ts tests/p17-temporary-cloud.test.ts tests/p17-temporary-codec.test.ts tests/p17-temporary-resume.test.ts
node --test --test-concurrency=2 --test-reporter=spec tests/p36-shared-store.test.ts tests/p36-shared-regrant.test.ts tests/p36-regrant-boundary.test.ts tests/p36-withdraw-remainder.test.ts tests/p36-device-interleave.test.ts
node --test --test-concurrency=2 --test-reporter=spec tests/p37-file-text.test.ts tests/p37-file-text-session.test.ts tests/p37-file-text-publisher.test.ts tests/p37-file-text-recovery.test.ts ui/file-text/file-text.test.mjs
node --test --test-concurrency=2 --test-reporter=spec tests/host-task-prompt.test.ts tests/prompt-upgrade-handover.test.ts tests/host-experience-settings.test.ts tests/experience-scoring-restart.test.ts tests/host-self-assessment.test.ts tests/host-demo-stats-input.test.ts tests/host-task-model.test.ts
node --test --test-concurrency=2 --test-reporter=spec tests/p09-workbook-revision.test.ts tests/attachment-labels.test.ts tests/p31-relay-choice.test.ts tests/p31-relay-windows.test.ts tests/forward-rehire.test.ts tests/skill-call-boundaries.test.ts
node --test --test-name-pattern 'Safe transport retries|Retry caps|P37 a revoked parent' tests/harness-tools.test.ts
node --test --test-concurrency=1 ui/file-text/file-text-browser.test.mjs ui/features/settings.test.mjs ui/features/task-prompts.test.mjs ui/checks/attachment-labels.test.mjs
# P17 的移除用例读取已构建的 dist
npm run build
node --test ui/temporary/receipt-removal.test.mjs
```

## P25 协作回放与恢复

[100 账号两轮回放](p25-live.md#两轮对账与观察线)均使用本机 SQLite 与合成载荷。首轮有 1 笔增量未完成，复测无传输错误，未自动重试失败写入。首轮断连原因尚未确认。

| 检查点 | 首轮 | 复测 |
| --- | ---: | ---: |
| 增量完成数 | 49,999 / 50,000 | 50,000 / 50,000 |
| 暂停回执 p99 | 1,329.151 毫秒 | 1,260.543 毫秒 |
| 控制周期排程延后 p99 | 16,637.951 毫秒 | 9,666.559 毫秒 |
| 全部任务排程延后 p99 | 37,486.591 毫秒 | 12,369.919 毫秒 |

后三项复测均超出 1 秒诊断观察线。两轮均未预设正式 p99 门槛，不能判定控制通道达标。复测原始报告在本机 `artifacts/bench/p25-live100-2046.json`，可运行 `node scripts/bench/summary.ts p25-live100-2046.json` 查看摘要。

## 待发箱与离线协作

以下补测对应 P02、P13、P14 和 P15。宿主用临时账号和独立设备目录连接嵌入式协作服务，由测试切断连接，模型答复使用合成材料。下方第一条命令所列 8 个文件共 37 例通过，含[回执重放](../../tests/host-receipt-replay.test.ts)和[结项核对](../../tests/host-pending-close.test.ts)。分项结果与该组有重叠，浏览器测试另计。

| 复验 | 结果及边界 |
| --- | --- |
| [P02、P14 待发箱执行者](../../tests/outbox-assignee.test.ts) | 初测 4 例均缺执行者编号，修复后 4 例通过。同群同文的普通消息和两名同名执行者的派工，重启后按原编号反序选发，只生成两项对应工作。原执行者被移除后，换同名新人或重邀原人均未投递旧指派。已收件但回执丢失时只补一项工作。 |
| [P14 待发箱界面](../../ui/outbox-review/outbox-review.test.mjs) | Chrome 和 Edge 各通过同样的 2 例。320 像素宽的窗口连接真实工作台，重连后未代发。发送普通消息没有建任务，批量删除两条后，选发剩余指派只建立一项工作，执行者和原消息编号均相符。另用模拟状态验证批量发送时逐项重查权限。 |
| [P14 自动消息与本人草稿](../../tests/outbox-system-message.test.ts) | 首轮 3/7。自动进度通知和私聊回复曾混入待发箱，隐藏后为 5/7，仍可按编号操作被拒收的自动通知。[工作台](../../src/host/desk.ts)在选发、删除时再核对消息来源后 7/7。本人主动以智能体身份发言、引用回复并附带文件、确认转发均可按原规则处理。本人消息回执未明时只核对，不允许删除。 |
| [P14 失效指派与附件上传](../../tests/outbox-before-upload.test.ts) | 初测 1/5，结项或委托到期后旧指派仍可能发出，收件范围变化时仍尝试上传。修复后通过 5/5。经 `outbox.send` 选发时，有效指派可上传，结项或本机已到委托截止时拒绝旧指派，收件范围未变的同文普通消息仍可发。协作到期改变收件范围后，原指派和普通附件都未发起上传。 |
| [P14 管理席指派](../../tests/outbox-manager.test.ts) | 首轮旧草稿与同名执行者对照通过 1/2，修复后 2/2。追加的新指派两例初测时，在线直发完成了上传，仅入箱也能保存。修复后 4/4。旧管理席指派可删除，拒绝选发。在线或仅入箱的新指派均在上传前被拒。与管理席同名且岗位名为 `admin` 的普通执行者仍能按本人编号接单。 |
| [P14 结项后重试](../../tests/outbox-retry-policy.test.ts) | 初测 1/5。经 `send` 按原编号重试和在线新派工均完成上传，断线或仅入箱时还会保存新派工。与待发箱选发[共用派工检查](../../src/host/desk.ts)后通过 5/5。上述操作均未上传或投递，原草稿保留，同文普通附件仍能发送。结项前已发出的指派按原编号核对，迟到后只记一次历史，没有重传或新建任务。同步复跑待发箱界面和接收范围变化两组，共 3 例通过。 |
| [P14 接收范围变化](../../ui/outbox-revision/outbox-revision.test.mjs) | 初测时协作到期后原执行者仍在群内，界面未发现接收范围已变。修复后 Chrome 和 Edge 各通过同一例。320 像素宽的 Vue 待发箱接入工作台会话，原指派及同文普通附件均禁发可删，未发起上传。按新范围撰写的消息可单独发送。该例验证界面操作。 |
| [P13 至 P15 离线状态](../../tests/offline-policy-review.test.ts) | 初测时个人问答不在待发箱内，但消息状态误标为待发。另有离线资格标志缺失、点击入箱时恰好重连却直接发送两处问题。修复后 4 例均通过。个人问答标为待同步，只调用模型一次，两次联网刷新共归档一问一答。群消息经选发才投递，未选附件仍待发。资格过期时不调用模型。主群、小群均在调度端确认后才显示已暂停。 |
| [P13 暂停与移交并发](../../tests/pause-pending-handoff.test.ts) | 首轮仅提示移交，漏显“暂停尚未生效”。[修复后](../../src/host/control.ts)与上组 4 例合跑，5 例通过。移交和暂停同时等待时两项提示并列，禁止执行。原端重连后先受理暂停、再移交，新调度端保持已暂停。 |
| [P13 接回新增小群](takeover-integration.md#p13-离线后接回新增小群) | [两端回归](../../tests/takeover-freshness.test.ts)初测 2/3，修复后 3/3。原端进度未变时能接回另一端新建的第二章，两章各生成一次。本机旧群有未同步验收或新群有未同步草稿时，暂停整批接回。旧设备缺群清单且无法还原原范围时仍需核对。另 2 例旧版兼容性检查仅在隔离环境运行。 |
| [P02、P14、P15 输入框和会话草稿](../../ui/draft-assignment/draft-assignment.test.mjs) | 初测 4/9。改写草稿、表情替换点名、粘贴姓名后补空格、粘贴相同前缀覆盖原文这 4 项误带执行者编号，另 1 项在保存草稿期间重连时漏传仅入箱标志。首轮修复并新增两例后为 10/11。粘贴事件不携带文本时，追加正文误清原指派。[按粘贴前选区核对](../../ui/components/Composer.vue)后 11/11。Chrome 运行实际 Vue 应用，模拟接口与粘贴事件，核对发送参数，未使用系统剪贴板。 |

```powershell
node --test --test-concurrency=1 tests/outbox-assignee.test.ts tests/outbox-system-message.test.ts tests/outbox-before-upload.test.ts tests/outbox-manager.test.ts tests/outbox-retry-policy.test.ts tests/offline-policy-review.test.ts tests/host-receipt-replay.test.ts tests/host-pending-close.test.ts
node --test --test-concurrency=1 tests/offline-policy-review.test.ts tests/pause-pending-handoff.test.ts tests/takeover-freshness.test.ts
node --test --test-concurrency=1 ui/outbox-review/outbox-review.test.mjs ui/outbox-revision/outbox-revision.test.mjs ui/draft-assignment/draft-assignment.test.mjs
```

## 系统好友的工作记录导出

按[桌面设计的通讯录要求](../../20-产品设计/20261227-账号与桌面客户端.md#L38)，从[通讯录](../../ui/components/Contacts.vue)进入“系统好友 → 工作记录”。该入口只供查询、筛选和导出，向它发送消息会被拒绝。[工作台](../../src/host/desk.ts)在每次翻页和导出前刷新当前权限。[列表和 CSV](../../src/host/config.ts)共用筛选条件，可按执行者筛选，导出仅含时间、项目、任务、操作和状态五列。

| 复验 | 结果及边界 |
| --- | --- |
| [真实会话与摘要导出](../../tests/summary-export-live.test.ts) | 首轮 3 例均失败。修复后与[工作台原有测试](../../tests/host-app.test.ts)合跑，7 例全部通过。两个项目共用任务编号时可按项目、执行者和状态区分。跨 UTC 午夜的合成历史共匹配 503 条，分 11 页逐项核对，导出包含首尾毫秒的记录，未受首页 500 条限制。 |
| [协作撤回](../../tests/summary-export-live.test.ts#L132) | 属于上面 3 例。群主撤回协作后，受托端不先手动刷新，直接导出只匹配该协作的记录时只得到表头，随后翻页也看不到旧协作。其他本人记录保留。未导出聊天正文或任务计划原文。 |
| [工作记录界面](../../ui/features/ActivityPanel.vue)与[浏览器筛选测试](../../ui/features/activity-filters.test.mjs) | 1 例通过。核对组合条件、过期响应、分页和生成的 CSV 内容。该例使用内存数据和浏览器内的文件对象，未向下载目录保存文件。 |

复跑时使用临时账号、嵌入式协作服务和本机无头浏览器。导出测试未覆盖外部电子表格程序的导入显示。

```powershell
node --test --test-concurrency=1 tests/summary-export-live.test.ts tests/host-app.test.ts
node --test ui/features/activity-filters.test.mjs
```
