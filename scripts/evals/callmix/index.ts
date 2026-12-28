import { buildCase as singleCall, toTool, type Key, type Question } from '../bfcl/index.ts'
import type { EvalCase } from '../types.ts'
import { files, groups, readData } from './source.ts'

// Frozen before the first response. Keep category-bearing IDs out of EvalPacket.
export const sample = Object.freeze([
  'parallel_multiple_47', 'irrelevance_103', 'multiple_23', 'parallel_136',
  'multiple_17', 'parallel_56', 'parallel_multiple_63', 'irrelevance_60',
])

export function buildCase(number: number, row: Question, key: Key | null): EvalCase {
  const turn = row.question[0]
  const tools = row.function.map(toTool)
  if (row.question.length !== 1 || turn.length !== 1 || turn[0].role !== 'user' ||
      !tools.length || new Set(tools.map(tool => tool.name)).size !== tools.length ||
      (row.id.startsWith('irrelevance_') ? key !== null : key?.id !== row.id || !key.ground_truth.length)) {
    throw new Error(`Unsupported BFCL case: ${row.id}`)
  }
  // Reuse only the scalar/array argument checks, never the single-call prompt.
  const checks = (key?.ground_truth ?? []).map(expected =>
    singleCall(row, { id: row.id, ground_truth: [expected] }).score)
  return {
    id: 'task-' + String(number).padStart(2, '0'),
    prompt: turn[0].content + '\n\nUse the supplied functions as appropriate. ' +
      'This simulation records calls without returning real data. Do not invent results.',
    tools,
    async score(answer, trace) {
      if (trace.length !== checks.length) return { passed: false, reason: 'call_count', details: { count: trace.length } }
      if (!answer.trim()) return { passed: false, reason: 'empty_answer' }
      if (!checks.length) return { passed: true, reason: 'no_calls' }

      const receipts = new Set<string>()
      for (const call of trace) {
        if (!('status' in call) || call.status !== 'succeeded' ||
            !('receipt' in call) || typeof call.receipt !== 'string' || !call.receipt.trim()) {
          return { passed: false, reason: 'missing_receipt' }
        }
        if (receipts.has(call.receipt)) return { passed: false, reason: 'duplicate_receipt' }
        receipts.add(call.receipt)
      }
      // BFCL checks each reference against unused operations, in any order.
      const used = new Set<number>()
      for (const check of checks) {
        const scores = await Promise.all(trace.map(call => check(answer, [call])))
        const match = scores.findIndex((score, i) => score.passed && !used.has(i))
        if (match < 0) {
          const mismatch = scores.find((score, i) => !used.has(i) && score.reason !== 'wrong_function')
          return mismatch ?? { passed: false, reason: 'wrong_function' }
        }
        used.add(match)
      }
      return { passed: true, reason: 'calls_and_receipts_match' }
    },
  }
}

export function cases(): EvalCase[] {
  const records = new Map(files.map(file => [file, readData(file)]))
  return sample.map((id, index) => {
    const split = id.lastIndexOf('_')
    const group = groups[id.slice(0, split) as keyof typeof groups]
    const line = Number(id.slice(split + 1))
    const row: Question = JSON.parse(records.get(group.questions)![line])
    const key: Key | null = 'answers' in group ? JSON.parse(records.get(group.answers)![line]) : null
    if (row.id !== id) throw new Error(`BFCL sample ID mismatch: ${id}`)
    return buildCase(index + 1, row, key)
  })
}
