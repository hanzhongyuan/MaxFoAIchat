import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runEvaluation, type EvalPacket } from '../scripts/evals/engine.ts'
import type { EvalCall, EvalCase, EvalTool } from '../scripts/evals/types.ts'

const lookup: EvalTool = {
  name: 'lookup', description: 'Read the selected row',
  inputSchema: {
    type: 'object', properties: { row: { type: 'integer' } }, required: ['row'], additionalProperties: false,
  },
  execute: ({ row }) => ({ row }),
}
const example: EvalCase = {
  id: 'sample', prompt: 'Read a row', tools: [lookup],
  score: () => ({ passed: true, reason: 'graded' }),
}

test('Evaluation isolates the responder, preserves plain text and grades after the final answer', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
  const prompt = '第一行 “x”\n第二行 | <value> \\ 🧩'
  const answer = '  结果\n{"v":"x|y"}  '
  const events: string[] = []
  const packets: EvalPacket[] = []
  const scenario = {
    id: 'text', prompt, privateKey: 'hidden-grading-key',
    async score(text: string, trace: readonly EvalCall[]) {
      events.push('score')
      return { passed: text === answer && trace.length === 0, reason: 'graded privately' }
    },
    close() { events.push('close') },
  }
  const result = await runEvaluation('plain', scenario, async (packet, signal) => {
    events.push(signal.aborted ? 'aborted' : 'respond')
    packets.push(packet)
    return { answer }
  })
  assert.equal(fetch.mock.callCount(), 0)
  assert.deepEqual(events, ['respond', 'score', 'close'])
  assert.deepEqual(packets, [{ suite: 'plain', id: 'text', turn: 1, messages: [{ role: 'user', content: prompt }], tools: [] }])
  assert.deepEqual(result, {
    suite: 'plain', id: 'text', answer, turns: 1, trace: [], score: { passed: true, reason: 'graded privately' },
  })
})

test('Evaluation round-trips provider aliases, multiple tool receipts and failures through the real loop', async () => {
  const packets: EvalPacket[] = []
  const executed: number[] = []
  const name = 'table.查询'
  const data = '第 1 行\n"quoted" | 🧩'
  let graded: readonly EvalCall[] = []
  const result = await runEvaluation('read', {
    ...example,
    tools: [{
      ...lookup, name,
      async execute({ row }) {
        executed.push(Number(row))
        if (row === 2) throw new Error('private fixture exception')
        return { data }
      },
    }],
    score(answer, trace) {
      graded = trace
      return { passed: answer === data && trace.length === 2, reason: 'offline-only' }
    },
  }, async packet => {
    packets.push(packet)
    if (packet.turn === 1) {
      const alias = packet.tools.find(t => t.function.description === lookup.description)!.function.name
      return { calls: [1, 2].map(row => ({ name: alias, args: { row } })) }
    }
    return { answer: JSON.parse(packet.messages[2].content).output.data }
  })
  assert.equal(result.score.passed, true)
  assert.equal(result.turns, 2)
  assert.deepEqual(executed, [1, 2])
  const [first, second] = packets
  assert.deepEqual(first.tools.find(t => t.function.description === lookup.description)?.function.parameters, lookup.inputSchema)
  assert.doesNotMatch(JSON.stringify(packets), /private fixture exception|offline-only|execute|score/)
  const [, proposal, ok, failed] = second.messages
  assert.equal(proposal.role, 'assistant')
  const calls = proposal.tool_calls!
  assert.match(calls[0].function.name, /^tool_[a-f0-9]+$/)
  assert.deepEqual(calls.map(c => JSON.parse(c.function.arguments)), [{ row: 1 }, { row: 2 }])
  assert.notEqual(calls[0].id, calls[1].id)
  assert.deepEqual([ok.tool_call_id, failed.tool_call_id], calls.map(c => c.id))
  const receipt = JSON.parse(ok.content).receipt
  assert.match(receipt, /^[a-f0-9]{64}$/)
  assert.deepEqual(JSON.parse(ok.content), { status: 'succeeded', output: { data }, receipt })
  assert.deepEqual(JSON.parse(failed.content), { status: 'failed', reason: 'TRANSPORT_ERROR' })
  assert.deepEqual(graded, [
    { name, args: { row: 1 }, status: 'succeeded', output: { data }, receipt },
    { name, args: { row: 2 }, status: 'failed', reason: 'TRANSPORT_ERROR' },
  ])
  assert.deepEqual(result.trace, graded)
})

test('Only the current case is discoverable through find_tool, including when case IDs repeat', async () => {
  const outputs = await Promise.all(['left', 'right'].map(name => runEvaluation('isolated', {
    ...example, tools: [{ ...lookup, name }],
  }, async packet => {
    if (packet.turn === 1) return { calls: [{ name: 'find_tool', args: { query: '' } }] }
    const output = JSON.parse(packet.messages.at(-1)!.content).output
    if (packet.turn === 2) return { calls: [{ name: 'find_tool', args: { ref: output[0].ref } }] }
    return { answer: output.name }
  })))
  assert.deepEqual(outputs.map(result => result.answer), ['left', 'right'])
  for (const result of outputs) {
    assert.deepEqual(result.trace.map(entry => entry.name), ['find_tool', 'find_tool'])
    assert.equal((result.trace[0].output as unknown[]).length, 1)
  }
})

test('Unknown tools, duplicate proposals and invalid arguments never reach fixture code or pass', async () => {
  let runs = 0
  const scenario = { ...example, tools: [{ ...lookup, execute: () => ++runs }] }
  const valid = { name: 'lookup', args: { row: 1 } }
  const unknown = await runEvaluation('invalid', scenario, async () => ({ calls: [valid, { ...valid, name: 'shell' }] }))
  const duplicate = await runEvaluation('invalid', scenario, async () => ({ calls: [valid, valid] }))
  const malformed = await runEvaluation('invalid', scenario, async () => ({ calls: [{ name: 'lookup', args: { row: '1' } }] }))
  assert.equal(runs, 0)
  for (const result of [unknown, duplicate, malformed]) {
    assert.equal(result.score.passed, false)
    assert.equal(result.answer, '')
    assert.equal(result.turns, 1)
  }
  assert.match(unknown.score.reason, /invalid-response/)
  assert.match(duplicate.score.reason, /invalid-or-repeated-tool/)
  assert.equal(malformed.trace[0].status, 'blocked')
  assert.equal(malformed.trace[0].reason, 'INVALID_ARGUMENTS')
})

test('An endless sequence of tool requests retains actual executions and stops at the model budget', async () => {
  const result = await runEvaluation('budget', example, async ({ turn }) => ({
    calls: [{ name: 'lookup', args: { row: turn } }],
  }))
  assert.equal(result.score.passed, false)
  assert.match(result.score.reason, /model-limit/)
  assert.equal(result.turns, 12)
  assert.equal(result.trace.length, result.turns - 1)
  assert.equal(result.trace.at(-1)?.args.row, 11)
})

test('Exceptions do not leak hidden data or lose an already provided answer', async () => {
  let closed = 0
  const scenario = {
    ...example, score: () => { throw new Error('hidden-key') }, close: () => { closed++ },
  }
  const rejected = await runEvaluation('errors', scenario, async () => { throw new Error('hidden-response') })
  const ungraded = await runEvaluation('errors', scenario, async () => ({ answer: 'candidate' }))
  assert.equal(closed, 2)
  assert.equal(rejected.score.passed, false)
  assert.equal(ungraded.score.passed, false)
  assert.equal(ungraded.answer, 'candidate')
  assert.doesNotMatch(JSON.stringify([rejected, ungraded]), /hidden-/)
})
