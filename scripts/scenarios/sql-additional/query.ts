import { DatabaseSync } from 'node:sqlite'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { EvalTool } from '../../evals/types.ts'

// Adapted from ../db-semantics/query.ts for nullable cells and ordered projections.
export type Cell = string | number | null
export type Table = { columns: string[], rows: Cell[][] }
const comparisons = ['=', '!=', '<', '>', '<=', '>='] as const
const operations = ['list', 'count', 'count_distinct', 'avg', 'sum', 'min', 'max'] as const
export type Query = {
  operation: typeof operations[number]
  column: string
  groupBy?: string[]
  filters: { column: string, op: typeof comparisons[number], value: string | number }[]
  orderBy?: { column: string, direction: 'asc' | 'desc' }
  limit?: number
  offset?: number
}
export type Output = { columns: string[], rows: Cell[][] }
const ajv = new Ajv2020({ strict: true, ownProperties: true })

/** Only generated identifiers and fixed SQL operators are interpolated. */
export function open({ columns, rows }: Table) {
  const field = { type: 'string', enum: columns }
  const inputSchema = {
    type: 'object', additionalProperties: false, required: ['operation', 'column', 'filters'],
    properties: {
      operation: { type: 'string', enum: operations },
      column: { type: 'string', enum: [...columns, '*'] },
      groupBy: { type: 'array', uniqueItems: true, maxItems: 3, items: field },
      orderBy: { type: 'object', additionalProperties: false, required: ['column', 'direction'],
        properties: { column: field, direction: { type: 'string', enum: ['asc', 'desc'] } } },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      offset: { type: 'integer', minimum: 0, maximum: 100 },
      filters: { type: 'array', maxItems: 4, items: {
        type: 'object', additionalProperties: false, required: ['column', 'op', 'value'],
        properties: { column: field, op: { type: 'string', enum: comparisons },
          value: { anyOf: [{ type: 'number' }, { type: 'string', maxLength: 128 }] } },
      } },
    },
  }
  const valid = ajv.compile<Query>(inputSchema)
  const names = columns.map((_, i) => 'c' + i)
  const key = (column: string) => names[columns.indexOf(column)]
  const db = new DatabaseSync(':memory:', { allowExtension: false })
  try {
    db.exec('CREATE TABLE data (' + names.map(n => n + ' ANY').join(',') + ') STRICT')
    const insert = db.prepare('INSERT INTO data VALUES (' + names.map(() => '?').join(',') + ')')
    for (const row of rows) insert.run(...row)
    db.exec('PRAGMA query_only=ON')
  } catch (error) {
    db.close()
    throw error
  }
  function execute(args: Record<string, unknown>): Output {
    if (!valid(args)) throw new Error('Invalid query')
    const { operation, column, groupBy = [], filters, orderBy, limit, offset } = args
    if ((orderBy || limit !== undefined || offset !== undefined) && operation !== 'list') throw new Error('Ordering requires list')
    const star = column === '*'
    if ((star && operation !== 'count' && operation !== 'list') || (operation === 'list' && groupBy.length)) {
      throw new Error('Invalid projection')
    }
    if (['avg', 'sum', 'min', 'max'].includes(operation) &&
      rows.some(row => row[columns.indexOf(column)] !== null && typeof row[columns.indexOf(column)] !== 'number')) {
      throw new Error('Numeric column required')
    }
    const expr = star ? '*' : key(column)
    const projection = operation === 'list' ? (star ? names : [expr]) :
      [...groupBy.map(key), operation === 'count_distinct' ? 'count(DISTINCT ' + expr + ')' : operation + '(' + expr + ')']
    const where = filters.map(f => key(f.column) + ' ' + f.op + ' ?').join(' AND ')
    const sql = 'SELECT ' + projection.map((x, i) => x + ' AS v' + i).join(',') + ' FROM data' +
      (where ? ' WHERE ' + where : '') + (groupBy.length ? ' GROUP BY ' + groupBy.map(key).join(',') : '') +
      (orderBy ? ' ORDER BY ' + key(orderBy.column) + (orderBy.direction === 'asc' ? ' ASC' : ' DESC') + ' NULLS LAST' : '') +
      ' LIMIT ? OFFSET ?'
    const result = db.prepare(sql).all(...filters.map(f => f.value), limit ?? -1, offset ?? 0)
    return {
      columns: operation === 'list' ? (star ? columns : [column]) : [...groupBy, 'value'],
      rows: result.map(row => projection.map((_, i) => row['v' + i] as Cell)),
    }
  }
  const tool: EvalTool = {
    name: 'query_table',
    description: '只读 SQL 查询本题数据表，可筛选、分组、计数、去重和求和或平均。list 查看一列或 * 全表，不能分组。' +
      'count 用 * 统计行数，count_distinct 统计指定列不同值的个数。聚合时可传 groupBy 分组列数组，最后一列为统计值。' +
      'filters 中条件同时成立，空数组表示不筛选。数字条件请用数值，文本须匹配原值。空值为 SQL NULL，count 指定列只计非空值。' +
      '仅 list 可用 orderBy 指定排序列和方向 asc 或 desc，空值置后。limit 为返回条数，offset 为跳过条数。默认返回全部。',
    inputSchema, execute,
  }
  return { tool, execute, close: () => db.close() }
}
