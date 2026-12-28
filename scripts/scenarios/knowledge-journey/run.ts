import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../../../src/cloud/index.ts'
import { KnowledgeManager, type Entry, type KnowledgeItem, type SourceRef } from '../../../src/harness/knowledge/index.ts'
import { installation } from '../../../src/host/config.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { Session } from '../../../src/host/session.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import type { Input } from '../../../src/shared/api.ts'
import { InProcessModel, fingerprint, localAnswers, writeNew, type Question, type Responder } from '../../review/bridge.ts'
import { frozen, lanes, plan } from './freeze.ts'

const dir = frozen(process.argv[2])
const file = (name: string) => join(dir, name)
const now = () => new Date().toISOString()
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const laneFor = (q: Readonly<Question>) => {
  const system = q.input.messages[0].content
  if (system.includes('精读该章节')) return 'extract'
  if (system.includes('独立核对原始章节')) return 'reread'
  if (system.includes('核对总则、正文')) return 'cross'
  return 'chat'
}
const roots = ['scripts/scenarios/knowledge-journey/run.ts', 'scripts/review/bridge.ts',
  'src/host/intelligence.ts', 'src/harness/knowledge/index.ts', 'src/harness/knowledge/reading.ts',
  'src/harness/knowledge/lookup.ts', 'src/harness/knowledge/ingestion.ts', 'src/harness/knowledge/reader.ts']
const hashes = () => Object.fromEntries(roots.map(name =>
  [name, fingerprint(readFileSync(join(import.meta.dirname, '../../..', name)))]))
delete process.env.MAXFO_VECTORS_FILE
const vectors = embeddingInfo()
assert.equal(vectors.kind, 'builtin')
writeNew(file('start.json'), { start: now(), node: process.version, vectors, hashes: hashes() })
const responders = new Map(lanes.map(lane => [lane, localAnswers(file(lane))]))
const trace: { step: string; lane: string; ref: string; file: string; issued: string; returned?: string }[] = []
let step = 'start'
const respond: Responder = async (q, signal, stage) => {
  const lane = laneFor(q)
  if (lane !== 'chat') assert.equal(q.input.tools, undefined)
  const row: typeof trace[number] = { step, lane, ref: q.ref, file: q.reply, issued: now() }
  trace.push(row)
  console.log(step, lane, q.reply)
  const reply = await responders.get(lane)!(q, signal, stage)
  row.returned = now()
  return reply
}
const model = new InProcessModel(['auxiliary'], Object.assign(respond, { answerBinding: 'sha256-capture-v1' as const }))
const log = (label: string, value: unknown) => {
  writeFileSync(file('observations.jsonl'), JSON.stringify({ time: now(), label, calls: trace.length, value }) + '\n',
    { flag: 'a', mode: 0o600 })
  console.log(label, JSON.stringify(value).slice(0, 140))
}

