import assert from 'node:assert/strict'
import { cases } from './cases.ts'

// Offline arithmetic cross-check only. This code is never imported by run.ts
// and cannot influence any request, answer or score.
type Row = Record<string, string>
const sum = (xs: number[]) => xs.reduce((n, x) => n + x, 0)
const latest = (rows: Row[], by: string, date = '日期') =>
  rows.filter(r => !rows.some(other => other[by] === r[by] && other[date] > r[date]))
const minutes = (s: string) => {
  const [hours, mins] = s.split(':').map(Number)
  return hours * 60 + mins
}
function compute(template: string, csv: string, update: boolean) {
  const [, header, ...data] = csv.split('\n')
  const keys = header.split(',')
  const rows: Row[] = data.map(line => {
    const cells = line.split(',')
    assert.equal(cells.length, keys.length)
    return Object.fromEntries(keys.map((key, i) => [key, cells[i]]))
  })
  const ids = (rs: Row[]) => rs.map(r => r[keys[0]])
  if (template === 'assistant') {
    const rs = rows.filter(r => r.日期 === '03-14' && r.场馆 === '东馆' && r.餐次 === '午餐' && r.状态 === '已核验')
    const value = sum(rs.map(r => +r.发出 - +r.退回))
    return { ids: ids(rs), value, extra: { owner: update ? 'C17' : null, ok: update ? value > 42 : value >= 40 } }
  }
  if (template === 'planning') {
    const available = rows.filter(r => r.姓名 === '陈梨' && r.日期 === '2027-04-08' && r.空闲确认 === '是')
    const windows = available.map(r => {
      const slots = [r]
      let end = r.止
      for (;;) {
        const next = available.find(s => s.棚号 === r.棚号 && s.起 === end)
        if (!next) break
        assert.ok(next.止 > end)
        slots.push(next)
        end = next.止
      }
      return { slots, value: minutes(end) - minutes(r.起), start: r.起, room: r.棚号 }
    }).sort((a, b) => b.value - a.value || minutes(a.start) - minutes(b.start))
    const { slots, value, room, start } = windows[0]
    return { ids: ids(rows.filter(r => slots.includes(r))), value, extra: { room, start, ok: value >= 85 + (update ? 5 : 0) } }
  }
  if (template === 'memory') {
    const active = latest(rows.filter(r => r.确认人 === '陆青' && r.项目 === '秋岚' &&
      r.日期 <= (update ? '05-22' : '05-20') && r.范围 === '长期'), '栏目')
    const keep = active.filter(r => r.动作 === '启用')
    const value = sum(keep.map(r => +r.上限字数))
    const revoked = ids(active.filter(r => r.动作 === '撤销'))
    return { ids: ids(keep), value, extra: { revoked, ok: update ? value < 450 : value <= 500 } }
  }
  if (template === 'knowledge') {
    const rs = latest(rows.filter(r => r.馆 === '蓝湾' && r.状态 === '正式' && r.生效日 <= '2027-06-10'), '类型', '生效日')
    const value = sum(rs.map(r => (r.类型 === '收据' ? 37 : 18) * +r.每张扫描页数))
    const books = update ? Math.ceil(value / 30) : null
    return { ids: ids(rs), value, extra: { books, ok: books === null ? value <= 70 : value <= 95 && books <= 4 } }
  }
  if (template === 'experience') {
    const valid = latest(rows.filter(r => r.负责人 === '桑宁' && r.方法 === '双检' && r.来源 === '客户' &&
      r.日期 >= '07-01' && r.日期 <= (update ? '07-16' : '07-15')), '订单')
    const passed = valid.filter(r => r.结论 === '合格')
    const saved = passed.map(r => (+r.原每人分钟 - +r.现每人分钟) * +r.人数)
    const value = sum(saved)
    const failed = ids(valid.filter(r => r.结论 === '不合格'))
    return { ids: ids(passed), value, extra: { failed, ok: saved.length >= 2 && value > 0 && (!update || saved.every(n => n > 0)) } }
  }
  assert.equal(template, 'audit')
  const deficit = (r: Row) => +r.应交 - +r.实交 - +r.已批免交
  const rs = rows.filter(r => r.库 === '北库' && r.经手人 === '邵然' && r.日期 === '2027-08-03' && r.签字 === '是' && deficit(r) > 0)
  const value = sum(rs.map(deficit)), max = Math.max(...rs.map(deficit))
  return { ids: ids(rs), value, extra: { max, ok: update ? max < 4 : value <= 5, follow: update ? null : 'Z46' } }
}
for (const item of cases) {
  for (const t of [0, 1]) {
    const { ask, ...reference } = item.keys[t]
    const computed = compute(item.template, item.csv[t], !!t)
    assert.deepEqual(computed, reference)
    console.log(item.template, t + 1, JSON.stringify(computed))
  }
}
