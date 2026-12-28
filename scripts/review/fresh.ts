import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { capture, digest } from '../../src/app/workspace/paths.ts'
import type { Question } from './bridge.ts'

export type AnswerEvidence = { origin: 'legacy' } | {
  origin: 'captured'
  bound: boolean
  rawSha256: string
  current: 'match' | 'changed' | 'unavailable'
  currentSha256?: string
}
type Answer = { answer: string, evidence: AnswerEvidence }
type Receipts = {
  output: readonly { role: string, request: string, hash: string }[]
  captures?: Record<string, string>
}

export class AnswerMismatch extends Error {}

function directory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw new AnswerMismatch('答复目录已重定向')
  return path
}

// The live inbox can change after delivery. Never use it to reconstruct missing captured bytes.
function currentAnswer(dir: string, reply: string) {
  try { return capture(join(directory(join(dir, 'answers')), reply), 256_000) }
  catch { return null }
}

/** Called only after the verifier has tied each question to its assigned role and request. */
export function inspectAnswers(dir: string, questions: ReadonlyMap<string, Pick<Question, 'role' | 'ref' | 'reply'>>,
  receipts: Receipts, plan: { group: string, answerBinding?: string }) {
  const { captures, output } = receipts
  const bound = Object.hasOwn(plan, 'answerBinding') || Object.hasOwn(receipts, 'captures')
  if (bound && (plan.answerBinding !== 'sha256-capture-v1' || !captures || typeof captures !== 'object' ||
    Array.isArray(captures) || Object.keys(captures).length !== questions.size)) {
    throw new AnswerMismatch('实收原件摘要数量、声明或格式不符')
  }
  const frozen = join(dir, 'captured')
  const retained = bound || !!lstatSync(frozen, { throwIfNoEntry: false })
  const base = directory(retained ? frozen : join(dir, 'answers'))
  const names = new Set(readdirSync(base))
  if (names.size !== questions.size || output.length !== questions.size) throw new AnswerMismatch('原始答复数量与派工不符')
  const results = new Map<string, Answer>()
  for (const { role, request, hash } of output) {
    const q = questions.get(role)
    if (!q || q.ref !== request || q.role !== role || results.has(role) || !names.has(q.reply)) {
      throw new AnswerMismatch('原始答复与请求不符')
    }
    const file = capture(join(base, q.reply), retained ? 256_000 : 8 * 1024 * 1024)
    if (!file || (bound && captures?.[request] !== file.version)) throw new AnswerMismatch('实收原件缺失或字节摘要不符')
    const answer = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.content).trim()
    if (!answer || answer.length > 64_000 || digest(answer) !== hash) throw new AnswerMismatch('原始答复与交付摘要不一致')
    if (!retained) {
      results.set(role, { answer, evidence: { origin: 'legacy' } })
      continue
    }
    const live = currentAnswer(dir, q.reply)
    const current = !live ? 'unavailable' : live.content.equals(file.content) ? 'match' : 'changed'
    results.set(role, { answer, evidence: { origin: 'captured', bound, rawSha256: file.version, current,
      ...(live && { currentSha256: live.version }) } })
  }
  return results
}

/** Callers exclude invalid rounds and rollback entries before counting. */
export function answerCounts(items: readonly { answerEvidence?: AnswerEvidence }[]) {
  const counts = { bound: 0, unbound: 0, legacy: 0, match: 0, changed: 0, unavailable: 0 }
  for (const { answerEvidence: evidence } of items) {
    if (evidence?.origin === 'legacy') counts.legacy++
    else if (evidence) {
      counts[evidence.bound ? 'bound' : 'unbound']++
      counts[evidence.current]++
    }
  }
  return counts
}

export function answerSummary(c: ReturnType<typeof answerCounts>) {
  return '实收原件有字节摘要 ' + c.bound + ' 份，仅能核对交付正文 ' + c.unbound + ' 份。旧档未留原件 ' + c.legacy +
    ' 份。对比实收原件与当前 answers/，字节相符 ' + c.match + ' 份，已变 ' + c.changed + ' 份，未核实 ' + c.unavailable + ' 份。'
}

export function answerNote(evidence?: AnswerEvidence) {
  if (!evidence) return
  if (evidence.origin === 'legacy') return '旧档仅核对 answers/ 与交付正文'
  const state = { match: '字节相符', changed: '字节已变', unavailable: '未核实' }[evidence.current]
  return (evidence.bound ? '实收原件摘要相符' : '实收原件仅核对交付正文') + ' · 当前 answers/ ' + state
}
