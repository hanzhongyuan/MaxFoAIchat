import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { realpathSync } from 'node:fs'
import { isDeepStrictEqual as same } from 'node:util'
import { fingerprint } from '../../review/bridge.ts'
import type { EvalPacket } from '../../evals/engine.ts'
import { readData, select } from '../../evals/tables/source.ts'
import { decode, snapshot, type Witness } from '../zh-table-discovery/run.ts'
import type { Table, Query, Cell, Output } from '../sql-additional/query.ts'
import { sources } from './source.ts'
import { answerMatches } from './cases.ts'

// Recompute the actual worksheet requests without SQLite, including previews.
// Only this cross-engine check tolerates floating point aggregate noise.
function compare(a: Cell, b: Cell) {
  if (a === b) return 0
  if (a === null || b === null) return a === null ? 1 : -1
  if (typeof a !== typeof b) return typeof a === 'number' ? -1 : 1
  return a < b ? -1 : 1
}
function inspect(table: Table, q: Query, output: Output) {
  const get = (row: Cell[], key: string) => row[table.columns.indexOf(key)]
  let selected = table.rows.filter(row => q.filters.every(filter => {
    const v = get(row, filter.column)
    if (v === null) return false
    const n = compare(v, filter.value)
    return { '=': n === 0, '!=': n !== 0, '<': n < 0, '<=': n <= 0, '>': n > 0, '>=': n >= 0 }[filter.op]
  }))
  const n = selected.length
  if (q.operation === 'list') {
    if (q.orderBy) {
      const { column, direction } = q.orderBy
      selected = selected.toSorted((a, b) => {
        const x = get(a, column), y = get(b, column)
        return compare(x, y) * (direction === 'desc' && x !== null && y !== null ? -1 : 1)
      })
    }
    const offset = q.offset ?? 0
    const rows = selected.slice(offset, offset + (q.limit ?? n))
    const columns = q.column === '*' ? table.columns : [q.column]
    assert.deepEqual(output, { columns, rows: rows.map(row => columns.map(c => get(row, c))) })
    return n
  }
  const keys = q.groupBy ?? []
  const groups = new Map<string, Cell[][]>()
  if (!keys.length) groups.set('[]', [])
  for (const row of selected) {
    const key = JSON.stringify(keys.map(k => get(row, k)))
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(row)
  }
  assert.deepEqual(output.columns, [...keys, 'value'])
  assert.equal(output.rows.length, groups.size)
  for (const row of output.rows) {
    const key = JSON.stringify(row.slice(0, -1))
    const rows = groups.get(key)
    assert.ok(rows)
    groups.delete(key)
    const values = rows.map(r => q.column === '*' ? 1 : get(r, q.column)).filter(v => v !== null)
    const numbers = values.map(Number)
    const sum = numbers.reduce((s, x) => s + x, 0)
    const value = { count: values.length, count_distinct: new Set(values).size,
      sum: values.length ? sum : null, avg: values.length ? sum / values.length : null,
      min: values.length ? Math.min(...numbers) : null, max: values.length ? Math.max(...numbers) : null }[q.operation]
    const sql = row.at(-1)
    assert.ok(same(sql, value) || (typeof sql === 'number' && typeof value === 'number' &&
      Math.abs(sql - value) <= 1e-9))
  }
  return n
}

