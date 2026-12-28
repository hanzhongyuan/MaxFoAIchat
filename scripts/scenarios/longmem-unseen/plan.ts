import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cache, sample as earlier, sha256, source, type Input, type Key } from '../longmem/data.ts'
import { loadTrials } from '../retrieval-pressure/cases.ts'

import { sample as additional } from '../longmem-additional/plan.ts'
import { holdout } from '../retrieval-pressure/holdout.ts'

export const root = resolve(import.meta.dirname, '../../..')
export const directory = resolve(root, 'artifacts/longmem-unseen')
export const pairs = [['q1','q3'], ['q2','q4'], ['q5','q9'], ['q6','q10'], ['q7','q11'], ['q8','q12']]
export const rule = [
  'Original file order, six native non-abstention queries per category, no ranking or evidence threshold.',
  'Remove earlier 8 and additional 6 replies, their abstention families, 120 pressure and 100 holdout questions.',
  'Drop repeated questions, any native session ID or transcript seen in either benchmark (including distractors),',
  'or >=2 common exact turns of >=100 characters with any prior history or selected row. Exclude future dates.',
  'Review old keyword hits in context before running. Only benign everyday questions without contact data,',
  'medical or support histories of the speaker, or high-risk workflows. Fixed manual screening ledger below.',
].join(' ')
// Determined from topic and trigger context only, before requesting any ranking or reply.
export const sample = [
  [31, 'cc6d1ec1', 'temporal-reasoning', 'bird feeder cleaning'],
  [48, 'gpt4_1a1dc16d', 'temporal-reasoning', 'social podcast'],
  [134, 'a1eacc2a', 'knowledge-update', 'expressing feelings in writing'],
  [135, '184da446', 'knowledge-update', 'reading popular science and a historical research milestone'],
  [150, 'c4ea545c', 'knowledge-update', 'book about emotions'],
  [163, '0e4e4c46', 'knowledge-update', 'board game roles'],
  [170, 'affe2881', 'knowledge-update', 'osprey diving and birdbath cleaning'],
  [184, '9bbe84a2', 'knowledge-update', 'game mechanics'],
  [357, 'gpt4_59149c77', 'temporal-reasoning', 'artist biography'],
  [362, '0bc8ad92', 'temporal-reasoning', 'prehistoric animal foraging'],
  [403, 'gpt4_a2d1d1f6', 'temporal-reasoning', 'washing herbs'],
  [408, 'gpt4_7ca326fa', 'temporal-reasoning', 'graduation card joke'],
] as const
const removed: Record<string, string[]> = {
  contactPattern: ['031748ae','5a4f22c0','50635ada','gpt4_b5700ca9','gpt4_f420262c','gpt4_f420262d','gpt4_b5700ca0'],
  personalHealthOrSupport: ['945e3d21','f9e8c073','d01c6aa8'],
  technicalOrFinancialTopics: ['59524333','42ec0761','gpt4_65aabe59','gpt4_4cd9eba1','gpt4_a1b77f9c'],
  researchTopics: ['b46e15ed','b46e15ee'],
  repeatedHistory: ['gpt4_59149c78','0bc8ad93'],
}
type Raw = {
  question_id: string, question_type: string, question: string, question_date: string,
  haystack_dates: string[], haystack_session_ids: string[],
  haystack_sessions: { role: 'user' | 'assistant', content: string, has_answer?: boolean }[][],
  answer: string | number, answer_session_ids: string[]
}
function load(strip: boolean): Raw[] {
  const bytes = readFileSync(resolve(cache, source.filename))
  assert(bytes.length === source.size && sha256(bytes) === source.sha256)
  const raw = JSON.parse(bytes.toString('utf8'), (k, v) =>
    strip && ['answer', 'answer_session_ids', 'has_answer'].includes(k) ? undefined : v)
  assert.equal(raw.length, 500)
  return raw
}


