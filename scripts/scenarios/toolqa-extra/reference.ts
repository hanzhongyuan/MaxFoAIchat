import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { pinned } from './source.ts'

// An independent, whole-interval computation. Window functions precede the block
// filter so the first date of a new block still has its actual predecessor.
const reference = {
  '0007': ['high', 'max', 'high', 'price'],
  '0014': ['low', 'min', 'low', 'price'],
  '0029': ['close', 'sum', 'close', 'meanPrice'],
  '0058': ['spread', 'max', 'round(high - low, 2)', 'date'],
  '0064': ['volume', 'sum', 'volume', 'meanVolume'],
  '0074': ['close_delta', 'max', 'round(close - lag(close) over (order by day), 2)', 'date'],
  '0083': ['close_delta', 'count_positive', 'round(close - lag(close) over (order by day), 2)', 'count'],
  '0128': ['intraday_pct', 'sum', '(close / open - 1.0) * 100.0', 'meanPercent'],
} as const

export function crosscheck(id: string, question: string) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('create table prices(day text primary key, open real, high real, low real, close real, volume integer) strict')
    const insert = db.prepare('insert into prices values(?,?,?,?,?,?)')
    const [start, end] = question.match(/\d{4}-\d{2}-\d{2}/g)!
    for (const line of pinned(2).slice(1)) {
      const [day,o,h,l,c,v] = line.split(',')
      if (day >= start && day <= end) insert.run(day,+o,+h,+l,+c,+v)
    }
    const [column, operation, expression, format] = reference[id.slice(-4) as keyof typeof reference]
    db.exec('create view points as select day, ' + expression + ' as x from prices')
    const dates = db.prepare('select day from prices order by day').all().map(x => String(x.day))
    assert.equal(dates[0],start)
    assert.equal(dates.at(-1),end)
    const direction = operation === 'min' ? 'asc' : 'desc'
    const rows = (first: string, last: string) => {
      const result = db.prepare('select count(x) as n,sum(x) as total,avg(x) as mean,sum(x > 0) as positives ' +
        'from points where day between ? and ?').get(first,last)!
      const top = db.prepare('select day,x from points where day between ? and ? and x is not null order by x ' +
        direction + ', day asc limit 2').all(first,last)
      return { count: Number(result.n), mean: Number(result.mean), sum: Number(result.total), positives: Number(result.positives),
        date: String(top[0].day), best: Number(top[0].x), unique: top[0].x !== top[1]?.x }
    }
    const whole = rows(start,end)
    if (format === 'date') assert.ok(whole.unique)
    const label = format === 'price' ? whole.best.toFixed(2).replace(/0$/, '') + ' USD' :
      format === 'date' ? whole.date : format === 'count' ? String(whole.positives) :
      whole.mean.toFixed(1) + (format === 'meanPrice' ? ' USD' : format === 'meanPercent' ? '%' : '')
    const width = Math.min(128, Math.ceil(dates.length / 3))
    const blocks = []
    for (let i = 0; i < dates.length; i += width) {
      const slice = dates.slice(i,i + width)
      const first = slice[0], last = slice.at(-1)!, block = 'D' + first
      const part = rows(first,last)
      const value = operation === 'sum' ? part.sum : operation === 'count_positive' ? part.positives : part.best
      blocks.push({
        info: { block, first, last, rows: slice.length }, args: { block, column, operation },
        value, count: part.count, date: operation === 'min' || operation === 'max' ? part.date : undefined,
      })
    }
    const index = { start, end, currency: 'USD', rows: dates.length, blocks: blocks.map(b => b.info) }
    assert.equal(blocks.reduce((s,b) => s+b.count,0), whole.count)
    return { label, dates, index, blocks, observations: whole.count }
  } finally {
    db.close()
  }
}