const run = process.argv[2]
assert.match(run, /^run-[A-Za-z0-9_-]{6}$/u)
const root = resolve('artifacts/zh-sheets-extra', run)
assert.equal(realpathSync.native(root), root)
const read = (...path: string[]) => JSON.parse(snapshot(join(root, ...path)).toString('utf8'))
const { selected } = sources()
const report = read('summary.json')
let audited = 0, attempts = 0
const rows = selected.map((item, index) => {
  const { id } = item
  const { score, witnesses, operations } = read('results', id + '.json')
  assert.deepEqual(score, report.rows[index])
  const path = join(root, 'local', id)
  const trace: string[] = []
  let answer = '', cursor = 0
  for (const [i, witness] of (witnesses as Witness[]).entries()) {
    const request = snapshot(join(path, 'requests', witness.name))
    assert.equal(fingerprint(request.toString()), witness.request)
    if (!witness.reply) continue
    const data = snapshot(join(path, 'answers', witness.name))
    assert.equal(fingerprint(data.toString()), witness.reply)
    const reply = decode(data)
    if ('answer' in reply) {
      assert.equal(i + 1, witnesses.length)
      answer = reply.answer
      continue
    }
    const next = witnesses[i + 1]
    if (!next) {
      assert.equal(score.passed, false)
      continue
    }
    const packet: EvalPacket = read('local', id, 'requests', next.name)
    for (const [j, call] of reply.calls.entries()) {
      const operation = operations[cursor++]
      assert.equal(operation.name, call.name)
      if (call.name !== 'query_table') continue
      attempts++
      const returned = packet.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_' + (i + 1) + '_' + j)
      assert.ok(returned)
      const result = JSON.parse(returned.content)
      if (result.status !== 'succeeded') {
        trace.push('failed')
        continue
      }
      assert.equal(result.receipt, operation.operationId)
      assert.equal(result.receipt, operation.receipt)
      const q = call.args as Query
      const n = inspect(item.table, q, result.output)
      trace.push(q.operation + '(' + n + ')')
      audited++
    }
  }
  const answerOk = answerMatches(answer, item.expected)
  assert.equal(answerOk, score.checks.answer)
  return { id, sourceId: item.sourceId, selected: trace.join(' / '), answerOk, queryOk: score.checks.query,
    failed: score.failed.join(',') }
})
assert.equal(attempts, report.totals.queries)
console.table(rows)
console.log('单独复算成功查询', audited, '/', attempts, '题数', rows.length)

// Hold every non-time filter fixed to measure the impact of omitting the period.
const market = selected.find(s => s.sourceId === 1205)!.table.rows
const largest = market.filter(r => Number(r[6]) > 1).sort((a, b) => Number(b[4]) - Number(a[4]))
const steel = market.filter(r => r[1] === '黑色金属')
const omitted = {
  items: largest.length, top: largest[0][2],
  steelMean: Math.round(steel.reduce((s, r) => s + Math.round(Number(r[4]) * 100), 0) / steel.length) / 100,
  up: market.filter(r => Number(r[6]) > 0).length,
  flat: market.filter(r => r[6] === 0).length,
}
assert.deepEqual(omitted, { items: 23, top: '电解铜（1#）', steelMean: 4110.2, up: 65, flat: 14 })
console.log('价格表漏掉时期条件的结果', omitted)

// Diagnose two denominator/precision choices without changing the sample.
const raw = readData()
const cells = (id: string) => select(raw, id).table.split(/\r?\n/u)
  .filter(s => s.startsWith('|')).slice(2).map(s => s.split('|').slice(1, -1).map(t => t.trim()))
for (const id of ['893', '902']) {
  const products = cells(id).filter(r => r[1])
  const count = (c: number) => products.filter(r => id === '893' ? Number(r[c]) > 0 : Number(r[c]) === 0).length
  assert.deepEqual([count(3), count(4)], id === '893' ? [15, 14] : [3, 6])
  console.log(id, '按变动金额', count(3), '按涨跌幅', count(4))
}
const purchase = cells('1093').find(r => r[0] === 'NANDFlash晶圆')!
const hundredths = [1, 3, 5, 7].map(i => Number(purchase[i].replace(/[,.]/gu, ''))).reduce((a, b) => a + b, 0)
assert.equal(hundredths / 400, 141142.865)
const annual = Math.round(2 * hundredths / 7) / 100
assert.equal(annual, Number(select(raw, '1093').expected.replace(/,|万元/gu, '')))
console.log('未入选 1093，四期等权', hundredths / 400, '按三年半年化', annual)
