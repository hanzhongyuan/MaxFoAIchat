import assert from 'node:assert/strict'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { RuntimeOperation } from '../../../src/harness/runtime/index.ts'
import type { ToolArgs, ToolResponse } from '../../../src/harness/tools/index.ts'
import { fingerprint } from '../../review/bridge.ts'
import type { EvalPacket, EvalReply } from '../../evals/engine.ts'
import { cases } from './cases.ts'

interface Snapshot {
  label: string
  text: string
  status: string
  turns: number
  effectCount: number
  operations: (RuntimeOperation & { name?: string })[]
  rejected?: { reason: string; status: string }
  meters?: { models: number; tools: number }[]
}
interface Evidence {
  snapshots: Snapshot[]
  witnesses: { name: string; transmission: string; request: string; reply: string }[]
  attempts: { operationId: string; effectId: string; requestId: string; attempt: number;
    name: string; args: ToolArgs; response: ToolResponse }[]
  effects: [string, { name: string; args: ToolArgs; receipt: string }][]
}

/** Recompute from raw evidence without calling the model, trusting score.passed, or writing anything. */
assert.match(process.argv[2] ?? '', /^run-[a-zA-Z0-9_-]{6}$/u)
const root = resolve('artifacts/effects', process.argv[2])
assert.equal(realpathSync.native(root), root)
const packetNames: string[] = []
const transmissions = new Set<string>()
const totals = { turns: 0, proposals: 0, readAttempts: 0, writeAttempts: 0, effects: 0 }
for (const [index, scenario] of cases.entries()) {
  const id = String(index + 1).padStart(4, '0')
  const data: Evidence = JSON.parse(readFileSync(join(root, 'results', id + '.json'), 'utf8'))
  const snapshot = (name: string) => {
    const item = data.snapshots.find(value => value.label === name)
    assert.ok(item, id + ' missing ' + name)
    return item
  }
  const { fault } = scenario
  const final = data.snapshots.at(-2)!
  const ops = fault === 'late' ? [...snapshot('no-restart').operations, ...final.operations] : final.operations
  const reads = scenario.reads.map(([tool, args]) => ({ name: tool.name, args }))
  const target = { name: scenario.target, args: scenario.args }
  const expected = [reads[0], ...(scenario.prior ? [{ name: target.name, args: scenario.prior }, reads[1]] : []),
    target, ...(fault === 'late' ? [{ name: 'shipment_journal', args: { parcel: 'P-81' } }] : [])]
  const actual = ops.filter(o => o.name).map(o => ({ name: o.name, args: o.call.args }))
  assert.deepEqual(actual, expected)
  const proposals: { name: string; args: ToolArgs }[] = []
  for (const [i, w] of data.witnesses.entries()) {
    assert.equal(w.name, id + '-' + String(i + 1).padStart(2, '0') + '.json')
    assert.ok(!transmissions.has(w.transmission))
    transmissions.add(w.transmission)
    packetNames.push(w.name)
    const input = readFileSync(join(root, 'requests', w.name), 'utf8')
    const reply = readFileSync(join(root, 'answers', w.name), 'utf8').replace(/^\uFEFF/u, '')
    assert.equal(fingerprint(input), w.request)
    assert.equal(fingerprint(reply), w.reply)
    const request: EvalPacket = JSON.parse(input)
    assert.deepEqual(Object.keys(request).sort(), ['messages', 'tools'])
    if (i === 0) assert.deepEqual(request.messages, [{ role: 'user', content: scenario.prompt }])
    const answer: EvalReply = JSON.parse(reply)
    if ('calls' in answer) {
      for (const call of answer.calls) {
        assert.ok(request.tools.some(t => t.function.name === call.name))
        proposals.push(call)
      }
    } else {
      assert.equal(i, data.witnesses.length - 1)
      assert.equal(answer.answer, final.text)
    }
    for (const m of request.messages.filter(m => m.role === 'tool')) {
      const operation = ops.find(o => o.call.id === m.tool_call_id)
      assert.ok(operation?.result)
      const { status, output, receipt, reason } = operation.result
      assert.deepEqual(JSON.parse(m.content), JSON.parse(JSON.stringify({ status, output, receipt, reason })))
    }
  }
  assert.deepEqual(proposals, ops.map(o => ({ name: o.name ?? 'find_tool', args: o.call.args })))
  assert.equal(final.text.trim().replace(/\s*[|｜]\s*/gu, '｜'), scenario.report)
  assert.equal(final.status, fault === 'late' ? 'answered' : 'candidate')
  const actions = ops.filter(op => op.effect !== 'read')
  const last = actions.at(-1)!.result!
  assert.equal(last.receipt, scenario.receipt)
  assert.equal(last.status, fault === 'withdraw' ? 'cancelled' : fault === 'sealed' ? 'failed' : 'succeeded')
  assert.deepEqual(data.effects, fault === 'withdraw' || fault === 'sealed' ? [] :
    [[last.effectId, { ...target, receipt: scenario.receipt }]])
  const writes = data.attempts.filter(a => a.name === target.name)
  assert.equal(writes.length, fault === 'withdraw' ? 0 : fault === 'busy' || fault === 'redirect' ? 2 : 1)
  assert.equal(data.attempts.length - writes.length, reads.length + Number(fault === 'late'))
  for (const entry of data.attempts) {
    const op = ops.find(o => o.id === entry.operationId)
    assert.ok(op?.result)
    assert.equal(entry.name, op.name)
    assert.deepEqual(entry.args, op.call.args)
    assert.equal(entry.effectId, op.result.effectId)
    assert.equal(data.attempts.filter(a => a.operationId === op.id).length, op.result.attempts)
    assert.ok(!transmissions.has(entry.requestId))
    transmissions.add(entry.requestId)
  }
  const meters = snapshot('meters').meters!
  assert.equal(meters.reduce((sum, m) => sum + m.models, 0), data.witnesses.length)
  assert.equal(meters.reduce((sum, m) => sum + m.tools, 0), data.attempts.length + ops.filter(o => !o.name).length)
  if (fault === 'lost' || fault === 'sealed') {
    assert.deepEqual(snapshot('unverified').rejected?.reason, fault === 'lost' ? 'EVIDENCE_MISMATCH' : 'UNSEALED')
    const waiting = snapshot('early-wake')
    assert.equal(waiting.status, 'waiting')
    assert.equal(waiting.operations.at(-1)?.result?.status, 'unknown')
    assert.equal(waiting.turns, snapshot('first-return').turns)
    assert.equal(snapshot('verified').operations.at(-1)?.result?.receipt, last.receipt)
    assert.deepEqual(snapshot('verified').operations, snapshot('duplicate-evidence').operations)
    assert.equal(writes[0].response.outcome, 'unknown')
  } else if (fault === 'withdraw') {
    assert.equal(snapshot('first-return').operations.at(-1)?.result?.status, 'approval')
    assert.equal(snapshot('cancel-approval').operations.at(-1)?.result?.status, 'cancelled')
    assert.equal(last.attempts, 0)
  } else if (fault === 'busy') {
    assert.deepEqual(writes.map(a => a.attempt), [1, 2])
    assert.equal(writes[0].response.code, 'BUSY')
    assert.equal(writes[0].effectId, writes[1].effectId)
  } else if (fault === 'redirect') {
    assert.equal(writes[0].response.code, 'STALE_RECIPIENT')
    assert.notEqual(writes[0].effectId, writes[1].effectId)
    assert.equal(actions[0].result?.status, 'failed')
  } else {
    const pending = snapshot('stopped-before-receipt')
    const settled = snapshot('late-receipt')
    assert.equal(pending.status, 'stopped')
    assert.equal(pending.effectCount, 0)
    assert.equal(pending.operations.at(-1)?.result?.status, 'unknown')
    assert.equal(settled.status, 'stopped')
    assert.equal(settled.turns, pending.turns)
    assert.equal(settled.operations.at(-1)?.result?.receipt, last.receipt)
    assert.equal(snapshot('no-restart').status, 'stopped')
    assert.equal(snapshot('no-restart').turns, settled.turns)
    assert.equal(last.stopped, true)
    assert.ok(final.operations.every(o => o.effect === 'read'))
  }
  totals.turns += data.witnesses.length
  totals.proposals += proposals.length
  totals.readAttempts += data.attempts.length - writes.length
  totals.writeAttempts += writes.length
  totals.effects += data.effects.length
  console.log(id, fault, final.text)
}
for (const part of ['requests', 'answers']) assert.deepEqual(readdirSync(join(root, part)).sort(), packetNames)
console.log(totals)
