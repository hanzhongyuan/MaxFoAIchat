import { isDeepStrictEqual as same } from 'node:util'
import type { EvalCase } from '../../evals/types.ts'
import type { Item } from './source.ts'
import { open, type Query, type Output } from './query.ts'

function sameFilters(a: Query['filters'], b: Query['filters']) {
  return a.length === b.length && b.every(filter => a.some(value => same(filter, value)))
}
function supports(item: Item, query: Query, output: Output) {
  const { sourceId, reference, expected } = item
  const { operation, column, filters } = query
  if (query.groupBy?.length) return false
  if (reference.operation === 'list') {
    if (operation !== 'list' || !same(query.orderBy, reference.orderBy) || query.limit !== reference.limit ||
      (query.offset ?? 0) !== (reference.offset ?? 0) || !sameFilters(filters, reference.filters)) return false
    const index = output.columns.indexOf(reference.column)
    return index >= 0 && same(output.rows.map(r => r[index]), Array.isArray(expected) ? expected : [expected])
  }
  if (!same(output.rows, [[expected]]) || !['count', 'count_distinct'].includes(operation)) return false
  if (sourceId === '904') {
    const exercised = ['本期行权数量', '本期行权金额']
    const positive = filters.filter(f => exercised.includes(f.column) && f.op === '>' && f.value === 0)
    if (!sameFilters(filters.filter(f => !positive.includes(f)), reference.filters)) return false
    if (operation === 'count_distinct') return column === '授予对象类别' && positive.length > 0
    return exercised.includes(column) || (positive.length > 0 && ['*', '授予对象类别'].includes(column))
  }
  if (!sameFilters(filters, reference.filters)) return false
  if (sourceId === '924') return column === 'Defence' || (operation === 'count' && column === '*')
  if (sourceId === '921') return operation === 'count' && column === reference.column
  return column === reference.column
}

export function scenario(item: Item): EvalCase {
  const db = open(item.table)
  const receipts: { args: Query, output: Output }[] = []
  return {
    id: item.id, prompt: item.prompt,
    tools: [{ ...db.tool, execute(args) {
      const output = db.execute(args)
      receipts.push(structuredClone({ args: args as Query, output }))
      return output
    } }],
    score(answer, trace) {
      let parsed: unknown
      try { parsed = JSON.parse(answer) } catch { /* An unparseable reply stays unmatched. */ }
      const observed = trace.filter(t => t.name === db.tool.name && 'status' in t && t.status === 'succeeded' &&
        'receipt' in t && 'operationId' in t && !!t.receipt && t.receipt === t.operationId)
        .map(({ args, output }) => ({ args, output }))
      const authentic = receipts.length > 0 && same(receipts, observed)
      const queryMatch = authentic && receipts.some(r => supports(item, r.args, r.output))
      const answerMatch = same(parsed, item.expected)
      return { passed: queryMatch && answerMatch, reason: !authentic ? 'missing_or_inconsistent_receipts'
        : !queryMatch ? 'query_mismatch' : !answerMatch ? 'answer_mismatch' : 'matched', details: { answerMatch, queryMatch } }
    },
    close: db.close,
  }
}
