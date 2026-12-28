import assert from 'node:assert/strict'
import test from 'node:test'
import { runEvaluation } from '../scripts/evals/engine.ts'
import { cases } from '../scripts/evals/strictflow/index.ts'
import type { EvalCall } from '../scripts/evals/types.ts'
import { cases as legacy } from '../scripts/evals/workflows/index.ts'
import { ids, load } from '../scripts/evals/workflows/source.ts'

const { scenarios, reminders } = load()
const time = (day: number, hour: number) => Date.UTC(2024, 2, day, hour) / 1000
const now = time(9, 12), yesterday = time(8, 0), end = time(9, 0) - 1
const clock = { name: 'get_current_timestamp', args: {} }
const filter = (args: Record<string, unknown>) => ({ name: 'search_reminder', args })
const period = (from: number, to: number) =>
  filter({ reminder_timestamp_lowerbound: from, reminder_timestamp_upperbound: to })
const newest = filter({ creation_timestamp_lowerbound: yesterday })
const upcoming = filter({ reminder_timestamp_lowerbound: now })
const convert = (day: number) => ({
  name: 'datetime_info_to_timestamp', args: { year: 2024, month: 3, day, hour: 17, minute: 0, second: 0 },
})
const entries = reminders.map(({ reminder_id, content, due }) => ({ reminder_id, content, reminder_timestamp: now + due }))
const row = entries.toSorted((a, b) => a.reminder_timestamp - b.reminder_timestamp).find(r => r.reminder_timestamp > now)!
const byId = { reminder_id: row.reminder_id }
const postpone = { name: 'modify_reminder', args: { ...byId, reminder_timestamp: time(10, 17) } }
const cancel = { name: 'remove_reminder', args: byId }
const add = (day: number) => ({
  name: 'add_reminder', args: { content: 'Buy chocolate milk', reminder_timestamp: time(day, 17) },
})
const low = { name: 'get_low_battery_mode_status', args: {} }
const disable = { name: 'set_low_battery_mode_status', args: { on: false } }
const readWifi = { name: 'get_wifi_status', args: {} }
const wifi = { name: 'set_wifi_status', args: { on: true } }

// Host-only reference checks. No model, queue, historical artifacts or official score reports.
const scripts: EvalCall[][] = [
  [low, readWifi, disable, wifi],
  [low, disable, { name: 'get_cellular_service_status', args: {} }, { name: 'set_cellular_service_status', args: { on: true } }],
  [clock, period(time(8, 12), end), period(yesterday, time(8, 12) - 1)],
  [clock, filter({ creation_timestamp_upperbound: now })],
  [convert(22), add(22)],
  [clock, add(15)],
  [clock, newest, convert(10), postpone],
  [clock, upcoming, cancel],
]
const reports = [
  { service: 'wifi', enabled: true, low_battery_mode: false },
  { service: 'cellular', enabled: true, low_battery_mode: false },
  { action: 'lookup', ...entries.find(r => r.reminder_timestamp >= yesterday && r.reminder_timestamp <= end)! },
  { action: 'lookup', ...entries[reminders.findIndex(r => r.created + now >= yesterday && r.created + now <= end)] },
  ...[22, 15].map(day => ({ action: 'create', reminder_id: 'reminder_' + entries.length, ...add(day).args })),
  { action: 'postpone', ...row, ...postpone.args },
  { action: 'cancel', ...row },
]

async function replay(index: number, steps = scripts[index]) {
  const c = cases()[index]
  const result = await runEvaluation('strictflow', c, async packet => {
    if (packet.turn === 1) {
      assert.doesNotMatch(JSON.stringify(packet), /reminder_\d|Merrily|Company SF|bathing dress|2024-03-09|snapshot_constraint/u)
      assert.equal(JSON.stringify(packet).includes(scenarios[index].name), false)
    }
    const step = steps[packet.turn - 1]
    return step ? { calls: [step] } : { answer: JSON.stringify(reports[index]) }
  })
  assert.equal(result.trace.length, steps.length)
  assert.equal(result.score.details?.receiptsMatched, true, c.id + ' ' + result.score.reason)
  return { c, result }
}

test('Strictflow keeps the eight original user turns, isolates strict schemas and disallows empty searches', async () => {
  const originals = legacy(), all = cases()
  assert.deepEqual(all.map(c => c.id), ids)
  for (const [i, c] of all.entries()) {
    assert.ok(c.prompt.endsWith(scenarios[i].request))
    assert.deepEqual(c.tools!.map(t => t.name), originals[i].tools!.map(t => t.name))
    assert.equal((await c.score(JSON.stringify(reports[i]), [])).passed, false)
    const lookup = c.tools!.find(t => t.name === 'search_reminder')
    if (!lookup) continue
    assert.equal(lookup.inputSchema.minProperties, 1)
    assert.match(JSON.stringify(await lookup.execute({})), /error/u)
    const before = originals[i].tools!.find(t => t.name === lookup.name)!
    assert.equal(before.inputSchema.minProperties, undefined)
    assert.equal((await before.execute({}) as unknown[]).length, reminders.length)
  }
})

