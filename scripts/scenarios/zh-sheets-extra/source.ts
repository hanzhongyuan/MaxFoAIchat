import assert from 'node:assert/strict'
import { readData } from '../../evals/tables/source.ts'
import { sample as initial } from '../../evals/tables/index.ts'
import { sample as transfer } from '../../evals/tabletransfer/index.ts'
import { sample as discovery } from '../zh-table-discovery/cases.ts'
import { fingerprint } from '../../review/bridge.ts'
import type { Table } from '../sql-additional/query.ts'

export const excluded = [...initial, ...transfer, ...discovery.map(x => x.source),
  '626', '915', '941', '942', '949', '1078', '870', '924', '904', '921', '703', '1217']
const selection = [[1162, 168], [1219, 432], [1284, 159], [1223, 173],
  [1105, 86], [1060, 253], [1010, 528], [973, 211],
  [1205, 158], [1050, 162], [893, 136], [902, 183]] as const
const periods = new Map([[893, '2024年1月上旬'], [1050, '2024年1月中旬'],
  [902, '2024年1月下旬'], [1205, '2024年3月下旬']])
type Row = { id: string, table_id: string, context: { context_markdown: string }, question_list: string[],
  golden_answer_list: { 问题列表: { 最终答案: string[] }[] }[] }
type Grid = { header: string[], cells: string[][] }
function grid(row: Row): Grid {
  const [header, sep, ...cells] = row.context.context_markdown.split(/\r?\n/u)
    .filter(s => s.startsWith('|')).map(s => s.split('|').slice(1, -1).map(v => v.trim()))
  assert.ok(sep.every(s => /^-+$/u.test(s)) && cells.every(r => r.length === header.length))
  return { header, cells }
}
const num = (s: string) => {
  assert.match(s, /^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/u)
  return Number(s.replaceAll(',', '').replace('%', ''))
}
const stripSpace = (s: string) => s.replaceAll(/\s+/gu, '')
function prices(id: number, { cells }: Grid) {
  let category = ''
  const rows = cells.flatMap(([name, unit, price, change, percent]) => {
    if (!unit) {
      assert.ok(name.includes('、') && !price && !change && !percent)
      category = name.split('、')[1]
      return []
    }
    assert.ok(category)
    return [[periods.get(id)!, category, name, unit, num(price), num(change), num(percent)]]
  })
  assert.equal(rows.length, 50)
  return rows
}
function reshape(id: number, { header, cells }: Grid, market: Table): Table {
  if (periods.has(id)) return market
  switch (id) {
    case 1162:
      return { columns: ['年份', '季度', '月份', ...header.slice(1)], rows: cells.map(([date, ...values]) => {
        const [, year, month] = /^(\d+)年(\d+)月$/u.exec(date)!
        return [num(year), Math.ceil(num(month) / 3), num(month), ...values.map(num)]
      }) }
    case 1219:
      return { columns: header, rows: cells.map(([n, bank, name, type, amount, ...rest]) =>
        [num(n), bank, name, type, num(amount), ...rest.map(value => value || null)]) }
    case 1284:
      return { columns: ['行业', '营业收入(亿元)', '营业收入同比增长(%)', '营业成本(亿元)',
        '营业成本同比增长(%)', '利润总额(亿元)', '利润总额同比增长(%)'],
        rows: cells.slice(1).map(([name, ...rest]) => [name, ...rest.map(v => v === '(注1)' ? null : num(v))]) }
    case 1223:
      return { columns: header.slice(0, 4), rows: cells.slice(1).flatMap(r => [0, 4].map(i =>
        [stripSpace(r[i]), ...r.slice(i + 1, i + 4).map(num)])) }
    case 1105: {
      let years = header.slice(1)
      return { columns: ['年份', '指标', '数值'], rows: cells.flatMap(([key, ...values]) => {
        if (!key) { years = values; return [] }
        if (!values.some(Boolean)) return []
        return values.map((v, i) => [num(years[i].replace('∗', '')), key, v === '-' || v === '-2.' ? null : num(v)])
      }) }
    }
    case 1060:
      return { columns: ['代码', '简称', '市值(亿)', '年份', '类型', '营业收入(亿元)', '营业收入增速(%)',
        '归母净利润(亿元)', '归母净利润增速(%)', 'PE'], rows: cells.slice(1).flatMap(row =>
        cells[0].slice(3, 6).map((year, j) => [row[0], row[1], num(row[2]), 2000 + num(year.slice(0, 2)), year[2],
          ...[3, 6, 9, 12, 15].map(i => num(row[i + j]))])) }
    case 1010:
      return { columns: ['月份', ...cells[0].slice(1)], rows: cells.slice(1).map(([m, ...rest], i) => {
        assert.equal(m, ['八月', '九月', '十月', '十一月', '十二月'][i])
        return [8 + i, ...rest.map(num)]
      }) }
    case 973:
      return { columns: ['项目', '年份', '类型', '金额(百万元)'], rows: cells.flatMap(([key, ...values]) =>
        values.map((v, i) => [key, num(header[i + 1].slice(0, 4)), header[i + 1][4], num(v)])) }
    default: throw new Error('未登记原表')
  }
}

