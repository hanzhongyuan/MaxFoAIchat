import { DatabaseSync } from 'node:sqlite'
import { Ajv2020 } from 'ajv/dist/2020.js'

const operations = ['list', 'count', 'min', 'max', 'sum', 'avg'] as const
const comparisons = ['=', '<', '>', '<=', '>='] as const
const limit = 16
type Cell = string | number
interface Query {
  column: string
  operation: typeof operations[number]
  filters: { column: string, op: typeof comparisons[number], value: Cell }[]
}

// WikiSQL numeric columns can contain thousands separators and ordinal forms like "7.".
export function cell(value: Cell): Cell {
  if (typeof value === 'number') return value
  const text = value.trim().replace(/[–−]/g, '-')
  if (/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?$/.test(text)) {
    const number = Number(text.replaceAll(',', ''))
    if (Number.isFinite(number)) return number
  }
  return text
}

export function openTable(columns: string[], rows: string[][]) {
  const inputSchema = {
    type: 'object', additionalProperties: false, required: ['operation', 'column', 'filters'],
    properties: {
      operation: { type: 'string', enum: operations },
      column: { type: 'string', enum: [...columns, '*'] },
      filters: {
        type: 'array', maxItems: 6,
        items: {
          type: 'object', additionalProperties: false, required: ['column', 'op', 'value'],
          properties: {
            column: { type: 'string', enum: columns },
            op: { type: 'string', enum: comparisons },
            value: { anyOf: [{ type: 'number' }, { type: 'string', maxLength: 120 }] },
          },
        },
      },
    },
  }
  const validate = new Ajv2020({ strict: true, ownProperties: true }).compile<Query>(inputSchema)
  // Neither source headers nor model strings become SQL identifiers.
  const names = columns.map((_, i) => 'c' + i)
  const column = (header: string) => names[columns.indexOf(header)]
  const numeric = (name: string) => `typeof(${name}) IN ('integer','real')`
  const db = new DatabaseSync(':memory:', { allowExtension: false })
  try {
    db.exec(`CREATE TABLE data (${names.map(n => n + ' ANY COLLATE NOCASE').join(',')}) STRICT`)
    const insert = db.prepare(`INSERT INTO data VALUES (${names.map(() => '?').join(',')})`)
    for (const row of rows) insert.run(...row.map(cell))
    db.exec('PRAGMA query_only=ON')
  } catch (error) {
    db.close()
    throw error
  }

  function select(args: Record<string, unknown>) {
    if (!validate(args) || (args.column === '*' && args.operation !== 'count')) {
      throw new Error('Invalid db_select arguments')
    }
    const values: Cell[] = []
    const predicates = args.filters.map(filter => {
      const key = column(filter.column)
      const value = cell(filter.value)
      values.push(value)
      if (filter.op === '=') return `${key} = ?`
      if (typeof value !== 'number') throw new Error('Ordering requires a number')
      return `${numeric(key)} AND ${key} ${filter.op} ?`
    })
    const key = column(args.column)
    let expression = key
    if (args.operation === 'count') expression = 'count(*)'
    else if (args.operation !== 'list') {
      expression = `${args.operation}(CASE WHEN ${numeric(key)} THEN ${key} END)`
    }
    const where = predicates.length ? ' WHERE ' + predicates.join(' AND ') : ''
    const result = db.prepare(`SELECT ${expression} AS value FROM data${where} LIMIT ?`)
      .all(...values, limit + 1)
    return {
      values: result.slice(0, limit).flatMap(row => row.value === null ? [] : [row.value as Cell]),
      truncated: result.length > limit,
    }
  }
  return { inputSchema, select, close: () => { if (db.isOpen) db.close() } }
}
