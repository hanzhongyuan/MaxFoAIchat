import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { sha256, type Input } from '../longmem/data.ts'
import type { Grade } from '../longmem/score.ts'
import type { Trace, Packet } from '../longmem-additional/engine.ts'

type Format = { rule: string | null, matched: boolean, supported: boolean, missing: string[], outcome: string }
const { classify }: { classify: (args: {
  question: string, expected: string, answer: string, strict: boolean, bareAllowed: boolean,
  required: string[], complete: string[]
}) => Format } = createRequire(import.meta.url)('../../../artifacts/verification/longmem-pairs-v2/formats.mjs')

export function assess(input: Input, grade: Grade, trace: Trace, packet: Packet) {
  assert.equal(packet.messages.at(-1)?.content, input.question)
  assert.equal(trace.requestDigest, sha256(JSON.stringify(packet)))
  assert.equal(trace.answer, grade.answer)
  const bareAllowed = packet.messages[0].content.includes('For a count or duration use digits without units.')
  assert(bareAllowed)
  const top = trace.top.map(h=>h.key)
  const complete = trace.delivered.filter(d=>d.complete).map(d=>{
    const turn = input.turns.find(t=>t.key===d.key)!
    const body = ('[' + turn.date + '] ' + turn.role + '\n' + turn.content).trim()
    const write = trace.writes.find(w=>w.key===d.key)!
    const transmitted = packet.messages[d.index].content
    assert.equal(sha256(body),write.sha256)
    assert.equal(transmitted, '【记忆 ' + write.id + '@' + write.version + '】\n' + body)
    assert(top.includes(d.key))
    return d.key
  })
  assert.deepEqual(complete, [...new Set(complete)])
  const format = classify({ question:input.question, expected:grade.expected, answer:trace.answer,
    strict:grade.passed, required:grade.evidence, complete, bareAllowed })
  assert.deepEqual(format.missing,grade.delivered!.missing)
  const outsideTop = grade.evidence.filter(t=>!top.includes(t))
  const contextLoss = grade.evidence.filter(t=>top.includes(t) && !complete.includes(t))
  assert.deepEqual(outsideTop,grade.retrieved!.missing)
  assert.equal(outsideTop.length + contextLoss.length,format.missing.length)
  const full = format.missing.length === 0
  return { type:grade.type, strict:grade.passed, full, strictFull:grade.passed && full,
    format, outsideTop, contextLoss, unknown:trace.answer.toUpperCase() === 'UNKNOWN' }
}

export function totals(checks: ReturnType<typeof assess>[]) {
  const count = (rows: typeof checks) => ({
    total: rows.length, strict:rows.filter(x=>x.strict).length, full:rows.filter(x=>x.full).length,
    strictFull:rows.filter(x=>x.strictFull).length, matched:rows.filter(x=>x.format.matched).length,
    matchedFull:rows.filter(x=>x.format.supported).length, unknown:rows.filter(x=>x.unknown).length,
    retrievalGapCases:rows.filter(x=>x.outsideTop.length).length,
    missingFromTop:rows.flatMap(x=>x.outsideTop).length, contextLoss:rows.flatMap(x=>x.contextLoss).length,
  })
  return { ...count(checks), byType: Object.fromEntries([...new Set(checks.map(r=>r.type))]
    .map(t => [t,count(checks.filter(r=>r.type === t))])) }
}