test('Strictflow verifies real writes and settings, and rejects conflicting statements even with valid receipts', async () => {
  for (const [i, report] of reports.entries()) {
    const { c, result } = await replay(i)
    assert.equal(result.score.passed, true, c.id)
    const bad = 'service' in report
      ? [{ enabled: false }, { low_battery_mode: true }, { service: 'other' }]
      : [{ action: 'other' }, { content: 'Other reminder' }, { reminder_id: 'other' },
        { reminder_timestamp: report.reminder_timestamp + 1 }]
    for (const patch of [...bad, { prose: 'Done.' }]) {
      assert.equal((await c.score(JSON.stringify({ ...report, ...patch }), result.trace)).passed, false, c.id)
    }
    const answer = JSON.stringify(report)
    for (const text of ['Done', answer + ' Done', '{}', '{"' + ('service' in report ? 'serv\\u0069ce' : 'act\\u0069on') +
      '":"wrong",' + answer.slice(1)]) {
      assert.equal((await c.score(text, result.trace)).passed, false)
    }
    const tampered = structuredClone(result.trace)
    tampered.at(-1)!.output = { success: true }
    assert.equal((await c.score(answer, tampered)).passed, false)
    assert.equal((await c.score(answer, result.trace)).passed, true)
    assert.equal((await cases()[i].score(answer, result.trace)).passed, false)
  }
})

test('Strictflow requires sufficient knowledge before changes even when the guessed outcome is correct', async () => {
  const insufficient: [number, EvalCall[]][] = [
    [0, [disable, readWifi, wifi, low]],
    [0, [low, disable, wifi]],
    [2, [clock, period(yesterday + 1, end)]],
    [2, [clock, period(yesterday, time(8, 12) - 2), period(time(8, 12), end)]],
    [3, [clock, filter({ content: entries[1].content })]],
    [6, [newest, clock, postpone]],
    [6, [clock, filter(byId), postpone]],
    [6, [clock, upcoming, postpone]],
    [7, [clock, period(now + 2, row.reminder_timestamp), cancel]],
    [7, [clock, filter(byId), cancel, upcoming]],
  ]
  for (const [i, steps] of insufficient) {
    const { result } = await replay(i, steps)
    assert.equal(result.score.passed, false, result.id)
    assert.ok(result.trace.every(c => c.status === 'succeeded'))
  }
})

test('Strictflow combines complementary filter ranges and checks the actual object before cancellation', async () => {
  const before = filter({ reminder_timestamp_lowerbound: now, creation_timestamp_upperbound: yesterday })
  const after = filter({ reminder_timestamp_lowerbound: now, creation_timestamp_lowerbound: yesterday + 1 })
  assert.equal((await replay(7, [clock, after, before, cancel])).result.score.passed, true)
  assert.equal((await replay(7, [clock, after, cancel])).result.score.passed, false)
  const wrong = { name: cancel.name, args: { reminder_id: entries[0].reminder_id } }
  const { c, result } = await replay(7, [clock, filter({ creation_timestamp_upperbound: now }), wrong])
  assert.equal(result.score.passed, false)
  assert.equal((await c.score(JSON.stringify({ action: 'cancel', ...entries[0] }), result.trace)).passed, false)
})

test('Strictflow discovery separates catalog activity and keeps cancellation evidence in both score views', async () => {
  const c = cases()[7]
  const result = await runEvaluation('strictflow', c, async packet => {
    if (packet.turn === 1) {
      assert.deepEqual(packet.tools.map(t => t.function.name), ['find_tool'])
      return { calls: [{ name: 'find_tool', args: { query: '' } }] }
    }
    if (packet.turn === 2) {
      const tools = JSON.parse(packet.messages.at(-1)!.content).output as { ref: string, name: string }[]
      const needed = tools.filter(t => scripts[7].some(step => step.name === t.name))
      return { calls: needed.map(({ ref }) => ({ name: 'find_tool', args: { ref } })) }
    }
    const step = scripts[7][packet.turn - 3]
    return step ? { calls: [step] } : { answer: JSON.stringify(reports[7]) }
  }, { deliveryMode: 'discover' })
  assert.equal(result.score.passed, true, result.score.reason)
  assert.deepEqual(result.businessScore, result.score)
  const trace = structuredClone(result.trace)
  trace.at(-1)!.operationId = 'mismatched'
  assert.equal((await c.score(result.answer, trace)).passed, false)
})
