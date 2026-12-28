import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cache, sample as earlier, sha256, source, type Input, type Key } from '../longmem/data.ts'
import { loadTrials } from '../retrieval-pressure/cases.ts'

import { sample as additional } from '../longmem-additional/plan.ts'
import { holdout } from '../retrieval-pressure/holdout.ts'

import { sample as unseen } from '../longmem-unseen/plan.ts'

export const root = resolve(import.meta.dirname, '../../..')
export const directory = resolve(root, 'artifacts/longmem-fresh')
export const groups = [['q1','q5','q9'], ['q2','q6','q10'], ['q3','q7','q11'], ['q4','q8','q12']]
export const rule = [
  'Native Oracle histories only. Take two updates, four time questions and six multi-session questions.',
  'Exclude abstentions, previously answered families, former trials and holdout queries, future sessions,',
  'any shared session ID, transcript or normalized turn with any prior native or distractor record or target.',
  'Manually screen question topics and keyword contexts only, without ranking, references or labels.',
  'Select in source order within each group after screening. Multi-session questions need at least three sessions.',
  'No replacements after registration.',
].join(' ')
export const sample = [
  [167, '59524333', 'knowledge-update', 'gym time'],
  [188, '42ec0761', 'knowledge-update', 'spare tool'],
  [19, 'gpt4_65aabe59', 'temporal-reasoning', 'home devices'],
  [41, 'gpt4_4cd9eba1', 'temporal-reasoning', 'orientation'],
  [360, 'b46e15ed', 'temporal-reasoning', 'charity events'],
  [375, 'gpt4_a1b77f9c', 'temporal-reasoning', 'reading and listening'],
  [61, '0a995998', 'multi-session', 'clothing'],
  [64, 'b5ef892d', 'multi-session', 'camping dates'],
  [71, 'c4a1ceb8', 'multi-session', 'citrus fruits'],
  [72, 'gpt4_a56e767c', 'multi-session', 'film festivals'],
  [76, '28dc39ac', 'multi-session', 'game hours'],
  [82, 'd23cf73b', 'multi-session', 'cuisines'],
] as const
const excluded = {
  possibleContact: [136,145,171,365,393,416,428,78,95,475],
  healthOrSupport: [127,140,35,69,91,447],
  unrelatedTechnicalHistory: [62,96],
  thirdPartyChild: [74],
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
const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
const turnKeys = (groups: Turn[][]) => groups.flat().map(t => sha256(normalize(t.content)))

export function checkSelection() {
  const raw = load(true)
  const prior = new Set([...earlier.map(r => r[1]), ...additional.map(r => r[2]), ...unseen.map(r => r[1])].map(family))
  // These functions only reconstruct old sample identities and distractors. No retrieval.
  const { trials, selection } = loadTrials()
  const reserved = holdout()
  const frozen = readFileSync(resolve(root, 'artifacts/retrieval-pressure/holdout-commitment.json'))
  assert.deepEqual(reserved.commitment, JSON.parse(frozen.toString('utf8')))
  const queries = new Set([...trials.map(t => t.query), ...reserved.sample.map(c => c.row.question),
    ...raw.filter(r => prior.has(family(r.question_id))).map(r => r.question)].map(normalize))
  const used = raw.filter(r => queries.has(normalize(r.question)))
  for (const r of used) prior.add(family(r.question_id))
  const ids = new Set(used.flatMap(r => r.haystack_session_ids))
  const seen = new Set(used.flatMap(r => r.haystack_sessions.map(digest)))
  const extras = new Set([...trials.flatMap(t =>
    Object.values(Object.groupBy(t.distractors, d => d.key.split('t')[0])).map(v => digest(v!))),
    ...reserved.sample.flatMap(c => c.added.map(s => s.fp))])
  const turns = new Set(used.flatMap(r => turnKeys(r.haystack_sessions)))
  for (const row of raw) {
    row.haystack_sessions.forEach((s, i) => {
      if (!extras.has(digest(s))) return
      ids.add(row.haystack_session_ids[i])
      for (const key of turnKeys([s])) turns.add(key)
    })
  }
  const types = ['knowledge-update','temporal-reasoning','multi-session']
  const target = raw.filter(r => types.includes(r.question_type) && !r.question_id.endsWith('_abs'))
  const newQuery = target.filter(r => !prior.has(family(r.question_id)) && !queries.has(normalize(r.question)))
  const current = newQuery.filter(r => r.haystack_dates.every(d => instant(d) <= instant(r.question_date)))
  const fresh = current.filter(r => r.haystack_sessions.every((s, i) =>
    !seen.has(digest(s)) && !extras.has(digest(s)) && !ids.has(r.haystack_session_ids[i])))
  const pool = fresh.filter(r => turnKeys(r.haystack_sessions).every(t => !turns.has(t)))
  const noContact = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2,}|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/i
  const screened = pool.filter(r => !Object.values(excluded).flat().includes(raw.indexOf(r)+1)
    && r.haystack_sessions.length >= (r.question_type === 'multi-session' ? 3 : 2)
    && ![r.question,...r.haystack_sessions.flat().map(t => t.content)].some(t => noContact.test(t)))
  const chosen = types.flatMap((type, i) => screened.filter(r => r.question_type === type).slice(0, [2,4,6][i]))
  assert.deepEqual(chosen.map(r => [raw.indexOf(r)+1, r.question_id, r.question_type]),
    sample.map(([n,id,type]) => [n,id,type]))
  assert.deepEqual(groups.flat().sort(), sample.map((_,i) => 'q' + (i+1)).sort())
  const selections = { nativeHashes: seen.size, distractorHashes: extras.size,
    sessionIds: ids.size, turns: turns.size, questions: queries.size, families: prior.size }
  for (const r of chosen) {
    assert(!queries.has(normalize(r.question)) && !prior.has(family(r.question_id)))
    assert(r.haystack_session_ids.every(id => !ids.has(id)))
    assert(r.haystack_sessions.every(s => !seen.has(digest(s)) && !extras.has(digest(s))))
    assert(turnKeys(r.haystack_sessions).every(t => !turns.has(t)))
    queries.add(normalize(r.question))
    prior.add(family(r.question_id))
    for (const id of r.haystack_session_ids) ids.add(id)
    for (const s of r.haystack_sessions) seen.add(digest(s))
    for (const t of turnKeys(r.haystack_sessions)) turns.add(t)
  }
  const counts = [target,newQuery,current,fresh,pool,screened,chosen].map(rows =>
    ({ total: rows.length, ...Object.fromEntries(types.map(t => [t, rows.filter(r => r.question_type === t).length])) }))
  return { pressureSha256: selection.sampleSha256, holdoutSha256: reserved.commitment.fullPlanSha256,
    prior: selections, excluded, overlap: { questions: 0, families: 0, ids: 0, transcripts: 0, turns: 0 },
    stages: Object.fromEntries(['target','newQuery','noFuture','freshSessions','freshTurns','screened','chosen']
      .map((name,i) => [name,counts[i]])) }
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
