import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../../../src/cloud/index.ts'
import type { RunState } from '../../../src/harness/runtime/index.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { AppState, Input } from '../../../src/shared/api.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { DeskPort } from './bridge.ts'
import { name, samples, serverName, service, Warehouse } from './fixture.ts'
import { criteria, questions } from './plan.ts'

delete process.env.MAXFO_VECTORS_FILE
const root = resolve('artifacts/mcp-local-journey')
mkdirSync(root, { recursive: true })
assert.ok(process.argv.length === 2 || process.argv.length === 4 && process.argv[2] === '--replay')
const source = process.argv[3]
if (source) assert.match(source, /^run-[A-Za-z0-9]{6}$/)
const old = source && realpathSync.native(join(root, source))
const dir = realpathSync.native(mkdtempSync(join(root, old ? 'replay-' : 'run-')))
console.log('目录', dir)
const write = (file: string, value: unknown) => writeNew(join(dir, file), value)
const paths = ['run.ts', 'plan.ts', 'fixture.ts', 'bridge.ts', '../../wait-for-reply.ts', '../../review/bridge.ts',
  ...['host/session.ts', 'host/desk.ts', 'host/intelligence.ts', 'host/connectors.ts', 'host/task-model.ts',
    'harness/model/codec.ts', 'harness/runtime/loop.ts', 'harness/runtime/operations.ts', 'harness/tools/catalog.ts',
    'harness/tools/manager.ts', 'harness/mcp/index.ts', 'harness/mcp/transport.ts'].map(file => '../../../src/' + file)]
const hashFiles = () => Object.fromEntries(paths.map(file => [file, fingerprint(readFileSync(join(import.meta.dirname, file)))]))
const hashes = hashFiles()
write('plan.json', { started: new Date().toISOString(), node: process.version, source, criteria, questions, samples, hashes })
const events: Record<string, unknown>[] = []
const fixture = new Warehouse(event => events.push({ stage: port.stage, at: new Date().toISOString(), ...event }))
const port: DeskPort = new DeskPort(dir, async () => {
  if (port.stage === 'interrupt' && !fixture.live) await fixture.start()
}, old || undefined)
const marker = (kind: string, data?: unknown) => events.push({ stage: port.stage, kind, at: new Date().toISOString(), data })

async function run() {
  using privateHome = mkdtempDisposableSync(join(root, 'private-'))
  const config = installation(realpathSync.native(privateHome.path), 'embedded')
  config.modelPort = port
  const db = new SqliteStore()
  const cloud = createCloud(db)
  let session = new Session(config, cloud)
  const login = { username: '只读仓库核对', password: randomUUID() }
  const call = async (action: string, input: Input = {}) => {
    const reply = await session.call(action, { requestId: randomUUID(), ...input })
    if (port.failure) throw port.failure
    return reply
  }
  async function waitFor(ready: (data: AppState) => boolean) {
    const until = performance.now() + port.timeoutMs
    for (;;) {
      const { data } = await call('state')
      if (ready(data)) return data
      if (performance.now() >= until) throw new Error('等待宿主超时 ' + port.stage + ' ' + data.notice)
      await delay(250)
    }
  }
  const reopen = async () => {
    await session.close()
    session = new Session(config, cloud)
    return (await call('login', login)).data
  }
  try {
    await fixture.start()
    const initial = (await call('register', login)).data
    const accountId = initial.session!.accountId
    const defaults = initial.settings!
    await call('settings.save', { settings: { ...defaults, retryCount: 0, model: {
      ...defaults.model, provider: 'local', endpoint: port.endpoint, model: 'desk-alpha', roles: ['chat'],
    } } })
    const created = (await call('agent.create', { name: '小许', role: '仓库核对员' })).data
    const actorId = created.agents[0].id
    const privateId = created.activeId!
    const services = [{ id: service, url: fixture.url, serverName, tools: [name], actors: [actorId] }]
    marker('configured', (await call('mcp.configure', { services })).result)
    const jobs = new Set<string>()
    function snapshot() {
      const store = SqliteStore.forAccount(join(config.home, 'accounts'), accountId)
      try {
        return store.list<RunState>('harness.runtime.runs').filter(s => !jobs.has(s.id)).map(s => {
          jobs.add(s.id)
          const { id, taskId, runId, workId, actorId, status, text, reason, operations, modelRequests } = s
          return { id, taskId, runId, workId, actorId, status, text, reason, operations, modelRequests }
        })
      } finally { store.close() }
    }
    async function chat(stage: 'upgrade' | 'interrupt' | 'reopen') {
      port.stage = stage
      marker('send')
      const { data } = await call('send', { conversationId: privateId, text: questions[stage] })
      const user = data.messages.find(m => m.mine && m.text === questions[stage])
      assert.ok(user)
      const answer = (s: AppState) => s.messages.find(m => m.agentId === actorId && m.replyTo === user.id)
      const result = await waitFor(s => !!answer(s) || !s.messages.some(m => m.status === 'generating') && !!s.notice)
      const reply = answer(result)
      write(stage + '.json', { privateId, actorId, user, reply, notice: result.notice, runs: snapshot() })
      console.log(stage, reply?.text ?? result.notice)
      marker('chat-end')
    }
    await chat('upgrade')
    fixture.dropHandshake = true
    await chat('interrupt')
    fixture.dropHandshake = false
    port.stage = 'reopen'
    await fixture.stop()
    const refresh = async () => (await call('mcp.refresh', { actorId, serviceId: service })).result
    marker('offline-refresh', await refresh())
    await fixture.start()
    marker('online-refresh', await refresh())
    const again = await reopen()
    assert.equal(again.session?.accountId, accountId)
    marker('reopened', (await call('mcp.list')).result)
    await call('open', { conversationId: privateId })
    await chat('reopen')
    write('chat/DONE', 'finished')

    port.stage = 'model-offline'
    const { activeId: conversationId } = (await call('create', {
      kind: 'project', agentIds: [actorId], title: '项目库存核对',
    })).data
    assert.ok(conversationId)
    const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)?.tasks[0]
    await call('send', { conversationId, agentId: actorId, text: questions.project })
    const first = task(await waitFor(s => ['failed', 'submitted'].includes(task(s)?.status ?? '')))
    assert.ok(first?.status === 'failed' && first.pauseId)
    const original = snapshot()
    const target = { conversationId, taskId: first.id }
    const changed = task((await call('task.model', {
      ...target, confirmed: true, model: 'desk-beta', effort: 'high',
    })).data)
    const logged = await reopen()
    const restored = task(logged)
    port.stage = 'project'
    await call('project.retry', { ...target, pauseId: first.pauseId })
    const state = await waitFor(s => ['failed', 'submitted'].includes(task(s)?.status ?? '') && task(s)?.pauseId !== first.pauseId)
    const last = task(state)
    write('project.json', { target, actorId, first, original, changed, restored, last,
      defaultModel: state.settings?.model.model, runs: snapshot() })
    console.log('project', last?.status, last?.text)
  } finally {
    try { await session.close() } finally { config.master.fill(0); db.close() }
  }
}

let error: unknown
try {
  await run()
} catch (cause) {
  error = String(cause)
  throw cause
} finally {
  await fixture.stop()
  for (const area of ['chat', 'project']) {
    if (!existsSync(join(dir, area, 'DONE'))) write(area + '/DONE', error ? 'aborted' : 'finished')
  }
  write('network.json', events)
  write('end.json', { finished: new Date().toISOString(), error, hashes: hashFiles() })
}
