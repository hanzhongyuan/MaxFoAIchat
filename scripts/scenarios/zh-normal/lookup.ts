import assert from 'node:assert/strict'
import { MemoryManager, type MemoryPolicy } from '../../../src/harness/memory/index.ts'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed } from '../../../src/host/embeddings.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { compareFusion } from '../retrieval-pressure/fusion.ts'
import { methods, protocol, type checkedSet, type Method, type Query } from './cases.ts'

type Dataset = ReturnType<typeof checkedSet>
type Run = {
  order: string[], gaps: string[],
  evidenceRanks: (number | null)[],
}
export type Scored = Query & { encoded: boolean, results: Record<Method, Run> }

export function collect({ records, questions }: Dataset) {
  const db = new SqliteStore(':memory:')
  const ctx = { scopeId: 'office', actorId: 'tester', purpose: 'answer' }
  const source = new Map(records.map(r => [r.key, r.body]))
  const base: MemoryPolicy = {
    now: () => 1800000000000,
    authorize: (c, action, scope) => c.actorId === ctx.actorId && c.scopeId === ctx.scopeId &&
      c.purpose === ctx.purpose && scope === ctx.scopeId &&
      ['scope', 'source', 'propose', 'review', 'confirm', 'read', 'replace'].includes(action),
    verifyEvidence: (_, e) => e.version === 1 && e.speaker === 'member' &&
      e.from === 0 && source.get(e.id)?.length === e.to,
  }
  function policy(method: Method): MemoryPolicy {
    const choice = protocol.methods[method]
    return choice.embed ? { ...base, embed,
      lookupFusion: { k: choice.k, weightByCosine: choice.weightByCosine } } : base
  }
  try {
    let memory = new MemoryManager(db, policy(methods[0]))
    memory.ensureScope(ctx, { namespaceId: ctx.actorId })
    // Only the content enters memory. Topic labels, question numbers, expected
    // references and source author letters never reach the ranking functions.
    const docs = records.map(({ key, body }) => {
      const draft = memory.propose(ctx, {
        text: body, sources: [{ id: key, version: 1, speaker: 'member', from: 0, to: body.length }],
      }, { operationId: key })
      const row = memory.confirm(ctx, draft.id, draft.version)
      assert(row.confirmed && row.topic === 'general' && !row.subject && row.text === body)
      return { id: row.id, text: row.text + ' ' + row.topic }
    })
    const idMap = new Map(docs.map((d, i) => [d.id, records[i].id]))
    const expected = questions.map(({ query }) => {
      const encoded = !!embed(query).length
      const hits = rankHybrid(docs, query, encoded ? { embed, strictVector: true } : {})
      return { encoded, fusion: compareFusion(hits) }
    })
    const items: Scored[] = questions.map((q, i) => ({
      ...q, encoded: expected[i].encoded, results: {} as Scored['results'],
    }))
    let lookups = 0
    for (const [index, method] of methods.entries()) {
      if (index) memory = memory.replace(ctx, policy(method))
      for (const [i, item] of items.entries()) {
        const full = memory.lookup(ctx, item.query, docs.length)
        lookups++
        assert.deepEqual(full.items.map(row => row.id), expected[i].fusion[method], method + ' ' + item.id)
        assert.equal(full.hasMore, false)
        assert.equal(full.gaps.length, method === 'bm25' || !item.encoded ? 1 : 0)
        for (const cut of protocol.limits) {
          const page = cut === 10 ? memory.lookup(ctx, item.query) : memory.lookup(ctx, item.query, cut)
          lookups++
          assert.deepEqual(page.items, full.items.slice(0, cut))
          assert.equal(page.hasMore, full.items.length > cut)
          assert.deepEqual(page.gaps, full.gaps)
        }
        const order = full.items.map(row => {
          const id = idMap.get(row.id)
          assert(id)
          return id
        })
        item.results[method] = { order, gaps: full.gaps,
          evidenceRanks: item.gold.map(id => order.indexOf(id) + 1 || null) }
      }
    }
    return { items, lookups }
  } finally { db.close() }
}
