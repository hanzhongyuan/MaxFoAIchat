import assert from 'node:assert/strict'
import { isDeepStrictEqual as same } from 'node:util'
import type { EvalCase } from '../../evals/types.ts'
import { open, type Output, type Query } from '../sql-additional/query.ts'
import { tidy, type Source } from './source.ts'

type Filter = Query['filters'][number]
const f = (column: string, value: string | number, op: Filter['op'] = '='): Filter => ({ column, op, value })
const bounds = (key: string, lo: number, hi: number) => [f(key, lo, '>='), f(key, hi, '<=')]
const query = (operation: Query['operation'], column: string, filters: Filter[], extra: Partial<Query> = {}): Query =>
  ({ operation, column, filters, ...extra })
const grouped = (operation: 'avg' | 'sum', column: string, by: string, filters: Filter[] = []) =>
  query(operation, column, filters, { groupBy: [by] })
const ordered = (column: string, by: string, direction: 'asc' | 'desc', filters: Filter[]) =>
  query('list', column, filters, { orderBy: { column: by, direction } })
const range = '查询中需同时使用 >= 和 <= 明确限定数字起止值，包含两端。'
const market = '多期数据合并，时期为原题中的完整中文时间文本。百分数 1 表示 1%。'
const scalar = '仅回复一个 JSON 数值，不带单位。'
const avg = '用一条求平均查询，' + scalar + '按十进制四舍五入至小数点后两位，末尾零可省略。'

export function prepare(source: Source) {
  const instructions = (note: string, ...reference: Query[]) => ({
    ...source, reference,
    prompt: [source.question, '使用本题只读数据表，可先预览。查询本身须体现题目指定的筛选、分组或排序条件。', note,
      '最终只交 JSON，不加解释、代码框或千位分隔符。'].join('\n'),
  })
  switch (source.sourceId) {
    case 1162:
      return instructions('用一条按季度分组的平均值查询，按第一至第四季度依次回复 JSON 数值数组。各项保留两位小数，末尾零可省略。',
        grouped('avg', '主要原材料购进价格', '季度', [f('年份', 2023)]))
    case 1219:
      return instructions('用一条分组求和查询，涵盖所有记录。仅回复 JSON 对象，各键为机构全称，值为金额数值，单位万元。',
        grouped('sum', '金额(万元)', '签约机构'))
    case 1284: {
      const filters = [f('利润总额同比增长(%)', 0, '<')]
      return instructions('无同比的单元格为空。用相同筛选条件分别查询名单和求和。仅回复 JSON 对象，键“行业”为全部名称的数组，键“营业收入合计”为亿元数值，保留一位小数。名单顺序不限。',
        query('list', '行业', filters), query('sum', '营业收入(亿元)', filters))
    }
    case 1223:
      return instructions('请用一条按1-2月平均指数升序排列的筛选查询返回全部符合条件的城市。仅回复 JSON 对象，键“城市”为完整城市名数组，键“最低”为单个城市名，名单顺序不限。',
        ordered('城市', '1-2月平均', 'asc', [f('环比', 99, '<')]))
    case 1105:
      return instructions('年份为数字，指标名称沿用原表，2020年有一处残缺值按空值处理。以百分数数值作答。' + range + avg,
        query('avg', '数值', [f('指标', '实际GDP(同比，%)'), ...bounds('年份', 2011, 2013)]))
    case 1060:
      return instructions('按简称和年份查询，年份为四位整数。金额单位亿元。' + range + avg,
        query('avg', '营业收入(亿元)', [f('简称', '千禾味业'), ...bounds('年份', 2024, 2025)]))
    case 1010:
      return instructions('用一条求和查询，月份为数字，单位股。' + range + scalar,
        query('sum', '回購股數', bounds('月份', 8, 12)))
    case 973:
      return instructions('用一条求和查询，包括区间内实际和预测数据。年份为四位整数，单位百万元。' + range + scalar,
        query('sum', '金额(百万元)', [f('项目', '营业利润'), ...bounds('年份', 2022, 2026)]))
    case 1205:
      return instructions(market + '请用一条筛选查询按本期价格降序返回全部符合条件的产品。仅回复 JSON 对象，键“产品”为产品全名数组（含规格），键“最高”为单个产品全名，名单顺序不限。',
        ordered('产品名称', '本期价格(元)', 'desc', [f('时期', '2024年3月下旬'), f('涨跌幅(%)', 1, '>')]))
    case 1050:
      return instructions(market + '按本期价格求均值，单位元/吨。' + avg,
        query('avg', '本期价格(元)', [f('时期', '2024年1月中旬'), f('类别', '黑色金属')]))
    case 893:
      return instructions(market + '按公布的涨跌幅列判断涨跌，用一条计数查询。' + scalar,
        query('count', '*', [f('时期', '2024年1月上旬'), f('涨跌幅(%)', 0, '>')]))
    case 902:
      return instructions(market + '按公布的涨跌幅列判断持平，用一条计数查询。' + scalar,
        query('count', '*', [f('时期', '2024年1月下旬'), f('涨跌幅(%)', 0)]))
    default: throw new Error('未登记查询')
  }
}
export type Item = ReturnType<typeof prepare>
type Executed = { args: Query, output: Output }
function fieldsEqual(actual: unknown, expected: unknown) {
  if (same(actual, expected)) return true
  if (typeof actual === 'string' && typeof expected === 'string') return tidy(actual) === expected
  if (Array.isArray(expected) && expected.every(v => typeof v === 'string') &&
      Array.isArray(actual) && actual.every(v => typeof v === 'string')) return same(actual.map(tidy).sort(), expected)
  return false
}
export function answerMatches(text: string, expected: unknown) {
  let value: unknown
  try { value = JSON.parse(text) } catch { return false }
  if (Array.isArray(expected) || typeof expected !== 'object' || expected === null) return same(value, expected)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return same(Object.keys(value).sort(), Object.keys(expected).sort()) &&
    Object.entries(expected).every(([key, v]) => fieldsEqual((value as Record<string, unknown>)[key], v))
}

