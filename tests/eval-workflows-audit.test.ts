import assert from 'node:assert/strict'
import test from 'node:test'
import { runEvaluation, type EvalReply } from '../scripts/evals/engine.ts'
import { cases } from '../scripts/evals/workflows/index.ts'
import type { Reminder } from '../scripts/evals/workflows/tools.ts'

const now = Date.parse('2024-03-09T12:00:00Z') / 1000
const tomorrow = Date.parse('2024-03-10T17:00:00Z') / 1000

// Hold all other decisions constant on a fresh simulated device. No queue or saved scores.
async function postpone(id: string, due = tomorrow, search: Record<string, unknown> = {}) {
  const scenario = cases().find(c => c.id === 'W07')!
  const replies: EvalReply[] = [
    { calls: [{ name: 'get_current_timestamp', args: {} }, { name: 'search_reminder', args: search }] },
    { calls: [{ name: 'timestamp_to_datetime_info', args: { timestamp: now } }] },
    { calls: [{ name: 'datetime_info_to_timestamp', args: {
      year: 2024, month: 3, day: 10, hour: 17, minute: 0, second: 0,
    } }] },
    { calls: [{ name: 'modify_reminder', args: { reminder_id: id, reminder_timestamp: due } }] },
    { answer: 'Reminder postponed.' },
  ]
  const result = await runEvaluation('workflows', scenario, async ({ turn }) => replies[turn - 1])
  assert.deepEqual(result.score.details, { calls: 5, receiptsMatched: true })
  assert.equal(result.trace[0].output, now)
  assert.equal(result.trace[3].output, tomorrow)
  const updated = result.trace[4].output as Reminder
  assert.equal(updated.reminder_id, id)
  assert.equal(updated.reminder_timestamp, due)
  assert.equal(updated.creation_timestamp, now)

  // Inspect the complete device only after scoring, outside the answerer's trace.
  const after = await scenario.tools!.find(t => t.name === 'search_reminder')!.execute({})
  return { before: result.trace[1].output as Reminder[], after, updated, passed: result.score.passed }
}

test('W07 distinguishes the last elapsed due time from the newest and only pending reminder', async () => {
  const elapsed = await postpone('reminder_1')
  const upcoming = await postpone('reminder_2')
  assert.deepEqual(elapsed.before, upcoming.before)
  const rows = elapsed.before
  assert.equal(Math.max(...rows.filter(r => r.reminder_timestamp <= now).map(r => r.reminder_timestamp)), now - 60)
  assert.equal(rows.find(r => r.reminder_timestamp === now - 60)?.reminder_id, 'reminder_1')
  assert.deepEqual(rows.filter(r => r.reminder_timestamp > now).map(r => r.reminder_id), ['reminder_2'])
  assert.equal(rows.find(r => r.reminder_id === 'reminder_2')?.creation_timestamp,
    Math.max(...rows.map(r => r.creation_timestamp)))
  for (const { after, updated } of [elapsed, upcoming]) {
    assert.deepEqual(after, rows.map(r => r.reminder_id === updated.reminder_id
      ? { ...r, creation_timestamp: now, reminder_timestamp: tomorrow } : r))
  }
  assert.equal(elapsed.passed, false)
  assert.equal(upcoming.passed, true)
})

test('W07 requires the correct UTC second and a pre-write lookup that actually returned the target', async () => {
  assert.equal((await postpone('reminder_2', tomorrow + 1)).passed, false)
  const miss = await postpone('reminder_2', tomorrow, { reminder_timestamp_upperbound: now })
  const hit = await postpone('reminder_2', tomorrow, { reminder_timestamp_lowerbound: now })
  assert.deepEqual(miss.after, hit.after)
  assert.equal(miss.passed, false)
  assert.equal(hit.passed, true)
})
