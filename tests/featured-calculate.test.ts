import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ToolManager, toolRef, type ToolArgs, type ToolExecutionContext } from '../src/harness/tools/index.ts'
import { calculateTools } from '../src/host/featured/calculate.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const [calculator, calendar] = calculateTools()
const ctx: ToolExecutionContext = {
  taskId: 'estimate', actorId: 'reader', runId: 'run', main: false, operationId: 'op', effectId: 'eff',
  requestId: 'req', attempt: 1, signal: new AbortController().signal, deadline: Date.now() + 30_000,
}

test('featured calculations are discoverable read tools with closed schemas and stable bindings', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  const manager = new ToolManager(db, { authorize: () => true })
  const refs = [calculator, calendar].map(tool => {
    assert.equal(tool.service, 'maxfo.featured')
    assert.equal(tool.bindingRef, 'maxfo.featured.' + tool.name)
    assert.equal(tool.version, '1.0.0')
    assert.equal(tool.effect, 'read')
    return manager.register(tool)
  })
  assert.deepEqual(refs, calculateTools().map(toolRef))
  for (const query of ['百分比', 'calculator']) assert.equal(manager.search(ctx, query)[0].name, 'calculate')
  for (const query of ['工作日', 'date difference']) assert.equal(manager.search(ctx, query)[0].name, 'date_difference')
  let id = 0
  const run = (ref: string, args: ToolArgs) => manager.execute(ctx, { id: String(++id), ref, args })
  const [math, date] = refs
  const expression = '(120 + 80) * (1 - 12.5%)'
  assert.deepEqual((await run(math, { expression })).output, { expression, result: 175, rounded: false })
  assert.equal((await run(math, { expression: '1/0' })).reason, 'DIVISION_BY_ZERO')
  const dates = { start: '2024-02-28', end: '2024-03-03' }
  assert.deepEqual((await run(date, dates)).output, { ...dates, days: 4, inclusiveDays: 5, workdays: 3 })
  assert.equal((await run(date, { ...dates, end: '2024-02-30' })).reason, 'INVALID_DATE')
  for (const args of [{}, { expression: 9 }, { expression: '1'.repeat(513) }, { expression, extra: true }]) {
    assert.equal((await run(math, args)).reason, 'INVALID_ARGUMENTS')
  }
  for (const args of [{ start: dates.start }, { ...dates, start: '2024-3-01' }, { ...dates, holidays: [] }]) {
    assert.equal((await run(date, args)).reason, 'INVALID_ARGUMENTS')
  }
})

test('calculate preserves decimal arithmetic until the final rounding step', async () => {
  for (const [expression, result, rounded = false] of [
    ['2 + 3 * 4', 14], ['18 / 3 / 2 - 1 - 1', 1], [' -(.5 + .25) * -4 ', 3],
    ['200 + 10%', 200.1], ['(5 + 5)% * 20', 2], ['1 / -25%', -4], ['4--2', 6],
    ['0.1 + 0.2', 0.3], ['1 / 3 * 3', 1], ['0 / -1', 0], ['999999999999999', 999999999999999],
    ['1 / 3', 0.333333333333333, true], ['-2 / 3', -0.666666666666667, true],
    ['-1.5 * 0.000000000000001', -2e-15, true], ['('.repeat(32) + '5' + ')'.repeat(32), 5],
    ['1+'.repeat(255) + '1 ', 256],
  ] as const) {
    assert.deepEqual(await calculator.execute({ expression }, ctx), { output: { expression, result, rounded } })
  }
})

test('calculate rejects non-arithmetic input, zero divisors, excessive precision and resource limits', async () => {
  async function reject(expression: unknown, code: string) {
    assert.deepEqual(await calculator.execute({ expression }, ctx), { outcome: 'not_started', code })
  }
  for (const input of [null, 7, '', ' ', '()', '(1', '1)', '2(3)', '1 2', '1.2.3', '5+', '4%%', '1%2',
    '2**8', '2^8', '3e5', '1,200', 'Math.sqrt(4)', 'x = 4', '1; 2', 'Infinity', '0x10']) {
    await reject(input, 'INVALID_EXPRESSION')
  }
  for (const input of ['2 / -0', '3 / (0.1 + 0.2 - 0.3)', '4 / 0%']) await reject(input, 'DIVISION_BY_ZERO')
  for (const input of ['1234567890123456', '0.0000000000000001']) await reject(input, 'NUMBER_PRECISION_LIMIT')
  for (const input of ['999999999999999 + 1', '999999999999999 + .5', '0.000000000000001 / 10']) {
    await reject(input, 'RESULT_OUT_OF_RANGE')
  }
  await reject('('.repeat(33) + '5' + ')'.repeat(33), 'EXPRESSION_TOO_COMPLEX')
  await reject('1'.repeat(513), 'EXPRESSION_TOO_LONG')
})

test('date_difference counts inclusive weekdays in both directions across weekends and leap dates', async () => {
  for (const [start, end, days, workdays] of [
    ['2024-03-02', '2024-03-02', 0, 0], ['2024-03-01', '2024-03-01', 0, 1],
    ['2024-03-03', '2024-02-28', -4, 3], ['2024-03-08', '2024-03-11', 3, 2],
    ['2024-12-30', '2025-01-05', 6, 5], ['2000-02-28', '2000-03-01', 2, 3],
    ['0099-12-31', '0100-01-01', 1, 2], ['0001-01-01', '9999-12-31', 3652058, 2608615],
  ] as const) {
    const actual = await calendar.execute({ start, end }, ctx)
    assert.deepEqual(actual.output, { start, end, days, inclusiveDays: Math.abs(days) + 1, workdays })
  }
})

test('date_difference rejects normalization, invalid leap years, times and noncanonical dates', async () => {
  const valid = '2024-01-01'
  for (const bad of [20240101, '', '0000-01-01', '1900-02-29', '2023-02-29', '2024-04-31', '2024-13-01',
    '2024-01-00', '2024-2-01', '2024/01/01', valid + '\n', valid + 'T00:00:00Z']) {
    for (const args of [{ start: bad, end: valid }, { start: valid, end: bad }]) {
      assert.deepEqual(await calendar.execute(args, ctx), { outcome: 'not_started', code: 'INVALID_DATE' })
    }
  }
})
