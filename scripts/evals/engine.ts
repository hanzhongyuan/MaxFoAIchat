import { SqliteStore } from '../../src/kernel/store/index.ts'
import { AgentManager } from '../../src/harness/roles/agents.ts'
import { AgentLoop, type RunState } from '../../src/harness/runtime/index.ts'
import { ContextBuilder, createRuntimeContext } from '../../src/harness/context/index.ts'
import { ToolManager, lookupDefinition, toolRef, type ToolStatus } from '../../src/harness/tools/index.ts'
import { ModelManager } from '../../src/harness/model/index.ts'
import { embed } from '../../src/host/embeddings.ts'
import type { EvalCall, EvalCase, EvalOptions, EvalScore } from './types.ts'

/** The responder receives the serialized chat request, never the case or its grader. */
export interface EvalPacket {
  suite: string
  id: string
  turn: number
  messages: {
    role: 'system' | 'user' | 'assistant' | 'tool'
    content: string
    tool_call_id?: string
    tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
  }[]
  tools: {
    type: 'function'
    function: { name: string; description: string; parameters: Record<string, unknown> }
  }[]
}

export type EvalReply = { answer: string } | { calls: { name: string; args: Record<string, unknown> }[] }

interface TraceEntry extends EvalCall {
  status: ToolStatus | 'unsettled'
  reason?: string
  receipt?: string
  /** Only persisted in discovery runs. Never supplied by the responder. */
  kind?: 'catalog' | 'business'
  ref?: string
  operationId?: string
}

export interface EvalResult {
  suite: string
  id: string
  answer: string
  trace: TraceEntry[]
  score: EvalScore
  /** Additional product metric. The original score still includes all operations. */
  businessScore?: EvalScore
  turns: number
}

const limits = { models: 12, tools: 48, activeMs: 20 * 60_000 }
const config = {
  provider: 'openai-compatible', model: 'local-eval', revision: 'eval-v1',
  baseURL: 'http://127.0.0.1/v1', acceptsTools: true,
} as const

// Pin the host identities used in discovery records, including during offline report verification.
export const catalogRef = toolRef({
  service: 'local.tools', bindingRef: 'local.tools.lookup', version: '1.0.0', name: lookupDefinition.name,
})
const fixture = { service: 'eval', bindingRef: 'eval-fixture', version: '1' }
export const businessRef = (name: string) => toolRef({ ...fixture, name })

function completion(reply: EvalReply, turn: number) {
  if (('answer' in reply) === ('calls' in reply)) throw new Error('Ambiguous reply')
  const message = 'answer' in reply ? { role: 'assistant', content: reply.answer } : {
    role: 'assistant', content: null,
    tool_calls: reply.calls.map(({ name, args }, index) => ({
      id: 'call_' + turn + '_' + index, type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    })),
  }
  return Response.json({
    id: 'eval_' + turn, model: config.model,
    choices: [{ index: 0, message, finish_reason: 'answer' in reply ? 'stop' : 'tool_calls' }],
  })
}

/** Only the loop's operation ledger is evidence. A responder cannot supply tool results. */
function traceOf(state: RunState, names: ReadonlyMap<string, string>, discover: boolean): TraceEntry[] {
  return state.operations.map(({ id, call, result }): TraceEntry => {
    const catalog = call.ref === catalogRef
    const name = catalog ? lookupDefinition.name : names.get(call.ref)
    if (!name) throw new Error('Unknown operation')
    return {
      name, args: call.args, status: result?.status ?? 'unsettled',
      ...(discover && { ref: call.ref, operationId: id, kind: catalog ? 'catalog' : 'business' }),
      ...(result?.output !== undefined && { output: result.output }),
      ...(result?.reason && { reason: result.reason }),
      ...(result?.receipt && { receipt: result.receipt }),
    }
  })
}

/** A genuine lookup has no business receipt and refers only to this case's authorized fixtures. */
export function validLookup(call: EvalCall & { ref?: unknown; status?: unknown; receipt?: unknown },
  names?: ReadonlyMap<string, string>): boolean {
  if (call.name !== lookupDefinition.name || call.ref !== catalogRef ||
    call.status !== 'succeeded' || call.receipt !== undefined) return false
  const known = (item: unknown): item is { ref: string } => !!item && typeof item === 'object' &&
    'name' in item && typeof item.name === 'string' && item.name !== lookupDefinition.name &&
    !!item.name.trim() && item.name.length <= 1024 && 'ref' in item && item.ref === businessRef(item.name) &&
    (!names || names.get(item.ref) === item.name) && 'service' in item && item.service === fixture.service &&
    'bindingRef' in item && item.bindingRef === fixture.bindingRef && 'version' in item && item.version === fixture.version
  const { args, output } = call
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false
  if (typeof args.query === 'string') return Array.isArray(output) && output.every(known) &&
    Object.keys(args).every(key => key === 'query' || (key === 'service' && typeof args.service === 'string')) &&
    (!output.length || args.service === undefined || args.service === fixture.service)
  return Object.keys(args).length === 1 && known(output) && output.ref === args.ref && 'inputSchema' in output &&
    !!output.inputSchema && typeof output.inputSchema === 'object' && !Array.isArray(output.inputSchema)
}

