import assert from 'node:assert/strict'
import { isDeepStrictEqual as same } from 'node:util'
import { loadLines } from '../../evals/dbbench/source.ts'
import { sample as seen } from '../../evals/tables/index.ts'
import { sample as transfer } from '../../evals/tabletransfer/index.ts'
import { readData, select } from '../../evals/tables/source.ts'
import type { EvalCase } from '../../evals/types.ts'
import { fingerprint } from '../../review/bridge.ts'
import { open, type Query, type Table, type Output } from './query.ts'

const selection = [['626', '610'], ['915', '566'], ['941', '537'], ['942', '541'], ['949', '613'], ['1078', '576']]
const prior = [...seen, ...transfer, '957', '988', '1008', '1087', '1101', '1170']
type Key = number | Record<string, Record<string, number>>
type Label = { 问题: string, 最终答案: string[] }
type Item = {
  id: string, sourceId: string, tableId: string, prompt: string, table: Table, expected: Key,
  reference: Query, sourceDigest: string,
}

/** Exclude the two remaining read-only DBBench rows before opening any responder queue. */
export function exclusions() {
  const data = loadLines().map(line => JSON.parse(line))
  const used = [5, 8, 10, 11, 15, 17, 19, 20, 6, 31, 3, 47, 7, 25, 50, 9, 2, 4, 13, 14, 16, 18]
  const remaining = data.flatMap(({ type }, i) => used.includes(i + 1) || ['INSERT', 'UPDATE'].includes(type[0]) ? [] : [i + 1])
  assert.deepEqual(remaining, [1, 12])
  const dates: string[][] = data[0].table.table_info.rows
  const areas: string[][] = data[11].table.table_info.rows
  const top = (rows: string[][]) => rows[0].slice(1, 3)
  const numeric = (r: string[]) => Number(r[2].replaceAll(',', ''))
  const missing = dates.filter(row => row[3] === 'August 15, 2000')
  const byNumber = top(areas.toSorted((a, b) => numeric(b) - numeric(a)))
  const byText = top(areas.toSorted((a, b) => a[2] < b[2] ? 1 : a[2] > b[2] ? -1 : 0))
  assert.equal(missing.length, 0)
  assert.notEqual(byNumber[0], data[11].label[0])
  return [
    { line: 1, rows: dates.length, matchCount: missing.length, label: data[0].label },
    { line: 12, type: data[11].table.table_info.columns[2].type, storedAs: typeof areas[0][2],
      byNumber, byText, label: data[11].label },
  ]
}

function sourceTable(id: string, markdown: string) {
  const [header, separator, ...raw] = markdown.split(/\r?\n/u).filter(row => row.startsWith('|'))
    .map(row => row.split('|').slice(1, -1).map(x => x.trim()))
  assert.ok(separator.every(value => /^-+$/u.test(value)) && raw.every(row => row.length === header.length))
  const number = (s: string) => { assert.match(s, /^\d+(?:\.\d+)?$/u); return Number(s) }
  let table: Table, reference: Query, computed: Key
  if (id === '626') {
    table = { columns: header, rows: raw.map(([llm, level, a, b, c, total, pct]) =>
      [llm, level, number(a), number(b), number(c), number(total), pct]) }
    const answer: Exclude<Key, number> = {}
    for (const [llm, level, a, b, c, total] of raw) {
      const group = answer[llm] ??= {}
      assert.equal(group[level], undefined)
      group[level] = number(a) + number(b) + number(c)
      assert.equal(group[level], number(total))
    }
    computed = answer
    reference = { operation: 'sum', column: 'Total', groupBy: ['LLM', 'Level'], filters: [] }
  } else if (id === '915' || id === '1078') {
    // Preserve both header levels and separate all means and deviations, in percentage points.
    const [subheader, ...data] = raw
    let current = ''
    const fields = header.slice(1).map((label, i) => (current = label || current) + ' / ' + subheader[i + 1])
    if (id === '915') {
      const columns = [header[0], ...fields.flatMap(field => [field + ' mean', field + ' sd'])]
      table = { columns, rows: data.map(([model, ...values]) => [model, ...values.flatMap(s => s.split('±').map(number))]) }
      computed = data.filter(row => number(row[4].split('±')[0]) < 20).length
      reference = { operation: 'count', column: '*', filters: [{ column: 'Authority Bias / Bias Index(%) mean', op: '<', value: 20 }] }
    } else {
      table = { columns: [header[0], ...fields], rows: data.map(([name, ...rest]) => [name, ...rest.map(number)]) }
      const hundredths = data.map(row => { assert.match(row[3], /^0\.\d\d$/u); return Number(row[3].slice(2)) })
      computed = hundredths.reduce((a, b) => a + b) / (100 * data.length)
      reference = { operation: 'avg', column: 'Acceptability / Gemini', filters: [] }
    }
  } else if (id === '941') {
    const gamma = header.slice(1).map(s => number(s.replace(/^γ=\s*/u, '')))
    table = { columns: [header[0], 'γ', 'Value'], rows: raw.flatMap(([metric, ...values]) =>
      values.map((value, i) => [metric, gamma[i], value])) }
    computed = new Set(gamma).size
    reference = { operation: 'count_distinct', column: 'γ', filters: [] }
  } else if (id === '942') {
    table = { columns: header, rows: raw }
    assert.ok(raw.every(row => ['✓', '×'].includes(row[1])))
    computed = raw.length - raw.filter(row => row[1] === '×').length
    reference = { operation: 'count', column: '*', filters: [{ column: 'Multi-Agent', op: '=', value: '✓' }] }
  } else {
    assert.equal(id, '949')
    table = { columns: header, rows: raw.map(([model, ...rest]) => [model, ...rest.map(number)]) }
    computed = raw.filter(row => number(row[5]) < 25).length
    reference = { operation: 'count', column: '*', filters: [{ column: 'SciQ', op: '<', value: 25 }] }
  }
  assert.ok(table.rows.every(row => row.length === table.columns.length))
  assert.equal(new Set(table.columns).size, table.columns.length)
  return { table, computed, reference }
}