async function run() {
  await using cleanup = new AsyncDisposableStack()
  const temp = cleanup.use(mkdtempDisposableSync(file('private-')))
  const db = new SqliteStore()
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(temp.path, 'objects') } })
  const local = installation(join(temp.path, 'desk'), 'embedded')
  cleanup.defer(() => { local.master.fill(0) })
  local.modelPort = { fetch: model.fetch, timeoutMs: 1_200_000 }
  const session = new Session(local, cloud)
  cleanup.defer(() => session.close())
  const call = (action: string, input: Input = {}) => session.call(action, input)
  const account = (await call('register', { username: '编辑夏禾', password: randomUUID() })).data
  const scopeId = account.session!.accountId
  const stored = SqliteStore.forAccount(join(local.home, 'accounts'), scopeId)
  cleanup.defer(() => stored.close())
  const library = new KnowledgeManager(stored, {
    embed, authorize: (action, source) => source.scopeId === scopeId &&
      ['read', 'evidence', 'model', 'propose', 'verify', 'retain'].includes(action),
  })
  const settings = (await call('settings.save', { settings: { ...account.settings, notifications: false, model: {
    ...account.settings!.model, provider: 'local', endpoint: model.endpoint, model: model.name,
    roles: ['chat', 'knowledge'],
  } } })).data.settings!
  log('model', { scopeId, provider: settings.model.provider, roles: settings.model.roles, model: settings.model.model })
  const search = async (query: string) => (await call('knowledge.search', { query, includeCoverage: true })).result
  async function snapshot(label: string) {
    const { items, gaps } = await library.lookup({ scopeId, query: plan.search, limit: 100 })
    const evidence = items.map(item => item.evidence.map(ref => library.readEvidence(ref).text))
    log(label, { state: (await call('state')).data.knowledge, coverage: library.sources(scopeId),
      search: await search(plan.search), items, gaps, evidence })
    return items
  }
  async function add(key: keyof typeof plan.documents) {
    step = 'add-' + key
    const { result, data } = await call('knowledge.add', { requestId: randomUUID(), ...plan.documents[key] })
    const ref: SourceRef = { scopeId, sourceId: (result as { id: string }).id, sourceRev: '1' }
    const progress = library.progress(ref)
    log(step, { result, state: data.knowledge, progress })
    if (!progress.unsettled.length && progress.gaps.some(g => /已返回的内容未通过校验|返回内容或原文定位校验失败/u.test(g))) {
      step = 'resume-' + key
      const next = await call('knowledge.resume', { id: ref.sourceId, requestId: randomUUID() })
      log(step, { result: next.result, state: next.data.knowledge, progress: library.progress(ref) })
    }
    const items = await snapshot('read-' + key)
    return { ref, items }
  }
  function proposals(key: 'A' | 'B', { ref, items }: { ref: SourceRef; items: KnowledgeItem[] }) {
    const limit = items.find(row => row.sourceId === ref.sourceId && row.level === 1 &&
      row.text === plan.documents[key].text.split('\n')[0])
    const test = (label: string, apply: (base: Entry) => Entry) => {
      try {
        if (!limit) throw new Error('未检索到该手册的一级完整上限，未提交')
        log(label, { entry: apply(limit), base: limit.entryId })
      } catch (error) { log(label, { error: errorText(error) }) }
    }
    test('D' + key, base => library.deriveBatches({ ...ref, entryId: base.entryId, operationId: randomUUID(), count: plan.count }))
    if (key === 'A') test('U', base => library.proposeEntry({ ...ref, operationId: randomUUID(),
      text: plan.unverified, evidence: base.evidence }))
  }
  async function ask(index: number) {
    const { id, text } = plan.questions[index]
    step = id
    try {
      const results = await search(text)
      const lookup = await library.lookup({ scopeId, query: text, limit: 5 })
      log(id + '-search', { text, results, lookup })
      const name = '小禾' + (index + 1)
      const ai = (await call('agent.create', { requestId: randomUUID(), name, role: '资料核对' })).data
      const agent = ai.agents.find(a => a.name === name && a.ownerId === scopeId)!
      const conversationId = ai.conversations.find(row => row.kind === 'ai' && row.agentIds.includes(agent.id))!.id
      await call('open', { conversationId })
      const sent = (await call('send', { requestId: randomUUID(), conversationId, text })).data
      const msg = sent.messages.find(m => m.mine && m.text === text && m.conversationId === conversationId)
      assert.ok(msg)
      const end = performance.now() + 1_215_000
      do {
        const state = (await call('state')).data
        const reply = state.messages.find(m => m.agentId === agent.id && m.replyTo === msg.id)
        if (reply && ['sent', 'failed', 'paused'].includes(reply.status ?? '')) {
          log(id, { conversationId, agentId: agent.id, original: msg.id, reply: reply.id, status: reply.status, text: reply.text })
          return
        }
        await delay(350)
      } while (performance.now() < end)
      log(id, { status: 'timeout' })
    } catch (error) { log(id, { status: 'error', error: errorText(error) }) }
  }
  await snapshot('empty')
  const a = await add('A')
  proposals('A', a)
  await snapshot('with-A')
  await ask(0)
  await ask(1)
  const b = await add('B')
  await ask(2)
  await ask(3)
  proposals('B', b)
  await snapshot('with-AB')
  await ask(4)
  step = 'remove-B'
  await call('knowledge.remove', { requestId: randomUUID(), id: b.ref.sourceId })
  log(step, { removed: library.isRemoved(b.ref) })
  await snapshot('after-removal')
  await ask(5)
}

try { await run() } catch (error) {
  log('failure', { step, error: errorText(error) })
  throw error
} finally {
  model.close()
  writeNew(file('receipts.json'), trace.map(row => ({ ...row, transmission: model.transmissionId(row.ref),
    raw: model.captureHash(row.ref), digest: model.receipts.find(r => r.ref === row.ref)?.digest })))
  writeNew(file('end.json'), { end: now(), hashes: hashes(), observations: fingerprint(readFileSync(file('observations.jsonl'))),
    receipts: fingerprint(readFileSync(file('receipts.json'))) })
  for (const lane of lanes) writeNew(join(dir, lane, 'DONE'), '完成\n')
}
