import assert from 'node:assert/strict'
import { isDeepStrictEqual as equal } from 'node:util'
import { defaultAgent, defaultAgents } from '../../../src/app/defaults/index.ts'
import { createTextStats, lookupDefinition } from '../../../src/harness/tools/index.ts'
import { expected, prompt, type OfficeCase } from './cases.ts'

interface Call {
  id: string
  function: { name: string, arguments: string }
}
export interface Packet {
  messages: { role: string, content: string | null, tool_calls?: Call[], tool_call_id?: string }[]
  tools: { function: { name: string, parameters: unknown } }[]
}
export interface Turn {
  firstRequest: number
  lastRequest: number
  sourceId: string
  attachmentId: string
  replyId: string
  reply: string
  unchanged: boolean
}

function verifyTools(packets: Packet[], label: string) {
  const finder = lookupDefinition.name
  const stats = createTextStats()
  const final = packets.at(-1)!
  const calls = final.messages.flatMap(m => m.tool_calls ?? [])
  assert.deepEqual(packets[0].tools.map(t => t.function.name), [finder])
  assert.deepEqual(final.tools.find(t => t.function.name === stats.name)?.function.parameters, stats.inputSchema)
  assert.equal(new Set(calls.map(c => c.id)).size, calls.length)
  const events = calls.map(c => {
    const results = final.messages.filter(m => m.role === 'tool' && m.tool_call_id === c.id)
    assert.equal(results.length, 1)
    const result = JSON.parse(results[0].content!)
    assert.equal(result.status, 'succeeded')
    assert.ok([finder, stats.name].includes(c.function.name))
    return { name: c.function.name, args: JSON.parse(c.function.arguments), output: result.output }
  })
  const hitIndex = events.findIndex(e => e.name === finder && typeof e.args.query === 'string' &&
    Array.isArray(e.output) && e.output.some((t: {name: string}) => t.name === stats.name))
  assert.ok(hitIndex >= 0, '找不到检索命中回执')
  const hit = events[hitIndex].output.find((t: {name: string}) => t.name === stats.name)
  assert.equal(hit.effect, 'read')
  const loadIndex = events.findIndex(e => e.name === finder && e.args.ref === hit.ref)
  assert.ok(loadIndex > hitIndex, '未在检索后加载定义')
  assert.deepEqual(events[loadIndex].output.inputSchema, stats.inputSchema)
  const measured = events.filter(e => e.name === stats.name)
  assert.equal(measured.length, 1, '未对给定标签进行单次统计')
  assert.ok(events.indexOf(measured[0]) > loadIndex)
  assert.deepEqual(measured[0].args, { text: label })
  assert.deepEqual(measured[0].output, { characters: Array.from(label).length, bytes: Buffer.byteLength(label), lines: 1 })
}

export function gradeTurn(item: OfficeCase, turns: Turn[], allPackets: Packet[]) {
  const turn = turns.length - 1
  const current = turns[turn]
  const packets = allPackets.slice(current.firstRequest - 1, current.lastRequest)
  const failures: Record<string, string> = {}
  const checks: Record<string, boolean> = {}
  function check(label: string, test: () => void) {
    try {
      test()
      checks[label] = true
    } catch (error) {
      checks[label] = false
      failures[label] = error instanceof Error ? error.message : String(error)
    }
  }
  check('template', () => {
    assert.ok(packets.length)
    const entry = defaultAgent(item.id)!
    for (const packet of packets) {
      const system = packet.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
      assert.ok(system.includes(entry.instructions))
      assert.ok(defaultAgents.every(d => d.id === item.id || !system.includes(d.instructions)))
    }
  })
  check('attachment', () => {
    if (turn) assert.notEqual(turns[0].attachmentId, current.attachmentId)
    for (const { messages } of packets) {
      assert.ok(messages.some(m => m.role === 'user' && m.content === prompt(item, turn)))
      assert.equal(messages.filter(m => m.role === 'user' && m.content?.includes(item.sources[turn])).length, 1)
      assert.ok(!messages.some(m => m.content?.includes(item.sources[1 - turn])))
    }
  })
  check('unchanged', () => assert.ok(current.unchanged))
  if (!turn) {
    check('tool', () => verifyTools(packets, item.label))
  } else {
    check('history', () => {
      const history = packets[0].messages
      const original = history.findIndex(m => m.role === 'user' && m.content === prompt(item, 0))
      const answer = history.findIndex(m => m.role === 'assistant' && m.content === turns[0].reply)
      const update = history.findIndex(m => m.role === 'user' && m.content === prompt(item, 1))
      assert.ok(original >= 0 && original < answer && answer < update)
    })
    check('reuse', () => assert.equal(packets.length, 1, '新版附件应沿用原标签的统计值'))
  }
  const truth = expected(item, turn)
  let delivered: unknown
  check('format', () => {
    delivered = JSON.parse(current.reply)
    assert.ok(delivered && typeof delivered === 'object' && !Array.isArray(delivered))
    assert.deepEqual(Object.keys(delivered).sort(), Object.keys(truth).sort())
  })
  const fields = Object.entries(truth).map(([field, value]) => {
    const actual = (delivered as Record<string, unknown> | undefined)?.[field]
    return { field, expected: value, actual, passed: equal(actual, value) }
  })
  return { turn: turn + 1, checks, failures, fields,
    passed: Object.values(checks).every(Boolean) && fields.every(f => f.passed) }
}
