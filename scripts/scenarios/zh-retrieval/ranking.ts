import assert from 'node:assert/strict'
import { MemoryManager, type MemoryPolicy } from '../../../src/harness/memory/index.ts'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed } from '../../../src/host/embeddings.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { compareFusion, methods } from '../retrieval-pressure/fusion.ts'
import type { Trial } from './cases.ts'

export const policies = ['current', ...methods] as const
export type Policy = typeof policies[number]
export const limits = [1, 3, 5, 10, 20, 'all'] as const
export type Limit = typeof limits[number]

// Gold labels and headings are never supplied to the store, the encoder or fusion.
export function collect(trial: Trial) {
  const db = new SqliteStore(':memory:')
  try {
    const ctx = { actorId: 'reader', scopeId: 'synthetic', purpose: 'answer' }
    const source = new Map(trial.records.map(({ key, text }) => [key, text]))
    const policy: MemoryPolicy = {
      now: () => 1800000000000,
      authorize: (actor, action, scope) => actor.actorId === ctx.actorId && actor.purpose === ctx.purpose &&
        actor.scopeId === ctx.scopeId && scope === ctx.scopeId &&
        ['scope', 'source', 'propose', 'review', 'confirm', 'read', 'replace'].includes(action),
      verifyEvidence: (_, ref) => ref.from === 0 && ref.to === source.get(ref.id)?.length &&
        ref.speaker === 'member' && ref.version === 1,
    }
    const memory = new MemoryManager(db, { ...policy, embed })
    memory.ensureScope(ctx, { namespaceId: ctx.actorId })
    const docs = [...source].map(([key, text]) => {
      const proposal = memory.propose(ctx, {
        text, sources: [{ id: key, version: 1, speaker: 'member', from: 0, to: text.length }],
      }, { operationId: key })
      const row = memory.confirm(ctx, proposal.id, proposal.version)
      assert(row.confirmed && row.text === text && row.topic === 'general' && !row.subject)
      return { id: row.id, text: row.text + ' ' + row.topic }
    })
    const vector = embed(trial.query)
    const hits = rankHybrid(docs, trial.query, vector.length ? { embed, strictVector: true } : {})
    const runs = { current: hits.map(h => h.id), ...compareFusion(hits) }
    function check(manager: MemoryManager, expected: string[]) {
      const full = manager.lookup(ctx, trial.query, docs.length)
      assert.deepEqual(full.items.map(r => r.id), expected)
      assert(!full.hasMore)
      for (const limit of limits) {
        if (limit === 'all') continue
        const page = limit === 10 ? manager.lookup(ctx, trial.query) : manager.lookup(ctx, trial.query, limit)
        assert.deepEqual(page.items.map(r => r.id), expected.slice(0, limit))
        assert.equal(page.hasMore, expected.length > limit)
        assert.deepEqual(page.gaps, full.gaps)
      }
      return full.gaps
    }
    const currentGaps = check(memory, runs.current)
    const bm25Gaps = check(memory.replace(ctx, policy), runs.bm25)
    assert.equal(currentGaps.length, vector.length ? 0 : 1)
    assert.equal(bm25Gaps.length, 1)
    if (!vector.length) assert.deepEqual(runs.current, runs.bm25)
    const byId = new Map(hits.map(hit => [hit.id, hit]))
    const slots = new Map(docs.map(({ id }, i) => [id, i]))
    // Slot numbers refer to the text-hash ordering of this question, not the rank.
    const ranked = Object.fromEntries(policies.map(name =>
      [name, runs[name].map(id => { const slot = slots.get(id); assert(slot !== undefined); return slot })]
    )) as Record<Policy, number[]>
    const candidates = docs.map(({ id, text }, slot) => {
      const { key, kind, text: body, spans } = trial.records[slot]
      const hit = byId.get(id)
      return { key, kind, body, spans, chars: [...body].length,
        vector: !!embed(text).length, bm25: hit?.bm25 ?? 0, cosine: hit?.cosine ?? 0 }
    })
    const answerSlots = candidates.flatMap((c, i) => c.kind === '+' ? [i] : [])
    return { id: trial.id, category: trial.category, query: trial.query, answer: trial.answer,
      queryVector: !!vector.length, currentGaps, bm25Gaps, answerSlots, candidates, ranked }
  } finally { db.close() }
}

export type Result = ReturnType<typeof collect>
