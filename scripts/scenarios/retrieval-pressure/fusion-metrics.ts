import assert from 'node:assert/strict'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed } from '../../../src/host/embeddings.ts'
import { sha256 } from '../longmem/data.ts'
import type { RecordText, Trial } from './cases.ts'
import { compareFusion, cuts, methods, type Method } from './fusion.ts'

type Cut = typeof cuts[number]
const key = (method: Method, cut: Cut) => method + '@' + cut
type Point = { evidence: Set<string>, chars: number, count: number, vectorOnly: number }
type Observation = {
  serial: number, category: string, long: boolean, encoded: boolean, gold: number,
  original: number, originalChars: number, vectorOnly: number, matched: number, points: Record<string, Point>
}

// The ranker sees material text and stable opaque IDs only, without labels.
function retrieve(query: string, records: RecordText[]) {
  const bodies = records.map(t => ('[' + t.date + '] ' + t.role + '\n' + t.content).trim())
  const input = records.map((turn, i) => ({
    id: 'memory-' + sha256(JSON.stringify(['private-history', turn.key])),
    text: bodies[i] + ' general',
  }))
  const encoded = !!embed(query).length
  const hits = rankHybrid(input, query, encoded ? { embed, strictVector: true, k: 60 } : {})
  const orders = compareFusion(hits)
  assert.deepEqual(orders.k60, hits.map(h => h.id))
  const only = new Set(hits.filter(h => !h.bm25 && h.cosine > 0).map(h => h.id))
  for (const method of methods) {
    if (method !== 'bm25') assert.deepEqual(new Set(orders[method]), new Set(orders.k60))
    if (!encoded) assert.deepEqual(orders[method], orders.bm25)
  }
  const info = new Map(input.map(({ id }, i) => [id, { turn: records[i].key, chars: bodies[i].length }]))
  return { encoded, info, only, orders, originalChars: bodies.reduce((sum, b) => sum + b.length, 0) }
}

export function observe(t: Trial, serial: number, pressure: boolean): Observation {
  const records = pressure ? [...t.history, ...t.distractors] : t.history
  const result = retrieve(t.query, records)
  const points: Record<string, Point> = {}
  for (const method of methods) for (const cut of cuts) {
    const ids = result.orders[method].slice(0, cut)
    const selected = ids.map(id => result.info.get(id)!)
    points[key(method, cut)] = {
      evidence: new Set(selected.filter(i => t.gold.has(i.turn)).map(i => i.turn)),
      count: ids.length, chars: sum(selected.map(i => i.chars)),
      vectorOnly: ids.filter(id => result.only.has(id)).length,
    }
  }
  return {
    serial, category: t.category, long: t.words >= 20, encoded: result.encoded, gold: t.gold.size,
    original: records.length, originalChars: result.originalChars, vectorOnly: result.only.size,
    matched: result.orders.k60.length, points,
  }
}
const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0)
const round = (n: number) => Math.round(n * 10_000) / 10_000
const diff = (left: Set<string>, right: Set<string>) => [...left].filter(v => !right.has(v)).length
function measure(rows: Observation[], method: Method, cut: Cut) {
  const n = rows.length
  const selected = rows.map(row => row.points[key(method, cut)])
  const chars = selected.map(s => s.chars).sort((a, b) => a - b)
  const hits = sum(selected.map(s => s.evidence.size))
  const gold = sum(rows.map(r => r.gold))
  const changes = rows.flatMap((row, i) => {
    const baseline = row.points[key('bm25', cut)].evidence
    const observed = selected[i].evidence
    const gained = diff(observed, baseline)
    const lost = diff(baseline, observed)
    return gained || lost ? [{ serial: row.serial, category: row.category, gold: row.gold,
      bm25: baseline.size, observed: observed.size, gained, lost }] : []
  })
  const gainedComplete = changes.filter(c => c.observed === c.gold && c.bm25 < c.gold).map(c => c.serial)
  const lostComplete = changes.filter(c => c.observed < c.gold && c.bm25 === c.gold).map(c => c.serial)
  const gainedEvidence = sum(changes.map(c => c.gained))
  const lostEvidence = sum(changes.map(c => c.lost))
  const complete = selected.filter((s, i) => s.evidence.size === rows[i].gold).length
  const baseline = rows.map(row => row.points[key('bm25', cut)].evidence.size)
  assert(sum(baseline) + gainedEvidence - lostEvidence === hits)
  assert(baseline.filter((b, i) => b === rows[i].gold).length + gainedComplete.length - lostComplete.length === complete)
  return {
    n, any: selected.filter(s => s.evidence.size).length, complete, hits, gold,
    macroRecall: round(sum(selected.map((s, i) => s.evidence.size / rows[i].gold)) / n),
    microRecall: round(hits / gold), meanTurns: round(sum(selected.map(s => s.count)) / n),
    meanChars: round(sum(chars) / n), p95Chars: chars[Math.ceil(n * 0.95) - 1],
    vectorOnlyPicks: sum(selected.map(s => s.vectorOnly)),
    gainedEvidence, lostEvidence, gainedComplete, lostComplete, changes,
  }
}
export function summarize(rows: Observation[]) {
  const byCut = (group: Observation[]) => Object.fromEntries(cuts.flatMap(k => methods.map(method =>
    [key(method, k), measure(group, method, k)] as const)))
  const n = rows.length
  const vectorOnly = sum(rows.map(r => r.vectorOnly))
  const matched = sum(rows.map(r => r.matched))
  return {
    n, encoded: rows.filter(r => r.encoded).length, fullMeanTurns: round(sum(rows.map(r => r.original)) / n),
    fullMeanChars: round(sum(rows.map(r => r.originalChars)) / n), allHybridCandidates: matched,
    allBM25Candidates: matched - vectorOnly, allVectorOnlyCandidates: vectorOnly,
    all: byCut(rows), long: byCut(rows.filter(r => r.long)), encodedOnly: byCut(rows.filter(r => r.encoded)),
  }
}
