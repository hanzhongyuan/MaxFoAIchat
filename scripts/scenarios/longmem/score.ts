import type { Key } from './data.ts'
import type { Trace } from './engine.ts'

// Strict short answers. Do not accept a substring of a guessed list, a
// contradictory sentence or an abstention followed by a proposed value.
const words = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ')
export function canonical(text: string) {
  const plain = text.normalize('NFKC').trim().toLowerCase().replace(/[.]$/, '').trim()
  const index = words.indexOf(plain)
  if (index >= 0) return String(index)
  return plain
}
export function score(key: Key, trace: Trace) {
  const abstention = key.type === 'abstention'
  const expected = canonical(key.answer).replace(/^(\d+) (times|meals)$/, '$1')
  const answer = canonical(trace.answer)
  const passed = answer === expected
  function coverage(keys: string[]) {
    if (abstention) return null
    const sessions = new Set(keys.map(k => Number(k.slice(1, k.indexOf('t')))))
    const missing = key.evidence.filter(t => !keys.includes(t))
    return { hits: key.evidence.length - missing.length, required: key.evidence.length, missing,
      sessions: key.sessions.filter(s => sessions.has(s)).length, requiredSessions: key.sessions.length }
  }
  const hits = trace.top.map(h => h.key)
  const retrieved = coverage(hits)
  const delivered = coverage(trace.delivered.filter(d => d.complete).map(d => d.key))
  const diagnosis = abstention ? (passed ? 'abstained' : 'unsupported-answer') :
    passed ? (delivered?.missing.length ? 'correct-incomplete-coverage' : 'correct') :
    retrieved?.missing.length ? 'retrieval-gap' : delivered?.missing.length ? 'context-gap' :
    answer === 'unknown' ? 'abstained-with-evidence' : 'wrong-with-evidence'
  return {
    ...key, expected, answer: trace.answer, passed, diagnosis, retrieved, delivered,
    cutoffs: (hits.length > 10 ? [1, 3, 5, 10, 20] : [1, 3, 5, 10]).map(k => ({
      k, actual: coverage(hits.slice(0, k)), lexical: coverage(trace.bm25Only.slice(0, k)),
    })),
  }
}
export type Grade = ReturnType<typeof score>

export function summarize(rows: { grade: Grade, trace: Trace }[]) {
  const grades = rows.map(r => r.grade)
  const answerable = grades.filter(g => g.delivered)
  const abstentions = grades.filter(g => !g.delivered)
  const passed = (items: Grade[]) => items.filter(g => g.passed).length
  return {
    total: rows.length, correct: passed(grades), answerable: answerable.length,
    answeredCorrectly: passed(answerable), unanswerable: abstentions.length, abstainedCorrectly: passed(abstentions),
    proposedAndConfirmed: rows.reduce((n, r) => n + r.trace.writes.length, 0),
    vectorQueries: rows.filter(r => r.trace.vectorDimensions).length,
    withPositiveCosineInTopK: rows.filter(r => r.trace.top.some(h => h.cosine > 0)).length,
    required: answerable.reduce((n, g) => n + g.delivered!.required, 0),
    delivered: answerable.reduce((n, g) => n + g.delivered!.hits, 0),
    fullEvidence: answerable.filter(g => !g.delivered!.missing.length).length,
    cutoffs: (grades[0]?.cutoffs ?? []).map(({ k }, i) => ({
      k, actual: answerable.reduce((n, g) => n + g.cutoffs[i].actual!.hits, 0),
      lexical: answerable.reduce((n, g) => n + g.cutoffs[i].lexical!.hits, 0),
    })),
  }
}
