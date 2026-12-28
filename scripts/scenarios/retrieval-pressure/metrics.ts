import assert from 'node:assert/strict'
import { design, type Trial } from './cases.ts'
import type { rank } from './ranking.ts'

type Ranking = ReturnType<typeof rank>
type Picks = Ranking['snapshot']
type Point = { hits: number, turns: number, chars: number }
type Result = {
  tags: string[], size: number, points: Record<string, Point>
}
export function score(t: Trial, result: Ranking): Result {
  const { vector, rankings, snapshot } = result
  const measure = (picks: Picks) => {
    assert(new Set(picks.map(p => p.key)).size === picks.length)
    return { hits: picks.filter(p => t.gold.has(p.key)).length, turns: picks.length,
      chars: picks.reduce((n, p) => n + p.chars, 0) }
  }
  const points: Record<string, Point> = { snapshot: measure(snapshot) }
  assert(points.snapshot.hits === t.gold.size && t.gold.size > 0)
  for (const { method, picks } of rankings) {
    for (const cut of [10, 20, 'all'] as const) {
      points[method + '@' + cut] = measure(cut === 'all' ? picks : picks.slice(0, cut))
    }
  }
  const tags = ['all', t.category, t.words >= design.longWords ? 'long' : 'short',
    vector ? 'encoded' : 'fallback', t.history.length > 20 ? 'native>20' : 'native<=20',
    t.added === design.otherSessions ? '8extras' : 'fewerExtras']
  return { tags, size: t.gold.size, points }
}

const round = (n: number) => Math.round(n * 10_000) / 10_000
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0)
function summarize(group: Result[], name: string) {
  const n = group.length
  const points = group.map(r => r.points[name])
  const hits = sum(points.map(p => p.hits))
  const gold = sum(group.map(r => r.size))
  const chars = points.map(p => p.chars).sort((a, b) => a - b)
  const baseline = name === 'snapshot' ? 'default@all' : 'default@' + name.split('@')[1]
  const paired = group.map(r => ({ got: r.points[name].hits, base: r.points[baseline].hits, size: r.size }))
  return {
    n, any: points.filter(p => p.hits > 0).length, complete: paired.filter(p => p.got === p.size).length,
    hits, gold, microRecall: round(hits / gold),
    macroRecall: round(sum(paired.map(p => p.got / p.size)) / n),
    meanTurns: round(sum(points.map(p => p.turns)) / n), meanChars: round(sum(chars) / n),
    p95Chars: chars[Math.ceil(n * 0.95) - 1],
    charsShare: round(sum(chars) / sum(group.map(r => r.points.snapshot.chars))),
    gainedComplete: paired.filter(p => p.got === p.size && p.base < p.size).length,
    lostComplete: paired.filter(p => p.got < p.size && p.base === p.size).length,
  }
}
export function aggregate(results: Result[]) {
  const groups = [...new Set(results.flatMap(r => r.tags))]
  return Object.fromEntries(groups.map(tag => {
    const group = results.filter(r => r.tags.includes(tag))
    const metrics = Object.fromEntries(Object.keys(group[0].points).map(k => [k, summarize(group, k)]))
    return [tag, metrics] as const
  }))
}
