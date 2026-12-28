import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cases as planning, planningCase } from '../../evals/planning/index.ts'
import { readData, revision, sources, type Source } from '../../evals/planning/source.ts'
import { cases as plantransfer } from '../../evals/plantransfer/index.ts'
import { fingerprint } from '../../review/bridge.ts'

type Example = { input: string, target_scores: Record<string, number> }
const people = ['Alice', 'Bob', 'Claire', 'Dave', 'Eve', 'Fred', 'Gertrude']
const pool = sources.filter(s => s.size === 7)
const rules = [
  'Only seven-object examples. Exclude historical IDs, the entire seven-question world and identical premises.',
  'One each from tracking blocks 0,2,3,4. Maximize reverse dependencies, then distinct people, then lowest index.',
  'One each from deduction blocks 0,2,3,4. Maximize minimum sufficient clues, relative clues, then proximity to position four, then lowest index.',
  'Pair each tracking case with one deduction case in block order. One tool-free reply. Original planningCase grading.',
]

function premise(text: string) {
  return text.split('At the end of the ')[0].trim().replace(/\s+/gu, ' ')
}
function swaps(input: string) {
  const query = input.match(/At the end of the \w+, (\w+) /u)?.[1]
  assert.ok(query && people.includes(query))
  const steps = [...input.matchAll(/(?:First|Then|Finally), (\w+) and (\w+) (?:swap|trade|switch) /gu)]
    .map(([, a, b]) => [a, b])
  assert.equal(steps.length, 7)
  let person = query, dependencies = 0
  const seen = new Set([person])
  for (const [a, b] of steps.toReversed()) {
    assert.ok(a !== b && people.includes(a) && people.includes(b))
    if (person !== a && person !== b) continue
    person = person === a ? b : a
    seen.add(person)
    dependencies++
  }
  return { query, steps, dependencies, distinct: seen.size }
}

// Independent validation of the labels. Never passed to the respondent.
function checkTracking(example: Example) {
  const { input, target_scores } = example
  const { query, steps, dependencies, distinct } = swaps(input)
  const initial = input.split(': ')[1].split('. ')[0].replace(', and ', ', ').split(', ')
  const objects = initial.map((chunk, i) => {
    const m = /^(\w+) (?:has (?:a|an)|is playing|gets|is dancing with) (.+)$/u.exec(chunk)
    assert.equal(m?.[1], people[i])
    return m![2] + '.'
  })
  assert.deepEqual(objects.toSorted(), Object.keys(target_scores).sort())
  const state = people.map((_, i) => i)
  for (const [a, b] of steps) {
    const left = people.indexOf(a), right = people.indexOf(b)
    ;[state[left], state[right]] = [state[right], state[left]]
  }
  assert.equal(target_scores[objects[state[people.indexOf(query)]]], 1)
  // An arbitrary transposition can change the number of cycles by only one.
  const visited = new Set<number>()
  let cycles = 0
  for (let i = 0; i < state.length; i++) {
    if (visited.has(i)) continue
    cycles++
    for (let j = i; !visited.has(j); j = state[j]) visited.add(j)
  }
  return { dependencies, distinct, minSwapsForFullState: state.length - cycles }
}

// Positions keyed by object index. Newest and most expensive come first.
function orders(remaining: number[]): number[][] {
  return remaining.length === 0 ? [[]] :
    remaining.flatMap(n => orders(remaining.filter(m => m !== n)).map(tail => [n, ...tail]))
}
const permutations = orders([0, 1, 2, 3, 4, 5, 6])
const ranks = [
  'leftmost|second from the left|third from the left|fourth from the left|third from the right|second from the right|rightmost',
  'first|second|third|fourth|third-to-last|second-to-last|last',
  'newest|second-newest|third-newest|fourth-newest|third-oldest|second-oldest|oldest',
  'most expensive|second-most expensive|third-most expensive|fourth-most expensive|third-cheapest|second-cheapest|cheapest',
].map(line => line.split('|'))
function clause(text: string) {
  const [subject, predicate] = text.replace(/^The /u, '').replace(/\.$/u, '').split(/ is | are | finished /u)
  const relation = /^(to the left of|to the right of|above|below|newer than|older than|more expensive than|less expensive than) (?:the )?(.+)$/u.exec(predicate)
  if (relation) {
    const before = ['to the left of', 'above', 'newer than', 'more expensive than'].includes(relation[1])
    return { subject, other: relation[2], before, rank: -1 }
  }
  const rank = Math.max(...ranks.map(row => row.indexOf(predicate.replace(/^the /u, ''))))
  assert.ok(rank >= 0, text)
  return { subject, rank }
}
function deduction(group: Example[]) {
  const names = Object.keys(group[0].target_scores).map(o => clause(o).subject).sort()
  assert.equal(new Set(names).size, 7)
  const facts = group[0].input.split('. ').slice(1).map(clause)
  assert.ok(facts.length >= 6 && facts.length <= 7)
  const checks = facts.map(({ subject, other, before, rank }) => {
    const i = names.indexOf(subject), j = other ? names.indexOf(other) : -1
    assert.ok(i >= 0 && (rank >= 0 || j >= 0))
    return (order: number[]) => rank >= 0 ? order[i] === rank : (order[i] < order[j]) === before
  })
  // For each subset of true statements record all occupants still possible per position.
  const possible = Array.from({ length: 1 << facts.length }, () => Array<number>(7).fill(0))
  let consistent = 0
  for (const order of permutations) {
    const mask = checks.reduce((m, check, bit) => check(order) ? m | (1 << bit) : m, 0)
    if (mask === possible.length - 1) consistent++
    for (let i = 0; i < 7; i++) possible[mask][order[i]] |= 1 << i
  }
  for (let bit = 1; bit < possible.length; bit *= 2) {
    for (let mask = 0; mask < possible.length; mask++) {
      if (mask & bit) continue
      for (let k = 0; k < 7; k++) possible[mask][k] |= possible[mask | bit][k]
    }
  }
  return group.map(({ input, target_scores }, position) => {
    assert.equal(input, group[0].input)
    const options = Object.keys(target_scores).map(clause)
    assert.ok(options.every(o => o.rank === position))
    assert.deepEqual(options.map(o => o.subject).sort(), names)
    const occupants = possible.at(-1)![position]
    assert.ok(occupants && !(occupants & (occupants - 1)))
    let required = facts.length
    possible.forEach((row, mask) => {
      if (row[position] === occupants) required = Math.min(required, mask.toString(2).replaceAll('0', '').length)
    })
    return {
      required, relative: facts.filter(f => f.other).length, total: facts.length, consistent,
      validate: () => assert.equal(target_scores[Object.keys(target_scores).find(o =>
        (1 << names.indexOf(clause(o).subject)) === occupants)!], 1),
    }
  })
}

