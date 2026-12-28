import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { cache, reports } from './data.ts'
import type { Packet, Trace } from './engine.ts'
import { read } from './run.ts'
import type { Grade } from './score.ts'
import { verify } from './verify.ts'

async function trial(tag: string, limit: number) {
  const proof = await verify(tag)
  const folder = join(reports, tag)
  assert.equal(JSON.parse(read(join(folder, 'plan.json')).toString()).k, limit)
  const { trace, grade }: { trace: Trace, grade: Grade } = JSON.parse(read(join(folder, 'q1.json')).toString())
  const request: Packet = JSON.parse(read(join(cache, tag, 'q1', 'request.json')).toString())
  assert.equal(request.messages.length, limit + 2)
  assert.equal(trace.delivered.filter(d => d.complete).length, limit)
  return { trace, grade, request, result: { tag, limit, reportHash: proof.sha256,
    answer: trace.answer, passed: grade.passed, delivered: grade.delivered, requestHash: trace.requestDigest } }
}

export async function compare(original: string, expanded: string) {
  const a = await trial(original, 10)
  const b = await trial(expanded, 20)
  assert.equal(a.grade.id, b.grade.id)
  assert.notEqual(a.trace.accountId, b.trace.accountId)
  assert.notEqual(a.trace.transmission, b.trace.transmission)
  assert.deepEqual(a.trace.writes, b.trace.writes)
  assert.deepEqual(a.trace.top, b.trace.top.slice(0, 10))
  assert.deepEqual(a.request.messages.slice(0, -1), b.request.messages.slice(0, 11))
  assert.deepEqual(a.request.messages.at(-1), b.request.messages.at(-1))
  assert.deepEqual(a.request.tools, b.request.tools)
  return {
    id: a.grade.id, expected: a.grade.expected, first: a.result, followup: b.result,
    identicalSystemQuestionToolsAndPrefix: true,
    extraEvidenceRanks: b.trace.top.slice(10).filter(h => b.grade.evidence.includes(h.key)).map(h => h.rank),
  }
}

if (import.meta.main) {
  const [original, expanded, mode] = process.argv.slice(2)
  const result = await compare(original, expanded)
  if (mode === '--save') writeNew(join(reports, expanded, 'comparison.json'), result)
  console.log(result)
}