function original(labels: Label[]): Key {
  if (labels.length === 1) {
    assert.equal(labels[0].最终答案.length, 1)
    const [value] = labels[0].最终答案
    assert.match(value, /^\d+(?:\.\d+)?个?$/u)
    return Number(value.replace(/个$/u, ''))
  }
  const key: Exclude<Key, number> = {}
  for (const label of labels) {
    const llm = label.问题.split('在不同难度级别下')[0]
    assert.ok(!key[llm])
    const group: Record<string, number> = key[llm] = {}
    for (const text of label.最终答案) {
      const match = /^(Easy|Medium|Hard): (\d+)$/u.exec(text)
      assert.ok(match)
      group[match[1].toLowerCase()] = Number(match[2])
    }
  }
  return key
}

export function items(): Item[] {
  const data = readData()
  const used = prior.map(id => select(data, id))
  const lines = data.toString('utf8').split('\n')
  return selection.map(([sourceId, tableId], index) => {
    const line = lines[Number(sourceId) - 1]
    const row = JSON.parse(line)
    assert.equal(row.id, sourceId)
    assert.equal(row.table_id, tableId)
    assert.equal(row.context.table_language, '英文')
    assert.equal(row.question_list.length, 1)
    assert.equal(row.golden_answer_list.length, 1)
    const [question] = row.question_list
    const markdown = row.context.context_markdown
    assert.ok(!used.some(r => r.id === sourceId || r.tableId === tableId || r.table === markdown || r.question === question))
    used.push({ id: sourceId, tableId, table: markdown, question, expected: '' })
    const expected = original(row.golden_answer_list[0].问题列表)
    const { table, computed, reference } = sourceTable(sourceId, markdown)
    assert.deepEqual(computed, expected, '原表独立复算与原标注不符')
    const prompt = [question, '请使用本题只读数据表。可先查看记录，最后用一条聚合查询直接取得所需统计值及全部分组（如有）。须使用题目指定的条件及指标。',
      typeof expected === 'number' ? '仅回复单个 JSON 数值，不带单位或解释。' :
        '仅回复嵌套 JSON 对象，外层键为 LLM 名称，内层键为原表难度名称，值为数值。'].join('\n')
    return { id: 'q' + String(index + 1).padStart(2, '0'), sourceId, tableId, prompt, table, expected,
      reference, sourceDigest: fingerprint(line) }
  })
}

function evidence(item: Item, query: Query, result: Output) {
  const { reference, expected } = item
  if (!same(query.filters, reference.filters) || !same([...(query.groupBy ?? [])].sort(), [...(reference.groupBy ?? [])].sort())) return false
  if (reference.operation === 'count') {
    if (query.operation !== 'count' && !(query.operation === 'count_distinct' && query.column === item.table.columns[0])) return false
  } else if (query.operation !== reference.operation || query.column !== reference.column) return false
  if (typeof expected === 'number') {
    return result.rows.length === 1 && Math.abs(Number(result.rows[0][0]) - expected) < 1e-12
  }
  const grouped: Exclude<Key, number> = {}
  for (const row of result.rows) {
    const llm = String(row[result.columns.indexOf('LLM')]), level = String(row[result.columns.indexOf('Level')])
    const group = grouped[llm] ??= {}
    if (group[level] !== undefined) return false
    group[level] = Number(row.at(-1))
  }
  return same(grouped, expected)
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
      try { parsed = JSON.parse(answer) } catch { /* A non-JSON answer never matches. */ }
      const observed = trace.filter(t => t.name === db.tool.name && 'status' in t && t.status === 'succeeded' &&
        'receipt' in t && 'operationId' in t && !!t.receipt && t.receipt === t.operationId)
        .map(({ args, output }) => ({ args, output }))
      const authentic = receipts.length > 0 && same(receipts, observed)
      const queryMatch = authentic && receipts.some(r => evidence(item, r.args, r.output))
      const answerMatch = same(parsed, item.expected)
      return { passed: queryMatch && answerMatch, reason: !authentic ? 'missing_or_inconsistent_receipts'
        : !queryMatch ? 'query_mismatch' : !answerMatch ? 'answer_mismatch' : 'matched', details: { answerMatch, queryMatch } }
    },
    close: db.close,
  }
}