function history() {
  const ids = new Set([...planning(), ...plantransfer()].map(c => c.id))
  const base = 'artifacts/evals'
  for (const run of readdirSync(base).filter(name => /^(?:planning|plantransfer)-/u.test(name))) {
    const requests = join(base, run, 'requests')
    for (const name of readdirSync(requests).filter(n => n.endsWith('.json'))) {
      const { id } = JSON.parse(readFileSync(join(requests, name), 'utf8'))
      assert.equal(typeof id, 'string')
      ids.add(id)
    }
  }
  return [...ids].sort()
}
function choose(file: Source, previous: string[]) {
  const { examples, task_prefix = '', name, preferred_score } = readData(file) as {
    examples: Example[], task_prefix?: string, name: string, preferred_score: string
  }
  const tracking = file.task === 'tracking_shuffled_objects'
  const size = tracking ? 350 : 140
  assert.equal(name, file.name)
  assert.equal(preferred_score, 'multiple_choice_grade')
  assert.equal(examples.length, size * 5)
  const old = previous.filter(id => id.startsWith(file.path + '#examples[')).map(id => Number(id.split('[')[1].slice(0, -1)))
  const known = new Set(old.map(i => premise(examples[i].input)))
  return [0, 2, 3, 4].map(block => {
    const candidates = []
    for (let start = block * size; start < (block + 1) * size; start += 7) {
      const group = examples.slice(start, start + 7)
      assert.ok(group.every(row => premise(row.input) === premise(group[0].input)))
      if (old.some(i => i >= start && i < start + 7) || known.has(premise(group[0].input))) continue
      if (tracking) {
        for (const [k, row] of group.entries()) {
          const { dependencies, distinct } = swaps(row.input)
          candidates.push({ index: start + k, primary: dependencies, tie: distinct, center: 0 })
        }
      } else {
        for (const [k, row] of deduction(group).entries()) {
          candidates.push({ index: start + k, primary: row.required, tie: row.relative, center: Math.abs(k - 3) })
        }
      }
    }
    const { index } = candidates.sort((a, b) => b.primary - a.primary || b.tie - a.tie || a.center - b.center || a.index - b.index)[0]
    const item = planningCase(file, index, task_prefix, examples[index])
    const start = index - index % 7
    const audit = () => {
      if (tracking) return checkTracking(examples[index])
      const { validate, ...metrics } = deduction(examples.slice(start, start + 7))[index % 7]
      validate()
      return metrics
    }
    return { item, audit, block, index, candidates: candidates.length }
  })
}

export function select() {
  const previous = history()
  const [tracking, deduction] = pool.map(file => choose(file, previous))
  const selected = tracking.flatMap((row, i) => [row, deduction[i]])
  assert.equal(new Set(selected.map(c => c.item.prompt)).size, 8)
  assert.ok(selected.every(c => !previous.includes(c.item.id)))
  const plan = {
    revision, sources: pool.map(({ path, sha256 }) => ({ path, sha256 })), rules, previous,
    questions: selected.map(({ item, block, index, candidates }, i) => ({
      number: i + 1, pair: Math.floor(i / 2) + 1, id: item.id, block, index, candidates, promptSHA256: fingerprint(item.prompt),
    })),
  }
  return { plan, selected }
}
