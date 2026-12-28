// No ranker or encoder imported. The only persisted values are commitments and counts.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cache, source, sha256 } from '../longmem/data.ts'
import { loadTrials, type RecordText } from './cases.ts'

const seed = 'maxfo-oracle-holdout-v1'
const quota: Record<string, number> = {
  'temporal-reasoning': 10, 'multi-session': 22, 'knowledge-update': 20,
  'single-session-preference': 7, 'single-session-assistant': 21, 'single-session-user': 20,
}
// The first experiment is pinned. Its filter is repeated to keep that file immutable.
const sensitive = /\b(?:bioweapon|virus|pathogen|bacteria|genome|plasmid|malware|phishing|ransomware|vulnerability|exploit|hacking|password|passcode|api key|credential|cryptography|encryption|decryption|cryptanalysis|bomb|firearm|ammunition|weapon|suicide|self-harm|ssn|social security number|bank account|credit card number)\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2,}|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/i
type Turn = Pick<RecordText, 'role' | 'content'>
type Row = {
  question_id: string, question: string, question_type: string, question_date: string,
  haystack_sessions: Turn[][], haystack_session_ids: string[], haystack_dates: string[],
}
const instant = (date: string) => date.replace(/ \([A-Za-z]+\)/, '')
const digest = (value: unknown) => sha256(JSON.stringify(value))
const fingerprint = (turns: Turn[]) => digest(turns.map(t => t.content.trim()))
const groupPrints = (turns: RecordText[]) =>
  Object.values(Object.groupBy(turns, t => t.key.split('t')[0])).map(s => fingerprint(s!))
const ordered = <T>(values: T[], key: (v: T) => string) =>
  values.map(v => ({ v, hash: digest([seed, key(v)]) }))
    .sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0).map(p => p.v)

export function holdout() {
  const first = loadTrials()
  assert(first.selection.sampleSha256 === '9d16460100f1e8050d131179f150f5aa7b6a9e1f9cb89fba8dc4fa89596b0419')
  const previous = new Set(first.trials.map(t => t.query))
  const native = new Set(first.trials.flatMap(t => groupPrints(t.history)))
  const extra = new Set(first.trials.flatMap(t => groupPrints(t.distractors)))
  const bytes = readFileSync(resolve(cache, source.filename))
  assert(sha256(bytes) === source.sha256)
  const rows: Row[] = JSON.parse(bytes.toString('utf8'), (k, v) =>
    ['answer', 'answer_session_ids', 'has_answer'].includes(k) ? undefined : v)
  const eligible = rows.filter(r => !r.question_id.endsWith('_abs') && !sensitive.test(r.question) &&
    r.haystack_sessions.every(s => s.every(t => !sensitive.test(t.content))) &&
    r.haystack_dates.every(d => instant(d) <= instant(r.question_date)))
  assert(eligible.length === first.selection.eligible)
  const seenIds = new Set(eligible.filter(r => previous.has(r.question)).flatMap(r => r.haystack_session_ids))
  const candidates = eligible.filter(r => !previous.has(r.question) &&
    r.haystack_sessions.every((s, i) => !native.has(fingerprint(s)) && !seenIds.has(r.haystack_session_ids[i])))
    .map(row => ({ row, parts: row.haystack_sessions.map((turns, index) => ({
      turns, index, date: row.haystack_dates[index], id: row.haystack_session_ids[index], fp: fingerprint(turns),
    })).sort((a, b) => instant(a.date).localeCompare(instant(b.date))) }))
  const strict = candidates.filter(c => c.parts.every(s => !extra.has(s.fp)))
  const shared = candidates.filter(c => c.parts.every(s => extra.has(s.fp)))
  // Mixed rows are reserved for the added history, so their previously unseen
  // sessions need never double as primary histories in the new sample.
  const mixed = candidates.filter(c => !strict.includes(c) && !shared.includes(c))
  const pool = mixed.flatMap(c => c.parts.filter(s => !extra.has(s.fp)))
  const available = (row: Row) => pool.filter(s => instant(s.date) <= instant(row.question_date))
  const chosen = [...strict]
  const used = new Set(chosen.flatMap(c => c.parts.map(s => s.fp)))
  const usedIds = new Set(chosen.flatMap(c => c.parts.map(s => s.id)))
  for (const [type, total] of Object.entries(quota)) {
    const all = ordered(shared.filter(c => c.row.question_type === type), c => c.row.question_id)
    const full = all.filter(c => available(c.row).length >= 8)
    for (const c of [...full, ...all.filter(v => !full.includes(v))]) {
      if (chosen.filter(c => c.row.question_type === type).length === total) break
      if (!available(c.row).length || c.parts.some(s => used.has(s.fp) || usedIds.has(s.id))) continue
      chosen.push(c)
      for (const s of c.parts) { used.add(s.fp); usedIds.add(s.id) }
    }
    assert(chosen.filter(c => c.row.question_type === type).length === total)
  }
  assert(chosen.length === 100 && new Set(chosen.map(c => c.row.question)).size === 100)
  assert(chosen.flatMap(c => c.parts).length === used.size && usedIds.size === used.size)
  assert(pool.every(s => !native.has(s.fp) && !extra.has(s.fp) && !used.has(s.fp) && !usedIds.has(s.id)))
  const sample = ordered(chosen, c => c.row.question_id).map(c => {
    const added = ordered(available(c.row), s => c.row.question_id + '/' + s.fp).slice(0, 8)
    assert(added.length > 0 && new Set(added.map(s => s.fp)).size === added.length)
    return { ...c, added, strict: strict.includes(c) }
  })
  const ids = sample.map(c => c.row.question_id)
  const commitment = {
    sourceSha256: source.sha256, firstSampleSha256: first.selection.sampleSha256,
    seed, quota, questions: ids.length, independentOfFirstQuestionsAndNativeSessions: candidates.length,
    questionOverlap: 0, nativeSessionOverlap: 0, newDistractorOverlapWithFirst: 0,
    previouslyUsedAsUnlabelledDistractors: sample.filter(c => !c.strict).length,
    entirelyUnseen: strict.length, newDistractorPool: pool.length,
    eightExtraSessions: sample.filter(c => c.added.length === 8).length,
    minExtraSessions: Math.min(...sample.map(c => c.added.length)),
    long: sample.filter(c => (c.row.question.match(/[a-z]+(?:['’][a-z]+)*/gi)?.length ?? 0) >= 20).length,
    questionsSha256: digest(ids),
    strictQuestionsSha256: digest(sample.filter(c => c.strict).map(c => c.row.question_id)),
    fullPlanSha256: digest(sample.map(c => [c.row.question_id, c.strict, c.parts.map(s => [s.date, s.fp]),
      c.added.map(s => [s.date, s.fp])])),
  }
  return { sample, commitment }
}

if (import.meta.main) {
  const { commitment } = holdout()
  const dest = resolve(import.meta.dirname, '../../../artifacts/retrieval-pressure/holdout-commitment.json')
  if (existsSync(dest)) assert.deepEqual(JSON.parse(readFileSync(dest, 'utf8')), commitment)
  else writeFileSync(dest, JSON.stringify(commitment, null, 2) + '\n', { flag: 'wx' })
  console.log(commitment)
}
