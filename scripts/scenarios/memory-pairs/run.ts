import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { ContextBuilder, createRuntimeContext } from '../../../src/harness/context/index.ts'
import { ModelManager } from '../../../src/harness/model/index.ts'
import { AgentManager } from '../../../src/harness/roles/agents.ts'
import { AgentLoop } from '../../../src/harness/runtime/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { writeNew } from '../../review/bridge.ts'
import { transport } from '../effects/queue.ts'
import { base, expectedPacket, prepare, protocol, type Job } from './cases.ts'

const limits = { models: 1, tools: 0, activeMs: 1_800_000 }
const { jobs, plan } = prepare()
mkdirSync(base, { recursive: true })
assert.equal(realpathSync.native(base), base)
const root = mkdtempSync(join(base, 'run-'))
for (const dir of ['requests', 'answers', 'results']) mkdirSync(join(root, dir))
writeNew(join(root, 'plan.json'), { ...plan, limits, started: new Date().toISOString(), node: process.version })
console.log(root)

// Every answer has a fresh agent, ticket and conversation. The only model
// transport is the project's file bridge. The URL is never opened.
async function run(job: Job) {
  const db = new SqliteStore(':memory:')
  const queue = transport(root, job.slot)
  const config = { ...queue.config, acceptsTools: false }
  try {
    const accountId = 'tester'
    const agents = new AgentManager(db, { accountId, deviceId: 'temporary-device' })
    const agent = agents.create({ name: '本地代答', role: 'assistant', modelRef: config.model })
    const route = { actorId: accountId, channel: 'local', spaceId: accountId, purpose: 'answer' }
    const binding = agents.bind(route, agent.id)
    const ticket = agents.wake({ ...route, requestId: job.slot, routeRevision: binding.revision })
    const { id: workId } = ticket.work
    const allowed = (actor: string, work: string) => actor === agent.id && work === workId &&
      agents.ticket(work).work.state === 'working' && agents.ticket(work).lease.generation === ticket.lease.generation
    const builder = new ContextBuilder(db, {
      authorize: (ctx, ref) => allowed(ctx.actorId, ctx.workId) && (!ref.scope || ref.scope === 'office'),
    })
    let manifest = ''
    let delivered: { id: string, index: number, coverage: string }[] = []
    const bridge = createRuntimeContext(builder, {
      model: config.model, protocol: config.provider, policy: config.revision, audience: [accountId],
      window: 65_536, reserve: 4096, acceptsTools: false, materials: job.materials,
      onPrepared: (ctx, id) => {
        manifest = id
        delivered = builder.inputs(ctx, id).filter(x => x.kind === 'memory')
          .map(x => ({ id: x.id, index: x.start, coverage: x.coverage }))
      },
    })
    let fault: unknown
    const models = new ModelManager(db, {
      timeoutMs: limits.activeMs,
      authorize: req => allowed(req.actorId, req.workId) && req.config.revision === config.revision,
      fetch: async (url, init) => {
        try {
          assert(typeof init?.body === 'string' && manifest && !queue.witnesses.length)
          const { messages, tools = [] } = JSON.parse(init.body)
          assert.deepEqual({ messages, tools }, expectedPacket(job))
          assert.deepEqual(delivered, job.materials.map((m, i) => ({ id: m.id, index: i + 1, coverage: 'complete' })))
          return await queue.fetch(url, init)
        } catch (e) { fault = e; throw e }
      },
    })
    const loop = new AgentLoop(db, {
      meteredAdapter: true, context: bridge.context,
      authorize: ({ state }) => allowed(state.actorId, state.workId) && state.modelId === config.revision,
      model: input => models.complete({ ...input, ...bridge.prepare(input), config }),
    })
    const state = await loop.run({ id: workId, actorId: agent.id, modelId: config.revision, limits,
      system: protocol.prompt, prompt: job.query })
    if (fault) throw fault
    queue.verify()
    const { modelRequests, operations, text, status } = state
    assert.equal(status, 'answered', status + '/' + state.reason)
    assert.equal(modelRequests.length, 1)
    assert.equal(operations.length, 0)
    const attempts = models.attempts(modelRequests[0])
    assert.equal(attempts.length, 1)
    assert.equal(attempts[0].transmissionId, queue.witnesses[0].transmission)
    const used = loop.guard.inspect(workId).work.used
    agents.advance(ticket, 'done')
    writeNew(join(root, 'results', job.slot + '.json'), { workId, actorId: agent.id,
      manifest, delivered, status, text, modelRequests, attempts, operations, used, witnesses: queue.witnesses })
  } finally { db.close() }
}
await Promise.all(jobs.map(run))
console.log('12 次模型调用全部完成。')
