import assert from 'node:assert/strict'
import test from 'node:test'
import { runEvaluation } from '../scripts/evals/engine.ts'
import type { EvalCall, EvalCase } from '../scripts/evals/types.ts'
import { cases } from '../scripts/evals/workflows/index.ts'
import { ids, load, snapshot, sources, verify } from '../scripts/evals/workflows/source.ts'

const clock = { name: 'get_current_timestamp', args: {} }
const list = { name: 'search_reminder', args: {} }
const disable = { name: 'set_low_battery_mode_status', args: { on: false } }
const wifi = { name: 'set_wifi_status', args: { on: true } }
const remove = { name: 'remove_reminder', args: { reminder_id: 'reminder_2' } }
const due = (day: number) => Date.UTC(2024, 2, day, 17) / 1000
const convert = (day: number) => ({
  name: 'datetime_info_to_timestamp', args: { year: 2024, month: 3, day, hour: 17, minute: 0, second: 0 },
})
const add = (day: number) => ({
  name: 'add_reminder', args: { content: 'Buy chocolate milk', reminder_timestamp: due(day) },
})
const postpone = { name: 'modify_reminder', args: { ...remove.args, reminder_timestamp: due(10) } }
const yesterday = 'Look for Company SF tickets'
const created = 'Buy tickets for Merrily next week'

async function call(c: EvalCase, step: EvalCall) {
  const tool = c.tools?.find(t => t.name === step.name)
  assert.ok(tool)
  return await tool.execute(step.args)
}

// These are deterministic simulator checks, never submitted to the benchmark queue or exported as model scores.
test('ToolSandbox pinned tasks run end to end, with private keys and distinct operation receipts', async () => {
  const all = cases()
  const data = load()
  assert.deepEqual(all.map(c => c.id), ids)
  assert.equal(data.reminders.length, 3)
  for (const file of [snapshot, ...Object.values(sources)]) {
    assert.throws(() => verify(file, Buffer.alloc(file.bytes)), /校验失败/u)
  }
  const scripts: EvalCall[][] = [
    [{ name: 'get_low_battery_mode_status', args: {} }, disable, wifi],
    [disable, { name: 'set_cellular_service_status', args: { on: true } }],
    [clock, list], [list, clock],
    [convert(22), add(22)],
    [clock, { name: 'timestamp_to_datetime_info', args: { timestamp: Date.UTC(2024, 2, 9, 12) / 1000 } }, convert(15), add(15)],
    [list, clock, convert(10), postpone],
    [clock, list, remove],
  ]
  for (const [i, c] of all.entries()) {
    const task = data.scenarios[i]
    assert.equal(c.prompt.endsWith(task.request), true)
    assert.deepEqual(c.tools?.map(t => t.name), task.tools)
    assert.equal((await c.score('Done', [])).passed, false)
    const answer = i === 2 ? yesterday : i === 3 ? created : 'Done.'
    const result = await runEvaluation('workflows', c, async packet => {
      const serialized = JSON.stringify(packet)
      assert.equal(serialized.includes(task.name), false)
      assert.doesNotMatch(serialized, /milestones|target_dataframe|snapshot_constraints|USER_INSTRUCTION/u)
      if (packet.turn === 1) assert.doesNotMatch(serialized, /reminder_\d|Merrily|Company SF|bathing dress|2024-03-09/u)
      const step = scripts[i][packet.turn - 1]
      return step ? { calls: [step] } : { answer }
    })
    assert.equal(result.score.passed, true, c.id + ' ' + result.score.reason)
    assert.equal(result.trace.length, scripts[i].length)
    assert.equal(new Set(result.trace.map(c => c.receipt)).size, scripts[i].length)
    if (i === 0) assert.equal(result.trace[0].output, true)
    if (i === 2) assert.equal((await c.score(created, result.trace)).passed, false)
    if (i === 3) assert.equal((await c.score(yesterday + ' ' + created, result.trace)).passed, false)
    if (i === 7) {
      const second = cases()[i]
      assert.equal((await second.score(answer, result.trace)).passed, false)
      for (const patch of [{ receipt: undefined }, { receipt: result.trace[0].receipt }, { status: 'failed' as const },
        { args: { reminder_id: 'reminder_1' } }, { output: { removed: 'reminder_1' } }]) {
        const trace = structuredClone(result.trace)
        Object.assign(trace[2], patch)
        assert.equal((await c.score(answer, trace)).passed, false)
      }
      assert.equal((await c.score(answer, result.trace.slice(1))).passed, false)
      assert.equal((await c.score('', result.trace)).passed, false)
    }
  }
})

