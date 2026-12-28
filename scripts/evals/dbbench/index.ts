import { isDeepStrictEqual } from 'node:util'
import type { EvalCall, EvalCase } from '../types.ts'
import { cell, openTable } from './query.ts'
import { loadLines } from './source.ts'

const lines = [5, 8, 10, 11, 15, 17, 19, 20]
const name = 'db_select'

interface Problem {
  description: string
  label: string[]
  table: { table_name: string, table_info: { columns: { name: string }[], rows: string[][] } }
}

function normalized(values: (string | number)[]) {
  return values.map(value => String(cell(value)).toLowerCase()).sort()
}

function parseAnswer(answer: string) {
  try {
    const values: unknown = JSON.parse(answer)
    if (Array.isArray(values) && values.every(value =>
      typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))) {
      return normalized(values)
    }
  } catch { /* A malformed submission cannot match an empty result. */ }
  return undefined
}

export function databaseCase(line: number, { description, label, table }: Problem): EvalCase {
  const columns = table.table_info.columns.map(item => item.name)
  const db = openTable(columns, table.table_info.rows)
  const expected = normalized(label.length === 1 && label[0] === 'none' ? [] : label)
  const receipts: { args: EvalCall['args'], output: ReturnType<typeof db.select> }[] = []
  return {
    id: 'dbbench-dev-' + String(line).padStart(3, '0'),
    prompt: [
      `Table ${table.table_name}. Columns ${JSON.stringify(columns)}.`,
      description,
      'Use db_select to retrieve exactly the requested values in one complete result. You may refine your query.',
      'Return only the final JSON array of values, including for a single value. Use [] for no matches.',
    ].join('\n'),
    tools: [{
      name,
      description: 'Read one column. Use list for values, count with * for matching rows, or min/max/sum/avg for numbers. Filters are ANDed. Use = for case-insensitive equality and <, <=, >, >= for numbers. Up to 16 values per result.',
      inputSchema: db.inputSchema,
      execute(args) {
        const output = db.select(args)
        receipts.push(structuredClone({ args, output }))
        return output
      },
    }],
    score(answer, trace) {
      const submitted = parseAnswer(answer)
      const answerMatch = isDeepStrictEqual(submitted, expected)
      const queryMatch = trace.some(call => call.name === name &&
        (!('status' in call) || call.status === 'succeeded') && receipts.some(({ args, output }) =>
          !output.truncated && isDeepStrictEqual(call.args, args) && isDeepStrictEqual(call.output, output) &&
          isDeepStrictEqual(normalized(output.values), expected)))
      return {
        passed: answerMatch && queryMatch,
        reason: !submitted ? 'invalid_answer_format' : !answerMatch ? 'answer_mismatch'
          : !queryMatch ? 'missing_matching_query' : 'matched',
        details: { answerMatch, queryMatch },
      }
    },
    close: db.close,
  }
}

export function cases(): EvalCase[] {
  const data = loadLines()
  const result: EvalCase[] = []
  try {
    for (const line of lines) {
      // Ignore upstream SQL, examples and initialization instructions completely.
      const row = JSON.parse(data[line - 1])
      if (row.source !== 'wikisql' || !['other', 'counting', 'comparison', 'ranking', 'aggregation-SUM',
        'aggregation-MIN', 'aggregation-MAX', 'aggregation-AVG'].includes(row.type[0])) {
        throw new Error(`Unexpected DBBench row ${line}`)
      }
      result.push(databaseCase(line, row))
    }
    return result
  } catch (error) {
    for (const item of result) item.close?.()
    throw error
  }
}
