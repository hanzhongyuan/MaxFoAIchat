import assert from 'node:assert/strict'
import { limits, policies, type Limit, type Policy, type Result } from './ranking.ts'

const sum = (values: number[]) => values.reduce((x, y) => x + y, 0)
const round = (x: number) => Math.round(x * 10_000) / 10_000

export function evidenceRanks(t: Result, method: Policy) {
  return t.answerSlots.map(slot => t.ranked[method].indexOf(slot) + 1 || null)
}

function measure(t: Result, method: Policy, cut: Limit) {
  const order = t.ranked[method]
  const picked = cut === 'all' ? order : order.slice(0, cut)
  assert.equal(new Set(picked).size, picked.length)
  const hits = t.answerSlots.filter(i => picked.includes(i)).length
  const gold = t.answerSlots.length
  return { hits, gold, complete: hits === gold, turns: picked.length,
    chars: sum(picked.map(i => t.candidates[i].chars)) }
}

export function summary(items: Result[], method: Policy, cut: Limit) {
  const scored = items.map(t => measure(t, method, cut))
  const count = items.length
  const completeIds = (m: Policy) => items.filter(t => measure(t, m, cut).complete).map(t => t.id)
  const complete = completeIds(method)
  const old = completeIds('k60')
  const chars = scored.map(r => r.chars).sort((a, b) => a - b)
  const hits = sum(scored.map(r => r.hits))
  const gold = sum(scored.map(r => r.gold))
  return {
    method, cut, count, complete: complete.length, any: scored.filter(r => r.hits > 0).length,
    hits, gold, microRecall: round(hits / gold), macroRecall: round(sum(scored.map(r => r.hits / r.gold)) / count),
    meanTurns: round(sum(scored.map(r => r.turns)) / count), meanChars: round(sum(chars) / count),
    p95Chars: chars[Math.ceil(0.95 * count) - 1],
    gainedFromK60: complete.filter(id => !old.includes(id)),
    lostFromK60: old.filter(id => !complete.includes(id)),
  }
}

export function aggregate(items: Result[]) {
  const table = (group: Result[]) => limits.flatMap(cut => policies.map(method => summary(group, method, cut)))
  const categories = [...new Set(items.map(t => t.category))]
  const evidence = items.flatMap(t => t.answerSlots.map(i => t.candidates[i]))
  return {
    fallback: items.filter(t => !t.queryVector).map(t => t.id),
    defaultMatches: policies.slice(1).filter(method =>
      items.every(t => JSON.stringify(t.ranked.current) === JSON.stringify(t.ranked[method]))),
    goldChannel: {
      lexicalOnly: evidence.filter(c => c.bm25 > 0 && !c.cosine).length,
      vectorOnly: evidence.filter(c => !c.bm25 && c.cosine > 0).length,
      both: evidence.filter(c => c.bm25 && c.cosine).length,
      neither: evidence.filter(c => !c.bm25 && !c.cosine).length,
    },
    snapshot: { meanTurns: round(sum(items.map(t => t.candidates.length)) / items.length),
      meanChars: round(sum(items.flatMap(t => t.candidates.map(r => r.chars))) / items.length) },
    all: table(items),
    byCategory: Object.fromEntries(categories.map(category =>
      [category, table(items.filter(t => t.category === category))])),
  }
}
