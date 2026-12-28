import test from 'node:test'
import assert from 'node:assert/strict'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { MemoryManager, type MemoryContext } from '../src/harness/memory/index.ts'
import { rankHybrid } from '../src/harness/rag/index.ts'

const query = 'bluebird parcel'
const rows = [
  { id: 'primary', text: 'bluebird parcel location', vector: [] },
  { id: 'weak', text: 'parcel warehouse', vector: [0.01, 1] },
  { id: 'semantic', text: 'shipping destination', vector: [1, 0.7] },
]
const weighted = { k: 5, weightByCosine: true }

test('memory fusion keeps a weak second channel from eclipsing the best text result', () => {
  const original = rankHybrid(rows, query, { queryVector: [1, 0] })
  const ranked = rankHybrid(rows, query, { queryVector: [1, 0], ...weighted })
  assert.equal(original[0].id, 'weak')
  assert.equal(ranked[0].id, 'primary')
  assert.equal(ranked[0].score, 1 / 6)
  const semantic = ranked.find(hit => hit.id === 'semantic')!
  assert.ok(semantic.cosine > 0)
  assert.equal(semantic.bm25, 0)
  assert.equal(semantic.score, semantic.cosine / 6)
  const weak = ranked.find(hit => hit.id === 'weak')!
  assert.equal(weak.score, 1 / 7 + weak.cosine / 7)
  assert.equal(weak.cosine, original[0].cosine)
})

test('changing a query policy does not rewrite confirmed memories or caller-owned embeddings', t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const ctx: MemoryContext = { actorId: 'owner', scopeId: 'user', purpose: 'chat' }
  const embed = (text: string) => text === query ? [1, 0] : rows.find(row => text.startsWith(row.text))?.vector ?? []
  const prior = new MemoryManager(db, { authorize: () => true, embed })
  prior.ensureScope(ctx)
  for (const row of rows) {
    const candidate = prior.propose(ctx, { text: row.text, topic: row.id })
    prior.confirm(ctx, candidate.id, candidate.version)
  }
  const before = prior.basis(ctx)
  assert.equal(prior.lookup(ctx, query, 1).items[0].text, rows[1].text)
  const tuned = new MemoryManager(db, { authorize: () => true, embed, lookupFusion: weighted })
  const top = tuned.lookup(ctx, query, 1)
  assert.equal(top.items[0].text, rows[0].text)
  assert.ok(top.hasMore)
  assert.deepEqual(tuned.basis(ctx), before)
  assert.equal(prior.lookup(ctx, query, 1).items[0].text, rows[1].text)
  const fallback = new MemoryManager(db, { authorize: () => true, embed: () => [], lookupFusion: weighted })
  assert.equal(fallback.lookup(ctx, query, 1).items[0].text, rows[0].text)
  assert.ok(fallback.lookup(ctx, query).gaps.some(message => message.includes('向量')))
})
