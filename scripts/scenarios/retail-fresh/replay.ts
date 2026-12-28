import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runEvaluation, type EvalPacket, type EvalReply } from '../../evals/engine.ts'
import { type Round, dialogue, prompt, store, packetId, requestId } from './dialogue.ts'
import { grade, receipts } from './grade.ts'
import { digest, load, read, root } from './source.ts'

// Diagnostic only. Neither requests nor answers can be published from this entry point.
delete process.env.MAXFO_VECTORS_FILE
globalThis.fetch = async () => { throw new Error('Offline only') }
const { examples, plan } = load()
const frozen = read(join(root, 'frozen.json'))
const audit = read(join(root, 'audit.json'))
assert.deepEqual(frozen.registration, { plan, scripts: examples.map(e => dialogue(e.task)) })
assert.equal(audit.namespace, frozen.namespace)
assert.match(audit.name, /^retailtransfer-[a-zA-Z0-9]{6}$/)
const dir = join(root, 'artifacts', 'evals', audit.name)
for (const kind of ['requests', 'answers', 'results']) {
  const folder = join(dir, kind)
  const hash = digest(readdirSync(folder).sort().map(f => f + ':' + digest(readFileSync(join(folder, f)))).join('\n'))
  assert.equal(hash, audit.filesHash[kind])
}

const seen = new Set<string>(), cases = []
let packets = 0, states = 0
for (const [i, example] of examples.entries()) {
  const n = i + 1, key = String(n).padStart(4, '0')
  const original = read(join(dir, 'results', key + '.json'))
  const current = structuredClone(example.shop)
  const next = store(current)
  const rounds: Round[] = []
  const stages = dialogue(example.task)
  let copied = 0
  for (const [j, stage] of stages.entries()) {
    const { log, tools } = next(stage)
    const before: Round = original.rounds[j]
    const { first, last } = before
    let mismatch: unknown
    const result = await runEvaluation('retailtransfer', {
      id: requestId(frozen.namespace, n, j + 1), tools,
      prompt: prompt(example.task, rounds, stage, j + 1 === stages.length),
      score(answer, trace) {
        return { passed: !!answer.trim() && receipts(trace, log), reason: 'Customer reply and receipt check' }
      },
    }, async packet => {
      try {
        const cursor = first + packet.turn - 1
        assert.ok(cursor <= last)
        const filename = key + '-' + String(cursor).padStart(2, '0') + '.json'
        const submitted: EvalPacket = { ...packet, id: packetId(packet.id, packet.turn), turn: cursor }
        assert.deepEqual(submitted, read(join(dir, 'requests', filename)))
        packets++
        copied++
        return read(join(dir, 'answers', filename)) as EvalReply
      } catch (error) {
        mismatch = error
        throw error
      }
    })
    if (mismatch) throw mismatch
    assert.deepEqual(result, before.result)
    assert.deepEqual(log, before.log)
    assert.deepEqual(current, read(join(root, 'customer-' + n + '-turn-' + (j + 1) + '.json')).current)
    states++
    for (const entry of result.trace) {
      assert.ok(entry.receipt && !seen.has(entry.receipt))
      seen.add(entry.receipt)
    }
    rounds.push({ stage, result, first, last, log })
  }
  assert.deepEqual(current, original.current)
  assert.deepEqual(grade(example, rounds, current), original.outcome)
  cases.push({ number: n, id: example.task.id, reusedAnswers: copied, identicalTurns: rounds.length,
    identicalCalls: rounds.flatMap(r => r.log).length, identicalState: true })
}
assert.equal(packets, audit.totals.modelRequests)
assert.equal(seen.size, audit.totals.distinctReceiptIds)
assert.equal(states, audit.totals.customerTurns)
const report = { diagnosticOnly: true, newAnswers: 0, reusedAnswers: packets, identicalTurns: states,
  identicalReceipts: seen.size, cases }
if (process.argv[2] === '--save') writeFileSync(join(root, 'replay.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
else if (readdirSync(root).includes('replay.json')) assert.deepEqual(report, read(join(root, 'replay.json')))
console.log(report)
