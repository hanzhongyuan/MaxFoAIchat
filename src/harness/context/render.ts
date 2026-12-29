import { harnessFunction } from '../parts/index.ts'
import { sanitizeText, sanitizeValue } from '../copies/index.ts'
import { digest, reference, valid } from './policy.ts'
import type { ContextBlock, ContextGap, ContextOptions, ContextRef, ContextRequest,
  ContextScope, InputLocation } from './types.ts'
import type { ModelMessage, ModelTool } from '../model/types.ts'

export interface Part {
  block: ContextBlock
  dependencies: ContextRef[]
  /** Producer could not specify which controls the completed section had used. */
  conservative?: boolean
  partial?: boolean
  messages?: ModelMessage[]
  tool?: ModelTool
  input?: string
  opaque?: string
  summaryId?: string
}

type RenderFailure = { error: ContextGap['reason'] }

function exchange(ctx: ContextScope, block: ContextBlock, dependencies: ContextRef[]): Part | RenderFailure {
  const group = block.exchange
  if (!group || group.model !== ctx.model || ctx.acceptsTools !== true || group.protocol !== ctx.protocol ||
      (group.opaque !== undefined && !ctx.acceptsOpaque)) return { error: 'protocol' }
  const [initial, ...results] = group.messages
  if (!initial || initial.role !== 'assistant' || !initial.calls?.length || initial.callId !== undefined ||
      initial.images?.length || results.length !== initial.calls.length) return { error: 'protocol' }
  const ids = new Set<string>()
  for (const call of initial.calls) {
    if (!valid(call.id) || !valid(call.ref) || ids.has(call.id) || !call.args ||
        typeof call.args !== 'object' || Array.isArray(call.args)) return { error: 'protocol' }
    ids.add(call.id)
  }
  for (const result of results) {
    if (result.role !== 'tool' || !result.callId || !ids.delete(result.callId) ||
        result.calls || result.images) return { error: 'protocol' }
  }
  // Never alter a mandatory round-trip field or invent an empty result to complete a pair.
  const checked = sanitizeValue(group.messages, { source: 'tool' })
  if (group.messages.some(m => typeof m.content !== 'string') || checked.status === 'restricted' ||
      digest(checked.value) !== digest(group.messages)) return { error: 'restricted' }
  return { block, dependencies, messages: [...group.messages], opaque: group.opaque,
    partial: checked.status === 'partial' }
}

function image(ctx: ContextScope, block: ContextBlock, dependencies: ContextRef[]): Part | RenderFailure {
  const info = block.image
  if (!info || !valid(info.page)) return { error: 'image' }
  const source = [block.id, block.version, info.page].join(' · ')
  if (ctx.acceptsImages && info.inline && /^data:image\/(jpeg|png|webp|gif);base64,[a-z0-9+/]+=*$/iu.test(info.inline)) {
    return { block, dependencies, messages: [{ role: 'user', content: '【原图】' + source, images: [info.inline] }] }
  }
  if (info.requireOriginal || !valid(info.ocr?.text) || !valid(info.ocr?.gaps)) return { error: 'image' }
  const content = '【文字识别】' + source + '\n未识别部分 ' + info.ocr.gaps + '\n' + info.ocr.text
  if (sanitizeText(content, { source: 'ocr' }).status !== 'complete') return { error: 'restricted' }
  return { block, dependencies, messages: [{ role: 'user', content }] }
}

const labels = {
  goal: '目标', constraint: '约束', decision: '决定', lesson: '失败教训', pending: '待处理',
  memory: '记忆', experience: '经验', evidence: '原始证据', completed: '已完成记录',
  question: '待核问题', criterion: '核对条件', segment: '待压缩段',
} as const