// A second path reads the original cells by position. For totals and means,
// use integer hundredths and round a single time, independent of SQLite.
const scaled = (s: string) => {
  const plain = s.replaceAll(',', '')
  assert.match(plain, /^\d+(?:\.\d{1,2})?$/u)
  const [whole, part = ''] = plain.split('.')
  return Number(whole + part.padEnd(2, '0'))
}
function total(values: string[], mean = false) {
  const sum = values.reduce((a, b) => a + scaled(b), 0), d = mean ? values.length : 1
  assert.ok(values.length && Number.isSafeInteger(sum * 2 + d))
  return Math.floor((sum * 2 + d) / (d * 2)) / 100
}
export const tidy = (text: string) => text.normalize('NFKC').replaceAll(/\s+/gu, '')
const sorted = (text: string[]) => text.map(tidy).sort()
export function recalculate(id: number, { cells }: Grid) {
  switch (id) {
    case 1162:
      assert.deepEqual(cells.map(r => r[0]), [...Array.from({ length: 12 }, (_, i) => '2023年' + (i + 1) + '月'), '2024年1月'])
      return [0, 3, 6, 9].map(start => total(cells.slice(start, start + 3).map(r => r[4]), true))
    case 1219:
      return Object.fromEntries([...new Set(cells.map(r => r[1]))].map(name =>
        [name, total(cells.filter(r => r[1] === name).map(r => r[4]))]))
    case 1284: {
      const negative = cells.filter(r => /^-\d/u.test(r[6]))
      return { 行业: sorted(negative.map(r => r[0])), 营业收入合计: total(negative.map(r => r[1])) }
    }
    case 1223: {
      const towns = [...cells.slice(1).map(r => r.slice(0, 4)), ...cells.slice(1).map(r => r.slice(4))]
      assert.equal(new Set(towns.map(r => r[0])).size, 70)
      const found = towns.filter(r => scaled(r[1]) < 9900).sort((a, b) => scaled(a[3]) - scaled(b[3]))
      assert.ok(scaled(found[0][3]) < scaled(found[1][3]))
      return { 城市: sorted(found.map(r => r[0])), 最低: tidy(found[0][0]) }
    }
    case 1105: return total(cells.find(r => r[0].startsWith('实际GDP'))!.slice(1, 4), true)
    case 1060: return total(cells.find(r => r[1] === '千禾味业')!.slice(4, 6), true)
    case 1010: return total(cells.slice(1).map(r => r[1]))
    case 973: return total(cells.find(r => r[0] === '营业利润')!.slice(1))
    case 1205: {
      const up = cells.filter(r => parseFloat(r[4]) > 1).sort((a, b) => scaled(b[2]) - scaled(a[2]))
      assert.ok(scaled(up[0][2]) > scaled(up[1][2]))
      return { 产品: sorted(up.map(r => r[0])), 最高: tidy(up[0][0]) }
    }
    case 1050:
      assert.ok(cells[0][0].endsWith('黑色金属') && cells[7][0].endsWith('有色金属'))
      return total(cells.slice(1, 7).map(r => r[2]), true)
    case 893: return cells.filter(r => parseFloat(r[4]) > 0).length
    case 902: return cells.filter(r => parseFloat(r[4]) === 0).length
    default: throw new Error('未登记题号')
  }
}
function normalize(id: number, labels: string[], cells: string[][]) {
  const numbers = () => labels.map(v => num(v.replace(/\s*(?:万元|亿元|百万元|元\/吨|股|种|%)$/u, '')))
  if (id === 1162) return numbers()
  if (id === 1219) {
    const keys = [...new Set(cells.map(r => r[1]))]
    assert.equal(keys.length, labels.length)
    const amounts = numbers()
    return Object.fromEntries(keys.map((k, i) => [k, amounts[i]]))
  }
  const list = sorted(labels.slice(0, -1)), last = labels.at(-1)!
  if (id === 1284) return { 行业: list, 营业收入合计: num(last.replace(/\s*亿元$/u, '')) }
  if (id === 1223) return { 城市: list, 最低: tidy(last) }
  if (id === 1205) return { 产品: list, 最高: tidy(last) }
  assert.equal(labels.length, 1)
  return numbers()[0]
}

