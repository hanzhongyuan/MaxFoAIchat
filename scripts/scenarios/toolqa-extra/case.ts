import assert from 'node:assert/strict'
import { isDeepStrictEqual as same } from 'node:util'
import { businessRef, type EvalResult } from '../../evals/engine.ts'
import type { EvalCase } from '../../evals/types.ts'
import type { Rule, Selection } from './source.ts'

const columns = ['high','low','close','volume','spread','close_delta','intraday_pct']
const operations = ['min','max','sum','count_positive']
const string = { type: 'string', minLength: 1, maxLength: 64 }
const schema = (properties: Record<string, unknown>) =>
  ({ type: 'object', required: Object.keys(properties), properties, additionalProperties: false })
type Column = Rule['column']
type Operation = Rule['operation']
type Trace = EvalResult['trace'][number]

export function fixture(selection: Selection) {
  const { qid, question, start, end, days, rule, answer: target } = selection
  const range = { start, end }
  const width = Math.min(128, Math.ceil(days.length / 3))
  const blocks = Array.from({ length: Math.ceil(days.length / width) }, (_, j) => {
    const from = j * width, to = Math.min(from + width, days.length)
    return { block: 'D' + days[from].date, first: days[from].date, last: days[to-1].date, rows: to - from }
  })
  const index = { ...range, currency: 'USD', rows: days.length, blocks }
  function summarize(j: number, column: Column, operation: Operation) {
    const first = j * width
    const values = days.slice(first, first + width).flatMap((d,k) => {
      const prev = days[first + k - 1]
      if (column === 'close_delta' && !prev) return []
      const value = column === 'spread' ? d.high - d.low :
        column === 'close_delta' ? d.close - prev.close :
        column === 'intraday_pct' ? 100 * (d.close - d.open) / d.open : d[column]
      return [{ date: d.date, value }]
    })
    const divisor = column === 'volume' || column === 'intraday_pct' ? 1 : 100
    const base = { block: blocks[j].block, column, operation, count: values.length }
    if (operation === 'count_positive') return { ...base, value: values.filter(v => v.value > 0).length }
    if (operation === 'sum') return { ...base, value: values.reduce((a,v) => a + v.value, 0) / divisor }
    const best = values.reduce((a,b) => (operation === 'max' ? b.value > a.value : b.value < a.value) ? b : a)
    return { ...base, value: best.value / divisor, date: best.date }
  }
  const expected = blocks.map(({block},j) => ({
    args: { block, column: rule.column, operation: rule.operation },
    output: summarize(j, rule.column, rule.operation),
  }))
  const values = expected.map(e => e.output.value)
  const total = values.reduce((a,x) => a+x,0)
  const best = rule.operation === 'min' ? Math.min(...values) : Math.max(...values)
  const winner = expected[values.indexOf(best)].output
  const avg = (total / days.length).toFixed(1)
  const price = best.toFixed(2).replace(/0$/, '')
  const calculated = rule.operation === 'sum' ? avg + (rule.column === 'volume' ? '' : rule.column === 'close' ? ' USD' : '%') :
    rule.operation === 'count_positive' ? String(total) :
    rule.column === 'high' || rule.column === 'low' ? price + ' USD' : 'date' in winner ? winner.date : undefined
  assert.equal(calculated, target, qid + ' differs from the official answer')
  let opened = false
  const read = new Set<string>()
  const task: EvalCase = {
    id: qid,
    prompt: question + '\n\nUse open_coffee_table with both dates inclusive. Then call summarize_coffee_block for every returned block, ' +
      'choosing the column and operation appropriate to the question. For averages use sums and observation counts. ' +
      'You may request several blocks in a single turn. Use only the table results. ' + rule.format,
    tools: [{
      name: 'open_coffee_table',
      description: 'List blocks in the historical coffee table. Supply the two YYYY-MM-DD dates exactly as in the question. Both endpoints included.',
      inputSchema: schema({ start: string, end: string }),
      execute(args) {
        if (!same(args, range)) return { error: 'Use the question’s exact interval.' }
        opened = true
        return structuredClone(index)
      },
    }, {
      name: 'summarize_coffee_block',
      description: 'Aggregate one listed coffee block. Use high, low, close or volume for raw data. ' +
        'spread = daily high minus low. close_delta = close minus preceding trading close, including across block boundaries, omitting the first day of the interval. ' +
        'intraday_pct = 100 * (close - open) / open. min/max return value and date. sum returns total and count. count_positive counts values > 0.',
      inputSchema: schema({ block: string, column: { type: 'string', enum: columns }, operation: { type: 'string', enum: operations } }),
      execute({block, column, operation}) {
        if (!opened) return { error: 'First open the table.' }
        const j = blocks.findIndex(b => b.block === block)
        if (j < 0) return { error: 'Use a listed block.' }
        const output = summarize(j, column as Column, operation as Operation)
        if (column === rule.column && operation === rule.operation) read.add(blocks[j].block)
        return output
      },
    }],
    score(answer, trace) {
      const calls = (trace as Trace[]).filter(c => c.kind === 'business' && c.status === 'succeeded' &&
        !!c.operationId && c.receipt === c.operationId && c.ref === businessRef(c.name))
      const first = calls.findIndex(c => c.name === 'open_coffee_table' && same(c.args, range) && same(c.output, index))
      if (!opened || first < 0) return { passed: false, reason: 'missing_interval' }
      const later = calls.slice(first + 1)
      const missing = expected.filter(e => !read.has(e.args.block) || !later.some(c =>
        c.name === 'summarize_coffee_block' && same(c.args,e.args) && same(c.output,e.output)))
      if (missing.length) return { passed: false, reason: 'missing_block_evidence', details: { missing: missing.map(e => e.args.block) } }
      const passed = answer.trim() === target
      return { passed, reason: passed ? 'evidence_and_answer_match' : 'wrong_answer_or_format' }
    },
  }
  return { task, index, expected }
}
