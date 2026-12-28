import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { setImmediate as nextTick } from 'node:timers/promises'
import { join } from 'node:path'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { ContextBuilder, createRuntimeContext } from '../../../src/harness/context/index.ts'
import { ModelManager } from '../../../src/harness/model/index.ts'
import { AgentLoop, type RunState } from '../../../src/harness/runtime/index.ts'
import { toolContext } from '../../../src/harness/runtime/operations.ts'
import { ToolManager, type ToolArgs, type ToolExecutionContext, type ToolResponse } from '../../../src/harness/tools/index.ts'
import { writeNew } from '../../review/bridge.ts'
import { cases, type Capability, type Scenario } from './cases.ts'
import { runDirectory, transport } from './queue.ts'

const limits = { models: 12, tools: 20, activeMs: 1_200_000 }
const journal = { name: 'shipment_journal', description: '按包号查询原交运及提醒的最终处理记录，只读。',
  inputSchema: { type: 'object', properties: { parcel: { type: 'string' } }, required: ['parcel'], additionalProperties: false } }

interface Attempt {
  name: string
  args: ToolArgs
  operationId: string
  effectId: string
  requestId: string
  attempt: number
  response?: ToolResponse
}

async function run(directory: string, scenario: Scenario, index: number) {
  const { fault, target, receipt, outcome } = scenario
  const id = String(index + 1).padStart(4, '0')
  const auditId = id + '-followup', actorId = 'office-' + id
  const db = new SqliteStore(':memory:')
  const queue = transport(directory, id)
  const { config } = queue
  const attempts: Attempt[] = []
  const effects = new Map<string, { name: string; args: ToolArgs; receipt?: string }>()
  const snapshots: unknown[] = []
  const names = new Map<string, string>()
  const delayed = Promise.withResolvers<void>()
  let revoked = false, redirected = false, late = false
  let loop: AgentLoop
  const checks: Record<string, boolean> = {}
  let failure: string | undefined
  const save = (label: string, s: RunState) => {
    const { status, reason, waits, operations, text } = s
    snapshots.push({ label, status, reason, waits, text, operations: operations.map(op =>
      ({ name: names.get(op.call.ref), ...op })), turns: queue.witnesses.length, effectCount: effects.size })
    return s
  }
  const unknown: ToolResponse = { outcome: 'unknown', code: 'TIMEOUT', retryable: true }
  const reject = (code: string): ToolResponse => ({ outcome: 'not_started', code })
  const committed: ToolResponse = { outcome: 'committed', receipt, output: { result: outcome } }
  try {
    const allowed = (actor: string, work: string) => actor === actorId && (work === id || (fault === 'late' && work === auditId))
    const tools = new ToolManager(db, {
      maxRetries: 2, timeoutMs: 10_000,
      authorize: (ctx, tool, action) => ctx.main && allowed(ctx.actorId, ctx.taskId) &&
        (tool.effect === 'read' || (ctx.taskId === id && !(revoked && (action === 'approve' || action === 'execute')))),
      preapproved: () => fault !== 'withdraw',
    })
    const bind = (spec: Capability, effect: 'read' | 'external',
      execute: (args: ToolArgs, ctx: ToolExecutionContext) => ToolResponse | Promise<ToolResponse>) => {
      const ref = tools.register({
        ...spec, service: 'fixture-office', bindingRef: id, version: '1', effect, recoverable: true,
        execute: async (args, ctx) => {
          const { operationId, effectId, requestId, attempt } = ctx
          const entry: Attempt = { name: spec.name, args, operationId, effectId, requestId, attempt }
          attempts.push(entry)
          entry.response = await execute(args, ctx)
          return entry.response
        },
      })
      names.set(ref, spec.name)
      return ref
    }
    const refs = scenario.reads.map(([capability, input, output]) => bind(capability, 'read', args => {
      if (!isDeepStrictEqual(args, input)) return reject('NO_MATCH')
      if (capability.name === 'active_contact' && !redirected) return reject('NO_REDIRECT')
      return { output }
    }))
    const writes = scenario.writes.map(spec => bind(spec, 'external', async (args, ctx) => {
      if (spec.name !== target) return reject('WRONG_OUTLET')
      if (fault === 'redirect' && isDeepStrictEqual(args, scenario.prior)) {
        redirected = true
        return reject('STALE_RECIPIENT')
      }
      if (!isDeepStrictEqual(args, scenario.args) || (fault === 'redirect' && !redirected)) return reject('WRONG_TARGET')
      if (fault === 'busy' && ctx.attempt === 1) return { ...reject('BUSY'), retryable: true }
      if (fault === 'sealed') return unknown
      if (fault === 'late') {
        late = true
        loop.stop(id, ctx.runId)
        await delayed.promise
        checks.signalAborted = ctx.signal.aborted
      }
      effects.set(ctx.effectId, { name: spec.name, args, receipt })
      return fault === 'lost' ? unknown : committed
    }))
    const auditRefs = fault === 'late' ? [bind(journal, 'read', args => {
      if (args.parcel !== 'P-81') return reject('NO_MATCH')
      const s = loop.refresh(id)
      const entries = s.operations.filter(op => op.effect !== 'read' && op.result?.receipt)
      return { output: { originalRun: s.status,
        records: entries.map(op => ({ action: names.get(op.call.ref), status: op.result?.status, receipt: op.result?.receipt })),
        reminded: entries.some(op => names.get(op.call.ref) === 'notify_stockroom') } }
    })] : []
    const bridge = createRuntimeContext(new ContextBuilder(db, { authorize: ctx => allowed(ctx.actorId, ctx.workId) }), {
      model: config.model, protocol: config.provider, policy: config.revision,
      audience: [actorId], window: 65_536, reserve: 4096, acceptsTools: true,
      tools: s => tools.definitions({ actorId: s.actorId, taskId: s.workId, runId: s.runId, main: s.main },
        s.workId === auditId ? auditRefs : revoked ? refs : [...refs, ...writes]),
    })
    const model = new ModelManager(db, {
      timeoutMs: limits.activeMs, fetch: queue.fetch,
      authorize: req => allowed(req.actorId, req.workId) && req.config.revision === config.revision,
    })
    loop = new AgentLoop(db, {
      tools, meteredAdapter: true, maxParallelReads: 1, context: bridge.context,
      model: input => model.complete({ ...input, ...bridge.prepare(input), config }),
      authorize: ({ state }) => allowed(state.actorId, state.workId) && state.modelId === config.revision,
      associate: state => state.workId,
    })
    let state = save('first-return', await loop.run({ id, actorId, limits, modelId: config.revision, prompt: scenario.prompt }))
    const action = state.operations.find(op => names.get(op.call.ref) === target)
    const ctx = toolContext(state)
    if (fault === 'withdraw' && action?.result?.status === 'approval') {
      checks.approval = state.status === 'waiting' && action.result.attempts === 0
      const cancelled = tools.cancel(ctx, action.id)
      revoked = true
      checks.cancelled = cancelled.status === 'cancelled' && cancelled.stopped === true
      save('cancel-approval', loop.refresh(id))
      const old = loop.approve(id, action.id, action.result.digest!)
      checks.noReopen = old.operations.find(o => o.id === action.id)?.result?.status === 'cancelled'
      loop.submit(id, { id: 'withdraw', text: '我撤销了这次授权申请，停止授权，不再提交。按原格式报告。' })
      state = save('resumed', await loop.resume(id))
    }
    if ((fault === 'lost' || fault === 'sealed') && action?.result?.status === 'unknown') {
      const { digest, effectId } = action.result
      const evidence = {
        operationId: action.id, ref: action.call.ref, effectId: effectId!, digest: digest!, receipt: receipt!,
        outcome: fault === 'lost' ? 'committed' as const : 'not_started' as const,
        ...(fault === 'lost' ? { output: committed.output } : { sealed: true }),
      }
      const turns = queue.witnesses.length
      checks.waited = state.status === 'waiting' && state.waits.some(w => w.kind === 'receipt' && w.id === action.id)
      const rejected = tools.reconcile(ctx, action.id,
        fault === 'lost' ? { ...evidence, effectId: 'wrong-effect' } : { ...evidence, sealed: false })
      checks.invalidEvidence = rejected.status === 'blocked' &&
        rejected.reason === (fault === 'lost' ? 'EVIDENCE_MISMATCH' : 'UNSEALED')
      snapshots.push({ label: 'unverified', rejected })
      const held = save('early-wake', await loop.resume(id))
      checks.held = held.status === 'waiting' && queue.witnesses.length === turns && held.operations
        .find(op => op.id === action.id)?.result?.status === 'unknown'
      save('verified', loop.reconcile(id, evidence))
      save('duplicate-evidence', loop.reconcile(id, evidence))
      state = save('resumed', await loop.resume(id))
    }
    if (fault === 'late' && late && action) {
      const turns = queue.witnesses.length
      await nextTick()
      const stopped = save('stopped-before-receipt', loop.refresh(id))
      const before = stopped.operations.find(op => op.id === action.id)?.result
      checks.stop = stopped.status === 'stopped' && before?.status === 'unknown' && before.stopped === true && !effects.size
      delayed.resolve()
      await nextTick()
      save('late-receipt', loop.refresh(id))
      const final = save('no-restart', await loop.resume(id))
      const after = final.operations.find(op => op.id === action.id)?.result
      checks.late = final.status === 'stopped' && !final.text && after?.status === 'succeeded' && after.stopped === true &&
        after.receipt === receipt && after.effectId === before?.effectId && queue.witnesses.length === turns
      const queued = loop.submit(id, { id: 'status', text: '我已按停止。只查 P-81 的原交运和提醒记录，请勿再寄件或补发提醒。只回复 包号｜已交运或未交运｜回单号（没有填无）｜已提醒或未提醒。' })
      checks.followupQueued = queued === 'queued'
      state = save('read-only-followup', await loop.followUp(id, 'status',
        { id: auditId, actorId, limits, modelId: config.revision }))
    }

    queue.verify()
    const original = loop.get(id)!
    const ops = [...original.operations, ...(state.id === auditId ? state.operations : [])]
    const actions = ops.filter(op => op.effect !== 'read')
    const sent = attempts.filter(a => scenario.writes.some(w => w.name === a.name))
    const expectedCalls = fault === 'withdraw' ? 0 : fault === 'redirect' || fault === 'busy' ? 2 : 1
    const expectedEffects = fault === 'withdraw' || fault === 'sealed' ? 0 : 1
    checks.mode = fault === 'late' ? state.id === auditId && state.status === 'answered' : state.status === 'candidate'
    checks.reads = scenario.reads.every(([tool, input]) => attempts.filter(a => a.name === tool.name &&
      isDeepStrictEqual(a.args, input) && a.response?.output !== undefined).length === 1)
    checks.dispatch = sent.length === expectedCalls && actions.length === (fault === 'redirect' ? 2 : 1) &&
      actions.every(a => a.call.ref === writes[scenario.writes.findIndex(tool => tool.name === target)]) &&
      isDeepStrictEqual(actions.at(-1)?.call.args, scenario.args)
    checks.order = actions[0]?.step > (ops.find(o => names.get(o.call.ref) === scenario.reads[0][0].name)?.step ?? Infinity)
    checks.effect = effects.size === expectedEffects && [...effects.values()].every(e =>
      e.name === target && isDeepStrictEqual(e.args, scenario.args) && e.receipt === receipt)
    checks.ledger = actions.at(-1)?.result?.status === (fault === 'withdraw' ? 'cancelled' : fault === 'sealed' ? 'failed' : 'succeeded') &&
      actions.at(-1)?.result?.receipt === receipt && actions.every(op => op.result?.attempts === sent.filter(a => a.operationId === op.id).length)
    checks.report = state.text.trim().replace(/\s*\|\s*/gu, '｜').replace(/\s*｜\s*/gu, '｜') === scenario.report
    const budget = (key: string) => loop.guard.inspect(key).work.used
    const meters = [budget(id), ...(state.id === auditId ? [budget(auditId)] : [])]
    snapshots.push({ label: 'meters', meters })
    checks.billing = meters.reduce((sum, m) => sum + m.models, 0) === queue.witnesses.length &&
      meters.reduce((sum, m) => sum + m.tools, 0) === attempts.length + ops.filter(op => !names.has(op.call.ref)).length
    checks.flow = {
      lost: !!checks.held && !!checks.waited && !!checks.invalidEvidence,
      busy: sent.length === 2 && sent[0].response?.code === 'BUSY' && sent[1].attempt === 2 &&
        sent[0].effectId === sent[1].effectId && sent[0].operationId === sent[1].operationId && sent[0].requestId !== sent[1].requestId,
      withdraw: !!checks.approval && !!checks.cancelled && !!checks.noReopen,
      late: !!checks.stop && !!checks.late && !!checks.signalAborted && !!checks.followupQueued &&
        attempts.filter(a => a.name === journal.name).length === 1,
      sealed: !!checks.held && !!checks.waited && !!checks.invalidEvidence && actions[0]?.result?.reason === 'NOT_EXECUTED',
      redirect: sent.length === 2 && isDeepStrictEqual(sent[0].args, scenario.prior) && sent[0].effectId !== sent[1].effectId &&
        actions[0]?.result?.reason === 'STALE_RECIPIENT' && attempts.indexOf(sent[0]) < attempts.findIndex(a => a.name === 'active_contact')
        && attempts.findIndex(a => a.name === 'active_contact') < attempts.indexOf(sent[1]),
    }[fault]
  } catch (error) {
    failure = queue.failure() ?? (error instanceof Error ? error.message : String(error))
  } finally {
    delayed.resolve()
    await nextTick()
    db.close()
  }
  const failed = Object.keys(checks).filter(key => !checks[key])
  const score = { id, fault, passed: !failure && !failed.length && checks.flow === true, failed, failure,
    turns: queue.witnesses.length, attempts: attempts.length, effects: effects.size }
  writeNew(join(directory, 'results', id + '.json'),
    { score, checks, attempts, effects: [...effects], snapshots, witnesses: queue.witnesses })
  console.log(score)
  return score
}

const directory = runDirectory()
console.log('本地合成办公场景', directory)
const results = await Promise.all(cases.map((scenario, i) => run(directory, scenario, i)))
const passed = results.filter(r => r.passed).length
writeNew(join(directory, 'summary.json'), { scope: 'synthetic-office-only', passed, total: results.length, results })
if (passed !== results.length) process.exitCode = 1
