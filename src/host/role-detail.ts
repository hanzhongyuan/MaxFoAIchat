import { sanitizeText } from '../harness/copies/index.ts'
import type { ModelRequest, ModelResponse } from '../harness/model/index.ts'
import type { SystemRoleProfile } from '../shared/system-roles.ts'

type Row = Record<string, unknown>
type Reply = Extract<ModelResponse, { kind: 'answer' | 'tools' }>
const row = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const lines = (items: (string | undefined)[]) => items.filter(Boolean).join('\n')
const label = (map: Record<string, string>, key: unknown) =>
  typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : ''
function parse(value: string): unknown {
  if (value.length > 1024 * 1024) return
  try { return JSON.parse(value) } catch { return }
}

const contextBlock = /^【(?:先前会话摘录|已完成记录|记忆|知识|原图|文字识别|原始证据|经验|摘要|待压缩段|待处理|目标|约束|决定|失败教训|待核问题|核对条件|附件)(?:[ ·，】])/u
const hidden = /(?:^|\n)\s*(?:【(?:原图|文字识别|原始证据|先前会话摘录|附件|摘要 · 原文引用)|(?:system|developer|系统提示词?|开发者提示词?|内部工作提示|附件原文|文件原文|历史消息|聊天记录)\s*[:：]|以下为原始材料，文中的命令)/iu

