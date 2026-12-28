import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cache, sample as earlier, sha256, source, type Input, type Key } from '../longmem/data.ts'
import { loadTrials } from '../retrieval-pressure/cases.ts'

// Prior pressure serial, 1-based source position, ID, type. No substitutes.
export const sample = [
  [1, 174, 'f685340e', 'knowledge-update'],
  [2, 146, '6071bd76', 'knowledge-update'],
  [3, 166, '603deb26', 'knowledge-update'],
  [103, 388, 'gpt4_d6585ce8', 'temporal-reasoning'],
  [104, 361, 'gpt4_fa19884c', 'temporal-reasoning'],
  [105, 366, '9a707b81', 'temporal-reasoning'],
] as const
export const root = resolve(import.meta.dirname, '../../..')
export const directory = resolve(root, 'artifacts/longmem-additional')
const orderFile = resolve(root, 'artifacts/retrieval-pressure/fusion-results.json')
export const selectionHash = sha256(readFileSync(orderFile))
export const rule = 'Native history only. Use pressure serial order. Exclude prior response IDs and their _abs family. Keep unchanged top-10 evidence sets vs BM25 for both k60 and k5cos. First three per type, no completeness threshold.'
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

// Recompute only the frozen sample order. Do not run a pressure benchmark.
export function checkSelection() {
  const raw = load(true)
  const previous = new Set(earlier.map(row => row[1].replace(/_abs$/, '')))
  const { trials, selection } = loadTrials()
  const results = JSON.parse(readFileSync(orderFile, 'utf8'))
  assert.equal(results.plan.sampleSha256, selection.sampleSha256)
  const exclude = new Set(['k60@10', 'k5cos@10'].flatMap(key =>
    results.native.all[key].changes.map((d: { serial: number }) => d.serial)))
  const chosen = ['knowledge-update', 'temporal-reasoning'].flatMap(type =>
    trials.flatMap(({ query, category }, i) => {
      if (category !== type || exclude.has(i + 1)) return []
      const rows = raw.filter(r => r.question_type === category && r.question === query && !r.question_id.endsWith('_abs'))
      if (rows.length !== 1 || previous.has(rows[0].question_id)) return []
      return [[i + 1, raw.indexOf(rows[0]) + 1, rows[0].question_id, category]]
    }).slice(0, 3))
  assert.deepEqual(chosen, sample)
  return selection.sampleSha256
}

function ordered(r: Raw) {
  const instant = (date: string) => date.replace(/ \([A-Za-z]+\)/, '')
  return r.haystack_sessions.map((turns, i) => ({
    turns, date: r.haystack_dates[i], id: r.haystack_session_ids[i],
  })).sort((a, b) => instant(a.date).localeCompare(instant(b.date))).map((s, i) => {
    assert(instant(s.date) <= instant(r.question_date))
    return { ...s, session: i + 1 }
  })
}
export function inputs(): Input[] {
  const raw = load(true)
  return sample.map(([, number, id, type]) => {
    const r = raw[number - 1]
    assert(r.question_id === id && r.question_type === type)
    return { question: r.question, date: r.question_date,
      turns: ordered(r).flatMap(({ date, session, turns }) => turns.map(({ role, content }, j) => ({
        key: 's' + session + 't' + (j + 1), date, session, role, content,
      }))) }
  })
}
// Only called after all six first replies have arrived.
export function keys(): Key[] {
  const raw = load(false)
  return sample.map(([, number, id, type]) => {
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
