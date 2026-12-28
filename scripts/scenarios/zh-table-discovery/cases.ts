import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual as same } from 'node:util'
import { businessRef, validLookup, type EvalPacket, type EvalResult } from '../../evals/engine.ts'
import { buildCase, sample as original } from '../../evals/tables/index.ts'
import { readData, revision, select } from '../../evals/tables/source.ts'
import { sample as transfer } from '../../evals/tabletransfer/index.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'

export const suite = 'zh-table-discovery'
export const hash = (input: string | Uint8Array) => createHash('sha256').update(input).digest('hex')
export const sample = [
  { source: '957', task: '条件计数', unit: '个', places: 0 },
  { source: '988', task: '跨月单列均值', unit: '', places: 2 },
  { source: '1008', task: '分项占比', unit: '%', places: 2 },
  { source: '1087', task: '跨月日期差', unit: '天', places: 0 },
  { source: '1101', task: '含负数的跨年均值', unit: '%', places: 2 },
  { source: '1170', task: '同列两组差值', unit: '元', places: 2 },
] as const

// Reconstruct the labels using only the pinned Markdown cells. Keep all values
// in hundredths up to the final non-negative rational, rounding exactly once.
export function recompute(source: string, table: string) {
  const grid = table.split('\n').filter(line => line.startsWith('|')).map(line =>
    line.split('|').slice(1, -1).map(cell => cell.trim()))
  const rows = grid.slice(2)
  const one = (part: string) => {
    const match = rows.filter(row => row.some(cell => cell.includes(part)))
    assert.equal(match.length, 1)
    return match[0]
  }
  function scaled(text: string) {
    assert.match(text, /^-?\d+(?:\.\d{1,2})?$/u)
    const [whole, fraction = ''] = text.replace(/^-/, '').split('.')
    return Number(whole + fraction.padEnd(2, '0')) * (text.startsWith('-') ? -1 : 1)
  }
  function ratio(n: number, d: number) {
    assert.ok(Number.isSafeInteger(2 * n + d) && n >= 0 && Number.isSafeInteger(d) && d > 0)
    return Math.floor((2 * n + d) / (2 * d))
  }
  switch (source) {
    case '957': return rows.filter(row => row[2].split('&#10;').includes('Fast R-CNN')).length * 100
    case '988':
    case '1101': {
      const column = source === '988' ? 1 : 2
      assert.equal(rows.length, 13)
      return ratio(rows.reduce((sum, row) => sum + scaled(row[column]), 0), rows.length)
    }
    case '1008': return ratio(scaled(one('汽车类')[1]) * 10_000, scaled(one('社会消费品零售总额')[1]))
    case '1087': return (Date.parse(one('地平线完成')[2]) - Date.parse(one('车路云政策')[2])) / 86_400_000 * 100
    case '1170': return scaled(one('私营企业')[3]) - scaled(one('国有控股企业')[3])
    default: throw new Error('未登记题号')
  }
}

export function load() {
  const data = readData()
  const seen = [...original, ...transfer].map(id => select(data, id))
  const desks = sample.map(({ source, task, unit, places }, i) => {
    const row = select(data, source)
    const { table, tableId, question, expected } = row
    assert.ok(!seen.some(other => other.id === source || other.tableId === tableId ||
      other.table === table || other.question === question), '与旧样本或本组选题重复')
    seen.push(row)
    const label = expected.slice(0, expected.length - unit.length).trim()
    assert.ok(expected.endsWith(unit) && /^\d+(?:\.\d{1,2})?$/u.test(label))
    const [whole, fraction = ''] = label.split('.')
    assert.equal(recompute(source, table), Number(whole + fraction.padEnd(2, '0')), '原表重算不符')
    const id = 'desk-' + String(i + 1).padStart(2, '0')
    const scenario = buildCase({ ...row, id, unit, places })
    scenario.prompt = scenario.prompt.replace('请先调用 read_table 读取本题表格。', '请通过可用工具读取本题表格后作答。')
    assert.ok(!/read_table|find_tool/u.test(scenario.prompt))
    return { id, task, scenario, table, meta: { id, source, tableId, task, unit, places, promptDigest: hash(scenario.prompt) } }
  })
  const files = ['./cases.ts', './run.ts', '../../evals/tables/source.ts', '../../evals/tables/index.ts',
    '../../evals/tabletransfer/index.ts', '../../evals/engine.ts', '../../wait-for-reply.ts']
  const plan = {
    suite, revision, cacheDigest: hash(data), excluded: [...original, ...transfer], encoder: embeddingInfo(),
    samples: desks.map(d => d.meta), deliveryMode: 'discover', attemptsPerQuestion: 1,
    limits: { models: 12, tools: 48, activeMs: 1_200_000 },
    fileDigests: Object.fromEntries(files.map(file => [file, hash(readFileSync(new URL(file, import.meta.url)))])),
  }
  return { desks, plan }
}

