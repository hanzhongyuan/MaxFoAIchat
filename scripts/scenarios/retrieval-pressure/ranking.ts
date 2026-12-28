import assert from 'node:assert/strict'
import { MemoryManager } from '../../../src/harness/memory/index.ts'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed } from '../../../src/host/embeddings.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { sha256 } from '../longmem/data.ts'
import type { RecordText } from './cases.ts'

const scopeId = 'private-history'
const stop = new Set(('a an the and or is are was were be been being am do does did has have had ' +
  'can could would should may might will shall i me my mine we our us he him his she her they them their ' +
  'you your it its for of at to in on by from as with that this these those which who whom what how ' +
  'please tell about just there here').split(' '))
const split = (text: string) => text.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2')
  .replace(/['’](s|ll|ve|m|d|re)\b/gi, ' ').replace(/([a-z])[-._:/]+(?=[a-z])/gi, '$1 ')
const focus = (query: string) => query.replace(/\b[a-z]+\b/gi,
  w => stop.has(w.toLowerCase()) ? ' ' : w).trim()

function material(turn: RecordText) {
  const id = 'memory-' + sha256(JSON.stringify([scopeId, turn.key]))
  const body = ('[' + turn.date + '] ' + turn.role + '\n' + turn.content).trim()
  const text = body + ' general'
  return { turn, id, body, text, vector: embed(text) }
}
type Doc = ReturnType<typeof material>

// Verify the production default, top 20 and all matches against a fresh
// in-memory account. The pressure corpus is a ranker-only simulation.
function verifyLookup(docs: Doc[], query: string, expected: string[], vector: boolean) {
  const db = new SqliteStore(':memory:')
  try {
    const ctx = { actorId: 'pressure-owner', scopeId, purpose: 'answer' }
    const memory = new MemoryManager(db, {
      embed,
      authorize: (owner, action, scope) => owner.actorId === ctx.actorId && owner.scopeId === scopeId &&
        owner.purpose === ctx.purpose && scope === scopeId &&
        ['scope', 'source', 'propose', 'review', 'confirm', 'read'].includes(action),
      verifyEvidence: (_, ref) => docs.some(({ turn: t }) => t.key === ref.id && ref.version === 1 &&
        ref.speaker === t.role && ref.from === 0 && ref.to === t.content.length),
    })
    memory.ensureScope(ctx, { namespaceId: ctx.actorId })
    for (const { id, body, text, turn } of docs) {
      const offer = memory.propose(ctx, { text: body, sources: [{ id: turn.key, speaker: turn.role,
        version: 1, from: 0, to: turn.content.length }] }, { operationId: turn.key })
      const row = memory.confirm(ctx, offer.id, offer.version)
      assert(row.confirmed && row.id === id && [row.text, row.topic, row.subject].filter(Boolean).join(' ') === text)
    }
    for (const limit of [undefined, 20, docs.length]) {
      const page = memory.lookup(ctx, query, limit)
      const wanted = expected.slice(0, limit ?? 10)
      assert(page.items.length === wanted.length && page.items.every((r, i) => r.id === wanted[i]))
      assert(page.hasMore === (expected.length > wanted.length))
      assert(page.gaps.length === (vector ? 0 : 1))
    }
  } finally { db.close() }
}

// The ranker receives only opaque IDs, material text and the original vectors.
// No expected answer, evidence flag, question ID, category or "native" bit enters.
export function rank(query: string, records: RecordText[], checkManager: boolean) {
  const docs = records.map(material)
  const original = docs.map(({ id, text, vector }) => ({ id, text, vector }))
  const queryVector = embed(query)
  const vector = !!queryVector.length
  const options = vector ? { queryVector, strictVector: true } : {}
  const hybrid = rankHybrid(original, query, options)
  const lexical = rankHybrid(original, query)
  const segmented = original.map(d => ({ ...d, text: split(d.text) }))
  const splitQuery = split(query)
  const focused = focus(splitQuery)
  const cleaned = /[\p{L}\p{N}]/u.test(focused) ? focused : splitQuery
  const splitHits = rankHybrid(segmented, splitQuery, options)
  const cleanHits = rankHybrid(segmented, cleaned, options)
  if (!vector) assert.deepEqual(hybrid, lexical)
  if (checkManager) verifyLookup(docs, query, hybrid.map(h => h.id), vector)
  const selected = {
    default: hybrid, bm25: lexical, split: splitHits, focused: cleanHits,
    matched: cleanHits.filter(h => h.bm25 > 0),
  }
  const byId = new Map(docs.map(d => [d.id, d]))
  assert(byId.size === docs.length)
  const item = (d: Doc) => ({ key: d.turn.key, chars: d.body.length })
  const rankings = Object.entries(selected).map(([method, hits]) => ({
    method, picks: hits.map(h => item(byId.get(h.id)!)),
  }))
  return { vector, snapshot: docs.map(item), rankings }
}
