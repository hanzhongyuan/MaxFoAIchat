import assert from 'node:assert/strict'
import { readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runEvaluation } from '../../evals/engine.ts'
import { grade, hash, load, suite, summarize, type Desk, type Packet } from './cases.ts'
import { decode, snapshot, type Witness } from './run.ts'

delete process.env.MAXFO_VECTORS_FILE
const name = process.argv[2] ?? ''
assert.match(name, /^run-[A-Za-z0-9_-]{6}$/u)
const root = resolve('artifacts', suite, name)
assert.equal(realpathSync.native(root), root)
const { desks, plan } = load()
const read = (...parts: string[]) => JSON.parse(snapshot(join(root, ...parts)).toString('utf8'))
const record = read('plan.json')
assert.deepEqual(record.plan, plan)
assert.deepEqual(readdirSync(join(root, 'results')).sort(), desks.map(d => d.id + '.json'))
assert.deepEqual(readdirSync(join(root, 'local')).sort(), desks.map(d => d.id))
const operations = new Set<string>()
const costs: { turn: number, requests: number, inputBytes: number, outputBytes: number }[] = []

// Replay in fresh, independent in-memory hosts. There is no responder, new
// output file, or model completion other than the first run's captured reply.
async function verify(desk: Desk) {
  const { id } = desk
  const folder = join(root, 'local', id)
  const evidence = read('results', id + '.json')
  const witnesses: Witness[] = evidence.witnesses
  const names = witnesses.map((_, i) => 'turn-' + String(i + 1).padStart(2, '0') + '.json')
  assert.deepEqual(readdirSync(join(folder, 'requests')).sort(), names)
  assert.deepEqual(readdirSync(join(folder, 'answers')).sort(), names.filter((_, i) => !!witnesses[i].reply))
  let latest = Date.parse(record.started)
  // Audit files outside the engine, which intentionally catches provider errors.
  const replies = witnesses.map((witness, index) => {
    assert.equal(witness.name, names[index])
    assert.ok(latest <= Date.parse(witness.issued))
    const raw = snapshot(join(folder, 'requests', witness.name))
    assert.equal(hash(raw), witness.request)
    if (!witness.reply) {
      assert.equal(index, witnesses.length - 1)
      assert.equal(witness.received, undefined)
      return
    }
    assert.ok(witness.received)
    latest = Date.parse(witness.received)
    assert.ok(latest >= Date.parse(witness.issued))
    const bytes = snapshot(join(folder, 'answers', witness.name))
    assert.equal(hash(bytes), witness.reply)
    return bytes
  })
  const packets: Packet[] = []
  const result = await runEvaluation(suite, desk.scenario, async ({ messages, tools, turn }) => {
    packets.push({ messages, tools })
    const bytes = replies[turn - 1]
    if (!bytes) throw new Error('原轮次未收到答复')
    return decode(bytes)
  }, { deliveryMode: 'discover' })
  assert.equal(packets.length, witnesses.length)
  packets.forEach((packet, i) => {
    assert.equal(hash(JSON.stringify(packet, null, 2) + '\n'), witnesses[i].request)
    const cost = costs[i] ??= { turn: i + 1, requests: 0, inputBytes: 0, outputBytes: 0 }
    cost.requests++
    cost.inputBytes += Buffer.byteLength(JSON.stringify(packet))
    const bytes = replies[i]
    if (bytes) {
      try { cost.outputBytes += Buffer.byteLength(JSON.stringify(decode(bytes))) }
      catch { cost.outputBytes += bytes.length }
    }
  })
  assert.equal(hash(JSON.stringify(result.trace)), evidence.ledgerDigest)
  const score = grade(desk, result, packets)
  assert.deepEqual(JSON.parse(JSON.stringify(score)), evidence.score)
  for (const operation of score.operations) {
    const key = operation.operationId
    assert.ok(key && !operations.has(key))
    operations.add(key)
  }
  if (score.passed) {
    // Negative controls only modify copies of already graded evidence.
    const withoutRead = { ...result, trace: result.trace.filter(t => t.kind !== 'business') }
    assert.equal(grade(desk, withoutRead, packets).passed, false)
    const wrongReceipt = structuredClone(result)
    delete wrongReceipt.trace.find(t => t.kind === 'business')!.receipt
    assert.equal(grade(desk, wrongReceipt, packets).passed, false)
    const hidden = packets.map(p => ({ ...p, messages: p.messages.filter(m => m.role !== 'tool') }))
    assert.equal(grade(desk, result, hidden).passed, false)
    assert.equal((await desk.scenario.score(result.answer, withoutRead.trace)).passed, false)
    assert.equal((await desk.scenario.score('', result.trace)).passed, false)
  }
  console.log(id, score.passed ? '通过' : '未通过', '原始轮次', score.turns, '工具调用', score.calls)
  return score
}

const summary = summarize(await Promise.all(desks.map(verify)))
assert.deepEqual(read('summary.json'), summary)
assert.equal(operations.size, summary.calls)
assert.equal(costs.reduce((sum, cost) => sum + cost.inputBytes, 0), summary.bytes)
console.table(costs)
console.log('复核一致', name, summary.passed + '/' + summary.count, '模型轮次', summary.turns,
  '工具调用', summary.calls, '请求字节', summary.bytes)