type Turn = { content: string }
const instant = (date: string) => date.replace(/ \([A-Za-z]+\)/, '')
const family = (id: string) => id.replace(/_abs$/, '')
const digest = (turns: Turn[]) => sha256(JSON.stringify(turns.map(t => t.content.trim())))
function longTurns(groups: Turn[][]) {
  return new Set(groups.flat().filter(t => t.content.trim().length >= 100).map(t => sha256(t.content.trim())))
}
function overlaps(a: Set<string>, b: Set<string>) {
  let count = 0
  for (const t of a) if (b.has(t) && ++count >= 2) return true
  return false
}
export function checkSelection() {
  const raw = load(true)
  const prior = new Set([...earlier.map(r => r[1]), ...additional.map(r => r[2])].map(family))
  const { trials, selection } = loadTrials()
  const reserved = holdout()
  const frozen = readFileSync(resolve(root, 'artifacts/retrieval-pressure/holdout-commitment.json'))
  assert.deepEqual(reserved.commitment, JSON.parse(frozen.toString('utf8')))
  const queries = new Set([...trials.map(t => t.query), ...reserved.sample.map(c => c.row.question),
    ...raw.filter(r => prior.has(family(r.question_id))).map(r => r.question)])
  const used = raw.filter(r => queries.has(r.question))
  const ids = new Set(used.flatMap(r => r.haystack_session_ids))
  const seen = new Set(used.flatMap(r => r.haystack_sessions.map(digest)))
  const extras = new Set([...trials.flatMap(t =>
    Object.values(Object.groupBy(t.distractors, d => d.key.split('t')[0])).map(v => digest(v!))),
    ...reserved.sample.flatMap(c => c.added.map(s => s.fp))])
  const priorTurns = used.map(r => longTurns(r.haystack_sessions))
  for (const row of raw) {
    const shared = row.haystack_sessions.filter((s, i) => {
      if (!extras.has(digest(s))) return false
      ids.add(row.haystack_session_ids[i])
      return true
    })
    if (shared.length) priorTurns.push(longTurns(shared))
  }
  const target = raw.filter(r => ['knowledge-update','temporal-reasoning'].includes(r.question_type) &&
    !r.question_id.endsWith('_abs'))
  const newQuery = target.filter(r => !prior.has(family(r.question_id)) && !queries.has(r.question))
  const current = newQuery.filter(r => r.haystack_dates.every(d => instant(d) <= instant(r.question_date)))
  const fresh = current.filter(r => r.haystack_sessions.every((s, i) =>
    !seen.has(digest(s)) && !extras.has(digest(s)) && !ids.has(r.haystack_session_ids[i])))
  const pool = fresh.filter(r => {
    const turns = longTurns(r.haystack_sessions)
    return !priorTurns.some(t => overlaps(turns, t))
  })
  const rejected = new Set(Object.values(removed).flat())
  const chosen = pool.filter(r => !rejected.has(r.question_id))
  assert.deepEqual(chosen.map(r => [raw.indexOf(r)+1, r.question_id, r.question_type]),
    sample.map(([n,id,type]) => [n,id,type]))
  assert.deepEqual([...rejected].sort(),pool.filter(r => rejected.has(r.question_id)).map(r => r.question_id).sort())
  for (const [i,r] of chosen.entries()) {
    assert(!chosen.slice(0,i).some(s => r.question === s.question ||
      overlaps(longTurns(r.haystack_sessions), longTurns(s.haystack_sessions)) ||
      r.haystack_session_ids.some(id => s.haystack_session_ids.includes(id)) ||
      r.haystack_sessions.some(t => s.haystack_sessions.map(digest).includes(digest(t)))))
  }
  const counts = [target, newQuery, current, fresh, pool, chosen].map(rows => ({
    total: rows.length, temporal: rows.filter(r => r.question_type === 'temporal-reasoning').length,
    updates: rows.filter(r => r.question_type === 'knowledge-update').length,
  }))
  return { pressureSha256: selection.sampleSha256, holdoutSha256: reserved.commitment.fullPlanSha256,
    priorFamilies:[...prior], nativeSessionHashes: seen.size, distractorSessionHashes: extras.size,
    stages: Object.fromEntries(['target','newQuery','noFuture','freshSessions','noNearDuplicates','reviewed']
      .map((name,i) => [name,counts[i]])), removed }
}

function ordered(r: Raw) {
  return r.haystack_sessions.map((turns, i) => ({
    turns, date: r.haystack_dates[i], id: r.haystack_session_ids[i],
  })).sort((a, b) => instant(a.date).localeCompare(instant(b.date))).map((s, i) => {
    assert(instant(s.date) <= instant(r.question_date))
    return { ...s, session: i + 1 }
  })
}
export function inputs(): Input[] {
  const raw = load(true)
  return sample.map(([number, id, type]) => {
    const r = raw[number - 1]
    assert(r.question_id === id && r.question_type === type)
    return { question: r.question, date: r.question_date,
      turns: ordered(r).flatMap(({ date, session, turns }) => turns.map(({ role, content }, j) => ({
        key: 's' + session + 't' + (j + 1), date, session, role, content,
      }))) }
  })
}
// Only called after all twelve first replies have arrived.
export function keys(): Key[] {
  const raw = load(false)
  return sample.map(([number, id, type]) => {
    const r = raw[number - 1]
    assert(r.question_id === id && r.question_type === type)
    const parts = ordered(r)
    const sessions = parts.filter(s => r.answer_session_ids.includes(s.id)).map(s => s.session)
    const evidence = parts.flatMap(({ session, turns }) => turns.flatMap((t, j) =>
      t.has_answer ? ['s' + session + 't' + (j + 1)] : []))
    assert(sessions.length === r.answer_session_ids.length && evidence.length > 0)
    return { number, id, type, answer: String(r.answer), sessions, evidence }
  })
}
