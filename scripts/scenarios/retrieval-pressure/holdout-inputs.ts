import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cache, sha256, source } from '../longmem/data.ts'
import { holdout } from './holdout.ts'
import type { RecordText } from './cases.ts'

export const out = resolve(import.meta.dirname, '../../../artifacts/retrieval-pressure')
export const digest = (value: unknown) => sha256(JSON.stringify(value))
export const locked = 'ef2c510f3166ef3d617166b51cdb51820147da798003a435849b4043010db4a6'
type Part = ReturnType<typeof holdout>['sample'][number]['parts'][number]
function flatten(sessions: Part[], start = 0): RecordText[] {
  return sessions.flatMap(({ turns, date }, i) => turns.map(({ role, content }, j) => ({
    key: 's' + (start + i + 1) + 't' + (j + 1), date, role, content,
  })))
}

export function holdoutInputs() {
  const file = readFileSync(resolve(out, 'holdout-commitment.json'))
  assert.equal(sha256(file), locked)
  const { sample, commitment } = holdout()
  assert.deepEqual(commitment, JSON.parse(file.toString('utf8')))
  const inputs = sample.map(({ row, parts, added, strict }) => ({
    query: row.question, strict, history: flatten(parts), distractors: flatten(added, parts.length),
  }))
  assert(inputs.length === 100 && inputs.filter(i => i.strict).length === 28)
  // Material and question order are fixed before accessing any holdout evidence.
  function loadEvidence() {
    const bytes = readFileSync(resolve(cache, source.filename))
    assert.equal(sha256(bytes), source.sha256)
    type Label = { question_id: string, haystack_sessions: { has_answer?: boolean }[][] }
    const raw: Label[] = JSON.parse(bytes.toString('utf8'), (key, value) =>
      ['answer', 'answer_session_ids', 'content', 'question'].includes(key) ? undefined : value)
    const byId = new Map(raw.map(r => [r.question_id, r]))
    return sample.map(({ row, parts }, i) => {
      const sessions = byId.get(row.question_id)!.haystack_sessions
      const gold = new Set<string>()
      parts.forEach(({ index, turns }, s) => {
        assert.equal(turns.length, sessions[index].length)
        sessions[index].forEach((t, j) => {
          if (t.has_answer === true) gold.add('s' + (s + 1) + 't' + (j + 1))
        })
      })
      assert(gold.size && [...gold].every(k => inputs[i].history.some(t => t.key === k)))
      return gold
    })
  }
  return { inputs, loadEvidence }
}
