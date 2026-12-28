import assert from 'node:assert/strict'
import test from 'node:test'
import { select } from './selection.ts'

const { plan, selected } = select()
test('exclude old questions and preserve the first frozen set', () => {
  assert.equal(plan.previous.length, 16)
  assert.deepEqual(plan.questions.map(x => x.index), [343, 85, 838, 337, 1366, 465, 1553, 582])
  for (const { id, index } of plan.questions) {
    const prefix = id.slice(0, id.indexOf('[') + 1)
    for (const old of plan.previous.filter(item => item.startsWith(prefix))) {
      assert.notEqual(Math.floor(Number(old.slice(prefix.length, -1)) / 7), Math.floor(index / 7))
    }
  }
})

function swap(s: string, a: number, b: number) {
  return s.slice(0, a) + s[b] + s.slice(a + 1, b) + s[a] + s.slice(b + 1)
}
// Positions use A..G. Enumerating by distance also produces all orders for the clue tests.
const distances = new Map([['ABCDEFG', 0]])
for (const [state, distance] of distances) {
  for (let a = 0; a < 6; a++) for (let b = a + 1; b < 7; b++) {
    const next = swap(state, a, b)
    if (!distances.has(next)) distances.set(next, distance + 1)
  }
}

test('independent breadth-first distances to complete tracking end states', () => {
  assert.equal(distances.size, 5040)
  for (const row of selected.filter(c => c.item.id.startsWith('tracking_'))) {
    const audit = row.audit()
    assert.ok('minSwapsForFullState' in audit)
    const steps = [...row.item.prompt.matchAll(/, ([A-G])\w+ and ([A-G])\w+ (?:swap|switch|trade) /gu)]
    assert.equal(steps.length, 7)
    let state = 'ABCDEFG'
    for (const [, a, b] of steps) {
      const [left, right] = [a, b].sort().map(x => 'ABCDEFG'.indexOf(x))
      state = swap(state, left, right)
    }
    assert.equal(audit.minSwapsForFullState, distances.get(state))
    assert.equal(audit.dependencies, 5)
  }
})

// Independently transcribed in the order of the A..G choices, with one-based ranks.
// Every single-clue deletion must have a counterexample at the queried position.
const checks = [
  { position: 2, facts: ([a,b,c,d,e,,g]: number[]) => [c < e, g > b, a === 5, e < g, g === 6, c === 3, b > d] },
  { position: 2, facts: ([a,b,c,d,e,,g]: number[]) => [a < b, g === 3, e > g, b === 6, c < a, e < b, d === 4] },
  { position: 4, facts: ([a,b,c,d,e,f,g]: number[]) => [d === 7, g > e, g < c, a < b, a > f, c < f] },
  { position: 2, facts: ([a,b,c,d,e,f,g]: number[]) => [g > f, g < e, b > e, a < c, f > d, d === 3] },
]
test('independent clue-deletion witnesses and public label consistency', async () => {
  for (const [i, { facts, position }] of checks.entries()) {
    const row = selected[i * 2 + 1]
    const audit = row.audit()
    assert.ok('required' in audit)
    const solutions: string[] = []
    const counterexamples = Array.from({ length: audit.total }, () => new Set<string>())
    for (const order of distances.keys()) {
      const holds = facts([...'ABCDEFG'].map(x => order.indexOf(x) + 1))
      assert.equal(holds.length, audit.total)
      const missing = holds.flatMap((ok, k) => ok ? [] : [k])
      if (!missing.length) solutions.push(order[position - 1])
      if (missing.length === 1) counterexamples[missing[0]].add(order[position - 1])
    }
    assert.equal(solutions.length, 1)
    assert.ok((await row.item.score(solutions[0], [])).passed)
    assert.ok(counterexamples.every(s => [...s].some(answer => answer !== solutions[0])))
    assert.equal(audit.required, audit.total)
  }
})
