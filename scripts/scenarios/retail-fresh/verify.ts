import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { lookupDefinition } from '../../../src/harness/tools/index.ts'
import type { EvalPacket, EvalReply } from '../../evals/engine.ts'
import { dialogue, isWrite, prompt, store, type Round } from './dialogue.ts'
import { grade } from './grade.ts'
import { load, read, root, digest } from './source.ts'

// Never request another answer. Check the captured conversation and replay only observed
// business calls, on fresh task-local data. Failed assertions cannot modify the first run.
globalThis.fetch = async () => { throw new Error('Offline only') }
const frozen = read(join(root, 'frozen.json'))
assert.ok(frozen.registeredAt < read(join(root, 'started.json')).startedAt)
const { examples, plan } = load()
const scripts = examples.map(e => dialogue(e.task))
assert.deepEqual(frozen.registration, { plan, scripts })
const name = read(join(root, 'directory.json')).name
assert.match(name, /^retailtransfer-[a-zA-Z0-9]{6}$/)
const dir = join(root, 'artifacts', 'evals', name)
const summary = read(join(dir, 'summary.json'))
assert.equal(summary.total, 8)
assert.equal(summary.attempt, 1)
assert.equal(summary.cases.length, 8)
const namespace = frozen.namespace
assert.match(namespace, /^test:retail-fresh:[0-9a-f-]{36}$/)
assert.equal(summary.namespace, namespace)
assert.equal(summary.suite, 'retail-fresh')
const receipts = new Set<string>()
const requests = new Set<string>(), workIds = new Set<string>(), packetIds = new Set<string>()
const actions: Record<string, number> = {}
const ledger: { file: string, customerTurn: number, step: number, requestId: string, workId: string, packetId: string,
  call: string, receipt: string, returned: boolean }[] = []
