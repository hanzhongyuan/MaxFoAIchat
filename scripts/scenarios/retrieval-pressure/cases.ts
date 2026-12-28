import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cache, sha256, source } from '../longmem/data.ts'

// Freeze the design independently of any ranking result or answer text.
export const design = {
  seed: 'maxfo-oracle-pressure-v1', perType: 20, longWords: 20, reserveLong: 10, otherSessions: 8,
} as const
const sensitive = /\b(?:bioweapon|virus|pathogen|bacteria|genome|plasmid|malware|phishing|ransomware|vulnerability|exploit|hacking|password|passcode|api key|credential|cryptography|encryption|decryption|cryptanalysis|bomb|firearm|ammunition|weapon|suicide|self-harm|ssn|social security number|bank account|credit card number)\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2,}|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/i
type Turn = { role: 'user' | 'assistant', content: string }
type Row = {
  question_id: string, question_type: string, question: string, question_date: string,
  haystack_dates: string[], haystack_session_ids: string[],
  haystack_sessions: (Turn & { has_answer?: boolean })[][]
}
export type RecordText = Turn & { key: string, date: string }
export type Trial = {
  query: string, words: number, category: string, history: RecordText[], distractors: RecordText[],
  added: number, gold: Set<string>
}
const words = (row: Row) => row.question.match(/[a-z]+(?:['’][a-z]+)*/gi)?.length ?? 0
const instant = (date: string) => date.replace(/ \([A-Za-z]+\)/, '')
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const digest = (key: string) => sha256(design.seed + '/' + key)

function sessions(row: Row) {
  assert(row.haystack_sessions.length === row.haystack_session_ids.length &&
    row.haystack_sessions.length === row.haystack_dates.length)
  return row.haystack_sessions.map((items, i) => ({
    date: row.haystack_dates[i], id: row.haystack_session_ids[i],
    turns: items.map(({ role, content }) => ({ role, content })),
    fingerprint: sha256(JSON.stringify(items.map(t => t.content.trim()))),
    index: i,
  })).sort((a, b) => order(instant(a.date), instant(b.date)))
}
type Session = ReturnType<typeof sessions>[number]

// Draw unrelated sessions from the held-out pool. Neither relevance labels nor
// answers are consulted. Shared session IDs and duplicate transcripts are excluded.
function trial(row: Row, pool: Session[]): Trial {
  const native = sessions(row)
  const extras: Session[] = []
  const ids = new Set(native.map(s => s.id))
  const seen = new Set(native.map(s => s.fingerprint))
  const candidates = pool.filter(s => instant(s.date) <= instant(row.question_date))
    .map(s => ({ s, hash: digest(row.question_id + '/' + s.fingerprint) }))
    .sort((a, b) => order(a.hash, b.hash))
  for (const { s } of candidates) {
    if (ids.has(s.id) || seen.has(s.fingerprint)) continue
    extras.push(s)
    ids.add(s.id)
    seen.add(s.fingerprint)
    if (extras.length === design.otherSessions) break
  }
  // Append IDs so native tie-breakers remain stable between the two snapshots.
  const flatten = (parts: Session[], start: number) => parts.flatMap(({ date, turns }, i) =>
    turns.map(({ role, content }, j) => ({
      key: 's' + (start + i + 1) + 't' + (j + 1), date, role, content,
    })))
  const history = flatten(native, 0)
  const distractors = flatten(extras, native.length)
  const gold = new Set<string>()
  native.forEach(({ index }, i) => row.haystack_sessions[index].forEach((turn, j) => {
    if (turn.has_answer === true) gold.add('s' + (i + 1) + 't' + (j + 1))
  }))
  assert(gold.size > 0 && [...gold].every(k => history.some(t => t.key === k)))
  return { query: row.question, category: row.question_type, words: words(row),
    history, distractors, added: extras.length, gold }
}

export function loadTrials() {
  const bytes = readFileSync(resolve(cache, source.filename))
  assert(bytes.length === source.size && sha256(bytes) === source.sha256)
  // Drop reference answers on parse. No prompt, turn, question ID or answer is written.
  const rows: Row[] = JSON.parse(bytes.toString('utf8'), (k, v) =>
    k === 'answer' || k === 'answer_session_ids' ? undefined : v)
  assert(rows.length === 500 && new Set(rows.map(r => r.question_id)).size === rows.length)
  const answerable = rows.filter(r => !r.question_id.endsWith('_abs'))
  const clean = answerable.filter(r => !sensitive.test(r.question) &&
    r.haystack_sessions.every(s => s.every(t => !sensitive.test(t.content))))
  const eligible = clean.filter(r => r.haystack_dates.every(d => instant(d) <= instant(r.question_date)))
  const groups = Object.groupBy(eligible, r => r.question_type)
  assert(Object.keys(groups).length === 6)
  const sample = Object.keys(groups).sort().flatMap(type => {
    const sorted = groups[type]!.map(r => ({ r, hash: digest(r.question_id) }))
      .sort((a, b) => order(a.hash, b.hash)).map(({ r }) => r)
    assert(sorted.length >= design.perType)
    const reserved = sorted.filter(r => words(r) >= design.longWords).slice(0, design.reserveLong)
    return [...reserved, ...sorted.filter(r => !reserved.includes(r))].slice(0, design.perType)
  })
  const pool = eligible.filter(r => !sample.includes(r)).flatMap(sessions)
  const trials = sample.map(row => trial(row, pool))
  return {
    trials, selection: {
      sourceSha256: source.sha256, sampleSha256: sha256(JSON.stringify(sample.map(r => r.question_id))),
      ...design, total: rows.length, abstentions: rows.length - answerable.length,
      keywordOrContact: answerable.length - clean.length, futureHistory: clean.length - eligible.length,
      eligible: eligible.length, selected: sample.length, long: trials.filter(t => t.words >= design.longWords).length,
      minExtra: Math.min(...trials.map(t => t.added)), maxExtra: Math.max(...trials.map(t => t.added)),
      withFullExtra: trials.filter(t => t.added === design.otherSessions).length,
    },
  }
}
