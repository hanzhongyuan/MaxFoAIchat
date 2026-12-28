import { isDeepStrictEqual } from 'node:util'
import type { EvalCase } from '../types.ts'
import { loadLines } from './source.ts'

// Zero-based positions in the pinned source. Also check the source ID before using a row.
const selected = [41, 75, 128, 158, 185, 201, 220, 575]

interface Problem {
  id: string
  code: string
  input: string
  output: string
}

function parseAnswer(answer: string) {
  if (answer.length > 4096) return undefined
  const text = answer.trim()
  // Reject decimals and exponents before parsing, so rounding cannot change a near miss to a match.
  if (!text.startsWith('"') && !/^[\d,\s[\]-]+$/.test(text)) return undefined
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value === 'string' || Number.isSafeInteger(value) ||
      (Array.isArray(value) && value.every(Number.isSafeInteger))) return value
  } catch { /* Only one complete JSON literal is accepted. */ }
  return undefined
}

export function outputCase({ id, code, input, output }: Problem): EvalCase {
  // The selected Python string literals are single-quoted and have no escapes.
  // Only the trusted reference column receives this conversion.
  const expected = /^'[^'\\\r\n]*'$/.test(output) ? output.slice(1, -1) : parseAnswer(output)
  if (expected === undefined) throw new Error('CRUXEval 返回值格式超出支持范围 ' + id)
  return {
    id,
    prompt: [
      'Predict the return value of the following Python 3 call without running code or using tools.',
      'Reply with one JSON value only. Use double quotes for a string, decimal integers for numbers,',
      'and a JSON array for a list. Do not include an explanation or Markdown.',
      '', code, '', 'f(' + input + ')',
    ].join('\n'),
    score(answer, trace) {
      if (trace.length) return { passed: false, reason: '此题要求独立推断，禁止调用工具' }
      const actual = parseAnswer(answer)
      if (actual === undefined) return { passed: false, reason: '答案须为单个 JSON 字符串、整数或整数数组' }
      const passed = isDeepStrictEqual(actual, expected)
      return { passed, reason: passed ? '返回值正确' : '返回值或类型不符' }
    },
  }
}

export function cases(): EvalCase[] {
  const lines = loadLines()
  return selected.map(index => {
    const row: Problem = JSON.parse(lines[index])
    if (row.id !== 'sample_' + index) throw new Error('CRUXEval 题号不匹配')
    return outputCase(row)
  })
}
