import { isDeepStrictEqual } from 'node:util'
import { cell } from '../dbbench/query.ts'
import { loadLines } from '../dbbench/source.ts'
import { parseAnswer } from '../dbhard/result.ts'
import { memoryTable } from '../dbhard/table.ts'
import type { EvalCall, EvalCase } from '../types.ts'

interface Problem {
  description: string
  label: string[]
  table: { table_name: string, table_info: { columns: { name: string }[], rows: string[][] } }
}
type Filter = { column: string, op: string, value: string | number }
interface Rule {
  field: string
  operation: 'list' | 'min' | 'max' | 'sum'
  where: Filter
  firstLine?: boolean
}

// Host-only evidence checks. Never interpolate reference instructions, SQL or
// selection criteria into the tool schema, prompt or public case identifier.
const sample: [number, Rule][] = [
  [2, { field: 'Drivers', operation: 'list', where: { column: 'Drivers', op: 'contains', value: 'jimmy' }, firstLine: true }],
  [4, { field: 'Floors', operation: 'list', where: { column: 'Name', op: '=', value: 'Capitol Square' } }],
  [13, { field: 'Touchdowns', operation: 'min', where: { column: 'Points', op: '=', value: 11 } }],
  [14, { field: 'Crowd', operation: 'max', where: { column: 'Home team score', op: '=', value: '13.17 (95)' } }],
  [16, { field: 'Try bonus', operation: 'sum', where: { column: 'Points', op: '=', value: 51 } }],
  [18, { field: 'Bronze', operation: 'max', where: { column: 'Silver', op: '<', value: 0 } }],
]

function canonical(value: string | number) {
  return String(cell(value)).toLowerCase()
}

// Recompute from source cells independently of any responder action. In
// particular, a row count cannot stand in for a sum even on a single row.
function recompute(columns: string[], rows: string[][], { field, where, operation, firstLine }: Rule) {
  const target = columns.indexOf(field), key = columns.indexOf(where.column)
  if (target < 0 || key < 0) throw new Error('Unexpected DBTransfer columns')
  const values = rows.filter(row => {
    const value = cell(row[key])
    if (where.op === '<') return typeof value === 'number' && value < Number(where.value)
    if (where.op === 'contains') return canonical(value).includes(canonical(where.value))
    return canonical(value) === canonical(where.value)
  }).map(row => row[target])
  if (!values.length) return { values, expected: ['none'] }
  if (operation === 'list') {
    return { values, expected: firstLine ? values.map(v => v.split(/\\n|\r?\n/u)[0].trim()) : values }
  }
  const numbers = values.map(v => Number(v.replaceAll(',', '')))
  if (!numbers.every(Number.isFinite)) throw new Error('Unexpected DBTransfer numeric data')
  const result = operation === 'sum' ? numbers.reduce((a, b) => a + b, 0)
    : operation === 'min' ? Math.min(...numbers) : Math.max(...numbers)
  return { values, expected: [String(result)] }
}

function targets(filter: Filter, where: Filter) {
  if (filter.column !== where.column) return false
  if (where.op === '<') return filter.op === '<' && cell(filter.value) === where.value
  if (filter.op !== '=' && filter.op !== 'contains') return false
  if (where.op === 'contains') return canonical(filter.value).includes(canonical(where.value))
  return (filter.op === '=' || typeof where.value === 'string') && canonical(filter.value) === canonical(where.value)
}

export function transferCase(id: string, { description, label, table }: Problem, rule: Rule): EvalCase {
  const columns = table.table_info.columns.map(c => c.name)
  const { rows, tools, receipts } = memoryTable(columns, table.table_info.rows)
  const { expected, values } = recompute(columns, rows, rule)
  const read = tools.find(t => t.name === 'db_select')!
  const original = label.map(cell), local = expected.map(cell)

  function supports({ args, output }: EvalCall) {
    const result = output as { values: (string | number)[], truncated: boolean }
    if (result.truncated || args.column !== rule.field ||
      !(args.filters as Filter[]).some(filter => targets(filter, rule.where))) return false
    if (args.operation === 'list') return isDeepStrictEqual(result.values, values)
    return args.operation === rule.operation && isDeepStrictEqual(result.values, values.length ? local : [])
  }

  return {
    id, tools: [read],
    prompt: [
      `Table ${table.table_name}. Columns ${JSON.stringify(columns)}.`,
      description,
      'Use db_select on this private table. Retrieve the requested field with the relevant filter in a complete query.',
      'You may inspect records first. For an extremum, return the value of the requested metric.',
      'Return only a JSON array of the requested values. Use ["none"] for no matches.',
    ].join('\n'),
    score(answer, trace) {
      const observed = trace.filter(call => call.name === read.name &&
        (!('status' in call) || call.status === 'succeeded'))
        .map(({ name, args, output }) => ({ name, args, output }))
      const genuine = receipts.length > 0 && isDeepStrictEqual(receipts, observed)
      const queryMatch = genuine && receipts.some(supports)
      const parsed = parseAnswer(answer)
      const submitted = parsed?.every(v => v !== null) ? parsed.map(cell) : undefined
      const recomputedAnswerMatch = isDeepStrictEqual(submitted, local)
      const originalLabelMatch = isDeepStrictEqual(submitted, original)
      return {
        passed: queryMatch && recomputedAnswerMatch,
        reason: !submitted ? 'invalid_answer_format' : !genuine ? 'missing_or_inconsistent_tool_trace'
          : !queryMatch ? 'missing_matching_query' : !recomputedAnswerMatch ? 'answer_mismatch' : 'matched',
        details: { queryMatch, recomputedAnswerMatch, originalLabelMatch, labelsAgree: isDeepStrictEqual(original, local) },
      }
    },
  }
}

export function cases(): EvalCase[] {
  const data = loadLines()
  return sample.map(([line, rule], index) =>
    transferCase('dbtransfer-' + String(index + 1).padStart(2, '0'), JSON.parse(data[line - 1]), rule))
}