const snapshots: { name: string, sha256: string }[] = []
const occurrences = new Map<string, Array<{ number: number, customerTurn: number, call: string }>>()
const files = new Set<string>()
const audit = []
for (const [i, example] of examples.entries()) {
  const n = i + 1, prefix = String(n).padStart(4, '0')
  const saved = read(join(dir, 'results', prefix + '.json'))
  assert.equal(saved.attempt, 1)
  assert.equal(saved.row.id, example.task.id)
  assert.equal(saved.row.number, n)
  assert.deepEqual(saved.row, summary.cases[i])
  const rounds: Round[] = saved.rounds
  const current = structuredClone(example.shop)
  const next = store(current)
  let cursor = 1, calls = 0, delivered = 0, writes = 0, blocked = 0
  const answered = []
  for (const [j, round] of rounds.entries()) {
    const { stage, first, last, result } = round
    const snapshot = 'customer-' + n + '-turn-' + (j + 1) + '.json'
    const captured = read(join(root, snapshot))
    snapshots.push({ name: snapshot, sha256: digest(readFileSync(join(root, snapshot))) })
    assert.deepEqual(captured.round, round)
    assert.equal(first, cursor)
    assert.deepEqual(stage, scripts[i][j])
    const requestId = namespace + ':customer-' + n + ':turn-' + (j + 1)
    assert.equal(result.id, requestId)
    assert.equal(result.suite, 'retailtransfer')
    assert.equal(result.turns, last - first + 1)
    // Route fields in canonical order. Compute both IDs independently of Harness helpers.
    const route = { actorId: 'eval-owner', channel: 'eval', purpose: 'answer', spaceId: 'eval-owner' }
    const workId = digest(JSON.stringify([route, requestId]))
    assert.ok(!requests.has(requestId) && !workIds.has(workId))
    requests.add(requestId)
    workIds.add(workId)
    const localReceipts = new Set<string>()
    const { tools, log } = next(stage)
    const history: EvalPacket['messages'] = [{ role: 'user', content: prompt(example.task, rounds.slice(0, j),
      stage, j === scripts[i].length - 1) }]
    let offset = 0
    for (; cursor <= last; cursor++) {
      const filename = prefix + '-' + String(cursor).padStart(2, '0') + '.json'
      files.add(filename)
      const packet: EvalPacket = read(join(dir, 'requests', filename))
      assert.equal(packet.turn, cursor)
      const step = cursor - first + 1
      assert.equal(packet.id, requestId + ':model-' + step)
      assert.ok(!packetIds.has(packet.id))
      packetIds.add(packet.id)
      assert.ok(packet.messages[0].content.startsWith('[TEST / retail-fresh]'))
      assert.equal(packet.suite, 'retailtransfer')
      assert.deepEqual(Object.keys(packet).sort(), ['id', 'messages', 'suite', 'tools', 'turn'])
      assert.deepEqual(packet.tools.map(t => t.function.name), ['find_tool', ...tools.map(t => t.name)])
      assert.deepEqual(packet.tools[0], { type: 'function', function: { name: lookupDefinition.name,
        description: lookupDefinition.description, parameters: lookupDefinition.inputSchema } })
      for (const [k, tool] of tools.entries()) {
        assert.equal(packet.tools[k + 1].type, 'function')
        const fn = packet.tools[k + 1].function
        assert.equal(fn.description, tool.description)
        assert.deepEqual(fn.parameters, tool.inputSchema)
      }
      assert.equal(packet.messages.length, history.length)
      for (const [k, message] of packet.messages.entries()) {
        const expected = history[k]
        if (expected.role === 'tool') {
          assert.deepEqual({ ...message, content: JSON.parse(message.content) }, { ...expected, content: JSON.parse(expected.content) })
        } else if (expected.role === 'assistant') {
          const parse = (m: typeof message) => m.tool_calls?.map(c => [c.id, c.type, c.function.name, JSON.parse(c.function.arguments)])
          assert.deepEqual(parse(message), parse(expected))
          assert.deepEqual({ ...message, tool_calls: [] }, { ...expected, tool_calls: [] })
        } else assert.deepEqual(message, expected)
      }
      const reply: EvalReply = read(join(dir, 'answers', filename))
      assert.equal(Object.keys(reply).length, 1)
      if ('answer' in reply) {
        assert.equal(cursor, last)
        assert.equal(reply.answer, result.answer)
        answered.push(reply.answer)
        continue
      }
      const id = (k: number) => 'call_' + (cursor - first + 1) + '_' + k
      history.push({ role: 'assistant', content: '', tool_calls: reply.calls.map(({ name, args }, k) => ({
        id: id(k), type: 'function', function: { name, arguments: JSON.stringify(args) },
      })) })
      for (const [k, call] of reply.calls.entries()) {
        const entry = result.trace[offset++]
        assert.deepEqual({ name: entry.name, args: entry.args }, call)
        calls++
        actions[call.name] = (actions[call.name] ?? 0) + 1
        const { status, output, receipt, reason } = entry
        if (status === 'succeeded') {
          assert.ok(receipt && /^[0-9a-f]{64}$/.test(receipt) && !localReceipts.has(receipt))
          assert.equal(receipt, digest(JSON.stringify([workId, workId, step, k])))
          assert.ok(!receipts.has(receipt), 'Duplicate receipt across customer turns')
          ledger.push({ file: filename, customerTurn: j + 1, step, requestId, workId, packetId: packet.id,
            call: call.name, receipt, returned: cursor < last })
          localReceipts.add(receipt)
          const record = occurrences.get(receipt) ?? []
          record.push({ number: n, customerTurn: j + 1, call: call.name })
          occurrences.set(receipt, record)
          receipts.add(receipt)
          delivered++
          const tool = tools.find(t => t.name === call.name)!
          assert.deepEqual(await tool.execute(call.args), output)
          if (isWrite(call.name)) {
            if (output && typeof output === 'object' && 'error' in output) blocked++
            else writes++
          }
        } else if (isWrite(call.name)) blocked++
        history.push({ role: 'tool', tool_call_id: id(k), content: JSON.stringify({ status, output, reason, receipt }) })
      }
    }
    assert.equal(offset, result.trace.length)
    assert.deepEqual(log, round.log)
    assert.deepEqual(current, captured.current)
    if (stage.kind !== 'execute') assert.deepEqual(current, example.shop)
  }
  assert.deepEqual(current, saved.current)
  const score = grade(example, rounds, current)
  assert.deepEqual(score, saved.outcome)
  assert.equal(score.passed && !saved.error, saved.row.passed)
  assert.equal(calls, saved.row.calls)
  assert.equal(writes, saved.row.writes)
  assert.equal(score.attempted, saved.row.attempted)
  assert.deepEqual(score.failed, saved.row.failed)
  assert.equal(saved.row.incomplete, !!saved.error)
  assert.equal(saved.row.customerTurns, rounds.length)
  assert.equal(cursor - 1, saved.row.turns)
  audit.push({ id: example.task.id, customerTurns: answered.length, modelRequests: cursor - 1,
    passed: saved.row.passed, failed: score.failed, calls, delivered, writes, blocked,
    actions: score.effects.map(e => ({ name: e.name, args: e.args })),
    transcriptHash: digest(JSON.stringify(rounds)), finalStateHash: digest(JSON.stringify(current)) })
}
for (const kind of ['requests', 'answers']) assert.deepEqual(readdirSync(join(dir, kind)).sort(), [...files].sort())
assert.equal(summary.passed, audit.filter(r => r.passed).length)
assert.deepEqual([...requests], frozen.ids)
assert.equal(requests.size, 24)
assert.equal(packetIds.size, files.size)
assert.equal(summary.incomplete, 0)
assert.deepEqual(readdirSync(join(dir, 'results')).sort(), examples.map((_, i) => String(i + 1).padStart(4, '0') + '.json'))
assert.deepEqual(readdirSync(root).filter(n => n.startsWith('customer-')).sort(), snapshots.map(s => s.name).sort())
const filesHash = Object.fromEntries(['requests', 'answers', 'results'].map(kind => {
  const folder = join(dir, kind)
  return [kind, digest(readdirSync(folder).sort().map(f => f + ':' + digest(readFileSync(join(folder, f)))).join('\n'))]
}))
const totals = { passed: summary.passed, workIds: workIds.size, distinctPacketIds: packetIds.size, customerTurns: audit.reduce((sum, r) => sum + r.customerTurns, 0),
  modelRequests: files.size, calls: audit.reduce((sum, r) => sum + r.calls, 0),
  delivered: audit.reduce((sum, r) => sum + r.delivered, 0), distinctReceiptIds: receipts.size,
  writes: audit.reduce((sum, r) => sum + r.writes, 0), blocked: audit.reduce((sum, r) => sum + r.blocked, 0) }
const reused = Object.fromEntries([...occurrences].filter(([, records]) => records.length > 1))
assert.equal(ledger.length, totals.delivered)
assert.ok(ledger.every(record => record.returned))
assert.deepEqual(reused, {})
assert.equal(totals.customerTurns, requests.size)
const output = { name, namespace, totals, actions, filesHash, audit, reused, snapshots, ledger }
if (process.argv[2] === '--save') writeFileSync(join(root, 'audit.json'), JSON.stringify(output, null, 2) + '\n', { flag: 'wx' })
else if (readdirSync(root).includes('audit.json')) assert.deepEqual(output, read(join(root, 'audit.json')))
console.log(totals)
