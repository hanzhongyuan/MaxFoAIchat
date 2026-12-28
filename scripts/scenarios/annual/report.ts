import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

export const ledger = readFileSync(new URL('./ledger.csv', import.meta.url), 'utf8')
export const sourceName = '青禾文具季度明细.csv'
export const filename = '青禾文具2026双语年报.md'

const headings = {
  zh: '## 青禾文具 2026 年度经营简报（虚构）',
  en: '## Qinghe Stationery 2026 Annual Report (Fictional)',
}
const columns = {
  zh: ['期间', '营业收入（元）', '营业成本（元）', '毛利（元）'],
  en: ['Period', 'Revenue (CNY)', 'Cost of sales (CNY)', 'Gross profit (CNY)'],
}
const periods = {
  zh: ['一季度', '二季度', '三季度', '四季度', '全年'],
  en: ['Q1', 'Q2', 'Q3', 'Q4', 'Full year'],
}
type Language = keyof typeof periods

function format(language: Language) {
  return [
    '只返回 Markdown 正文，用下列标题和表头。标题下先用一句话概括哪个季度营业收入最高，季度用文字拼写，不含阿拉伯数字。',
    '其后给出一个五行数据表，每格金额以人民币元表示，须有两位小数，不用千位分隔符或货币符号。不要附带其他内容或代码围栏。',
    headings[language], '| ' + columns[language].join(' | ') + ' |', '| --- | ---: | ---: | ---: |',
    '首列依次为 ' + periods[language].join('、') + '。',
  ].join('\n')
}

export const assignment = '【本轮岗位 writer】小程，请为双语年报撰写中文部分。只依据所附的虚构季度明细，逐季计算毛利（营业收入减营业成本），并计算全年三列合计。省略内部批次。\n' + format('zh')
export function translationRequest(draft: string) {
  return '【本轮岗位 translator】晓衡，请仅把下列获准的年报摘录译成英文。保留原金额、单位和行序。\n' +
    format('en') + '\n\n获准摘录\n' + draft
}

function cents(value: string) {
  assert.match(value, /^(?:0|[1-9]\d{0,9})\.\d{2}$/, '金额须用元并保留两位小数')
  return Number(value.replace('.', ''))
}

// This particular public fixture has four unquoted records. Never treat model
// output, an annual total in the prompt, or the other language as the ledger.
function totals(csv: string) {
  const [header, ...lines] = csv.trimEnd().split(/\r?\n/)
  assert.equal(header, '季度,营业收入（元）,营业成本（元）,内部批次')
  assert.equal(lines.length, 4)
  const rows = lines.map((line, i) => {
    const fields = line.split(',')
    assert.equal(fields.length, 4)
    assert.equal(fields[0], periods.zh[i])
    const revenue = cents(fields[1]), cost = cents(fields[2])
    return [revenue, cost, revenue - cost]
  })
  const peak = rows.findIndex(r => r[0] === Math.max(...rows.map(line => line[0])))
  rows.push([0, 1, 2].map(column => rows.reduce((sum, row) => sum + row[column], 0)))
  return { rows, peak }
}

function cells(line: string) {
  assert.match(line, /^\|.*\|$/, '表格应保留首尾竖线')
  const values = line.slice(1, -1).split('|').map(cell => cell.trim())
  assert.equal(values.length, 4, '字段数量不符')
  return values
}

export function checkReport(text: string, language: Language, csv: string) {
  const { rows, peak } = totals(csv)
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  assert.equal(lines.length, 9, '只接受标题、摘要和完整季度表')
  assert.equal(lines[0], headings[language], '报告主体或年份不符')
  const summary = lines[1]
  assert.doesNotMatch(summary, /[\p{N}|<>]|QH-/u, '摘要中不得另列数字或内部批次')
  if (language === 'zh') {
    assert.match(summary, /收入/)
    assert.match(summary, /最高|居首|峰值|领先|居[第]?一|最多/)
    assert.doesNotMatch(summary, /最低|最少|垫底/)
    assert.ok(summary.includes(periods.zh[peak].replace('季度', '季')))
  } else {
    assert.match(summary, /revenue/i)
    assert.match(summary, /\b(highest|peak(?:ed)?|greatest|strongest|largest|most|led|topped)\b/i)
    assert.doesNotMatch(summary, /\p{Script=Han}|\b(lowest|least|weakest)\b/iu)
    assert.ok(summary.toLowerCase().includes(['first', 'second', 'third', 'fourth'][peak] + ' quarter'))
  }
  assert.deepEqual(cells(lines[2]), columns[language], '科目、列序或单位不符')
  assert.ok(cells(lines[3]).every(cell => /^:?-{3,}:?$/.test(cell)), '表头分隔行无效')
  return rows.map((expected, i) => {
    const [period, ...amounts] = cells(lines[4 + i])
    assert.equal(period, periods[language][i], '期间重复、错序或缺失')
    assert.deepEqual(amounts.map(cents), expected, language + ' ' + period + ' 与源表不符（单位为分）')
    return { period, revenue: amounts[0], cost: amounts[1], grossProfit: amounts[2] }
  })
}
