import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ContextBuilder, createRuntimeContext } from '../../../src/harness/context/index.ts'
import { ModelManager } from '../../../src/harness/model/index.ts'
import { AgentManager } from '../../../src/harness/roles/agents.ts'
import { AgentLoop } from '../../../src/harness/runtime/index.ts'
import { ToolManager, type ToolResponse } from '../../../src/harness/tools/index.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { transport } from '../effects/queue.ts'
import { desks, lookupRef, scenarios, type Desk } from './cases.ts'
import { score, summarize, type Evidence } from './score.ts'

const limits = { models: 12, tools: 24, activeMs: 1_200_000 }

function openDirectory(name?: string) {
  const base = resolve('artifacts/exact')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync.native(base), base)
  if (name) assert.match(name, /^run-[a-zA-Z0-9_-]{6}$/u)
  const root = name ? join(base, name) : mkdtempSync(join(base, 'run-'))
  assert.equal(realpathSync.native(root), root)
  for (const desk of desks) {
    const directory = join(root, desk.id)
    if (!name) mkdirSync(directory, { mode: 0o700 })
    assert.equal(realpathSync.native(directory), directory)
    for (const part of ['requests', 'answers']) {
      const folder = join(directory, part)
      if (!name) mkdirSync(folder, { mode: 0o700 })
      assert.equal(realpathSync.native(folder), folder)
      assert.deepEqual(readdirSync(folder), [])
    }
  }
  mkdirSync(join(root, 'results'), { mode: 0o700 })
  return root
}

async function run(root: string, desk: Desk) {
  const { id, scenario, version } = desk
  const db = new SqliteStore(':memory:')
  const queue = transport(join(root, id), 'turn')
  const { config } = queue
  const data: Evidence = {
    actorId: '', workId: '', witnesses: queue.witnesses, executions: [], operations: [], modelRequests: [], transmissions: [],
    meters: { models: 0, tools: 0, activeMs: 0 }, status: 'failed', reason: 'setup', text: '',
  }
  try {
    const accountId = 'fixture-owner'
    const agents = new AgentManager(db, { accountId, deviceId: 'fixture-device' })
    const agent = agents.create({ name: '查询助手', role: 'assistant', modelRef: config.model })
    const route = { actorId: accountId, channel: 'local', spaceId: accountId, purpose: 'answer' }
    const binding = agents.bind(route, agent.id)
    const ticket = agents.wake({ ...route, requestId: id, routeRevision: binding.revision })
    const workId = ticket.work.id
    data.actorId = agent.id
    data.workId = workId
    const authorized = (actor: string, work: string) => {
      if (actor !== agent.id || work !== workId) return false
      const current = agents.ticket(workId)
      return current.work.state === 'working' && current.lease.generation === ticket.lease.generation &&
        current.configuration.modelRef === config.model
    }
    const allowed = new Set([lookupRef(version), ...scenario.fixtures.map(f => f.ref)])
    const tools = new ToolManager(db, {
      ...(version === 'v2' ? { exactNameLookup: true } : {}),
      maxRetries: 0, embed,
      authorize: (ctx, tool) => ctx.main && authorized(ctx.actorId, ctx.taskId) &&
        tool.effect === 'read' && allowed.has(tool.ref),
    })
    for (const fixture of scenario.fixtures) {
      const ref = tools.register({
        ...fixture.definition,
        execute: (args, ctx) => {
          const { operationId, requestId, attempt } = ctx
          const response: ToolResponse = isDeepStrictEqual(args, fixture.args)
            ? { output: fixture.output, receipt: operationId } : { outcome: 'not_started', code: 'NO_MATCH' }
          data.executions.push({ ref: fixture.ref, args, operationId, requestId, attempt, response })
          return response
        },
      })
      assert.equal(ref, fixture.ref)
    }
    const builder = new ContextBuilder(db, {
      authorize: (ctx, ref) => authorized(ctx.actorId, ctx.workId) && (!ref.scope || ref.scope === accountId),
    })
    const bridge = createRuntimeContext(builder, {
      model: config.model, protocol: config.provider, policy: config.revision,
      audience: [accountId], window: 65_536, reserve: 4096, acceptsTools: true,
      tools: state => {
        const ctx = { taskId: state.workId, actorId: state.actorId, runId: state.runId, main: state.main }
        return tools.definitions(ctx, tools.selected(ctx).map(tool => tool.ref))
      },
    })
    const models = new ModelManager(db, {
      timeoutMs: limits.activeMs, fetch: queue.fetch,
      authorize: req => authorized(req.actorId, req.workId) && req.config.revision === config.revision,
    })
    const loop = new AgentLoop(db, {
      tools, meteredAdapter: true, maxParallelReads: 1, context: bridge.context,
      authorize: ({ state }) => authorized(state.actorId, state.workId) && state.modelId === config.revision,
      model: input => models.complete({ ...input, ...bridge.prepare(input), config }),
    })
    const state = await loop.run({ id: workId, actorId: agent.id, modelId: config.revision, prompt: scenario.prompt, limits })
    const { operations, status, reason, text, modelRequests } = state
    data.transmissions = modelRequests.map(requestId => models.attempts(requestId))
    Object.assign(data, { operations, status, reason, text, modelRequests, meters: loop.guard.inspect(workId).work.used })
    agents.advance(ticket, status === 'answered' ? 'done' : 'cancelled')
    queue.verify()
  } catch (error) {
    data.failure = queue.failure() ?? (error instanceof Error ? error.message : String(error))
  } finally {
    db.close()
  }
  const result = score(desk, data)
  writeNew(join(root, 'results', id + '.json'), { result, data })
  console.log(result, data.failure ?? '')
  return result
}

// Pin the same local encoder in both arms. Do not read a host's private vector file.
delete process.env.MAXFO_VECTORS_FILE
const root = openDirectory(process.argv[2])
const plan = desks.map(({ id, scenario, version }) => ({ id, scenario: scenario.id, version }))
writeNew(join(root, 'plan.json'), {
  started: new Date().toISOString(), plan, limits, encoder: embeddingInfo(), casesDigest: fingerprint(JSON.stringify(scenarios)),
  scoreDigest: fingerprint(readFileSync(new URL('./score.ts', import.meta.url), 'utf8')),
})
console.log('本地配对试验', root)
const results = await Promise.all(desks.map(desk => run(root, desk)))
const summary = summarize(results)
writeNew(join(root, 'summary.json'), summary)
console.log(summary.all)
if (results.some(result => !result.passed)) process.exitCode = 1
