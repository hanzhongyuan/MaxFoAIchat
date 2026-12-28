import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runEvaluation, type EvalPacket, type EvalResult, type EvalReply } from '../../evals/engine.ts'
import { dialogue, prompt, store, type Round } from './dialogue.ts'
import { grade, receipts } from './grade.ts'
import { digest, load, read, root } from './source.ts'

// Diagnostic only. No provider, answer queue or new decisions. The recorded first-run
// decisions stay fixed, even if they failed. Only the per-turn work identity changes.
globalThis.fetch = async () => { throw new Error('Offline only') }
delete process.env.MAXFO_VECTORS_FILE
export const requestId = (number: number, turn: number) => 'customer-' + number + '-turn-' + turn
const destination = join(root, 'replay-unique-turn')
function normalize(messages: EvalPacket['messages']) {
  return messages.map(m => {
    if (m.role !== 'tool') return m
    const { receipt: _receipt, ...body } = JSON.parse(m.content)
    return { ...m, content: body }
  })
}
function operations(result: EvalResult) {
  return result.trace.map(({ receipt: _receipt, ...fields }) => fields)
}
function controls() {
  const history = join(root, '../evals')
  return readdirSync(history).filter(d => /^retail(transfer)?-/.test(d)).map(folder => {
    const dir = join(history, folder, 'results')
    const results = readdirSync(dir).filter(f => f.endsWith('.json')).map(f => read(join(dir, f)) as EvalResult)
    const ids = results.map(r => r.id)
    const receipts = results.flatMap(r => r.trace.flatMap(t => t.receipt ? [t.receipt] : []))
    return { folder, ids, distinctIds: new Set(ids).size, receipts: receipts.length, distinctReceipts: new Set(receipts).size }
  })
}
async function replay() {
  const { examples, plan } = load()
  const frozen = read(join(root, 'frozen.json'))
  assert.deepEqual(frozen.registration, { plan, scripts: examples.map(e => dialogue(e.task)) })
  const audit = read(join(root, 'audit.json'))
  assert.match(audit.name, /^retailtransfer-[a-zA-Z0-9]{6}$/)
  const dir = join(root, 'artifacts', 'evals', audit.name)
  for (const [kind, hash] of Object.entries(audit.filesHash)) {
    assert.ok(['requests', 'answers', 'results'].includes(kind))
    const folder = join(dir, kind)
    assert.equal(digest(readdirSync(folder).sort().map(f => f + ':' + digest(readFileSync(join(folder, f)))).join('\n')), hash)
  }
  const cases = [], details = []
  const used = new Set<string>()
  let packets = 0
  for (const [i, example] of examples.entries()) {
    const n = i + 1, key = String(n).padStart(4, '0')
    const old = read(join(dir, 'results', key + '.json'))
    const current = structuredClone(example.shop)
    const next = store(current)
    const rounds: Round[] = []
    const customer = dialogue(example.task)
    const receiptMap: Array<{ turn: number, name: string, before?: string, after?: string }> = []
    for (const [j, before] of (old.rounds as Round[]).entries()) {
      const { first, last, stage } = before
      const { log, tools } = next(stage)
      const id = requestId(n, j + 1)
      let mismatch: unknown
      const result = await runEvaluation('retailtransfer', {
        id, tools, prompt: prompt(example.task, rounds, stage, j === customer.length - 1),
        score(answer, trace) {
          return { passed: !!answer.trim() && receipts(trace, log), reason: 'Customer reply and receipt check' }
        },
      }, async packet => {
        try {
          const index = first + packet.turn - 1
          assert.ok(index <= last)
          const filename = key + '-' + String(index).padStart(2, '0') + '.json'
          const original: EvalPacket = read(join(dir, 'requests', filename))
          assert.equal(packet.id, id)
          assert.equal(original.turn, index)
          assert.equal(original.suite, packet.suite)
          assert.deepEqual(packet.tools, original.tools)
          assert.deepEqual(normalize(packet.messages), normalize(original.messages))
          packets++
          return read(join(dir, 'answers', filename)) as EvalReply
        } catch (e) {
          mismatch = e
          throw e
        }
      })
      if (mismatch) throw mismatch
      assert.equal(result.turns, before.result.turns)
      assert.equal(result.answer, before.result.answer)
      assert.deepEqual(operations(result), operations(before.result))
      assert.deepEqual(log, before.log)
      assert.deepEqual(current, read(join(root, 'customer-' + n + '-turn-' + (j + 1) + '.json')).current)
      for (const [k, c] of result.trace.entries()) {
        if (c.status === 'succeeded') {
          assert.ok(c.receipt && !used.has(c.receipt))
          used.add(c.receipt)
        }
        receiptMap.push({ turn: j + 1, name: c.name, before: before.result.trace[k].receipt, after: c.receipt })
      }
      rounds.push({ stage, first, last, result, log })
    }
    const outcome = grade(example, rounds, current)
    const { receipts: previous, ...originalChecks } = old.outcome.checks
    const { receipts: corrected, ...checks } = outcome.checks
    assert.deepEqual(checks, originalChecks)
    assert.deepEqual(current, old.current)
    assert.deepEqual(outcome.effects, old.outcome.effects)
    cases.push({ number: n, id: example.task.id, originalPassed: old.row.passed, originalFailures: old.row.failed,
      originalUnique: previous, replayUnique: corrected, replayPassed: outcome.passed, replayFailures: outcome.failed,
      matchedEffects: outcome.effects.length, allRoundStatesMatched: true })
    details.push({ rounds, receiptMap, outcome, current })
  }
  assert.equal(packets, audit.totals.modelRequests)
  assert.equal(used.size, audit.totals.delivered)
  const summary = { firstRun: audit.name, diagnosticOnly: true, newAnswers: 0, reusedAnswers: packets,
    originalPassed: audit.totals.passed, replayPassed: cases.filter(r => r.replayPassed).length,
    originalDistinctReceipts: audit.totals.distinctReceiptIds, replayDistinctReceipts: used.size,
    matchedWrites: audit.totals.writes, controls: controls(), cases }
  const files = [summary, ...details]
  if (process.argv[2] === '--save') mkdirSync(destination)
  for (const [index, file] of files.entries()) {
    const path = join(destination, index ? 'customer-' + index + '.json' : 'summary.json')
    if (process.argv[2] === '--save') writeFileSync(path, JSON.stringify(file, null, 2) + '\n', { flag: 'wx' })
    else assert.deepEqual(JSON.parse(JSON.stringify(file)), read(path))
  }
  console.log(JSON.stringify(summary, null, 2))
}
if (import.meta.main) await replay()
