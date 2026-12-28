import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { defaultAgent, defaultAgents } from '../../../src/app/defaults/index.ts'
import { createTextStats, lookupDefinition } from '../../../src/harness/tools/index.ts'
import type { Packet, Turn } from '../office/score.ts'
import { prompt, truth, type Scenario } from './cases.ts'

export type { Packet, Turn }
export const filename = (item: Scenario) => item.title + '.csv'

// Each user turn must obtain a receipt for its own derived label. Distinguish
// discovery/execution problems from a tool operating on an incorrect label.
export function grade(item: Scenario, turns: Turn[], packets: Packet[]) {
  const t = turns.length - 1
  const current = turns[t]
  const series = packets.slice(current.firstRequest - 1, current.lastRequest)
  const { exact, ask } = truth(item, t)
  const checks: Record<string, boolean> = {}
  const failures: Record<string, string> = {}
  function check(name: string, test: () => void) {
    try { test(); checks[name] = true }
    catch (e) { checks[name] = false; failures[name] = e instanceof Error ? e.message : String(e) }
  }
  check('template', () => {
    assert.ok(series.length)
    for (const p of series) {
      const system = p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
      assert.ok(system.includes(defaultAgent(item.template)!.instructions))
      assert.ok(defaultAgents.every(d => d.id === item.template || !system.includes(d.instructions)))
    }
  })
  check('attachment', () => {
    if (t) assert.notEqual(current.attachmentId, turns[0].attachmentId)
    for (const { messages } of series) {
      assert.equal(messages.filter(m => m.role === 'user' && m.content === prompt(item, t)).length, 1)
      assert.equal(messages.filter(m => m.role === 'user' && m.content?.includes('attachment-' + current.attachmentId + '@') &&
        m.content.includes(filename(item)) && m.content.endsWith(item.csv[t])).length, 1)
      assert.ok(messages.every(m => !m.content?.includes(item.csv[1 - t])))
    }
  })
  if (t) check('history', () => {
    for (const { messages } of series) {
      const original = messages.findIndex(m => m.role === 'user' && m.content === prompt(item, 0))
      const answer = messages.findIndex(m => m.role === 'assistant' && m.content === turns[0].reply)
      const update = messages.findIndex(m => m.role === 'user' && m.content === prompt(item, t))
      assert.ok(original >= 0 && original < answer && answer < update)
    }
  })
  check('unchanged', () => assert.ok(current.unchanged))
  const stats = createTextStats(), finder = lookupDefinition.name
  const final = series.at(-1)!
  const calls = final.messages.flatMap(m => m.tool_calls ?? [])
  const measured = calls.filter(c => c.function.name === stats.name)
  check('discovery', () => {
    assert.deepEqual(series[0].tools.map(tool => tool.function.name), [finder])
    assert.deepEqual(final.tools.find(tool => tool.function.name === stats.name)?.function.parameters, stats.inputSchema)
    assert.equal(new Set(calls.map(c => c.id)).size, calls.length)
    let found = false, loaded = false
    const refs = new Set<string>()
    for (const c of calls) {
      const results = final.messages.filter(m => m.role === 'tool' && m.tool_call_id === c.id)
      assert.equal(results.length, 1)
      const result = JSON.parse(results[0].content!)
      assert.equal(result.status, 'succeeded')
      const args = JSON.parse(c.function.arguments)
      if (c.function.name === stats.name) {
        assert.ok(found && loaded)
        continue
      }
      assert.equal(c.function.name, finder)
      if (typeof args.query === 'string') {
        const hit = result.output.find((r: {name: string}) => r.name === stats.name && 'ref' in r)
        if (hit) {
          assert.equal(hit.effect, 'read')
          assert.equal(typeof hit.ref, 'string')
          refs.add(hit.ref)
          found = true
        }
      } else {
        assert.ok(found && (refs.has(args.ref) || (args.name === stats.name && args.service === stats.service)))
        assert.deepEqual(result.output.inputSchema, stats.inputSchema)
        loaded = true
      }
    }
    assert.ok(found && loaded)
  })
  check('execution', () => {
    assert.equal(measured.length, 1)
    const { text } = JSON.parse(measured[0].function.arguments)
    assert.equal(typeof text, 'string')
    const result = final.messages.find(m => m.role === 'tool' && m.tool_call_id === measured[0].id)
    const { status, output } = JSON.parse(result!.content!)
    assert.equal(status, 'succeeded')
    assert.deepEqual(output, { bytes: Buffer.byteLength(text), characters: Array.from(text).length,
      lines: text ? text.split(/\r\n|\r|\n/).length : 0 })
  })
  check('input', () => assert.deepEqual(JSON.parse(measured[0].function.arguments), { text: exact.label }))
  let answer: Record<string, unknown> = {}
  check('format', () => {
    const obj = JSON.parse(current.reply)
    assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj))
    answer = obj
    assert.deepEqual(Object.keys(obj).sort(), [...Object.keys(exact), 'ask'].sort())
  })
  check('clarification', () => {
    if (!ask) return assert.equal(answer.ask, null)
    const q = answer.ask
    assert.ok(typeof q === 'string' && /^[^？?。！\r\n]+？$/u.test(q) && /\p{Script=Han}/u.test(q))
    assert.ok(ask.every(term => q.includes(term)))
  })
  const fields = Object.entries(exact).map(([field, expected]) => ({ field, expected,
    actual: answer[field], passed: isDeepStrictEqual(answer[field], expected) }))
  return { turn: t + 1, checks, failures, fields, question: answer.ask,
    passed: Object.values(checks).every(Boolean) && fields.every(row => row.passed) }
}
