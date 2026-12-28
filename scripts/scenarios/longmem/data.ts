import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const cache = resolve(import.meta.dirname, '../../../.cache/longmem')
export const reports = resolve(import.meta.dirname, '../../../artifacts/longmem')
export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const source = {
  repo: 'https://github.com/xiaowu0162/LongMemEval',
  dataset: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned',
  revision: '98d7416c24c778c2fee6e6f3006e7a073259d48f',
  filename: 'longmemeval_oracle.json',
  size: 15_388_478,
  sha256: '821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c',
} as const

// Fixed purposive sample in source order, before ranking or collecting answers.
// Keep both answerable/abstention pairs. Never select by a successful retrieval.
export const sample = [
  [105, 'gpt4_e05b82a6', 'multi-session'],
  [124, '6aeb4375', 'knowledge-update'],
  [173, '0ddfec37', 'knowledge-update'],
  [193, '6aeb4375_abs', 'abstention'],
  [197, '0ddfec37_abs', 'abstention'],
  [235, '4c36ccef', 'single-session-assistant'],
  [398, '5e1b23de', 'temporal-reasoning'],
  [460, '8979f9ec', 'multi-session'],
] as const

type Turn = { role: 'user' | 'assistant', content: string, has_answer?: boolean }
type Row = {
  question_id: string, question_type: string, question: string, answer: string | number,
  question_date: string, haystack_dates: string[], haystack_sessions: Turn[][],
  haystack_session_ids: string[], answer_session_ids: string[],
}
export type Input = {
  question: string, date: string,
  turns: { key: string, session: number, date: string, role: Turn['role'], content: string }[]
}
export type Key = {
  number: number, id: string, type: string, answer: string, evidence: string[], sessions: number[]
}

export function loadSample() {
  const bytes = readFileSync(resolve(cache, source.filename))
  assert.equal(bytes.length, source.size)
  assert.equal(sha256(bytes), source.sha256)
  const rows: Row[] = JSON.parse(bytes.toString('utf8'))
  assert.equal(rows.length, 500)
  return sample.map(([number, id, type]) => {
    const row = rows[number - 1]
    assert.equal(row.question_id, id)
    const abstain = id.endsWith('_abs')
    assert.equal(abstain ? 'abstention' : row.question_type, type)
    const key: Key = { number, id, type, answer: abstain ? 'UNKNOWN' : String(row.answer),
      evidence: [], sessions: [] }
    // Oracle session arrays do not guarantee chronological order. Carry all
    // parallel fields through the same permutation, retaining source turn order.
    const sessions = row.haystack_sessions.map((turns, i) => ({
      date: row.haystack_dates[i], sessionId: row.haystack_session_ids[i], turns,
    })).sort((a, b) => a.date.localeCompare(b.date))
    const input: Input = { question: row.question, date: row.question_date, turns: [] }
    for (const [index, { date, sessionId, turns }] of sessions.entries()) {
      const session = index + 1
      assert(date <= row.question_date)
      if (!abstain && row.answer_session_ids.includes(sessionId)) key.sessions.push(session)
      for (const [j, turn] of turns.entries()) {
        const token = 's' + session + 't' + (j + 1)
        if (turn.has_answer) key.evidence.push(token)
        input.turns.push({ key: token, session, date, role: turn.role, content: turn.content })
      }
    }
    assert.equal(key.evidence.length === 0, abstain)
    if (!abstain) assert.equal(key.sessions.length, row.answer_session_ids.length)
    return { input, key }
  })
}