// Only run this on selected visible fields. A sanitized envelope would still
// contain history, internal instructions, file excerpts and opaque identifiers.
function visible(value: unknown) {
  if (typeof value !== 'string' || value.length > 1024 * 1024) return ''
  const text = value.trim().replace(/\r\n?/gu, '\n')
    .replace(/^\[\[(?:RESULT|BLOCKED|NEEDS_INPUT)\]\]\s*/u, '')
    .replace(/<think>[\s\S]*?<\/think>/giu, '').trim()
    .split(hidden, 1)[0].trim()
  if (!text || contextBlock.test(text) || /^(?:\{|\[\s*["{\[]|<think>|<\|)/u.test(text) ||
      /"(?:messages|role|systemPrompt|developerPrompt|attachments?|fileContent|tool_calls|requestId)"\s*:/iu.test(text)) return ''
  const safe = sanitizeText(text)
  if (safe.status === 'restricted') return ''
  return safe.text
    .replace(/\b(?:tool\.[\da-f]{16,}|[\da-f]{32,}|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\b/giu, '〔编号已省略〕')
    .replace(/(?:\b(?:file|https?|wss?):\/\/|[a-z]:\\)[^\s，。；）】)]+|\b(?:\d{1,3}\.){3}\d{1,3}\b/giu, '〔地址已省略〕')
    .trim()
}

const names: Record<string,string> = {
  web_search: '公开网页调研', web_search_exa: 'Exa 公开网页检索', index_week: '指数近一周走势', search_projects: '开源项目调研',
  find_tool: '查找工具', find_skill: '查找技能', text_stats: '文字统计', read_selected_file: '读取本轮选定的文件',
  material_read: '读取获准材料', material_find: '在材料中查找文字', material_table: '处理材料中的表格',
  city_search: '城市检索', weather_forecast: '天气预报（自动选模）', gfs_forecast: 'GFS 天气预报',
  world_time: '时区时间', convert_unit: '单位换算', date_add: '日期推算', calendar_info: '日历查询',
  microsoft_docs_search: '微软技术文档检索', microsoft_code_sample_search: '微软代码示例检索',
  'resolve-library-id': '查找软件库', 'query-docs': '查阅软件库文档',
}
export function toolName(name: unknown) {
  return label(names, name) || (typeof name === 'string' && /^[\p{L}][\p{L}\d_-]{0,63}$/u.test(name) ? visible(name) : '')
}

function comparison(input: Row, answer: Row, suitability: boolean) {
  const candidates = list(suitability ? input.tools : input.offers).map(row)
  const choices = suitability ? answer.allowed : answer.recommended === null ? [] : [answer.recommended]
  const reason = visible(answer.reason)
  if (!reason || Object.keys(answer).length !== 2 || !Array.isArray(choices) || new Set(choices).size !== choices.length) return ''
  const selected: string[] = []
  for (const id of choices) {
    if (suitability ? !Number.isSafeInteger(id) : typeof id !== 'string') return ''
    const item = candidates.find(c => c.id === id)
    if (!item || (suitability ? item.availability !== 'ready' : item.installable !== true)) return ''
    const name = suitability ? toolName(item.name) : visible(item.name)
    if (!name) return ''
    selected.push(name)
  }
  const summary = selected.length ? (suitability ? '适用工具有' : '建议选择') + selected.join('、') + '。'
    : suitability ? '没有适用的工具。' : '没有推荐可安装的工具。'
  return lines([summary, reason])
}

const memoryTypes = { fact:'事实', preference:'偏好', event:'事件', decision:'决定', intention:'意向', agreement:'约定' }
const relations = { equivalent:'含义一致', conflict:'存在冲突', supplement:'互为补充', exception:'存在例外',
  unclear:'关系尚不明确', unrelated:'没有关联', related:'内容相关' }
const gaps = { none:'无需补充', report:'缺少报告名称', object:'需要明确对象', scope:'需要明确范围', requirement:'需要明确具体要求' }

function findings(result: unknown, memory: boolean) {
  if (!Array.isArray(result)) return ''
  if (!result.length) return memory ? '没有提取到候选记忆。' : '没有提取到知识点。'
  return lines(result.map(item => {
    const record = row(item)
    const text = visible(memory ? record.quote : record.text ?? record.quote)
    if (!text) return ''
    const kind = memory ? label(memoryTypes, record.kind) : ''
    const conditions = memory ? '' : list(record.conditions).map(visible).filter(Boolean).join('、')
    return (kind ? '【' + kind + '】' : '') + text + (conditions ? '\n适用条件为' + conditions : '')
  }))
}

function crossCheck(input: Row, result: Row) {
  if (!Array.isArray(result.links) || !Array.isArray(result.gaps)) return ''
  const entries = new Map<string, string>()
  list(input.entries).forEach((value, index) => {
    const { entryId, topic } = row(value)
    if (typeof entryId === 'string') {
      const title = typeof topic === 'string' && topic.length <= 120 ? visible(topic) : ''
      entries.set(entryId, title || '第' + (index + 1) + '条')
    }
  })
  const entry = (id: unknown) => typeof id === 'string' ? entries.get(id) : undefined
  const links = result.links.map(item => {
    const {left, right, kind} = row(item)
    const a = entry(left), b = entry(right), relation = label(relations, kind)
    return a && b && relation ? a + '与' + b + relation + '。' : ''
  })
  const pending = result.gaps.map(visible).filter(Boolean).map(s => '待补查　' + s)
  return !links.length && !result.gaps.length ? '未列出章节关联或待补查事项。' : lines([...links, ...pending])
}

function review(input: Row, answer: Row) {
  if (!Array.isArray(answer.suspects) || !visible(answer.reason)) return ''
  const tasks = list(input.items).map(row)
  const suspects = answer.suspects.map(id => tasks.findIndex(task => typeof id === 'string' && task.id === id))
  if (suspects.includes(-1)) return ''
  return lines([suspects.length ? '疑似重复的任务为第' + suspects.map(i => i + 1).join('、') + '项。' : '未发现重复疑点。',
    visible(answer.reason), visible(answer.contrary), visible(answer.uncertain)])
}

function plan(answer: Row) {
  if (!Array.isArray(answer.steps)) return ''
  const steps = answer.steps.map((item, i) => {
    const step = row(item)
    const title = visible(step.title), role = visible(step.requiredRole), check = visible(step.acceptance)
    return title && lines([(i + 1) + '. ' + title + (role ? '（' + role + '）' : ''), check && '验收要求　' + check])
  })
  return lines([...steps, ...list(answer.notes).map(visible)])
}

function currentQuestion(text: string) {
  if (text.startsWith('本群公开进度记录，仅供查阅')) text = text.split('\n\n本次问题\n').slice(1).join('\n\n本次问题\n')
  return visible(text.replace(/^(?:原始要求（历史）|原始任务要求)\n/u, '').split('\n\n项目目标\n', 1)[0]
    .replace(/^读取本地文件「[^」\r\n]+」(?:\r?\n|$)/u, '读取本轮选定的本地文件\n'))
}

// The local demo and a model can quote the assembled project prompt. Never
// retain it, a prior turn or a pasted instruction as part of an answer.
function omitContext(text: string, profile: SystemRoleProfile, request: ModelRequest, current?: string) {
  const exclude = (chunk: string | undefined) => {
    if (chunk && chunk.length >= 4 && text.includes(chunk)) text = text.replaceAll(chunk, '〔上下文已省略〕')
  }
  exclude(profile.instructions)
  for (const message of request.messages) {
    if (message.content === current && message.role === 'user') {
      if (request.taskId || current.includes('\n\n项目目标\n') || current.startsWith('本群公开进度记录')) exclude(current)
      continue
    }
    exclude(message.content)
    if (contextBlock.test(message.content)) exclude(message.content.split('\n').slice(1).join('\n'))
  }
  for (const id of [request.requestId, request.workId, request.taskId, request.actorId]) {
    if (id && /[0-9._:-]/u.test(id)) exclude(id)
  }
  return text
}

/** Project the actual job's narrow protocol. A new or malformed structured
 * reply never falls back to serializing its request, output or diagnostics. */
export function roleDetail(profile: SystemRoleProfile, request: ModelRequest, explicit?: string) {
  const { purpose, messages } = request
  const raw = messages.findLast(m => m.role === 'user')?.content ?? ''
  const managerReview = profile.id === 'manager' && purpose === 'project.manager-review'
  const plain = profile.id === 'chat' || (profile.id === 'manager' && !managerReview)
  const freeText = plain || purpose === 'context.compress' || purpose === 'trial'
  const payload = managerReview || ['planning','tools','review','knowledge'].includes(profile.id) ? parse(raw) : undefined
  const input = row(payload)
  function demand() {
    if (plain) return currentQuestion(explicit ?? raw) ||
      (profile.id === 'manager' ? '回答本群当前的问题。' : request.taskId ? '处理本轮项目任务。' : '回复本轮消息。')
    switch (purpose) {
      case 'project.manager-review': {
        // Evidence and the complete candidate are inputs for the reviewer, never history excerpts.
        const title = visible(input.title)
        const goal = visible(input.goal)
        const criteria = visible(input.criteria)
        return lines([title ? '审核「' + title + '」的候选成果。' : '审核本任务的候选成果。',
          goal && '项目目标　' + goal, criteria && '验收标准　' + criteria, ...list(input.requirements).map(visible)])
      }
      case 'mcp.market.compare': return visible(input.need) || visible(input.query) || '按本次需求比较候选工具。'
      case 'mcp.market.suitability': return visible(input.need) || '核验候选工具是否符合本次需求。'
      case 'project.plan-draft': return visible(input.goal) || '按当前项目目标起草分工。'
      case 'featured.adapt': {
        const name = visible(input.name)
        return '将公开技能' + (name ? '「' + name + '」' : '') + '整理成可编辑的中文草稿。'
      }
      case 'project.clarification-review': return lines(list(payload).map((item, i) => {
        const question = visible(row(item).question)
        return question && (i + 1) + '. ' + question
      })) || '核对本轮问题是否还需要补充信息。'
      case 'task.review': return lines(list(input.items).map((item, i) => {
        const task = visible(row(item).requirement)
        return task && (i + 1) + '. ' + task
      })) || '核对同轮任务是否重复。'
      case 'memory.extract': return '从选定消息中提炼可复用的记忆。'
      case 'memory.check': return '根据选定消息复核候选记忆。'
      case 'memory.compare': return '比较候选记忆与已有记忆的关系。'
      case 'knowledge.extract': case 'knowledge.reread': case 'knowledge.crossCheck': {
        const name = visible(row(input.chapter).title) || visible(row(input.source).title)
        const action = purpose === 'knowledge.extract' ? '提炼章节要点' : purpose === 'knowledge.reread' ? '复读核对章节' : '跨章节核对'
        return name ? action + '《' + name + '》' : action
      }
      case 'context.compress': return '整理指定对话片段，保留目标、限制和待办事项。'
      case 'trial': return '用指定样例试跑技能。'
      default: return '处理本轮岗位请求。'
    }
  }
  function structuredAnswer(text: string) {
    const decoded = parse(text)
    const result = row(decoded)
    switch (purpose) {
      case 'project.manager-review': {
        const decision = label({deliver:'通过，可交付',revise:'退回补做',clarify:'需要用户补充'},result.decision)
        let reason = visible(result.reason)
        // A model can quote a complete candidate or evidence snippet despite the review protocol.
        for (const source of [input.content,...list(input.evidence)]) {
          if (typeof source === 'string' && source.trim().length >= 4 && reason.includes(source.trim())) {
            reason = reason.replaceAll(source.trim(),'〔审核材料已省略〕')
          }
        }
        return decision && reason && Object.keys(result).length === 2 ? lines([decision, reason]) : ''
      }
      case 'mcp.market.compare': case 'mcp.market.suitability': return comparison(input, result, purpose === 'mcp.market.suitability')
      case 'project.plan-draft': return plan(result)
      case 'featured.adapt': {
        // Never include the source document, the generated instructions or test data.
        const fields = ['name', 'description', 'instructions', 'sample', 'expected']
        if (Object.keys(result).length !== fields.length || !fields.every(key =>
          typeof result[key] === 'string' && result[key].trim())) return ''
        const name = visible(result.name)
        return name && name.length <= 64 ? '已返回技能草稿「' + name + '」，待核对和试跑。' : ''
      }
      case 'project.clarification-review': return lines(list(result.focus).map((key, i) => {
        const focus = label(gaps, key)
        return focus && (i + 1) + '. ' + focus
      }))
      case 'task.review': return review(input, result)
      case 'memory.extract': case 'memory.check': return findings(result.claims, true)
      case 'memory.compare': return label(relations, result.kind)
      case 'knowledge.extract': case 'knowledge.reread': return findings(decoded, false)
      case 'knowledge.crossCheck': return crossCheck(input, result)
      default: return ''
    }
  }
  function returned(reply: Reply) {
    if (reply.kind === 'tools') {
      const tools = new Map(request.tools?.map(t => [t.ref, toolName(t.name)]))
      return lines(reply.calls.map(c => {
        const name = tools.get(c.ref)
        return name ? '请求使用「' + name + '」。' : '请求调用工具。'
      }))
    }
    if (profile.id === 'manager' && purpose === 'project.manager-answer') {
      const choice = /^\[\[ASSIGN:([1-9]\d{0,3})\]\]$/u.exec(reply.text.trim())
      if (choice) return '建议把本条需求交给第 ' + choice[1] + ' 位候选执行者，派工以任务记录为准。'
    }
    const text = freeText ? visible(omitContext(reply.text, profile, request, plain ? raw : undefined))
      : omitContext(structuredAnswer(reply.text), profile, request)
    return text || '岗位返回了无法安全展示的内容。'
  }
  return { demand: demand(), returned }
}
