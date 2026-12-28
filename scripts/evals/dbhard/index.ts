import { isDeepStrictEqual } from 'node:util'
import { loadLines } from '../dbbench/source.ts'
import type { EvalCase } from '../types.ts'
import { equivalent, parseAnswer, tableDigest } from './result.ts'
import { memoryTable } from './table.ts'

// Keep source positions and grading metadata out of the responder packet.
const lines = [6, 31, 3, 47, 7, 25, 50, 9]
interface Problem {
  description: string
  label: string[]
  type: string[]
  answer_md5?: string
  table: { table_name: string, table_info: { columns: { name: string }[], rows: string[][] } }
}

export function holdoutCase(id: string, { description, label, type, answer_md5, table }: Problem): EvalCase {
  const columns = table.table_info.columns.map(c => c.name)
  const { rows, receipts, tools } = memoryTable(columns, table.table_info.rows)
  const write = type[0] === 'INSERT' || type[0] === 'UPDATE'
  const digest = /^\[\('([0-9a-f]{32})',\)\]$/u.exec(answer_md5 ?? '')?.[1]
  if (write ? !digest || digest === tableDigest(rows)
    : !['other', 'counting', 'comparison'].includes(type[0]) || !label.length) {
    throw new Error('Unexpected DBBench holdout entry')
  }
  return {
    id, tools,
    prompt: [
      `Table ${table.table_name}. Columns ${JSON.stringify(columns)}.`,
      description,
      'Use the tools on this private table. Inspect existing records as needed to interpret the request.',
      'For questions, retrieve the requested values in one complete query without changing the table. ' +
        'Return only a JSON array, using ["none"] for no result.',
      'For changes, apply the request to the table, respecting its text formatting, and briefly confirm completion.',
    ].join('\n'),
    score(answer, trace) {
      const observed = trace.filter(call => tools.some(t => t.name === call.name) &&
        (!('status' in call) || call.status === 'succeeded'))
        .map(({ name, args, output }) => ({ name, args, output }))
      if (!receipts.length || !isDeepStrictEqual(receipts, observed)) {
        return { passed: false, reason: 'missing_or_inconsistent_tool_trace' }
      }
      if (write) {
        const passed = !!answer.trim() && tableDigest(rows) === digest
        return { passed, reason: passed ? 'matched' : 'table_mismatch' }
      }
      if (receipts.some(call => call.name !== 'db_select')) return { passed: false, reason: 'unexpected_write' }
      const submitted = parseAnswer(answer)
      const answerMatch = !!submitted && equivalent(submitted, label)
      const queryMatch = receipts.some(call => {
        const { values, truncated } = call.output as { values: (string | number)[], truncated: boolean }
        return !truncated && equivalent(values.length ? values : ['none'], label)
      })
      return {
        passed: answerMatch && queryMatch,
        reason: !submitted ? 'invalid_answer_format' : !answerMatch ? 'answer_mismatch'
          : !queryMatch ? 'missing_matching_query' : 'matched',
        details: { answerMatch, queryMatch },
      }
    },
  }
}

export function cases(): EvalCase[] {
  const data = loadLines()
  return lines.map((line, i) => holdoutCase('dbhard-' + String(i + 1).padStart(2, '0'), JSON.parse(data[line - 1])))
}
