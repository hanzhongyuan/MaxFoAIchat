import type { Customization, NumericOption } from '../../src/shared/customization.ts'

export const customGroups = [
  { id: 'chat', name: '聊天', effect: '保存后，已有消息的样式和下一次按键就会使用新设置。' },
  { id: 'group', name: '群管理', effect: '这台设备负责调度的项目群会从下一轮检查开始采用新设置。' },
  { id: 'retrieval', name: '模型与检索', effect: '下一次组装上下文时生效。已关闭的能力不会因此开启。' },
  { id: 'access', name: '工具与邀请', effect: '仅用于新申请和新推荐。已在等待的事项沿用原截止时间。' },
] as const
export type CustomGroup = typeof customGroups[number]['id']
type NumericField = { key: NumericOption, unit: string }
type ChoiceField = { key: Exclude<keyof Customization, NumericOption> }
export type CustomField = (NumericField | ChoiceField) & {
  group: CustomGroup, name: string, detail: string, keywords?: string
}
export const customFields: CustomField[] = [
  { group:'chat', key:'sendShortcut', name:'发送快捷键', detail:'按 Shift + Enter 始终换行。', keywords:'键盘 回车 Ctrl Command 快捷键 换行' },
  { group:'chat', key:'messageFontSize', name:'消息字号', unit:'像素', detail:'调整聊天正文和输入框的文字大小。', keywords:'字体 字号 大字' },
  { group:'chat', key:'messageSpacing', name:'消息间距', detail:'调整相邻两条消息之间的留白。', keywords:'密度 行距 紧凑' },
  { group:'chat', key:'showMessageTime', name:'显示消息时间', detail:'关闭后仍能悬停在消息上查看时间。', keywords:'日期 时间戳' },
  { group:'group', key:'concurrency', name:'并行任务上限', unit:'项', detail:'限制本机同时调度的项目任务数。调低后，已启动的任务继续运行。写入顺序和资源限制仍然有效。', keywords:'并发 并行 同时执行 调度' },
  { group:'group', key:'managerHistoryTurns', name:'管理员参考历史轮数', unit:'轮', detail:'一轮包括你在本群的公开提问和管理员的答复。填 0 关闭，仍会处理当前问题和相关任务进度。', keywords:'AI 管理员 群聊 上下文 历史 对话' },
  { group:'group', key:'reviewMinutes', name:'管理员回看间隔', unit:'分钟', detail:'定期检查项目群公开消息，找出遗漏或需要澄清的要求。', keywords:'巡检 周期 AI 管理员 复核' },
  { group:'group', key:'followUpMinutes', name:'无人回应跟进时间', unit:'分钟', detail:'普通问题没人回应或任务长时间没有进展时，管理员开始跟进。直接点名的消息仍优先处理。', keywords:'催问 超时 未答复' },
  { group:'group', key:'deadlineMinutes', name:'交期提前提醒', unit:'分钟', detail:'临近交期时检查进度并提示延期风险。', keywords:'到期 提醒 截止' },
  { group:'group', key:'duplicateThreshold', name:'相似任务审查阈值', unit:'项', detail:'同一轮同组的独立任务超过这个数量才启动模型复核。只报告疑点，所有任务照常执行。', keywords:'查重 重复派工' },
  { group:'retrieval', key:'memoryLimit', name:'记忆检索条数', unit:'条', detail:'按当前任务和权限检索相关记忆，适用的例外条件随记忆保留。', keywords:'RAG 向量 BM25 长期记忆' },
  { group:'retrieval', key:'knowledgeLimit', name:'知识检索条数', unit:'条', detail:'控制回答时自动参考的知识条数，不影响知识库手动搜索。', keywords:'知识库 资料 自动检索' },
  { group:'retrieval', key:'experienceLimit', name:'经验候选条数', unit:'条', detail:'控制为当前问题检索的经验候选数量。', keywords:'成功 失败 推荐经验' },
  { group:'retrieval', key:'skillLimit', name:'技能与经验建议总数', unit:'条', detail:'限制同时提供给智能体的建议数量。技能的具体内容仍按需读取。', keywords:'Skill 推荐' },
  { group:'retrieval', key:'privateHistoryLimit', name:'私聊参考历史条数', unit:'条', detail:'与自己的智能体私聊时，最近的提问和回复各算一条。填 0 关闭历史引用，保留原聊天记录。', keywords:'对话 消息 历史 上下文' },
  { group:'retrieval', key:'contextWindow', name:'上下文估算上限', unit:'字节', detail:'按 UTF-8 字节和消息开销估算，其中预留 4096 字节。调小会更早压缩，过小可能装不下任务要求。', keywords:'窗口 压缩 预算 模型 上下文' },
  { group:'retrieval', key:'maxContinuations', name:'自动续写上限', unit:'次', detail:'对话或任务输出达到单次上限时自动接续。填 0 关闭。无进展时仍会提前停止。', keywords:'模型 输出 长文 继续 生成' },
  { group:'retrieval', key:'autoRegenerate', name:'本机模型断线后自动重做一次', detail:'核实原授权后可补做一次生成。本机 Codex 项目中，执行者每项只读任务、管理员每次纯文本决策分别最多补做一次，可能重复计费。已有工具调用不重放。关闭后等待手动处理。', keywords:'模型 断网 重连 重试 重发 费用' },
  { group:'access', key:'skillSourceOpenai', name:'OpenAI 技能目录', detail:'允许从 OpenAI 的公开技能目录中查找技能。本地已保存的技能不受影响。', keywords:'联网 来源 Codex Skill' },
  { group:'access', key:'skillSourceAnthropic', name:'Anthropic 技能目录', detail:'允许查找 Anthropic 公开的技能。关闭后不再从此来源获取技能。', keywords:'联网 来源 Claude Skill' },
  { group:'access', key:'skillSourceCopilot', name:'Copilot 技能目录', detail:'允许查找公开的 Copilot 技能。所有目录都关闭时只查找本地内容。', keywords:'联网 来源 GitHub Skill' },
  { group:'access', key:'mcpWaitMinutes', name:'工具安装等待时间', unit:'分钟', detail:'适用于等待确认的精选只读服务和文本技能。开启 MCP 自动安装后生效，长期授权可跳过等待，任务已结束或权限失效时不会自动安装。', keywords:'工具管理员 技能 MCP 自动安装 超时 同意' },
  { group:'access', key:'inviteWaitMinutes', name:'小群邀请等待时间', unit:'分钟', detail:'发布推荐后等待群内意见。到时仍要核对群消息、人选和五项授权。协作服务至少等待 10 分钟。', keywords:'推荐 外部成员 AI 协作 进群' },
]

// Keep the settings tabs and the search index in sync without changing saved preferences.
const localGroups = customGroups.map(group=>group.id==='access' ? {...group,name:'工具与技能'} : group)
const localFields = customFields.filter(row=>row.key!=='inviteWaitMinutes')
export const customizationMenu = (standalone:boolean) => standalone
  ? {groups:localGroups,fields:localFields} : {groups:customGroups,fields:customFields}
