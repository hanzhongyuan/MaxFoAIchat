import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createKnowledgeReader } from '../src/harness/knowledge/index.ts'
import { createMemoryModel, MemoryManager } from '../src/harness/memory/index.ts'
import type { ModelMessage, ModelRequest, ModelResponse } from '../src/harness/model/index.ts'
import { analyzeSelected } from '../src/host/extraction.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'
import { coreAgents } from '../src/shared/system-agents.ts'

const context = { actorId: 'me', scopeId: 'me', purpose: 'chat' }
const quote = '以后周报恰好三页'
const source = { id: 'original', version: 1, speaker: 'me', text: quote }
const chapter = { id: 'ch1', title: '导出限制', text: '每批最多 200 行。' }

async function passes(roleInstruction?: string) {
  const calls: ModelRequest[] = []
  const config = { provider: 'deterministic' as const, model: 'fixture' }
  async function complete(request: ModelRequest): Promise<ModelResponse> {
    calls.push(request)
    const text = request.purpose === 'memory.compare'
      ? JSON.stringify({ kind: 'conflict', ...JSON.parse(request.messages[1].content) })
      : request.purpose === 'knowledge.crossCheck' ? '{"links":[],"gaps":[]}'
      : request.purpose?.startsWith('memory.') ? '{"claims":[]}' : '[]'
    return { requestId: request.requestId, kind: 'answer', callsMade: 1, text }
  }
  const memory = createMemoryModel({ config, manager: { complete, discard: () => true }, roleInstruction })
  const run = { context, operationId: 'one', support: [], check() {} }
  await memory.analyze(source, 'extract', run)
  await memory.analyze(source, 'check', run)
  await memory.compare({ proposed: quote, existing: '周报恰好一页' }, run)
  const knowledge = createKnowledgeReader({
    actorId: 'me', selectModel: () => config, complete, authorize: () => true, roleInstruction,
  })
  const meta = { scopeId: 'me', sourceId: 'guide', sourceRev: '1', title: '手册', digest: 'one' }
  const read = { source: meta, chapter, start: 0, end: chapter.text.length, before: '', after: '' }
  await knowledge.extract({ ...read, workId: 'extract' })
  await knowledge.reread({ ...read, workId: 'reread' })
  await knowledge.crossCheck!({ workId: 'cross', source: meta, entries: [], chapters: [chapter] })
  return calls
}

test('记忆和知识各三轮仅在系统消息加入岗位段落，留空时沿用原协议', async () => {
  const baseline = await passes()
  const blank = await passes(' \n ')
  const active = await passes('  限本轮核对。\n区分事实与推断。  ')
  assert.deepEqual(active.map(c => c.purpose), ['memory.extract', 'memory.check', 'memory.compare',
    'knowledge.extract', 'knowledge.reread', 'knowledge.crossCheck'])
  for (const [index, request] of active.entries()) {
    const prior = baseline[index].messages
    assert.deepEqual(blank[index].messages, prior)
    assert.deepEqual(request.messages, [
      { role: 'system', content: '限本轮核对。\n区分事实与推断。\n\n' + prior[0].content }, prior[1],
    ])
    assert.equal(request.outputFormat, 'json')
    assert.equal(request.maxContinuations, 0)
    assert.equal(request.tools?.length ?? 0, 0)
    assert.equal(request.beforeAttempt?.('transmission', 'initial'), true)
  }
})

test('宿主实际发出的两轮记忆提炼与三轮知识精读携带各自可见的基础岗位指令', async t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const settings = (): Settings => ({
    workspace: process.cwd(), notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'chat', effort: 'default',
      roles: ['chat', 'memory', 'knowledge'], overrides: {
        memory: { model: 'memory', effort: 'default' }, knowledge: { model: 'knowledge', effort: 'default' },
      } },
  })
  const calls: { model: 'memory' | 'knowledge', messages: ModelMessage[] }[] = []
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const { model, messages } = JSON.parse(String(init?.body))
    calls.push({ model, messages })
    const input = JSON.parse(messages[1].content)
    const content = JSON.stringify(model === 'memory' ? { claims: [{ quote, topic: '周报', kind: 'agreement' }] }
      : input.chapter ? [{ quote: chapter.text, start: 0 }] : { links: [], gaps: [] })
    return Response.json({ model, choices: [{ message: { content }, finish_reason: 'stop' }] })
  }
  new MemoryManager(store, { authorize: () => true }).ensureScope(context)
  const result = await analyzeSelected({ settings, fetch }, {
    ...context, store, source, signal: new AbortController().signal, active: () => true, verifyAudience: async () => {},
  })
  assert.equal(result.proposals.length, 1)
  const brain = new Intelligence(store, { accountId: 'me', deviceId: 'here', settings, agents: () => [],
    canRun: () => true, memory: async () => [], modelPort: { fetch } })
  await brain.start()
  try { await brain.manage('knowledge.add', { title: '导出手册', text: chapter.text }) }
  finally { await brain.close() }
  assert.deepEqual(calls.map(c => c.model), ['memory', 'memory', 'knowledge', 'knowledge', 'knowledge'])
  for (const { model, messages } of calls) {
    assert.deepEqual(messages.map(m => m.role), ['system', 'user'])
    const instruction = coreAgents[model].instructions
    assert.ok(messages[0].content.startsWith(instruction + '\n\n'))
    assert.equal(messages[0].content.split(instruction).length, 2)
    assert.ok(!messages[1].content.includes(instruction))
  }
  assert.equal(calls[0].messages[1].content, calls[1].messages[1].content)
  assert.equal(JSON.parse(calls[3].messages[1].content).findings, undefined)
})
