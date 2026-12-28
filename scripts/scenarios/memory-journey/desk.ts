import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../../../src/cloud/index.ts'
import { installation } from '../../../src/host/config.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { Input, MemoryView, Message } from '../../../src/shared/api.ts'
import { InProcessModel, localAnswers, writeNew, type Question, type Responder } from '../../review/bridge.ts'
import { plan } from './freeze.ts'

function lane(q: Readonly<Question>) {
  const prompt = q.input.messages[0].content
  if (prompt.includes('识别本段说话人')) return 'extract'
  if (prompt.includes('独立复核原段')) return 'check'
  if (prompt.includes('复核 proposed')) return 'compare'
  return 'chat'
}

export const problem = (error: unknown) => error instanceof Error ? error.message : String(error)
export const identity = ({ scopeId, id, version }: MemoryView) => ({ scopeId, id, version })

export async function setup(dir: string, cleanup: AsyncDisposableStack, replay?: Responder) {
  delete process.env.MAXFO_VECTORS_FILE
  const vectors = embeddingInfo()
  assert.equal(vectors.kind, 'builtin')
  writeNew(join(dir, 'start.json'), { node: process.version, start: new Date().toISOString(), vectors,
    mode: replay ? 'archived-replies-only' : 'live' })
  const trace: { phase: string, ref: string, file: string }[] = []
  const bridges = new Map<string, Responder>()
  for (const name of ['extract', 'check', 'compare', 'chat']) {
    const path = join(dir, name)
    mkdirSync(path, { mode: 0o700 })
    bridges.set(name, localAnswers(path))
  }
  const respond: Responder = async (q, signal, stage) => {
    const phase = lane(q)
    if (phase !== 'chat') assert.equal(q.input.tools, undefined)
    trace.push({ phase, ref: q.ref, file: q.reply })
    console.log(phase, q.reply)
    return (replay ?? bridges.get(phase)!)(q, signal, stage)
  }
  const model = new InProcessModel(['auxiliary'], Object.assign(respond, { answerBinding: 'sha256-capture-v1' as const }))
  const temp = cleanup.use(mkdtempDisposableSync(join(dir, 'private-')))
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(temp.path, 'objects') } })
  cleanup.defer(() => {
    for (const name of bridges.keys()) writeNew(join(dir, name, 'DONE'), '完成\n')
    writeNew(join(dir, 'receipts.json'), trace.map(row => ({ ...row,
      transmission: model.transmissionId(row.ref), raw: model.captureHash(row.ref),
      digest: model.receipts.find(r => r.ref === row.ref)?.digest,
    })))
  })
  const eventLog = join(dir, 'observations.jsonl')
  const record = (step: string, observed: unknown) => {
    const row = { step, at: new Date().toISOString(), count: trace.length, observed }
    writeFileSync(eventLog, JSON.stringify(row) + '\n', { flag: 'a', mode: 0o600 })
    console.log(step, JSON.stringify(observed).slice(0, 240))
  }

  async function register(username: string) {
    const local = installation(join(temp.path, username), 'embedded')
    cleanup.defer(() => { local.master.fill(0) })
    local.modelPort = { fetch: model.fetch, timeoutMs: 180_000 }
    const session = new Session(local, cloud)
    cleanup.defer(() => session.close())
    const call = (action: string, input: Input = {}) => session.call(action, input)
    const state = async (action = 'state', input: Input = {}) => (await call(action, input)).data
    const account = await state('register', { username, password: randomUUID() })
    const id = account.session!.accountId
    await state('settings.save', { settings: { ...account.settings, notifications: false, model: {
      ...account.settings!.model, provider: 'local', endpoint: model.endpoint, model: model.name,
      roles: ['chat', 'memory'],
    } } })
    const send = async (conversationId: string, text: string, options: Input = {}) => {
      await state('open', { conversationId })
      const data = await state('send', { conversationId, text, requestId: randomUUID(), ...options })
      const message = data.messages.findLast(m => m.senderId === id && m.conversationId === conversationId
        && m.text === text && m.status === 'sent')
      assert.ok(message, '未查到对应已发送消息')
      return message
    }
    const extract = async (message: Message, scopeId: string) => (await call('memory.extract',
      { scopeId, conversationId: message.conversationId, messageId: message.id })).result as MemoryView[]
    const change = async (action: 'confirm' | 'save' | 'propose', input: Input) =>
      (await call('memory.' + action, { ...input, requestId: randomUUID() })).result as MemoryView
    const remove = (row: MemoryView) => call('memory.delete', { ...identity(row), requestId: randomUUID() })
    const history = async (row: MemoryView) => (await call('memory.history', identity(row))).result as MemoryView[]
    const rows = async (scope: string) => (await state()).memories.filter(m => m.scopeId === scope)
    return { username, id, call, state, send, extract, change, remove, history, rows }
  }
  const owner = await register('刊物主编')
  const member = await register('项目校对')
  const peer = await register('私人联系人')
  cleanup.defer(() => model.close())
  for (const other of [member, peer]) {
    await owner.call('friend.request', { username: other.username })
    const request = (await other.state()).requests.find(r => r.from.accountId === owner.id)!
    await other.call('friend.respond', { requestId: request.id, accept: true })
  }
  const ai = await owner.state('agent.create', { name: '小林', shared: true })
  const agentId = ai.agents.find(a => a.ownerId === owner.id)!.id
  const personal = ai.activeId!
  const direct = (await owner.state('create', { kind: 'direct', memberIds: [peer.id] })).activeId!
  const rooms: Record<string, string> = {}
  for (const [name, title] of Object.entries(plan.projects)) {
    rooms[name] = (await owner.state('create', { kind: 'project', title,
      memberIds: [member.id], agentIds: [agentId] })).activeId!
  }
  record('setup', { owner: owner.id, member: member.id, peer: peer.id, rooms, agentId, personal, direct })

  async function ask(step: string, conversationId: string, text: string) {
    const first = trace.length
    const privateAsk = conversationId === personal
    const source = await owner.send(conversationId, text, privateAsk ? {} : { agentId })
    const end = performance.now() + 200_000
    do {
      const data = await owner.state()
      const reply = privateAsk
        ? data.messages.find(m => m.replyTo === source.id && m.agentId === agentId)
        : data.projects.find(p => p.conversationId === conversationId)?.tasks.find(t => t.sourceMessageId === source.id)
      if (reply && ['submitted', 'failed', 'paused', 'sent'].includes(reply.status ?? '')) {
        record(step, { first, conversationId, sourceId: source.id, status: reply.status, text: reply.text,
          reason: 'reason' in reply ? reply.reason : undefined, refs: trace.slice(first) })
        return
      }
      await delay(250)
    } while (performance.now() < end)
    record(step, { first, conversationId, sourceId: source.id, status: 'timeout', refs: trace.slice(first) })
  }
  return { owner, member, peer, rooms, direct, personal, ask, record, trace }
}
