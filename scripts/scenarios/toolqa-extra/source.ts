import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, history, normalize, output } from './history.ts'

const origin = 'https://github.com/night-chen/ToolQA/blob/acf55534d6dcd81df84df7b5d01ebdd14508367a/'
export const sources = [
  { name: 'coffee-hard.jsonl', url: origin + 'data/questions/hard/coffee-hard.jsonl',
    bytes: 19502, sha256: 'b77e1a6adacdb99eb1b25e045f7976f74b83780fa75c481439913941376c8f53' },
  { name: 'hard_coffee.ipynb', url: origin + 'dataset_generation/hard_questions/hard_coffee.ipynb',
    bytes: 48618, sha256: '35e833522aab866bca0fcd03ffe8ecd13083b0c998892c5fd7e6e591fa226049' },
  { name: 'jihli-coffee.csv', url: 'https://github.com/jihli/Time-Series-Analysis-Coffee-Price-Prediction-Between-2000-and-2022/blob/435beebc7018a3a5871b0bad21460cb2471fee4e/coffee.csv',
    bytes: 251145, sha256: '0d8fb40767fcc5cc437689eb49c76c14a5a8899806931b09e14f5376c049f051' },
]
export function pinned(index: number) {
  const spec = sources[index], path = join(output, 'sources', spec.name)
  const file = readFileSync(path)
  assert.equal(file.length, spec.bytes)
  assert.equal(digest(path), spec.sha256)
  return file.toString('utf8').trimEnd().split(/\r?\n/)
}

type Question = { qid: string, question: string, answer: string }
export const rules = [
  { family: 0, column: 'high', operation: 'max', format: 'Return the price and USD. Keep at least one decimal place and omit only redundant hundredths.' },
  { family: 1, column: 'low', operation: 'min', format: 'Return the price and USD. Keep at least one decimal place and omit only redundant hundredths.' },
  { family: 2, column: 'close', operation: 'sum', format: 'Use the mean of daily closing prices. Return one decimal place, a space and USD.' },
  { family: 5, column: 'spread', operation: 'max', format: 'Compare daily high minus low. Return only the date in YYYY-MM-DD format.' },
  { family: 6, column: 'volume', operation: 'sum', format: 'Return only the mean volume with one decimal place.' },
  { family: 7, column: 'close_delta', operation: 'max', format: 'Compare consecutive closing prices within the range by absolute price increase (today minus previous trading day, signed). Return only the date in YYYY-MM-DD format.' },
  { family: 8, column: 'close_delta', operation: 'count_positive', format: 'Compare consecutive closing prices within the range, excluding the first day. Return only the integer count.' },
  { family: 12, column: 'intraday_pct', operation: 'sum', format: 'Take the arithmetic mean of each day’s percentage change from open to close. Round only the final result to one decimal place and append % without a space.' },
] as const
export type Rule = typeof rules[number]
export type Day = { date: string, open: number, high: number, low: number, close: number, volume: number }
export interface Selection extends Question {
  rule: Rule
  start: string
  end: string
  days: Day[]
}

export function select() {
  const { prior, ids, keys } = history()
  const rows: Question[] = pinned(0).map(s => JSON.parse(s))
  pinned(1) // Check the source of the definitions, never execute the notebook.
  const [header, ...lines] = pinned(2)
  assert.equal(header, 'Date,Open,High,Low,Close,Volume,Currency')
  assert.equal(rows.length, 130)
  const records = lines.map(line => {
    const [date, o, h, l, c, v, currency] = line.split(',')
    assert.equal(currency, 'USD')
    const [open, high, low, close] = [o,h,l,c].map(s => {
      assert.match(s, /^\d+(?:\.\d{1,2})?$/)
      return Math.round(Number(s) * 100)
    })
    assert.ok(open > 0 && high >= low && low > 0 && Number.isSafeInteger(Number(v)))
    return { date, open, high, low, close, volume: Number(v) }
  })
  assert.equal(records.length, 5683)
  assert.equal(records.at(-1)!.date, '2022-06-03')
  assert.ok(records.every((r,i) => !i || records[i-1].date < r.date))
  const byDate = new Map(records.map((d, i) => [d.date, i]))
  const chosen = rules.map(rule => {
    const candidates: Selection[] = []
    for (const row of rows) {
      if (Math.floor(Number(row.qid.slice(-4)) / 10) !== rule.family || ids.includes(row.qid) || keys.has(normalize(row.question))) continue
      const [start, end] = row.question.match(/\d{4}-\d{2}-\d{2}/g)!
      if (!byDate.has(start) || !byDate.has(end)) continue
      const days = records.slice(byDate.get(start), byDate.get(end)! + 1)
      assert.ok(days.length >= 3)
      candidates.push({ ...row, start, end, days, rule })
    }
    candidates.sort((a,b) => a.days.length - b.days.length || a.qid.localeCompare(b.qid))
    const chosen = candidates[0]
    keys.add(normalize(chosen.question))
    return chosen
  })
  assert.deepEqual(chosen.map(r => r.qid.slice(-4)), ['0007','0014','0029','0058','0064','0074','0083','0128'])
  assert.equal(new Set(chosen.map(q => normalize(q.question))).size, 8)
  return { chosen, prior, excluded: ids }
}
