# AI Harness 层 · 10 项开源系统对照

[三层总览](<00-三层对照与修订.md>) · [源码定位 S10–S25](<04-源码证据索引.md>) · [逐模块原稿](<../30-AI-Harness/00-设计文稿导航.md>) · [组件替换推演](<../30-AI-Harness/20261227-组件替换推演.md>)

**最值得先做的验证是中断后更换实现。** 让第二个实现只读公开的交接信息，恢复已确认的进度、尚待处理的条件和发出后没有回执的动作。它一旦需要读取前任的私有表、猜某条自然语言是否算批准，或者重发一次才能知道结果，就说明交接还缺信息。

下面的框架、运行库和完整智能体应用各有不同长处。第二栏只描述上游能核对的行为，第三栏是本项目的取舍和拟测场景。授权者、收费方、用户指定的模型和群内分工均由使用 Harness 的应用提供。

## 逐项分析

| 主样本 | 上游可以核实的行为 | 本项目取舍和失败判据 |
| --- | --- | --- |
| H01　CloudWeGo Eino | [检查点](https://github.com/cloudwego/eino/blob/2a53e467b071335fc9010f829f7a9aae76743668/compose/checkpoint.go#L94-L120)保存图状态、节点输入、子图检查点以及中断标识到地址和状态的映射。[转交子图状态](https://github.com/cloudwego/eino/blob/2a53e467b071335fc9010f829f7a9aae76743668/compose/checkpoint.go#L182-L193)借助节点定位后续恢复位置。 | 等待条件关联具体工作、分支、步骤和本次等待。同名的两次审校调换顺序，甲的答复只能解除甲这一项。缺材料或人工暂停继续保留。HX03、P03 |
| H02　LangGraph | [CheckpointTuple](https://github.com/langchain-ai/langgraph/blob/b792412387b682fae4e5468f39e197d6bafccd52/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L113-L156)把检查点与可选的待处理写入关联起来。[中断文档](https://docs.langchain.com/oss/python/langgraph/interrupts)和[实现说明](https://github.com/langchain-ai/langgraph/blob/b792412387b682fae4e5468f39e197d6bafccd52/libs/langgraph/langgraph/types.py#L981-L999)指出，恢复可从节点开头重新执行，节点内多个中断的匹配涉及顺序。 | 节点重入前查清每个外部动作。先发送后等待的步骤重放时，已发送的只能查回执。没有证据证明未发送时不能再发。已完成的并行分支按有效结果复用。HX03、HX05、P35 |
| H03　OpenCode | [Skill.content](https://github.com/anomalyco/opencode/blob/9161ad38e2d982a393acfc00117d74e246364631/packages/core/src/skill.ts#L290-L319)把技能发现与正文获取分开。[预生成摘要](https://github.com/anomalyco/opencode/blob/9161ad38e2d982a393acfc00117d74e246364631/packages/core/src/session/compaction.ts#L72-L117)带原消息锚点，采用前会[检查适用区间](https://github.com/anomalyco/opencode/blob/9161ad38e2d982a393acfc00117d74e246364631/packages/core/src/session/compaction.ts#L458-L487)。 | 只给模型所选来源、版本的技能正文。第 1–40 步摘要迟到时，第 41 步叫停、第 42 步的回执必须保留。若第 12 步被推翻，按原文重做对应段，过长的目录按页查。HX14、HX17、HX22 |
| H04　AgentScope | [钩子类型](https://github.com/agentscope-ai/agentscope/blob/bb5f62f54bb18f3652023e675eec1ed60989375f/src/agentscope/types/_hook.py#L5-L24)按观察、推理、行动、回复区分阶段。[长期记忆中间件](https://github.com/agentscope-ai/agentscope/blob/bb5f62f54bb18f3652023e675eec1ed60989375f/src/agentscope/middleware/_longterm_memory/_mem0/_middleware.py#L221-L256)区分自动检索与工具检索等配置。[官方评测示例](https://doc.agentscope.io/zh_CN/tutorial/task_eval.html)允许重复评测。 | 观察可产生候选记忆，正式生效须带应用认可的确认依据。关闭提炼、换一款记忆实现或把同一任务重测十次，都不能改变已完成任务的结论和独立成功案例数。HX04、HX09、HX11 |
| H05　Qwen-Agent | [模型调用前处理](https://github.com/QwenLM/Qwen-Agent/blob/31a4d36d123688581a9e9744427272b33ce940e0/qwen_agent/llm/base.py#L187-L205)依据预算组织输入。[按轮裁剪](https://github.com/QwenLM/Qwen-Agent/blob/31a4d36d123688581a9e9744427272b33ce940e0/qwen_agent/llm/base.py#L645-L725)处理对话轮次和函数调用相关消息。[FnCallAgent](https://github.com/QwenLM/Qwen-Agent/blob/31a4d36d123688581a9e9744427272b33ce940e0/qwen_agent/agents/fncall_agent.py#L73-L108)衔接模型输出与工具使用。 | 渲染时成组保留调用和对应结果。两次同名调用乱序返回，不能按出现顺序配对。完整组放不下先压缩内容并保留来源。缺执行证据时不得伪造一条成功回执补齐格式。HX08、HX18 |
| H06　Microsoft Agent Framework | [GroupChat](https://github.com/microsoft/agent-framework/blob/e643cf85e1feca440ffecc48569489da0855e018/python/packages/orchestrations/agent_framework_orchestrations/_group_chat.py#L121-L148)同时接受轮数上限和独立的结束条件。 | 将达成目标、等待证据、保护性停止分开。两名审校者意见相反触及讨论上限时保存分歧和已查材料。更换执行者不能把上限清零或让结果变成通过。HX02、HX06、P10 |
| H07　OpenHands SDK | [会话持久化](https://docs.openhands.dev/sdk/guides/convo-persistence)分别存放追加的事件和可更新的基础状态。[ConfirmRisky](https://github.com/OpenHands/software-agent-sdk/blob/a4a4e518627d85749a84cff212d35f1198264d55/openhands-sdk/openhands/sdk/security/confirmation_policy.py#L43-L61)按配置和风险决定是否提示确认。 | 允许用状态快照加后续事件恢复，交给新实现的仍是公开事实。免提示也要有执行依据。已准许发给甲的附件改发乙，哪怕风险标签相同，也要重新核对。HX05、HX15、P23 |
| H08　OpenClaw | [路由索引](https://github.com/openclaw/openclaw/blob/3a4b9970c94c51c8ca0405373a1df35fd61a4c53/src/routing/resolve-route.ts#L154-L192)区分账号、会话对象和群组等维度。[会话配置](https://docs.openclaw.ai/sessions#dm-isolation)说明私聊可以按账号、渠道和对方拆开。 | 会话定位和内容权限分别判断。相同名字、同一个智能体、同一工作引用都不自动打通两个项目。私聊叫停后，获准询问的是对任务的影响，原话不得混入群聊摘要。HX01、HX08、P08 |
| H09　OpenAI Agents SDK Python | [人工审批流程](https://openai.github.io/openai-agents-python/human_in_the_loop/)将待审调用交还给宿主，可保存运行状态、批准或拒绝并继续。嵌套智能体里的工具也可以独立要求批准。 | 应用决定谁有权批准，Harness 记录所批动作、对象、参数、版本及对应等待。重复投递批准只处理一次。批准外层工作不自动批准内层外发，修改交付物后旧批准不能放行新版。HX03、HX05、P19 |
| H10　Google ADK Python | [ParallelAgent 文档](https://adk.dev/agents/workflow-agents/parallel-agents/#how-it-works)已标记该模板弃用。其示例描述分支历史独立、可共享会话状态、事件顺序不固定的执行形态。[持久化入口](https://github.com/google/adk-python/blob/580c24ee4a96436b039dbabd41f403f1719c791d/src/google/adk/sessions/base_session_service.py#L165-L179)收到标为部分输出的事件时直接返回，不进入后面的会话提交。 | 只借鉴分支冲突这一问题。中文完成，英文输出到一半中断，重试后旧英文才到。中文保留，英文只采用有效尝试。不能让最后抵达的片段覆盖整份年报。独立读取可并行，实际写入仍按既定顺序执行。HX03、HX07、P27 |

## 四处容易误判的边界

| 需要区分什么 | 一手依据 | 给本项目的约束 |
| --- | --- | --- |
| 本地调用建议与服务端代执行 | [Pydantic AI 的 MCP 服务工具](https://pydantic.dev/docs/ai/tools-toolsets/native-tools/#mcp-server-tool)可由模型提供方直接连接工具。[Semantic Kernel 过滤接口](https://github.com/microsoft/semantic-kernel/blob/f63e0ed87184485933684c2178660f161731f73e/dotnet/src/SemanticKernel.Abstractions/Filters/AutoFunctionInvocation/IAutoFunctionInvocationFilter.cs#L11-L21)允许结束后续调用。 | 本地没有运行记录，仍可能已在服务端执行。参数截断只在确认尚未交给执行方时算未执行。固定动作先登记。动态提议在工具真正执行前逐项拦截和登记。只有事后通知的路径禁用代执行。过滤器提前结束仅记录实际结论。P35、P38 |
| 一页清单与全部能力 | [MCP 工具发现](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)包含分页及可选的变化通知。[协议类型](https://github.com/modelcontextprotocol/typescript-sdk/blob/09a097deb995baa66467bf044d21b62c1f9a0eef/packages/core-internal/src/wire/rev2025-11-25/schemas.ts#L106-L115)分别定义请求、响应与通知。 | 按服务、身份和当前授权刷新，同一轮的页收齐再替换整份目录。撤权时立即停用，不能等刷新结束。旧工具仍须核版本与效果。P23、P36 |
| 能搜到原文与完成精读 | [WeKnora 解析状态](https://github.com/Tencent/WeKnora/blob/8bcba0380f86f080436622a7d176e14c4cd4ca4f/internal/types/knowledge.go#L47-L68)区别主解析和增强。[RAGFlow](https://github.com/infiniflow/ragflow/blob/18f03a43d2d5013f78474ce032701078298d1f39/internal/service/similarity_weight.go#L27-L43)校验关键词和向量的权重，[Haystack](https://github.com/deepset-ai/haystack/blob/604d2963c9cbb635af8f9d08dd5cb7aeb965c596/haystack/components/joiners/document_joiner.py#L58-L74)列出多路合并方式。 | 本应用保留 BM25 和向量两路，建议按倒数排名融合。缺一路要说明覆盖范围。入库后逐章核对。仅对同等重要的背景优先压缩低置信度内容，保留待核假设、关键反证、必要例外和出处。P21、P22 |
| 评测通过与真实复用 | [DSPy COPRO](https://github.com/stanfordnlp/dspy/blob/d6efe94560c759487afc4c7f746f3cd9ad74e128/dspy/teleprompt/copro_optimizer.py#L124-L141)以评测数据和度量比较候选。 | 同一批样例可比较提示词与技能版本。试跑不能给真实经验加分，两个独立成功任务只达到本应用考虑起草的门槛。失败时保留可恢复版本。P22、P24 |

## 规则回写位置

[通用约定](<../30-AI-Harness/20261226-Harness通用约定.md>)定义跨组件能依赖的共同事实。下列编号定位其余 16 个模块与 6 份专题的具体修订。S 编号表示参考来源，规则与验收预期由本项目提出。部分规则还参考了上表中的官方说明。

| 修订 | 对应文稿 | 增补的检查 | 源码索引 |
| --- | --- | --- | --- |
| HX01 | [智能体管理](<../30-AI-Harness/20261226-智能体管理.md>) | 身份与路由 | S23 |
| HX02 | [目标管理](<../30-AI-Harness/20261226-目标管理.md>) | 结论和过程分别保存 | S25 |
| HX03 | [任务调度](<../30-AI-Harness/20261226-任务调度.md>) | 等待与分支不能串用 | S10、S13–S14 |
| HX04 | [任务审查](<../30-AI-Harness/20261226-任务审查.md>) | 同一请求与独立派工分开 | S11、S23 |
| HX05 | [运行循环](<../30-AI-Harness/20261226-运行循环.md>) | 恢复点和真实动作分开 | S10、S13–S15 |
| HX06 | [循环保护](<../30-AI-Harness/20261226-循环保护.md>) | 切换执行者不刷新退出条件 | S25 |
| HX07 | [进展汇报](<../30-AI-Harness/20261226-进展汇报.md>) | 逻辑报告与各方接收状态 | S28、S31 |
| HX08 | [上下文构建](<../30-AI-Harness/20261226-上下文构建.md>) | 冻结本次请求的输入范围 | S12、S19、S22 |
| HX09 | [可替换的记忆系统](<../30-AI-Harness/20261226-可替换的记忆系统.md>) | 提炼候选的来源边界 | S11–S12 |
| HX10 | [知识系统](<../30-AI-Harness/20261226-知识系统.md>) | 逐章核对与可检索状态 | S24 |
| HX11 | [经验系统](<../30-AI-Harness/20261226-经验系统.md>) | 案例、评测和分数分开 | S20 |
| HX12 | [提示词管理](<../30-AI-Harness/20261226-提示词管理.md>) | 不同修订的试跑可比 | S20 |
| HX13 | [模型服务](<../30-AI-Harness/20261226-模型服务.md>) | 模型提供方代执行工具 | S15、S17 |
| HX14 | [技能管理](<../30-AI-Harness/20261226-技能管理.md>) | 试跑按次留证与版本比较 | S18、S20 |
| HX15 | [工具管理](<../30-AI-Harness/20261226-工具管理.md>) | 过滤链与执行回执 | S15、S17 |
| HX16 | [MCP桥接](<../30-AI-Harness/20261226-MCP桥接.md>) | 完整目录与分页刷新 | S17 |
| HX17 | [上下文优化与压缩](<../30-AI-Harness/20261226-上下文优化与压缩.md>) | 防止迟到摘要覆盖新指令 | S19 |
| HX18 | [上下文渲染](<../30-AI-Harness/20261226-上下文渲染.md>) | 工具调用与返回成组 | S22 |
| HX19 | [记忆知识与经验的协作](<../30-AI-Harness/20261226-记忆知识与经验的协作.md>) | 缺项与删除的区别 | S16、S24、S29 |
| HX20 | [RAG检索增强生成](<../30-AI-Harness/20261226-RAG检索增强生成.md>) | 单路退化仍要能解释 | S16、S21 |
| HX21 | [系统岗位绑定](<../30-AI-Harness/20261226-系统岗位绑定.md>) | 候选实现正式发布前不可见 | S01–S05 |
| HX22 | [上下文临时副本](<../30-AI-Harness/20261226-上下文临时副本.md>) | 恢复后再次确认覆盖范围 | S09、S19 |

迁移时可保留各自的私有数据库和推理方式。可重建投影不作为生效依据。独立事务域通过请求和收据交接，正式状态须符合[公开恢复契约](<../30-AI-Harness/20261226-Harness通用约定.md#组件如何独立替换>)。新实现若不能解释未决操作或恢复必要等待，保留可用旧版，或只暂停不能恢复的工作，并指明具体缺项。禁止清空未决操作后假装切换成功。
