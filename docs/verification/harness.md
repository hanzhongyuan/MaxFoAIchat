# AI Harness 验收证据对照

按[设计导航](../../30-AI-Harness/00-设计文稿导航.md)核对 **16 个模块和 7 个专题**。[HX01–HX22](../../40-开源系统调研/02-Harness对照.md#L35)的关键判据均有直接证据。**通用约定仍只有部分证据。** 同一份年报已验证宿主组件组合往返切换、撤权期间的同步缺口，以及[发送待核时逐轮替换四个入口](harness-full-swap.md)。空库无法凭相同编号核对原操作，四类完整实现的独立迁移仍待验证。

“直接”表示有实测断言核对该行的关键判据。“部分”表示仅核实了分段行为或相邻路径。级别按设计场景统计。桌面装配、外部服务兼容和跨设备验收另查。参见[用户要求 U208–U209](../../03-原话与决策索引.md#L347)、[复核处理 Q-07 至 Q-14](../../11-首版方案与1.1复核处理.md#L22)、[微内核](kernel.md)及[产品](product.md)。

## 本轮实测

Windows x64、Node.js 24.19.0、SQLite 3.53.3。使用临时数据库、模拟出口、本机 HTTP 回环和受信测试子进程。未调用付费模型或向外部收件人投递。下表按文件组列出结果，组间和先前回归有交集，不能相加。

| 补测范围 | 联跑结果 | 核对重点 |
| --- | --- | --- |
| [年报四类组件交接](harness-full-swap.md) | **18/18**，含新增 8 例 | 发送结果未知时交接、同库核对、跨库恢复与空库对照。 |
| [工具精确加载](../../tests/tool-exact-name.test.ts)与[宿主会话](../../tests/host-exact-tool.test.ts) | **34/34**，含精确加载 9 例、会话 1 例及原工具和连接器回归 | 按服务名和工具名加载定义，检查同名歧义、权限及任务隔离。 |
| [项目续写](../../tests/session-continuation.test.ts)与[模型服务](../../tests/harness-model.test.ts) | 修复前 24/29，修复后 **29/29** | 识别无新增内容的续写，保留有效断点和格式。 |
| [旧账号提示词](../../tests/default-role-upgrade.test.ts)、[默认岗位](../../tests/app-defaults.test.ts)与[岗位管理](../../tests/harness-roles.test.ts) | 修复前 15/17，修复后 **17/17** | 登录时只补整条缺失的内置提示词，保留已有版本与待审稿。 |
| [工作记录](../../tests/summary-export-live.test.ts)与[宿主主链](../../tests/host-app.test.ts) | 修复前 4/7，修复后 **7/7** | 列表和导出采用同一组条件及当前可见范围。浏览器另验。 |

### 先前回归

- **宿主、Harness 与扩展场景在新增换件联测前联跑 480/480 通过，零跳过。** 首轮 473/479，后续新增和修订用例，计数有变化。早期 [P06 分片流](../../tests/harness-model.test.ts#L54)曾单次返回 `unknown`，单独和同序复跑均通过，首次异常原因未定位。
- [回滚保护](../../tests/harness-trace.test.ts)首测暴露四类提前调用。修复后[推理与向量编码](../../src/harness/model/index.ts#L229)、[提供方代执行](../../src/harness/model/gateway.ts#L138)和[进度投递](../../src/harness/runtime/progress.ts#L115)在外层回滚前调用数均为零，之后同号连试两次合计一次。
- **七个联合文件复验 36/36 通过。** 首测 29/36，发现翻页重复或漏段、取附件或续写时仍使用已撤回材料、暂停恢复后[模型选择丢失](../../tests/project-goal-replay.test.ts#L168)。修复后原例全部通过。详见[长上下文](long-context.md)和[三类资料协作](insight-context.md)。
- **Harness、分页与无群聊年报在新增换件联测前联跑 273/273 通过，零跳过。** [分页时钟](../../tests/context-clock-rollback.test.ts#L20)首测在每次回拨 1 毫秒时重复或漏段，修复后前进、同毫秒、间歇前进及回拨四组均通过。
- **工具、接管、撤权与组件切换复验 45/45 通过。** [工具检索](../../tests/tool-narrowing.test.ts#L31)四例误匹配均已修复。另加[微弱向量噪声](../../tests/tool-vector-noise.test.ts#L55)时首测 1/3，`query volcano` 误匹配三项仓储与运输工具。调整[词项匹配](../../src/harness/tools/retrieval.ts#L149)后 3/3 通过，长短简介及跨语言查询仍命中。

## 宿主装配

下表区分应用命令、宿主会话和浏览器验证。每组实测范围以复跑命令为准。

| 能力 | 实现与实测证据 | 验证边界 |
| --- | --- | --- |
| 岗位与记忆 | [组件组合](../../src/host/component-set.ts#L40)更换记忆检索与任务排序。[独立进程](../../tests/host-component-set.test.ts#L118)提交后立即退出，重开仍只确认一次金额单位更正。[并发确认](../../tests/host-component-set.test.ts#L327)只写一份修订。 | 同一账号的 SQLite。检查了[失效实现与回退](../../tests/host-component-set.test.ts#L197)，未验证异机迁移。 |
| 项目内切换 | [会话确认](../../src/host/desk.ts#L495)并[联合切换](../../src/host/library.ts#L373)后，[重登仍保留各项目选择](../../tests/host-library-components.test.ts#L259)。[待确认修订、删除记录和已满足的等待](../../tests/host-library-components.test.ts#L111)保留。[实际领取顺序](../../tests/app-scheduler-components.test.ts#L64)由计划顺序切为截止时间优先，依赖未满足仍不领取。 | [交接不携带激活状态](../../tests/app-scheduler-components.test.ts#L95)，新端需独立授权。详见[组件切换](component-set.md)。 |
| 建群与调度 | [受托建群](../../src/host/rooms.ts#L176)需确认，[发起者只接单一次](../../tests/host-agent-room.test.ts#L44)。[周期派工](../../src/host/schedules.ts#L125)可[换机补期](../../tests/host-schedules.test.ts#L320)，[局部变更](../../tests/host-schedules.test.ts#L219)不阻塞无关周期。 | 多个客户端共用内嵌服务。 |
| 重复审查 | [宿主调用 TaskReviewer](../../src/host/duplicates.ts#L130)，按[实际分工](../../tests/host-duplicates.test.ts#L110)区分分段和独立复核。[真实派工](../../tests/host-duplicates.test.ts#L400)前十项不审查，第十一项触发一次，等待期间均能提交，疑点仅进工作记录。[暂停后](../../tests/host-duplicates.test.ts#L299)拒绝迟到报告。 | 模型由本机 HTTP 服务模拟。 |
| 改稿与交付 | [影响定位](../../src/host/impact.ts#L173)要求[受影响章节及摘要重新验收](../../tests/host-impact.test.ts#L57)。[文件修订](../../src/host/patches.ts#L89)可在[回执丢失](../../tests/host-patches.test.ts#L215)后补登记，另测[双端取回](../../tests/host-app.test.ts#L91)。 | 章节定位和真实文件写回分开验证。 |
| 目录授权 | [预授权](../../src/app/automation/delivery-grant.ts#L25)只允许在指定目录新建指定类型的文件。验收时需[显式指定授权](../../tests/automation-delivery-grant.test.ts#L101)，[仍有分歧](../../tests/automation-delivery-grant.test.ts#L191)时不写入，[同名不覆盖](../../tests/automation-delivery-grant.test.ts#L205)，[回执中断](../../tests/automation-delivery-grant.test.ts#L271)后重启不重写。[项目结项](../../tests/automation-delivery-grant.test.ts#L318)撤销相关授权。 | 应用与[工作区](../../tests/app-workspace-delivery-grant.test.ts#L167)联跑 20/20。浏览器 5/5，其中三例接入真实会话，覆盖[逐次确认](../../ui/directory-grant/directory-grant.test.mjs#L270)、[小群撤销](../../ui/directory-grant/directory-grant.test.mjs#L287)和[同名换目录](../../ui/directory-grant/directory-grant.test.mjs#L346)。 |
| 交付中断 | [文件已写入](../../tests/delivery-recovery-integration.test.ts#L164)后，换目录或换成相同内容的另一文件均不能补回执。[安装前中断](../../tests/delivery-recovery-integration.test.ts#L250)保留群主选择，[第二项失败](../../tests/delivery-recovery-integration.test.ts#L308)不抹去首项。 | [子进程](delivery-recovery-integration.md)在选定写入点退出，未模拟整机断电。 |
| 离线撤权 | [两笔写入已准备](../../tests/revocation-integrated.test.ts#L90)后撤掉离线写入端，原授权和委托写入均返回 `ABORTED`，正式文件与交付清单未变。独立的只读授权仍可用。 | 测试程序将读取许可与原机文件命令串联，异机未获得文件句柄。 |
| 断线接管 | [复用候选与摘录](../../tests/takeover-integrated.test.ts#L133)后迟到的生成与发送回执不引发重派。首测新端完成汇总后旧端仍误发失败消息，修后独立复跑 1/1 通过。 | [接管复验](takeover-integration.md)使用独立目录和本机回环。 |
| 临时副本 | [副本命令](../../src/host/temporary.ts#L205)在[移交后](../../tests/host-artifacts-trace.test.ts#L223)只恢复第 2–4 行。交付[满七天](../../tests/host-artifacts-trace.test.ts#L139)清除副本，原件、聊天附件和备份仍可用。[上游已过期](../../tests/host-temporary.test.ts#L312)时派生摘要也不能落库。 | [切回原端](../../tests/host-temporary.test.ts#L291)和[损坏回滚](../../tests/host-temporary.test.ts#L322)用测试时钟和本机会话。 |
| 工具副本 | [争议返工](../../tests/temporary-tool-integration.test.ts#L108)首测两次真实统计都缺副本。修后[自动留存](../../src/host/intelligence.ts#L344)两份输入和两份输出，接管端可核验，其他任务不可查。 | 原测试要求接管端直接交付，被正确拒绝。修订后验证回交原机，交付满七天重启后四条正文全部移除，正式稿仍在。见[副本复核](tool-copy.md)。 |
| 恢复清单 | [清单](../../src/host/recovery-inventory.ts#L68)按[原消息和交付回执](../../tests/host-recovery-inventory.test.ts#L65)区分同名文件，只有摘录时标出缺少原件。[离群后](../../tests/host-recovery-inventory.test.ts#L171)不能沿用缓存。[历史不完整](../../tests/host-recovery-inventory.test.ts#L195)时只列已同步内容，不改变已读状态。 | 未重建源表公式或未读部分。 |
| 知识检索 | [查询动作](../../src/host/intelligence.ts#L426)默认仍返回数组。指定 `includeCoverage: true` 后，[命中及空结果](../../tests/host-knowledge-gaps.test.ts#L38)均返回 `items` 和 `gaps`，只允许[两种关键词检索提示](../../tests/host-knowledge-gaps.test.ts#L57)。 | [无头浏览器](../../tests/knowledge-panel.integration.test.mjs#L23)挂载真实[面板](../../ui/features/KnowledgePanel.vue#L125)并调用实际会话，命中和空结果均显示范围，改词或删源后迟到的正文和提示不回显。未测安装包。 |
| 聊天删除指引 | [删除指引](../../src/host/intelligence.ts#L185)两例首测失败，复跑[演示及本机模型](../../tests/host-delete-guidance.test.ts#L64)均引导到设置核对影响并确认，无删除请求或历史变化。 | 本机模型使用模拟回复。 |
| 模型回环 | 上轮三例需服务端强制断开，修复后 6/6 通过。[退出](../../src/host/session.ts#L98)和[关窗](../../src/host/session.ts#L245)在等待前发出取消，[离线私聊及提示词试跑](../../tests/host-model-roundtrip.test.ts#L248)均能断开。 | [续写](../../tests/host-model-roundtrip.test.ts#L144)、[暂停](../../tests/host-model-roundtrip.test.ts#L176)、[换号](../../tests/host-model-roundtrip.test.ts#L216)用真实本机 HTTP，未调用商业服务。 |
| 项目续写 | [断点拼接](../../src/harness/model/index.ts#L131)后[没有新增内容](../../src/harness/model/index.ts#L388)即停止。首段截断后，第二次只返回空白、带空白的原文或重复末段时，[两次请求后任务失败](../../tests/session-continuation.test.ts#L167)，有暂停编号，无候选稿。持续截断时[首轮加 16 次自动续写](../../tests/session-continuation.test.ts#L249)仍不提交。 | 真实会话和调度，模型响应由测试提供。保留[换行、单字和列表](../../tests/session-continuation.test.ts#L178)以及[另起一行的相同短数字](../../tests/session-continuation.test.ts#L191)，[长文断点](../../tests/session-continuation.test.ts#L199)不切开表情字符。[换岗位模型](../../tests/session-continuation.test.ts#L211)与[手动暂停](../../tests/session-continuation.test.ts#L262)另验。 |
| 岗位与统计工具 | [新账号逐一创建 11 个岗位](../../tests/role-guidance.test.ts#L112)，只加载所选模板、昵称与通用指令。[两段原文](../../tests/role-guidance.test.ts#L189)分别取得统计结果。 | [岗位回放](role-guidance.md)模拟模型答复，实际执行本地工具。 |
| 岗位提示词补齐 | [登录时核对五类内置提示词](../../src/host/prompts.ts#L39)。局部恢复后无论是否有安装标记，[缺失的岗位职责](../../tests/default-role-upgrade.test.ts#L135)只补第 1 版，保留用户启用的人格第 2 版和待审框架稿。[换号重登](../../tests/default-role-upgrade.test.ts#L74)后，私聊仍沿用微调、昵称和岗位模型。 | 由测试构造局部恢复的账号库。[仅剩草稿或生效索引指向缺失版本](../../tests/default-role-upgrade.test.ts#L162)时登录被拒，未自动启用草稿。未模拟安装途中断电。 |
| 工具与 MCP 检索 | [本机目录](../../src/harness/tools/catalog.ts#L271)能[用中文查到英文数据库操作](../../tests/host-tool-find-quality.test.ts#L10)，只返回简介。MCP [查找](../../src/host/connectors.ts#L140)先查本机目录，[刷新前后](../../tests/host-mcp-find-quality.test.ts#L12)不向服务端转发检索词。[同名 MCP 工具](../../tests/temporary-tool-integration.test.ts#L269)执行后，目录与未获单独许可的参数不写入副本。 | [混排复验](../../tests/tool-narrowing.test.ts#L51)中，`read file` 首选读文件，`table` 优先查表。MCP 用本机模拟服务。[自然语言检索](tool-discovery-audit.md)仍有英文多义词误召。 |
| 工作记录 | [列表和导出](../../src/host/desk.ts#L415)先刷新权限，再按[相同条件](../../src/host/config.ts#L139)筛选。两个项目用同一任务编号，[项目、任务、执行者、操作和状态](../../tests/summary-export-live.test.ts#L67)精确匹配后只剩一条。群主撤销合作后，受托端[立即导出和再次查询](../../tests/summary-export-live.test.ts#L132)均排除旧记录。 | [跨 UTC 午夜的 503 条记录](../../tests/summary-export-live.test.ts#L93)按真实项目回执合成，11 页和完整 CSV 逐行一致，含首尾毫秒。执行者可筛选，导出仍只含时间、项目、任务、操作和状态。 |
| 分享与外发 | [摘要转发](../../src/host/forward.ts#L41)在[目标群扩员](../../tests/host-forward.test.ts#L142)后拒绝旧批准。[本机发件箱](../../src/host/outbound.ts#L136)在[切换账号与断流](../../tests/host-outbound.test.ts#L116)后按原账号核对。 | 模拟发件箱只写入本机，不验证真实邮件服务。 |
| 技能库 | [技能命令](../../src/host/skills.ts#L311)可从[会话创建、试跑与启用](../../tests/host-skill-library.test.ts#L291)。[失败修订](../../tests/host-skill-library.test.ts#L121)保留原版。 | 使用预设样例，未验证任意外部脚本。 |

[应用派工](../../src/app/automation/index.ts)接入 `TaskScheduler`，[宿主运行](../../src/host/intelligence.ts#L294)接入 `AgentLoop`。本轮未在 `src/app`、`src/host` 找到直接调用 `GoalManager`、`ProgressManager` 或 `ContextBuilder.recordWrite` 的入口。整体验收、进度投递与交付写入追溯仍需联合核实。

工作记录的浏览器测试分两组。[精确筛选面板](../../ui/features/activity-filters.test.mjs#L33) **1/1**，在上海时区、360 像素宽度下，跨日区间命中 51 条，第二页导出仍包含全部 51 条。改条件后迟到的旧结果未覆盖新列表，时间无效时禁止导出。该测试将[面板](../../ui/features/ActivityPanel.vue#L40)直接接到内存库的分页和导出函数，在内存中核对 CSV。另一次[设置页联测](../../ui/features/settings.test.mjs#L241) **1/1**，用临时设备验证关键词筛选和导出，未逐项走完精确条件。

### 按服务名和工具名加载定义

[独立工具管理器](../../src/harness/tools/catalog.ts#L225)默认使用 `find_tool` v1。[宿主](../../src/host/intelligence.ts#L277)显式设置 `exactNameLookup: true` 启用 v2。[同库回放](../../tests/tool-exact-name.test.ts#L25)仍可使用 v1 原引用。v2 保留用 `query` 查简介、用 `ref` 加载定义两种方式，新增 `{service, name}` 直接加载。三种方式[不能混用](../../tests/tool-exact-name.test.ts#L54)。

- [精确加载](../../tests/tool-exact-name.test.ts#L73)区分大小写，不经排序，也不执行目标工具。多个可见绑定或版本[返回 `AMBIGUOUS_TOOL`](../../tests/tool-exact-name.test.ts#L104)。[发现与加载权限分别核对](../../tests/tool-exact-name.test.ts#L151)，同库重建管理器后，[原任务不能凭同名自动更换绑定或版本](../../tests/tool-exact-name.test.ts#L183)。
- [MCP 按需刷新](../../src/host/connectors.ts#L156)只访问已授权且配置了对应名称的服务。[本机回环](../../tests/tool-exact-name.test.ts#L201)中，近似名零请求，精确命中只初始化并取目录，未调用业务工具。撤权后原选择失效。
- [真实宿主会话](../../tests/host-exact-tool.test.ts#L33)查找仅授权给另一智能体的同名 MCP 工具时返回 `UNAVAILABLE`。随后按名加载本机 `local.text` 的 `text_stats`，下一轮工具菜单才出现其参数定义。实际执行返回 [5 个字符、2 行、10 字节](../../tests/host-exact-tool.test.ts#L114)。[同一智能体的新任务](../../tests/host-exact-tool.test.ts#L118)只见 `find_tool`，没有上次工具调用和回执。模型回复由测试提供，预先刷新目录后 MCP 服务未再收到请求。

[四组本地配对题](../../scripts/scenarios/exact/README.md)中，两版各通过 4 题。给出服务名与工具名的三题，v2 每题少一轮模型请求，纯文字题均用四轮。四题合计从 17 轮降至 14 轮，目录调用从 12 次降至 7 次，业务调用均为 6 次。各题每版仅一次，由不同答题者独立选择步骤。结果限于合成数据，未测线上时延或费用。

## 16 个独立模块

| 编号 | 原判据 | 实现入口 | 证据级别与实测 | 尚待核对 |
| --- | --- | --- | --- | --- |
| HX01 | [智能体管理](../../30-AI-Harness/20261226-智能体管理.md#L89) | [按路由唤醒](../../src/harness/roles/agents.ts#L186) | **直接** 换路由后拒绝旧请求及旧提交。[双项目同名任务](../../tests/insight-context-extra.test.ts#L301)由同一智能体处理，重登后经验只进原项目，私聊只见个人材料。[路由测试](../../tests/harness-roles.test.ts#L18) | 核对了送至模拟模型的正文，未测试外部模型的历史缓存。 |
| HX02 | [目标管理](../../30-AI-Harness/20261226-目标管理.md#L149) | [整体验收](../../src/harness/tasks/goals.ts#L274) | **直接** 两项任务已完成，128 和 182 万元的核算结果冲突，复核额度用尽后仍待核。[目标与额度](../../tests/harness-trace.test.ts#L18) | 比较结论由测试应用传入，未验证自动从报表发现差额。 |
| HX03 | [任务调度](../../30-AI-Harness/20261226-任务调度.md#L145) | [挂起](../../src/harness/tasks/scheduler.ts#L245) · [登记回执](../../src/harness/tasks/scheduler.ts#L273) | **直接** 甲乙同名复核分支交换优先级后，乙的批准连交两次只放行乙一次，甲仍暂停。[重排](../../tests/harness-trace-extra.test.ts#L11) · [重开库](../../tests/harness-tasks.test.ts#L178) | 调整优先级与重开数据库分别测试。 |
| HX04 | [任务审查](../../30-AI-Harness/20261226-任务审查.md#L192) | [派工去重](../../src/harness/tasks/plan.ts#L89) · [审查](../../src/harness/tasks/reviewer.ts#L151) | **直接** 重放 20 次仍是原工作，同文独立派工另计。超过 10 项才报告。[重送](../../tests/harness-tasks.test.ts#L37) · [计数](../../tests/harness-tasks.test.ts#L353) | 比较规则和审查模型由测试提供，未测语义误报率。 |
| HX05 | [运行循环](../../30-AI-Harness/20261226-运行循环.md#L71) | [恢复](../../src/harness/runtime/loop.ts#L396) · [核销](../../src/harness/runtime/loop.ts#L328) | **直接** 邮箱收件后回执丢失，两次重开库仍等待，补两次回执只认一次，丙只收到一封。[联合测试](../../tests/harness-trace.test.ts#L163) | 模拟出口返回未知，未在真实传输与写盘之间杀进程。 |
| HX06 | [循环保护](../../30-AI-Harness/20261226-循环保护.md#L70) | [按原工作扣量](../../src/harness/runtime/guard.ts#L168) | **直接** [末轮移交](../../tests/harness-handoff.test.ts#L19)重开库并切换模型回调，旧回执补交两次仍只发甲一次。仅用两次模型、一次工具，最终报告耗尽，无完成报告。[104 次模型与 126 次工具](../../tests/harness-trace.test.ts#L48)另测。 | 复用同一运行循环，替换的是模型回调。 |
| HX07 | [进展汇报](../../30-AI-Harness/20261226-进展汇报.md#L38) | [投递与核对](../../src/harness/runtime/progress.ts#L114) | **直接** 同一回执各生成一份报告。已送达方不重发，另一方重试前撤权，原运行不变。[双接收方](../../tests/harness-trace.test.ts#L163) | [外层回滚](../../tests/harness-trace.test.ts#L147)另测。未接入真实通知服务。 |
| HX08 | [上下文构建](../../30-AI-Harness/20261226-上下文构建.md#L64) | [构建](../../src/harness/context/index.ts#L166) · [交付复核](../../src/harness/context/impact.ts#L108) | **直接** 两条无任务问答异步完成，正文隔离，跨工作引用不可读。[迟到摘要](../../tests/harness-context.test.ts#L539) · [受众](../../tests/harness-context.test.ts#L124) | [M42 影响范围](../../tests/harness-context.test.ts#L44)由测试登记写入位置，尚需贯通真实文件交付。 |
| HX09 | [记忆系统](../../30-AI-Harness/20261226-可替换的记忆系统.md#L306) | [提炼](../../src/harness/memory/index.ts#L505) · [确认](../../src/harness/memory/index.ts#L323) | **直接** 重复来源只产生两份不同偏好。删除一项后，旧备份与重新提炼均不能恢复它。[删除与回放](../../tests/harness-memory.test.ts#L192) · [迟到提炼](../../tests/harness-memory.test.ts#L456) | 未在两台独立设备上交错重送结束事件。 |
| HX10 | [知识系统](../../30-AI-Harness/20261226-知识系统.md#L147) | [断点精读](../../src/harness/knowledge/ingestion.ts#L129) | **直接** 十章核完九章，恢复仅回读第三章并总核，旧版结论不进入新版。[缺章](../../tests/harness-knowledge.test.ts#L50) · [跨版](../../tests/harness-knowledge.test.ts#L116) | 两个样例分开运行，未用实际整书检验提取准确率。 |
| HX11 | [经验系统](../../30-AI-Harness/20261226-经验系统.md#L161) | [独立案例](../../src/harness/skills/experience.ts#L268) · [起草](../../src/harness/skills/trials.ts#L84) | **直接** 十次试跑不能补第二个案例。两项合格仍须审查，门槛调到三项后阻断。[案例](../../tests/harness-skills.test.ts#L105) · [跳过记录](../../tests/harness-skills.test.ts#L145) | 任务身份、方法确认和验收由测试提供。 |
| HX12 | [提示词管理](../../30-AI-Harness/20261226-提示词管理.md#L51) | [试跑](../../src/harness/roles/prompts.ts#L247) · [启用](../../src/harness/roles/prompts.ts#L279) | **直接** 编辑期间旧版试跑成功，新稿仍须重验，环境变化也会失效。[迟到试跑](../../tests/harness-roles.test.ts#L125) · [只读判断](../../tests/harness-roles.test.ts#L183) | 验证版本隔离，提示文本质量另测。 |
| HX13 | [模型服务](../../30-AI-Harness/20261226-模型服务.md#L126) | [请求](../../src/harness/model/index.ts#L204) · [父请求核对](../../src/harness/model/gateway.ts#L122) | **直接** [三次提议](../../tests/harness-handoff.test.ts#L76)仅甲一次。返回调用号前断流，重开库并换适配器后按父请求核对两次，无重发。固定动作改稿和缺少逐次拦截均拒绝。[本机发件箱](../../tests/host-outbound.test.ts#L116)另测。 | 通过模拟分片响应和回执查询切换适配器，未接外部提供方。 |
| HX14 | [技能管理](../../30-AI-Harness/20261226-技能管理.md#L282) | [逐次验收](../../src/harness/skills/trials.ts#L207) | **直接** 三次试跑两败一成，倒序、重建管理器和重送均不能转为通过，旧版可用。[乱序](../../tests/harness-skills.test.ts#L199) · [修复](../../tests/harness-skills.test.ts#L397) | 同一存储重建对象，未重启外部脚本进程。 |
| HX15 | [工具管理](../../30-AI-Harness/20261226-工具管理.md#L190) | [临执行核对](../../src/harness/tools/manager.ts#L128) | **直接** 批准后改收件人、拒绝、原样放行分别触发 0、0、1 次，只有甲有回执。[三种过滤](../../tests/harness-runtime.test.ts#L323) · [版本绑定](../../tests/harness-tools.test.ts#L144) | 只验证模拟收件端。 |
| HX16 | [MCP 桥接](../../30-AI-Harness/20261226-MCP桥接.md#L106) | [目录刷新](../../src/harness/mcp/index.ts#L233) · [宿主绑定](../../src/host/connectors.ts#L140) | **直接** [第二页断开](../../tests/harness-mcp.test.ts#L165)后旧能力须复核，撤权立即隐藏，旧批迟到页被拒。[跨语言查询](../../tests/host-mcp-find-quality.test.ts#L12)只读已缓存简介，不外发查询，不执行工具。[按需启用和撤权](../../tests/host-connectors.test.ts#L36)另测。 | 本机回环服务，外部服务通知时序待核。 |

## 7 个配套专题

| 编号 | 原判据 | 实现入口 | 证据级别与实测 | 尚待核对 |
| --- | --- | --- | --- | --- |
| HX17 | [优化与压缩](../../30-AI-Harness/20261226-上下文优化与压缩.md#L92) | [分页](../../src/harness/context/archive.ts#L106) · [压缩](../../src/harness/context/archive.ts#L148) | **直接** [第 40 步压缩](../../tests/context-rich-trace.test.ts#L158)期间追加第 41 步暂停、第 42 步回执，各保留一次，零外发。[320 步](../../tests/context-rich-trace.test.ts#L58)只重做四段。[翻页中重压](../../tests/context-stable-page.test.ts#L71)续读无重漏。 | [四种时钟](../../tests/context-clock-rollback.test.ts#L20)为模拟时间，未在多台实机间移动游标。 |
| HX18 | [上下文渲染](../../30-AI-Harness/20261226-上下文渲染.md#L46) | [渲染](../../src/harness/context/render.ts#L119) · [调用校验](../../src/harness/model/codec.ts#L176) | **直接** 同批首项完成，次项参数截断且无编号。[本地建议](../../tests/context-rich-trace.test.ts#L233)不执行残缺项，甲的回执只复用。[代执行](../../tests/context-rich-trace.test.ts#L291)保留未知操作，核对原回执，未重发。 | 两种结束标记均由模拟适配器给出。 |
| HX19 | [记忆、知识与经验协作](../../30-AI-Harness/20261226-记忆知识与经验的协作.md#L77) | [分页](../../src/harness/rag/catalog.ts#L254) · [宿主核对](../../src/host/intelligence.ts#L212) | **直接** [三页只到一页](../../tests/insight-context-extra.test.ts#L204)仍保留五项。撤源后关键词和向量只剩两项，关联经验与摘要失效，迟到页不能恢复。[取附件时](../../tests/insight-context-extra.test.ts#L150)及[续写前](../../tests/insight-context-extra.test.ts#L176)复查材料。 | 索引测试显式向知识库及索引发出撤销，生产环境的跨端传播另验。 |
| HX20 | [RAG 检索](../../30-AI-Harness/20261226-RAG检索增强生成.md#L75) | [查询](../../src/harness/rag/search.ts#L235) · [知识检索](../../src/harness/knowledge/lookup.ts#L193) | **直接** [两个独立宿主进程](../../tests/host-knowledge-restart.test.ts#L78)同问 “weekly report”，缺词表时只查关键词并提示未命中，恢复后检索与聊天均命中“周报”。另一账号同名资料不改变查询。[范围不可查](../../tests/harness-trace-extra.test.ts#L40)另测。 | 采用内置双语词表和演示问答，未检验任意语种或真实模型答复。 |
| HX21 | [系统岗位绑定](../../30-AI-Harness/20261226-系统岗位绑定.md#L55) | [隔离试启与发布](../../src/harness/roles/bindings.ts#L222) · [回执匹配岗位](../../src/host/components/index.ts#L242) | **直接** 试启中仍见旧绑定，新增回执随发布保留，依赖改变会拒绝切换。[依赖](../../tests/harness-roles.test.ts#L336) · [试启](../../tests/host-components.test.ts#L172) | [组件组合](../../tests/host-component-set.test.ts#L118)另验记忆和排序，未遍历全部岗位。 |
| HX22 | [上下文临时副本](../../30-AI-Harness/20261226-上下文临时副本.md#L43) | [覆盖范围](../../src/harness/copies/archive.ts#L373) · [恢复](../../src/harness/copies/archive.ts#L552) | **直接** 第 2–4 页恢复后删除第 3 页对象，只报第 3 页缺失，旧版不能补齐，版式仍需原件。[缺页](../../tests/harness-copies.test.ts#L280) · [分块过滤](../../tests/harness-copies.test.ts#L47) | 使用两个本地副本，缺物理设备间的断网恢复。 |
| 通用 | [独立替换与交接](../../30-AI-Harness/20261226-Harness通用约定.md#L28) | [岗位提交](../../src/harness/roles/bindings.ts#L341) · [组件组合](../../src/host/component-set.ts#L40) | **部分** [顺序与优先级互换](../../tests/host-components.test.ts#L37)后旧写者失效。[记忆与调度切换](../../tests/host-component-set.test.ts#L118)保留更正、删除和人工等待，[失败回退](../../tests/host-component-set.test.ts#L197)保留原实现。[年报逐项替换](../../tests/harness-full-swap.test.ts#L67)后可沿用原工作核对待决发送。 | [年报往返交接](../../tests/harness-component-transfer.test.ts#L22)通过。四轮分别替换读取、回调或回执接口，未完成四套独立实现的全量迁移。 |

## 同一份年报的替换试验

[年报推演](../../30-AI-Harness/20261227-组件替换推演.md#L7)由一个不建群的[测试调用方](../../tests/annual-component-swap.test.ts#L29)提供验收和授权。**6/6 通过**，包括对照、逐轮只换记忆检索、上下文计量、模型响应格式或工具执行适配器，以及放行前撤销底表。模型和邮箱均模拟，记忆、上下文、工具、模型管理器及 SQLite 为实际实现。

- M42 由元改为万元，重复确认仍只有两版。旧稿提交被拒，文件不存在。重算沿用底表第 3 版，正文为“收入 128 万元”。缺指定推理档位时没有新增请求。
- 模拟模型按批注向乙提议发信，两次均被拒。获准发给丙后回执丢失，重开数据库重放请求，重复核对同一回执。邮箱仅有核准段落一封，无附件。撤权分支零封。
- [双语年报归档复算](../../tests/annual-audit.test.ts#L18)是另一份样本，采用[文件代答](annual-audit.md)。另待联合复核[AR01–AR10](../../40-开源系统调研/05-智能体运行内核对照.md#L71)中旧回执与新任务的归属。

### 组件往返交接与撤权

[两条恢复路径](../../tests/harness-component-transfer.test.ts#L22)均通过，连同年报、记忆、岗位、检索和工具等相邻用例 **92/92 通过，零跳过**。使用真实的[宿主组件组合](../../src/host/component-set.ts#L84)，测试调用方提供受信的控制通知与模型、邮箱模拟服务。

| 操作 | 实测结果 |
| --- | --- |
| 从 `scan` 换成 `priority` 再交回 | 丢掉删除标记的记忆快照导入被拒。候选不理解金额单位格式时拒绝发布，旧版仍能派工。同步缺口期间再次拒换。补齐后换件并重开 SQLite，旧写端和旧回执绑定均失效。[新绑定](../../src/host/component-set.ts#L148)只消费一次确认，交回后保留终态、更正和删除标记。 |
| 从位置 10 重接 | 数据按 11、11、13 到达。第 12 条的[撤权通知](../../src/harness/memory/view.ts#L388)先于 13 单独到达。连续记录停在 11，重启仍禁止读取底表。一路补齐 12 和 13，另一路模拟 12 的数据包已不可取，在独立库导入[基准为 13 的完整快照](../../src/harness/memory/view.ts#L376)，再从位置 11 导出缺段。快照期间确认的标题修订 14 重放两次只生效一次。 |
| 撤权后沿用旧批准和游标 | 旧稿复核失败，重放已批准的发信请求也未投递。后续模型请求只带独立状态。[检索游标](../../src/harness/rag/search.ts#L240)返回 `changed`。工作摘要若沿用原策略，旧位置只续读仍获准的状态。调用方把授权范围计入[策略版本](../../src/harness/context/policy.ts#L35)后，旧位置返回空，新查询仍能读到该状态。 |

[年报故障推演](../../30-AI-Harness/20261227-组件替换推演.md#L20)中的权限版本由测试调用方提供。[当前宿主](../../src/host/intelligence.ts#L283)使用模型配置修订作策略版本，并[另查资料变化](../../src/host/intelligence.ts#L301)。尚未证实授权变化会更新该策略版本。尚未验证控制通知也缺失、真实历史裁剪和跨设备自动恢复。

### 发送结果未知时逐项交接

[四轮交接](harness-full-swap.md)每轮只换一项，分别为记忆读取、上下文回调、模型回调和工具回执核对。模拟邮箱已收件，运行循环仍等回执。候选漏掉试启期间的发送或删除标记时，[岗位拒绝发布](../../tests/harness-full-swap.test.ts#L177)。补齐后旧写者失效，错误效果编号不能解除等待。正确回执提交两次仍只留下一个工具结果，每轮用两次模型、一次工具，邮箱只收一封。重开同一库仍能取回候选稿。

[记忆跨库](../../tests/harness-full-swap.test.ts#L294)两端均使用 `MemoryManager`，确认增量重复导入后仍只有两版和一个删除标记。[模型在途请求](../../tests/harness-full-swap.test.ts#L250)由同库第二条连接核对，旧连接的迟到答复未覆盖已核实结果。[上下文写入依据](../../tests/harness-full-swap.test.ts#L331)在同库可定位到第三章，新空库只凭旧清单号不能复核。工具替身只接手这笔回执，[原工具管理器仍记为未知](../../tests/harness-full-swap.test.ts#L218)。

**空库重放仍有重复尝试风险。** [空库对照](../../tests/harness-full-swap.test.ts#L361)中，工具生成了新的效果编号，模型也进入新尝试。两次均由测试调用方在 `beforeAttempt` 拒绝。该结果不能证明生产宿主会自动阻止重发，也未验证桌面四项热切换。

## 复跑命令

本轮补测可按以下文件组分别复跑。

```powershell
node --test --test-concurrency=1 --test-reporter=spec tests/harness-full-swap.test.ts tests/harness-component-transfer.test.ts tests/annual-component-swap.test.ts tests/harness-handoff.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/tool-exact-name.test.ts tests/host-exact-tool.test.ts tests/harness-tools.test.ts tests/host-connectors.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/session-continuation.test.ts tests/harness-model.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/default-role-upgrade.test.ts tests/app-defaults.test.ts tests/harness-roles.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/summary-export-live.test.ts tests/host-app.test.ts
node --test --test-reporter=spec ui/features/activity-filters.test.mjs
node --test --test-reporter=spec ui/features/settings.test.mjs
```

若本机保留 `artifacts/exact/run-rLdryu`，可用 `node scripts/scenarios/exact/verify.ts run-rLdryu` [复核配对题存档](../../scripts/scenarios/exact/verify.ts)。复核只重放目录操作，校验已记录的请求、业务回执和评分。

以下为先前回归使用的文件组。

```powershell
node --test --test-concurrency=2 --test-reporter=spec "tests/host-*.test.ts" "tests/harness-*.test.ts" tests/app-scheduler-components.test.ts tests/context-clock-rollback.test.ts tests/delivery-recovery-integration.test.ts tests/role-guidance.test.ts tests/takeover-integrated.test.ts tests/temporary-tool-integration.test.ts tests/tool-narrowing.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/context-stable-page.test.ts tests/context-rich-trace.test.ts tests/insight-context-extra.test.ts tests/project-goal-replay.test.ts tests/app-wait-basis.test.ts tests/annual-audit.test.ts tests/project-close-grants.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/tool-narrowing.test.ts tests/host-tool-find-quality.test.ts tests/harness-tools.test.ts tests/host-mcp-find-quality.test.ts tests/host-connectors.test.ts tests/temporary-tool-integration.test.ts tests/takeover-integrated.test.ts tests/revocation-integrated.test.ts tests/app-scheduler-components.test.ts tests/host-library-components.test.ts
node --test --test-reporter=spec ui/directory-grant/directory-grant.test.mjs
node --test --test-concurrency=1 --test-reporter=spec "tests/harness-*.test.ts" tests/annual-component-swap.test.ts tests/context-stable-page.test.ts tests/context-rich-trace.test.ts tests/context-clock-rollback.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/automation-delivery-grant.test.ts tests/app-workspace-delivery-grant.test.ts
node --test --test-concurrency=1 --test-reporter=spec tests/tool-vector-noise.test.ts
node --test --test-reporter=spec tests/knowledge-panel.integration.test.mjs
node --test --test-concurrency=1 --test-reporter=spec tests/harness-component-transfer.test.ts tests/annual-component-swap.test.ts tests/host-component-set.test.ts tests/context-stable-page.test.ts tests/harness-memory.test.ts tests/harness-roles.test.ts tests/harness-rag.test.ts tests/harness-tools.test.ts
```

先前回归中按 `host-*` 或 `harness-*` 匹配的命令会纳入新增测试文件，复跑计数可能变化。涉及宿主或本机服务的测试需开放回环，部分文件测试还需目录联接权限。岗位回放保持 `MAXFO_ROLE_MODEL` 未设置。年报复算需本地归档。浏览器命令需本机 Chrome、Edge 或 `MAXFO_TEST_BROWSER`。知识面板另测 1/1 通过。