export async function runEvaluation(suite: string, scenario: EvalCase,
  respond: (packet: EvalPacket, signal: AbortSignal) => Promise<EvalReply>,
  { deliveryMode = 'direct' }: EvalOptions = {}): Promise<EvalResult> {
  const { id } = scenario
  const discover = deliveryMode === 'discover'
  const db = new SqliteStore(':memory:')
  const result: EvalResult = {
    suite, id, answer: '', trace: [], turns: 0, score: { passed: false, reason: '评测初始化失败' },
  }
  try {
    const accountId = 'eval-owner'
    const agents = new AgentManager(db, { accountId, deviceId: 'eval-device' })
    const agent = agents.create({ name: '评测助手', role: 'assistant', modelRef: config.model })
    const route = { actorId: accountId, channel: 'eval', spaceId: accountId, purpose: 'answer' }
    const binding = agents.bind(route, agent.id)
    const ticket = agents.wake({ ...route, requestId: id, routeRevision: binding.revision })
    const workId = ticket.work.id
    const authorized = (actor: string, work: string) => {
      if (actor !== agent.id || work !== workId) return false
      const current = agents.ticket(workId)
      return current.work.state === 'working' && current.lease.generation === ticket.lease.generation &&
        current.configuration.modelRef === config.model
    }

    const names = new Map<string, string>()
    const tools = new ToolManager(db, {
      maxRetries: 0, ...(discover && { embed }),
      authorize: (ctx, tool) => ctx.main && authorized(ctx.actorId, ctx.taskId) && tool.effect === 'read' &&
        (names.has(tool.ref) || tool.ref === catalogRef),
    })
    // The only registered capabilities operate on in-memory fixtures. No host connectors.
    for (const tool of scenario.tools ?? []) {
      const { name, description, inputSchema } = tool
      if (name === lookupDefinition.name || [...names.values()].includes(name)) throw new Error('Duplicate tool')
      const ref = tools.register({
        ...fixture, effect: 'read',
        name, description, inputSchema,
        execute: async (args, ctx) => ({ output: await tool.execute(args), receipt: ctx.operationId }),
      })
      names.set(ref, name)
    }

    const builder = new ContextBuilder(db, {
      authorize: (ctx, ref) => authorized(ctx.actorId, ctx.workId) && (!ref.scope || ref.scope === accountId),
    })
    const bridge = createRuntimeContext(builder, {
      model: config.model, protocol: config.provider, policy: config.revision, audience: [accountId],
      window: 65_536, reserve: 4096, acceptsTools: true,
      tools: state => {
        if (!names.size) return []
        const ctx = { taskId: state.workId, actorId: state.actorId, runId: state.runId, main: state.main }
        const refs = discover ? tools.selected(ctx).map(tool => tool.ref) : [...names.keys()]
        return tools.definitions(ctx, refs)
      },
    })
    const models = new ModelManager(db, {
      timeoutMs: limits.activeMs,
      authorize: req => authorized(req.actorId, req.workId) && req.config.revision === config.revision,
      fetch: async (url, init) => {
        if (url !== config.baseURL + '/chat/completions' || typeof init?.body !== 'string' || !init.signal) {
          throw new Error('Unexpected model request')
        }
        const { messages, tools = [] } = JSON.parse(init.body)
        const turn = ++result.turns
        const reply = await respond({ suite, id, turn, messages, tools }, init.signal)
        init.signal.throwIfAborted()
        return completion(reply, turn)
      },
    })
    const loop = new AgentLoop(db, {
      tools, meteredAdapter: true, maxParallelReads: 1,
      authorize: ({ state }) => authorized(state.actorId, state.workId) && state.modelId === config.revision,
      context: bridge.context,
      model: input => models.complete({ ...input, ...bridge.prepare(input), config }),
    })
    result.score.reason = '评测运行失败'
    const state = await loop.run({
      id: workId, actorId: agent.id, modelId: config.revision, prompt: scenario.prompt, limits,
    })
    result.trace = traceOf(state, names, discover)
    result.answer = state.text
    const answered = state.status === 'answered'
    agents.advance(ticket, answered ? 'done' : 'cancelled')
    if (!answered) {
      result.score.reason = 'Harness ' + state.status + ' / ' + state.reason
    } else if (discover && result.trace.some(call => call.kind === 'catalog' && !validLookup(call, names))) {
      result.score.reason = 'invalid_catalog_call'
    } else {
      result.score.reason = '离线评分失败'
      result.score = await scenario.score(result.answer, structuredClone(result.trace))
      if (discover) {
        const business = result.trace.filter(call => call.kind === 'business')
        const missing = business.some(call => call.status !== 'succeeded' || call.receipt !== call.operationId)
        result.businessScore = { passed: false, reason: missing ? 'missing_receipt' : '离线评分失败' }
        if (!missing) result.businessScore = business.length === result.trace.length
          ? result.score : await scenario.score(result.answer, structuredClone(business))
      }
    }
  } catch {
    // A provider, fixture or grader exception may contain private data. Preserve the failed case.
  } finally {
    db.close()
    try { scenario.close?.() } catch {
      result.score = { passed: false, reason: '评测清理失败' }
      delete result.businessScore
    }
    if (discover) result.businessScore ??= result.score
  }
  return result
}