function builtinRenderPart(ctx: ContextScope, block: ContextBlock, dependencies: ContextRef[],
  summary?: { text: string; id: string }): Part | RenderFailure {
  if (block.kind === 'exchange') return exchange(ctx, block, dependencies)
  if (block.kind === 'image') return image(ctx, block, dependencies)
  if (block.kind === 'tool') {
    const tool = block.tool
    if (!ctx.acceptsTools || !tool || !valid(tool.ref) || !valid(tool.name) ||
        !['lookup', 'selected'].includes(block.selection ?? '') || !tool.inputSchema ||
        typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema)) return { error: 'protocol' }
    if (sanitizeValue(tool).status !== 'complete') return { error: 'restricted' }
    return { block, dependencies, tool }
  }
  const raw = summary?.text ?? block.text
  if (!valid(raw)) return { error: 'missing' }
  const checked = sanitizeText(raw)
  if (checked.status === 'restricted') return { error: 'restricted' }
  const text = checked.text
  if (block.kind === 'encoding') return { block, dependencies, input: text, partial: checked.status === 'partial' }
  const source = block.id + '@' + block.version
  let content = text
  let role: ModelMessage['role'] = 'user'
  switch (block.kind) {
    case 'system': case 'assistant': case 'user':
      role = block.kind
      break
    case 'completed':
      if (block.historyRole !== undefined) {
        if (block.historyRole !== 'assistant' && block.historyRole !== 'user') return { error: 'protocol' }
        role = block.historyRole
        if (summary) content = '【先前会话摘录，仅供参考】\n' + text
      } else content = '【已完成记录 ' + source + '】\n' + text
      break
    case 'knowledge': {
      const k = block.knowledge
      if (!k || ![1, 2, 3].includes(k.level) || !['low', 'medium', 'high'].includes(k.confidence) ||
          ![k.reason, k.conditions, k.citation].every(valid)) return { error: 'knowledge' }
      const confidence = { low: '低', medium: '中', high: '高' }[k.confidence]
      const level = ['原文', '已核实推论', '待核实推断'][k.level - 1]
      content = '【知识 ' + source + ' · ' + k.level + ' 级 · ' + level + ' · ' + confidence + '置信度】\n'
        + '依据 ' + k.reason + '\n条件 ' + k.conditions + '\n出处 ' + k.citation + '\n' + text
      break
    }
    default:
      if (!Object.hasOwn(labels, block.kind)) return { error: 'protocol' }
      content = '【' + labels[block.kind] + ' ' + source + '】\n' + text
  }
  if (summary) content += '\n【摘要 · 原文引用 ' + summary.id + '】'
  const guarded = sanitizeText(content)
  if (guarded.status === 'restricted') return { error: 'restricted' }
  return { block, dependencies, messages: [{ role, content: guarded.text }], summaryId: summary?.id,
    partial: checked.status === 'partial' || guarded.status === 'partial' }
}

function builtinRender(parts: readonly Part[], final = false) {
  const request: ContextRequest = { messages: [], tools: [] }
  const inputs: InputLocation[] = []
  for (const part of parts) {
    let channel: InputLocation['channel'] = 'messages'
    let start = request.messages.length
    if (part.tool) {
      channel = 'tools'
      start = request.tools.push(part.tool) - 1
    } else if (part.input !== undefined) {
      channel = 'input'
      start = (request.input ??= []).push(part.input) - 1
    } else {
      if (part.opaque !== undefined) (request.opaque ??= []).push({ message: start, value: part.opaque })
      request.messages.push(...part.messages ?? [])
    }
    if (final) inputs.push({ ...reference(part.block), kind: part.block.kind, channel, start,
      coverage: part.partial ? 'partial' : 'complete',
      length: part.messages?.length ?? 1, digest: digest([part.messages, part.tool, part.input, part.opaque]),
      dependencies: part.dependencies, summaryId: part.summaryId })
  }
  return { request, inputs }
}

function builtinInputCapacity(ctx: ContextScope) {
  if (![ctx.window, ctx.reserve, ctx.inputLimit ?? ctx.window].every(x => Number.isSafeInteger(x) && x >= 0)) return 0
  return Math.max(0, Math.min(ctx.window - ctx.reserve, ctx.inputLimit ?? ctx.window))
}

/** Local fallback counts UTF-8 bytes and protocol overhead. Remote adapters can supply their
 * own upper bound. Invalid estimates are never read as an empty request. */
function builtinMeasure(request: ContextRequest, ctx: ContextScope, options: ContextOptions) {
  try {
    const used = options.estimate ? options.estimate(request, ctx)
      : Buffer.byteLength(JSON.stringify(request)) + 64 + request.messages.length * 24 + request.tools.length * 96
    if (Number.isSafeInteger(used) && used >= 0) return used
  } catch { /* Stop when the adapter cannot establish a safe bound. */ }
  return Infinity
}

/** Additive estimate for incremental packing. The full current request is always counted
 * again before publication, including when a custom tokenizer is not additive. */
function builtinPartCost(part: Part, ctx: ContextScope, options: ContextOptions) {
  const single = measure(render([part]).request, ctx, options)
  const empty = measure({ messages: [], tools: [] }, ctx, options)
  return Number.isFinite(single) && Number.isFinite(empty) ? Math.max(0, single - empty) : Infinity
}

export const renderPart = harnessFunction('renderPart', builtinRenderPart, import.meta.url)
export const render = harnessFunction('render', builtinRender, import.meta.url)
export const inputCapacity = harnessFunction('inputCapacity', builtinInputCapacity, import.meta.url)
export const measure = harnessFunction('measure', builtinMeasure, import.meta.url)
export const partCost = harnessFunction('partCost', builtinPartCost, import.meta.url)
