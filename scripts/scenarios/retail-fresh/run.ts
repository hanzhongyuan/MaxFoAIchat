import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { runEvaluation } from '../../evals/engine.ts'
import { createQueue } from '../../evals/queue.ts'
import { dialogue, prompt, store, type Round, requestId, packetId, isWrite } from './dialogue.ts'
import { grade, receipts, expectedState } from './grade.ts'
import { load, read, root, type Example } from './source.ts'

delete process.env.MAXFO_VECTORS_FILE
globalThis.fetch = async () => { throw new Error('Offline only') }
const write = (name: string, value: unknown) => writeFileSync(join(root, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const { examples, plan } = load()
const scripts = examples.map(e => dialogue(e.task))
const registration = { plan, scripts }
const identifiers = (namespace: string) => scripts.flatMap((stages, i) =>
  stages.map((_, j) => requestId(namespace, i + 1, j + 1)))
const command = process.argv[2]
if (command === '--register') {
  mkdirSync(root, { recursive: true })
  const namespace = 'test:retail-fresh:' + randomUUID()
  const ids = identifiers(namespace)
  assert.equal(ids.length, 24)
  assert.equal(new Set(ids).size, ids.length)
  for (const { task, shop } of examples) {
    const writes = task.evaluation_criteria.actions.filter(a => isWrite(a.name)).map(a => ({ name: a.name, args: a.arguments }))
    expectedState(shop, writes)
  }
  write('frozen.json', { registeredAt: new Date().toISOString(), node: process.version, namespace, ids, registration })
  console.log(plan.ids, plan.excluded, plan.data, scripts.map(s => s.length))
} else if (command === '--start') {
  const frozen = read(join(root, 'frozen.json'))
  assert.deepEqual(frozen.registration, registration)
  const namespace: string = frozen.namespace
  assert.match(namespace, /^test:retail-fresh:[0-9a-f-]{36}$/)
  assert.deepEqual(frozen.ids, identifiers(namespace))
  write('started.json', { startedAt: new Date().toISOString() })
  const queue = createQueue('retailtransfer', root)
  write('directory.json', { name: basename(queue.directory) })
  console.log(queue.directory)
  async function evaluate({ task, shop }: Example, index: number) {
    const number = index + 1, customer = scripts[index]
    const current = structuredClone(shop)
    const turn = store(current)
    let count = 0, error = ''
    const rounds: Round[] = []
    for (const stage of customer) {
      const { log, tools } = turn(stage)
      const first = count + 1
      let answered = false
      const result = await runEvaluation('retailtransfer', {
        id: requestId(namespace, number, rounds.length + 1), tools, prompt: prompt(task, rounds, stage, stage === customer.at(-1)),
        score(answer, trace) {
          return { passed: !!answer.trim() && receipts(trace, log), reason: 'Customer reply and receipt check' }
        },
      }, async (packet, signal) => {
        if (error) throw new Error(error)
        try {
          const reply = await queue.ask(number, { ...packet, id: packetId(packet.id, packet.turn), turn: ++count }, signal)
          answered = 'answer' in reply
          return reply
        } catch (e) {
          error = String(e)
          throw e
        }
      })
      const round = { stage, result, log, first, last: count }
      rounds.push(round)
      write('customer-' + number + '-turn-' + rounds.length + '.json', { round, current })
      if (!answered || !result.answer.trim()) {
        error ||= result.score.reason
        break
      }
    }
    const outcome = grade({ task, shop }, rounds, current)
    const row = { number, id: task.id, customerTurns: rounds.length, turns: count,
      calls: rounds.flatMap(r => r.result.trace).length, writes: outcome.effects.length, attempted: outcome.attempted,
      incomplete: !!error, passed: !error && outcome.passed, failed: outcome.failed }
    queue.save(number, { row, attempt: 1, rounds, current, outcome, error })
    return row
  }
  const cases = await Promise.all(examples.map(evaluate))
  const summary = { suite: 'retail-fresh', namespace, attempt: 1, total: cases.length, passed: cases.filter(c => c.passed).length,
    incomplete: cases.filter(c => c.incomplete).length, cases, completedAt: new Date().toISOString() }
  const table = cases.map(r => '| ' + [r.number, r.id, r.customerTurns, r.turns, r.calls, r.writes, r.attempted,
    r.incomplete ? '未完成' : r.passed ? '通过' : r.failed.join('、')].join(' | ') + ' |')
  queue.summarize(summary, ['# 零售独立新题首测', '',
    '首轮通过 ' + summary.passed + '/' + summary.total + '，未完成 ' + summary.incomplete + '。每题独立内存状态，依据实际写入和回查记录评分。',
    '', '| 序号 | 原题 ID | 顾客轮次 | 模型请求 | 工具调用 | 生效写入 | 尝试写入 | 结果 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |', ...table,
    '', '这是 τ²-bench v0.2.0 的定向改编。顾客按固定脚本分轮确认，独立代答端通过文件队列接入 AgentLoop。未连接真实商户、支付或外部模型。', ''].join('\n'))
  console.log(summary)
  if (summary.incomplete) process.exitCode = 1
} else throw new Error('Use --register or --start')