export function sources() {
  const data = readData().toString('utf8')
  const lines = data.trimEnd().split('\n')
  function read(id: number): Row {
    const row = JSON.parse(lines[id - 1])
    assert.equal(row.id, String(id))
    return row
  }
  const seen = excluded.map(x => read(Number(x)))
  assert.equal(seen.length, 32)
  const all = selection.map(([sourceId, tableId], index) => {
    const row = read(sourceId)
    assert.equal(row.table_id, String(tableId))
    assert.equal(row.question_list.length, 1)
    assert.equal(row.golden_answer_list.length, 1)
    const question = row.question_list[0], markdown = row.context.context_markdown
    assert.ok(!seen.some(o => o.id === row.id || o.table_id === row.table_id || o.question_list.includes(question) ||
      o.context.context_markdown === markdown), '与既有样本或本组重复')
    seen.push(row)
    if (periods.has(sourceId)) assert.ok(markdown.includes(periods.get(sourceId)! + '流通领域'))
    const labels = row.golden_answer_list[0].问题列表.flatMap(r => r.最终答案)
    const raw = grid(row)
    const expected = normalize(sourceId, labels, raw.cells)
    assert.deepEqual(recalculate(sourceId, raw), expected, '独立复算与公开标注不同 ' + sourceId)
    return { id: 'q' + String(index + 1).padStart(2, '0'), desk: index % 4 + 1, sourceId, tableId,
      sourceDigest: fingerprint(lines[sourceId - 1]), question, raw, expected }
  })
  const market = { columns: ['时期', '类别', '产品名称', '单位', '本期价格(元)', '比上期价格涨跌(元)', '涨跌幅(%)'],
    rows: all.flatMap(r => periods.has(r.sourceId) ? prices(r.sourceId, r.raw) : []) }
  assert.equal(market.rows.length, 200)
  const selected = all.map(({ raw, ...row }) => {
    const table = reshape(row.sourceId, raw, market)
    assert.equal(new Set(table.columns).size, table.columns.length)
    assert.ok(table.rows.every(r => r.length === table.columns.length))
    return { ...row, table }
  })
  return { selected, sha256: fingerprint(data) }
}
export type Source = ReturnType<typeof sources>['selected'][number]
