import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { MemoryManager, type MemoryPolicy } from '../../../src/harness/memory/index.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { checkedSet, hash, protocol as original, root } from '../zh-normal/cases.ts'
import type { Scored } from '../zh-normal/lookup.ts'

type Arm = 'k60' | 'k5cos'
type Rubric = { id: string, group: 'difference' | 'control', facts: string[] }
const protocolPath = resolve(import.meta.dirname, 'protocol.json')
export const protocol = JSON.parse(readFileSync(protocolPath, 'utf8')) as {
  version: string, source: string, sha256: string, prompt: string, selection: string,
  rules: string[], questions: Rubric[], desks: [string, Arm][][]
}
export const base = resolve(root, 'artifacts/memory-pairs')
export function directory(name = process.argv[2]) {
  assert.match(name ?? '', /^run-[A-Za-z0-9_-]{6}$/u)
  const path = resolve(base, name)
  assert.equal(realpathSync.native(path), path)
  return path
}
const arms: Arm[] = ['k60', 'k5cos']
const details = resolve(root, 'artifacts/zh-normal/details.json')

// External IDs and the reference ranks are used only to check the result of lookup.
export function prepare() {
  delete process.env.MAXFO_VECTORS_FILE
  const encoder = embeddingInfo()
  assert.equal(encoder.kind, 'builtin')
  const { lock, records, questions } = checkedSet()
  assert.equal(protocol.source, lock.version)
  assert.equal(protocol.sha256, lock.mergedSha256)
  const previous: { items: Scored[], records: { id: string, body: string }[] } = JSON.parse(readFileSync(details, 'utf8'))
  assert.deepEqual(previous.records, records.map(({ id, body }) => ({ id, body })))
  const slots = protocol.desks.flatMap((desk, i) => {
    assert.equal(desk.length, 2)
    assert.notEqual(desk[0][0], desk[1][0])
    assert.notEqual(desk[0][1], desk[1][1])
    return desk.map(([question, arm], j) => ({ slot: 'd' + (i + 1) + (j ? 'b' : 'a'), question, arm }))
  })
  assert.equal(slots.length, 12)
  const db = new SqliteStore(':memory:')
  const ctx = { scopeId: 'office', actorId: 'tester', purpose: 'answer' }
  const byKey = new Map(records.map(r => [r.key, r.body]))
  const ids = new Map<string, string>()
  function policy(arm: Arm): MemoryPolicy {
    const { k, weightByCosine } = original.methods[arm]
    return {
      now: () => 1800000000000, embed, lookupFusion: { k, weightByCosine },
      authorize: (c, action, scope) => c.actorId === ctx.actorId && c.scopeId === ctx.scopeId &&
        c.purpose === ctx.purpose && scope === ctx.scopeId &&
        ['scope', 'source', 'propose', 'review', 'confirm', 'read', 'replace'].includes(action),
      verifyEvidence: (_, e) => e.version === 1 && e.speaker === 'member' && e.from === 0 && byKey.get(e.id)?.length === e.to,
    }
  }
  try {
    let memory = new MemoryManager(db, policy('k60'))
    memory.ensureScope(ctx, { namespaceId: ctx.actorId })
    for (const { key, body, id } of records) {
      const draft = memory.propose(ctx, {
        text: body, sources: [{ id: key, version: 1, speaker: 'member', from: 0, to: body.length }],
      }, { operationId: key })
      const row = memory.confirm(ctx, draft.id, draft.version)
      assert(row.confirmed && row.topic === 'general' && !row.subject && row.text === body)
      ids.set(row.id, id)
    }
    assert.equal(ids.size, 80)
    const jobs = arms.flatMap((arm, index) => {
      if (index) memory = memory.replace(ctx, policy(arm))
      return protocol.questions.map(rubric => {
        const q = questions.find(item => item.id === rubric.id)!
        const old = previous.items.find(item => item.id === rubric.id)!
        assert.equal(q.query, old.query)
        assert.deepEqual(q.gold, old.gold)
        assert.equal(old.encoded, true)
        const match = slots.filter(s => s.arm === arm && s.question === q.id)
        assert.equal(match.length, 1)
        const page = memory.lookup(ctx, q.query)
        assert.deepEqual(page.gaps, [])
        assert.equal(page.items.length, 10)
        const order = page.items.map(row => ids.get(row.id)!)
        assert.deepEqual(order, old.results[arm].order.slice(0, 10))
        const sufficient = q.gold.every(id => order.includes(id))
        assert.equal(sufficient, arm === 'k5cos' || rubric.group === 'control')
        const materials = page.items.map((row, i) => ({
          kind: 'memory' as const, id: 'memory-' + i, scope: ctx.scopeId, version: String(row.version), text: row.text,
        }))
        return { ...match[0], order, sufficient, materials, query: q.query, gold: q.gold, spans: q.spans,
          reference: q.answer, rubric, ranks: old.results[arm].evidenceRanks }
      })
    }).sort((a, b) => a.slot.localeCompare(b.slot))
    assert.deepEqual(jobs.map(j => j.slot), slots.map(s => s.slot))
    for (let i = 0; i < jobs.length; i++) {
      const peer = jobs[i ^ 1]
      assert(!jobs[i].gold.some(id => peer.order.includes(id)), '另一独立请求里不能出现本题的金标准证据')
    }
    const files = Object.fromEntries([
      'scripts/scenarios/memory-pairs/protocol.json', 'scripts/scenarios/memory-pairs/cases.ts',
      'scripts/scenarios/memory-pairs/run.ts', 'scripts/scenarios/zh-normal/cases.ts',
      'scripts/scenarios/effects/queue.ts', 'scripts/review/bridge.ts', 'artifacts/zh-normal/details.json',
      'src/harness/memory/view.ts', 'src/harness/rag/rank.ts', 'src/host/embeddings.ts',
      'src/harness/context/runtime.ts', 'src/harness/context/render.ts', 'src/harness/runtime/loop.ts',
      'src/harness/model/codec.ts', 'src/harness/model/gateway.ts',
    ].map(path => [path, hash(readFileSync(resolve(root, path)))]))
    const plan = { protocol, lock, encoder, files, jobs: jobs.map(({ materials, ...info }) => info) }
    return { jobs, plan }
  } finally { db.close() }
}
export type Job = ReturnType<typeof prepare>['jobs'][number]

export function expectedPacket(job: Job) {
  return {
    messages: [
      { role: 'system', content: protocol.prompt },
      ...job.materials.map(m => ({ role: 'user', content: '【记忆 ' + m.id + '@' + m.version + '】\n' + m.text })),
      { role: 'user', content: job.query },
    ],
    tools: [],
  }
}