// Reconcile the SQL reference with independently computed labels before a run.
export function verifyReference(item: Item, outputs: Output[]) {
  const rows = outputs[0].rows
  const list = rows.map(row => row[0])
  const round = (v: unknown) => {
    assert.equal(typeof v, 'number')
    // Keep SQL floating point error well below half a hundredth.
    return Math.round((Number(v) + 1e-9) * 100) / 100
  }
  let value: unknown
  switch (item.sourceId) {
    case 1162:
      assert.deepEqual(list, [1, 2, 3, 4])
      value = rows.map(r => round(r[1]))
      break
    case 1219: value = Object.fromEntries(rows.map(row => [row[0], row[1]])); break
    case 1284: value = { 行业: list, 营业收入合计: round(outputs[1].rows[0][0]) }; break
    case 1223: value = { 城市: list, 最低: list[0] }; break
    case 1205: value = { 产品: list, 最高: list[0] }; break
    default:
      assert.equal(rows.length, 1)
      value = round(rows[0][0])
  }
  assert.ok(answerMatches(JSON.stringify(value), item.expected), 'SQL 与原表复算不符 ' + item.sourceId)
}

function matches(item: Item, { args, output }: Executed, q: Query, expected: Output) {
  if (args.operation !== q.operation || !same(args.groupBy ?? [], q.groupBy ?? []) || !same(args.orderBy, q.orderBy) ||
    args.filters.length !== q.filters.length || !q.filters.every(f => args.filters.some(other => same(f, other)))) return false
  if (q.operation === 'list') {
    const index = output.columns.indexOf(q.column)
    return index >= 0 && same(output.rows.map(r => [r[index]]), expected.rows)
  }
  // Both price tables have one fully populated row per product and period.
  const counting = q.operation === 'count' && (args.column === '*' || item.table.columns.includes(args.column))
  return (args.column === q.column || counting) && same(output, expected)
}
export function scenario(item: Item): EvalCase {
  const db = open(item.table)
  const receipts: Executed[] = []
  const referenceDB = open(item.table)
  let expected: Output[]
  try { expected = item.reference.map(q => referenceDB.execute(q)) }
  finally { referenceDB.close() }
  return {
    id: item.id, prompt: item.prompt,
    tools: [{ ...db.tool, execute(args) {
      const output = db.execute(args)
      receipts.push(structuredClone({ args: args as Query, output }))
      return output
    } }],
    score(answer, trace) {
      const ledger = trace.filter(t => t.name === db.tool.name && 'status' in t && t.status === 'succeeded' &&
        'receipt' in t && 'operationId' in t && !!t.receipt && t.receipt === t.operationId)
        .map(({ args, output }) => ({ args, output }))
      const authentic = receipts.length > 0 && same(ledger, receipts)
      const queryMatch = authentic && item.reference.every((q, i) => receipts.some(r => matches(item, r, q, expected[i])))
      const answerMatch = answerMatches(answer, item.expected)
      return { passed: queryMatch && answerMatch, details: { authentic, queryMatch, answerMatch },
        reason: !authentic ? 'receipts' : !queryMatch ? 'query' : !answerMatch ? 'answer' : 'matched' }
    },
    close: db.close,
  }
}