export type Desk = ReturnType<typeof load>['desks'][number]
export type Packet = Pick<EvalPacket, 'messages' | 'tools'>
export function grade(desk: Desk, result: EvalResult, packets: Packet[]) {
  const { trace, answer, turns } = result
  const ref = businessRef('read_table')
  const lookups = trace.filter(call => call.kind === 'catalog')
  const business = trace.filter(call => call.kind === 'business')
  const names = new Map([[ref, 'read_table']])
  const query = trace.findIndex(call => call.kind === 'catalog' && typeof call.args.query === 'string' &&
    Array.isArray(call.output) && call.output.some(item => item.ref === ref))
  const select = trace.findIndex(call => call.kind === 'catalog' && call.args.ref === ref)
  const read = trace.findIndex(call => call.kind === 'business')
  const menus = packets.map(p => p.tools.map(t => t.function.name))
  const visible = packets.findIndex(p => p.messages.some(m => m.role === 'tool' &&
    same(JSON.parse(m.content).output, { table: desk.table })))
  const checks = {
    first: same(menus[0], ['find_tool']) && same(packets[0]?.messages, [{ role: 'user', content: desk.scenario.prompt }]),
    search: query >= 0 && select > query && read > select && lookups.every(call => validLookup(call, names)),
    read: business.length === 1 && business[0].ref === ref && business[0].status === 'succeeded' &&
      !!business[0].operationId && business[0].receipt === business[0].operationId &&
      same(business[0].args, {}) && same(business[0].output, { table: desk.table }),
    delivered: visible > 0 && menus[visible - 1].includes('read_table') && turns === packets.length &&
      trace.length === lookups.length + business.length,
    numeric: result.score.passed && !!result.businessScore?.passed && /^[+-]?\d+(?:\.\d+)?$/u.test(answer.trim()),
  }
  const failed = Object.entries(checks).filter(([, pass]) => !pass).map(([name]) => name)
  const operations = trace.map(({ operationId, name, status, args, receipt }) => ({
    operationId, name, status, mode: name === 'find_tool' ? ('query' in args ? 'query' : 'ref') : 'read', receipt,
  }))
  return {
    id: desk.id, task: desk.task, passed: !failed.length, failed, checks,
    turns, calls: trace.length, queries: lookups.filter(c => 'query' in c.args).length,
    loads: lookups.filter(c => 'ref' in c.args).length, reads: business.length,
    bytes: packets.reduce((sum, packet) => sum + Buffer.byteLength(JSON.stringify(packet)), 0),
    menus, tableVisibleTurn: visible < 0 ? null : visible + 1, operations,
  }
}

export function summarize(results: ReturnType<typeof grade>[]) {
  const sum = (key: 'turns' | 'calls' | 'queries' | 'loads' | 'reads' | 'bytes') => results.reduce((s, r) => s + r[key], 0)
  return {
    suite, count: results.length, passed: results.filter(row => row.passed).length,
    failed: results.filter(row => !row.passed).map(row => ({ id: row.id, checks: row.failed })),
    turns: sum('turns'), calls: sum('calls'), queries: sum('queries'), loads: sum('loads'),
    reads: sum('reads'), bytes: sum('bytes'),
    rows: results.map(({ id, task, passed, failed, turns, calls, queries, loads, reads, bytes }) =>
      ({ id, task, passed, failed, turns, calls, queries, loads, reads, bytes })),
  }
}
