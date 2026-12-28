import assert from 'node:assert/strict'
import { sample as initial } from '../../evals/tables/index.ts'
import { sample as transfer } from '../../evals/tabletransfer/index.ts'
import { readData } from '../../evals/tables/source.ts'
import { fingerprint } from '../../review/bridge.ts'
import type { Query, Table } from './query.ts'

const previous = [...initial, ...transfer, '957', '988', '1008', '1087', '1101', '1170',
  '626', '915', '941', '942', '949', '1078']
const selection = [['870', '43'], ['924', '569'], ['904', '506'], ['921', '286'], ['703', '571'], ['1217', '608']]
const number = (s: string) => {
  if (!s || s === '-' || s === '–') return null
  assert.match(s, /^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u)
  return Number(s.replaceAll(',', ''))
}
const filter = (column: string, value: string, op: '=' | '!=' = '=') => ({ column, op, value })
type Problem = { table: Table, reference: Query, computed: number | string[], notes?: string }

// Compute a second answer from original Markdown cells without executing a reference query.
function parse(id: string, markdown: string): Problem {
  const [header, rule, ...raw] = markdown.split(/\r?\n/u).filter(x => x.startsWith('|'))
    .map(x => x.split('|').slice(1, -1).map(c => c.trim()))
  assert.ok(rule.every(x => /^-+$/u.test(x)) && raw.every(r => r.length === header.length))
  if (id === '870') {
    const start = raw.findIndex(r => r[0] === '大行' && r[1] !== '')
    const end = raw.findIndex((r, i) => i > start && r[0] !== '')
    assert.ok(start >= 0 && end > start)
    const computed = raw.slice(start, end).filter(r => r[6] === '0.6%').length
    let kind = ''
    const rows = raw.map(([type, bank, before, after, released, spread, pct]) =>
      [kind = type || kind, bank || null, before, after, number(released), number(spread), pct])
    return { table: { columns: ['银行类别', '银行名称', ...header.slice(2)], rows }, computed,
      notes: '百分比按原表保留为带百分号的文本。分类汇总行的银行名称为空。',
      reference: { operation: 'count', column: '银行名称', filters: [filter('银行类别', '大行'), filter('利润贡献率', '0.6%')] } }
  }
  if (id === '924') {
    const start = raw.findIndex(r => r[0] === 'DPO' && r[1] === 'BeaverTails')
    const end = raw.findIndex((r, i) => i > start && !!(r[0] || r[1]))
    assert.ok(start >= 0 && end > start)
    const computed = new Set(raw.slice(start, end).map(r => r[2])).size
    let attack = '', dataset = ''
    const rows = raw.map(([a, d, name, ...values]) => [attack = a || attack, dataset = d || dataset, name, ...values.map(number)])
    return { table: { columns: header, rows }, computed, reference: { operation: 'count_distinct', column: 'Defence',
      filters: [filter('Attack', 'DPO'), filter('Dataset', 'BeaverTails')] } }
  }
  if (id === '904') {
    const [sub, ...data] = raw
    let title = ''
    const columns = [header[0], ...header.slice(1).map((s, i) => (title = s || title) + sub[i + 1])]
    const rows = data.map(([name, ...rest]) => [name, ...rest.map(number)])
    assert.equal(data.at(-1)![0], '合计')
    const computed = data.slice(0, -1).filter(row => /^\d/u.test(row[3]) && /^\d/u.test(row[4])).length
    return { table: { columns, rows }, computed, notes: '原表短横线转为空值，合计行保留。',
      reference: { operation: 'count', column: '本期行权数量', filters: [filter('授予对象类别', '合计', '!=')] } }
  }
  if (id === '921') {
    const target = raw.filter(r => r[0] === '收到的税费返还')
    assert.equal(target.length, 1)
    const computed = target.filter(r => r[header.indexOf('2023年半年度')].trim()).length
    const rows = raw.map(([name, note, a, b]) => [name, note || null, number(a), number(b)])
    return { table: { columns: header, rows }, computed, notes: '原表空白单元格保留为空值。',
      reference: { operation: 'count', column: '2023年半年度', filters: [filter('项目', '收到的税费返还')] } }
  }
  if (id === '703') {
    const rows = raw.map(([name, a, b, ...extra]) => [name, number(a), number(b), ...extra])
    const computed = raw.toSorted((a, b) => parseFloat(b[2]) - parseFloat(a[2])).slice(0, 2).map(r => r[0])
    return { table: { columns: header, rows }, computed,
      reference: { operation: 'list', column: 'Community', filters: [], orderBy: { column: 'Med(s)diff', direction: 'desc' }, limit: 2 } }
  }
  assert.equal(id, '1217')
  const rows = raw.map(([name, ...rest]) => [name, ...rest.map(number)])
  assert.deepEqual(raw.slice(-2).map(r => r[0]), ['Avg.', 'human'])
  const ranked = raw.slice(0, -2).toSorted((a, b) => parseFloat(b[3]) - parseFloat(a[3]))
  assert.ok(Number(ranked[0][3]) > Number(ranked[1][3]) && Number(ranked[1][3]) > Number(ranked[2][3]))
  return { table: { columns: header, rows }, computed: [ranked[1][0], ranked[1][2]],
    reference: { operation: 'list', column: '(near, near)', filters: [filter('Task Partition', 'Avg.', '!='),
      filter('Task Partition', 'human', '!=')], orderBy: { column: '(far, far)', direction: 'desc' }, offset: 1, limit: 1 } }
}

export function items() {
  const lines = readData().toString().trimEnd().split('\n')
  const seen = previous.map(id => JSON.parse(lines[Number(id) - 1]))
  return selection.map(([sourceId, tableId], index) => {
    const line = lines[Number(sourceId) - 1], row = JSON.parse(line)
    assert.equal(row.id, sourceId)
    assert.equal(row.table_id, tableId)
    assert.equal(row.question_list.length, 1)
    assert.equal(row.golden_answer_list.length, 1)
    const question: string = row.question_list[0]
    assert.ok(!seen.some(r => r.id === sourceId || r.table_id === tableId ||
      r.question_list.includes(question) || r.context.context_markdown === row.context.context_markdown))
    seen.push(row)
    const { table, reference, computed, notes } = parse(sourceId, row.context.context_markdown)
    assert.equal(new Set(table.columns).size, table.columns.length)
    assert.ok(table.rows.every(r => r.length === table.columns.length))
    const labels: string[] = row.golden_answer_list[0].问题列表.flatMap((r: { 最终答案: string[] }) => r.最终答案)
    const normalized = typeof computed === 'number' ? Number(labels.join().replace(/[家种个项]$/u, '')) : labels
    assert.deepEqual(computed, normalized, '原表独立复算与原标注不符')
    const expected = sourceId === '1217' ? Number(labels[1]) : normalized
    const instructions = reference.operation === 'list'
      ? '请用一条排序查询直接返回题目要求的名次和字段，限定排序范围和返回条数。'
      : '请用一条计数查询直接取得答案，筛选条件须覆盖题目指定范围。'
    const prompt = [question, '使用本题只读数据表，可先查看记录。' + instructions, notes,
      Array.isArray(expected) ? '仅回复按题意排序的 JSON 字符串数组。' : '仅回复单个 JSON 数值，不带单位或解释。']
      .filter(Boolean).join('\n')
    return { id: 'q' + String(index + 1).padStart(2, '0'), sourceId, tableId, prompt, table, reference, expected,
      sourceDigest: fingerprint(line), recomputed: computed, labels }
  })
}
export type Item = ReturnType<typeof items>[number]