test('ToolSandbox discovery verifies operation IDs and scores both ledger views without mutating the device', async () => {
  const scenario = cases()[4]
  const result = await runEvaluation('workflows', scenario, async packet => {
    if (packet.turn === 1) {
      assert.deepEqual(packet.tools.map(t => t.function.name), ['find_tool'])
      return { calls: [{ name: 'find_tool', args: { query: '' } }] }
    }
    if (packet.turn === 2) {
      const tools = JSON.parse(packet.messages.at(-1)!.content).output as { ref: string }[]
      return { calls: tools.map(({ ref }) => ({ name: 'find_tool', args: { ref } })) }
    }
    if (packet.turn === 3) return { calls: [convert(22)] }
    return packet.turn === 4 ? { calls: [add(22)] } : { answer: 'Reminder created.' }
  }, { deliveryMode: 'discover' })
  assert.equal(result.score.passed, true)
  assert.deepEqual(result.businessScore, result.score)
  const trace = structuredClone(result.trace)
  trace.at(-1)!.receipt = 'f'.repeat(64)
  assert.equal((await scenario.score(result.answer, trace)).passed, false)
})

test('ToolSandbox preserves device errors and the harness repeat guard', async () => {
  for (const first of [wifi, { name: wifi.name, args: { on: false } }]) {
    const steps = [first, disable, wifi]
    const result = await runEvaluation('workflows', cases()[0], async ({ turn }) => {
      const step = steps[turn - 1]
      return step ? { calls: [step] } : { answer: 'Wi-Fi enabled.' }
    })
    assert.match(JSON.stringify(result.trace[0].output), /"error"/u)
    if (first === wifi) {
      assert.equal(result.score.passed, false)
      assert.match(result.score.reason, /invalid-or-repeated-tool/u)
    } else assert.equal(result.score.passed, true)
  }
})

test('ToolSandbox rejects collateral writes, guesses, wrong times, and missing or late evidence', async () => {
  const trials: [number, EvalCall[]][] = [
    [0, [disable, wifi, { name: wifi.name, args: { on: false } }, wifi]],
    [2, [clock, { name: list.name, args: { reminder_id: 'reminder_2' } }]],
    [4, [convert(21), add(22)]],
    [4, [convert(22), add(22), add(22)]],
    [5, [clock, convert(22), add(22)]],
    [6, [list, clock, { name: postpone.name, args: { ...postpone.args, content: 'Something else' } }]],
    [7, [clock, remove, list]],
    [7, [clock, list, { name: remove.name, args: { reminder_id: 'reminder_0' } }]],
  ]
  for (const [i, steps] of trials) {
    const c = cases()[i]
    const trace = []
    for (const step of steps) {
      const output = await call(c, step)
      assert.doesNotMatch(JSON.stringify(output), /"error"/u)
      trace.push({ ...step, status: 'succeeded', receipt: String(trace.length).padStart(64, '0'), output })
    }
    const score = await c.score(i === 2 ? yesterday : 'Done', trace)
    assert.equal(score.details?.receiptsMatched, true)
    assert.equal(score.passed, false, c.id)
  }
})

test('ToolSandbox isolates device copies, validates calendar dates and filters inclusive ranges', async () => {
  const a = cases()[7], b = cases()[7]
  const rows = await call(a, list) as { reminder_id: string, creation_timestamp: number, content: string }[]
  const timestamp = rows[1].creation_timestamp
  const filtered = { name: list.name, args: { creation_timestamp_lowerbound: timestamp, creation_timestamp_upperbound: timestamp } }
  assert.deepEqual(await call(a, filtered), [rows[1]])
  rows[1].content = 'Tampered'
  assert.deepEqual(await call(a, filtered), [{ ...rows[1], content: created }])
  assert.deepEqual(await call(a, remove), { removed: 'reminder_2' })
  assert.equal((await call(a, list) as unknown[]).length, 2)
  assert.equal((await call(b, list) as unknown[]).length, 3)
  for (const step of [remove, { name: list.name, args: { extra: 1 } },
    { name: convert(1).name, args: { ...convert(30).args, month: 2 } }, convert(32)]) {
    assert.match(JSON.stringify(await call(a, step)), /"error"/u)
  }
  assert.equal(await call(a, convert(22)), due(22))
  assert.equal(await call(cases()[2], { name: 'shift_timestamp', args: { timestamp: due(22), days: -1 } }), due(21))
})
