import { Ajv2020 } from 'ajv/dist/2020.js'
import { cell } from '../dbbench/query.ts'
import type { EvalCall, EvalTool } from '../types.ts'

type Filter = { column: string, op: '=' | 'contains' | '<' | '<=' | '>' | '>=', value: string | number }
type Query = { column: string, operation: 'list' | 'count' | 'min' | 'max' | 'sum' | 'avg', filters: Filter[] }
type Insert = { values: Record<string, string> }
type Update = Insert & { filters: Filter[] }

function matches(text: string, { op, value }: Filter) {
  if (op === 'contains') return text.toLowerCase().includes(String(value).toLowerCase())
  const left = cell(text), right = cell(value)
  if (op === '=') return String(left).toLowerCase() === String(right).toLowerCase()
  if (typeof right !== 'number') throw new Error('Ordering requires a number')
  if (typeof left !== 'number') return false
  if (op === '<') return left < right
  if (op === '<=') return left <= right
  if (op === '>') return left > right
  return left >= right
}

export function memoryTable(columns: string[], sourceRows: string[][]) {
  const rows = structuredClone(sourceRows)
  const receipts: EvalCall[] = []
  const validator = new Ajv2020({ strict: true, ownProperties: true })
  const filters = {
    type: 'array', maxItems: 6,
    items: {
      type: 'object', required: ['column', 'op', 'value'], additionalProperties: false,
      properties: {
        column: { type: 'string', enum: columns },
        op: { type: 'string', enum: ['=', 'contains', '<', '<=', '>', '>='] },
        value: { anyOf: [{ type: 'number' }, { type: 'string', maxLength: 200 }] },
      },
    },
  }
  const values = {
    type: 'object', minProperties: 1, additionalProperties: false,
    properties: Object.fromEntries(columns.map(name => [name, { type: 'string', maxLength: 300 }])),
  }

  function tool<T>(name: string, description: string, properties: Record<string, unknown>,
    run: (input: T) => unknown): EvalTool {
    const inputSchema = { type: 'object', required: Object.keys(properties), additionalProperties: false, properties }
    const validate = validator.compile<T>(inputSchema)
    return {
      name, description, inputSchema: structuredClone(inputSchema),
      execute(args) {
        if (!validate(args)) throw new Error('Invalid database tool arguments')
        const output = run(args)
        receipts.push(structuredClone({ name, args, output }))
        return output
      },
    }
  }

  function select(criteria: Filter[]) {
    return rows.filter(row => criteria.every(f => matches(row[columns.indexOf(f.column)], f)))
  }

  const read = tool<Query>('db_select',
    'Read one column. Use list for original text, count with * for matching rows, or min/max/sum/avg for numbers. ' +
    'Filters are ANDed. Use = or contains for case-insensitive matching and <, <=, >, >= for numbers. Up to 16 values.',
    {
      column: { type: 'string', enum: [...columns, '*'] },
      operation: { type: 'string', enum: ['list', 'count', 'min', 'max', 'sum', 'avg'] },
      filters,
    }, ({ operation, column, filters }) => {
      const selected = select(filters)
      if (operation === 'count') return { values: [selected.length], truncated: false }
      if (column === '*') throw new Error('Only count may use *')
      const items = selected.map(row => row[columns.indexOf(column)])
      if (operation === 'list') return { values: items.slice(0, 16), truncated: items.length > 16 }
      const numbers = items.map(cell).filter(v => typeof v === 'number')
      if (!numbers.length) return { values: [], truncated: false }
      const sum = numbers.reduce((a, b) => a + b, 0)
      const value = operation === 'sum' ? sum : operation === 'avg' ? sum / numbers.length
        : operation === 'min' ? Math.min(...numbers) : Math.max(...numbers)
      return { values: [value], truncated: false }
    })
  const insert = tool<Insert>('db_insert', 'Append one full record. Supply every column as text.',
    { values: { ...values, required: columns } }, ({ values }) => {
      rows.push(columns.map(name => values[name]))
      return { inserted: 1 }
    })
  const update = tool<Update>('db_update',
    'Set the supplied text fields for every row matching all filters. Other fields stay unchanged.',
    { values, filters: { ...filters, minItems: 1 } }, ({ values, filters }) => {
      const selected = select(filters)
      for (const row of selected) {
        for (const [name, value] of Object.entries(values)) row[columns.indexOf(name)] = value
      }
      return { matched: selected.length }
    })
  return { rows, receipts, tools: [read, insert, update] }
}
