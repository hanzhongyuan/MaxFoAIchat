import assert from 'node:assert/strict'
import { methods, protocol, type checkedSet, type Method } from './cases.ts'
import type { Scored } from './lookup.ts'

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)
const round = (x: number) => Math.round(x * 1e6) / 1e6

export function evaluate(items: Scored[], records: ReturnType<typeof checkedSet>['records']) {
  const length = new Map(records.map(r => [r.id, [...r.body].length]))
  function row(group: Scored[], method: Method, cut: number) {
    const gained: string[] = []
    const lost: string[] = []
    const points = group.map(q => {
      const picks = q.results[method].order.slice(0, cut)
      const base = q.results.k60.order.slice(0, cut)
      assert.equal(picks.length, new Set(picks).size)
      for (const ref of q.gold) {
        if (picks.includes(ref) && !base.includes(ref)) gained.push(q.id + '/' + ref)
        if (!picks.includes(ref) && base.includes(ref)) lost.push(q.id + '/' + ref)
      }
      const hits = q.gold.filter(ref => picks.includes(ref)).length
      const chars = sum(picks.map(ref => {
        const value = length.get(ref)
        assert(value)
        return value
      }))
      return { hits, total: q.gold.length, turns: picks.length, chars }
    })
    const n = points.length
    const hits = sum(points.map(p => p.hits))
    const total = sum(points.map(p => p.total))
    const chars = points.map(p => p.chars).sort((a, b) => a - b)
    return {
      method, cut, questions: n, hits, total, microRecall: round(hits / total),
      macroRecall: round(sum(points.map(p => p.hits / p.total)) / n),
      complete: points.filter(p => p.hits === p.total).length,
      meanTurns: round(sum(points.map(p => p.turns)) / n),
      meanChars: round(sum(chars) / n), p95Chars: chars[Math.ceil(n * 0.95) - 1],
      gained, lost,
    }
  }
  const table = (group: Scored[]) => protocol.limits.flatMap(cut => methods.map(m => row(group, m, cut)))
  return {
    all: table(items),
    byAuthor: Object.fromEntries(protocol.authors.map(a => [a, table(items.filter(q => q.author === a))])),
    unencoded: items.filter(q => !q.encoded).map(q => q.id),
    totalChars: sum([...length.values()]),
  }
}
