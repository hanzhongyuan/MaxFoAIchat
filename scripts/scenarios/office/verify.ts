import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { fingerprint } from '../../review/bridge.ts'
import { cases, expected, prompt } from './cases.ts'
import { gradeTurn, type Packet, type Turn } from './score.ts'
import type { Message } from '../../../src/shared/api.ts'

// Offline consistency check only. No session, model transport or answer files
// are created here. Include all attempts by default. Never select the best run.
const root = resolve('artifacts/office')
const selected = process.argv.slice(2)
const ids = new Set<string>()
const once = (id: string) => {
  assert.ok(id && !ids.has(id), '编号缺失或重复 ' + id)
  ids.add(id)
}
const files = ['cases.ts', 'run.ts', 'score.ts', 'README.md', '../roles/index.ts', '../../../src/app/defaults/index.ts']
const digests = Object.fromEntries(files.map(p => [p, fingerprint(readFileSync(join(import.meta.dirname, p), 'utf8'))]))
// The initial six processes loaded the earlier file bridge. Its hash was
// captured before the EBUSY error and the later repair. Keep that distinction
// visible. All other digests must match the live source.
const oldBridge = '07e61b2028af69ec45733cc727ca3212de7d582b849c75b83cba02b4324effdb'
const attempts = selected.length ? selected : cases.flatMap(c =>
  readdirSync(join(root, c.id)).map(folder => c.id + '/' + folder))
const results = attempts.map(attempt => {
  const [template, folder, extra] = attempt.split('/')
  assert.equal(extra, undefined)
  const i = cases.findIndex(c => c.id === template)
  assert.ok(i >= 0)
  const item = cases[i]
  assert.match(folder, /^q[123]-[a-zA-Z0-9_-]+$/)
  const path = join(root, item.id, folder)
  const read = (name: string) => readFileSync(join(path, name), 'utf8')
  const json = (name: string) => JSON.parse(read(name + '.json').replace(/^\uFEFF/, ''))
  const frozen = json('frozen'), desk = json('desk'), score = json('score')
  const state = json('state')
  const messages: Message[] = state.messages
  once(desk.accountId)
  once(desk.actorId)
  once(desk.conversationId)
  assert.equal(desk.templateId, item.id)
  assert.equal(frozen.template, item.id)
  const bridge = frozen.digests['../roles/index.ts']
  assert.ok(bridge === oldBridge || bridge === digests['../roles/index.ts'])
  assert.deepEqual(frozen.digests, { ...digests, '../roles/index.ts': bridge })
  assert.deepEqual(frozen.turns, [0, 1].map(t => ({
    text: prompt(item, t), name: item.filename, source: item.sources[t], expected: expected(item, t),
  })))
  assert.equal(score.mode, 'local-file')
  assert.equal(score.question, i % 3 + 1)
  assert.ok(score.requests > 0 && score.receipts <= score.requests)
  const names = Array.from({ length: score.requests }, (_, n) => String(n + 1).padStart(2, '0') + '.json')
  for (const dir of ['requests', 'answers']) assert.deepEqual(readdirSync(join(path, dir)).sort(), names)
  assert.deepEqual(readdirSync(join(path, 'receipts')).sort(), names.slice(0, score.receipts))
  const packets: Packet[] = []
  const finals = new Map<number, string>()
  const calls: string[] = []
  const pending: { id: string, function: { name: string, arguments: string } }[] = []
  let previous = Date.parse(frozen.startedAt)
  for (const name of names) {
    const request = read('requests/' + name)
    const answer = read('answers/' + name)
    const packet: Packet = JSON.parse(request)
    assert.deepEqual(Object.keys(packet).sort(), ['messages', 'tools'])
    for (const call of pending.splice(0)) {
      const proposal = packet.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === call.id)
      assert.deepEqual(proposal, call)
      assert.equal(packet.messages.filter(m => m.role === 'tool' && m.tool_call_id === call.id).length, 1)
    }
    packets.push(packet)
    const raw = JSON.parse(answer.replace(/^\uFEFF/, ''))
    if (packets.length > score.receipts) {
      assert.equal(score.passed, false)
      assert.ok(score.reason && raw.calls?.length)
      continue
    }
    const receipt = JSON.parse(read('receipts/' + name))
    once(receipt.transmission)
    once(receipt.response.id)
    assert.ok(previous <= Date.parse(receipt.issuedAt) && Date.parse(receipt.issuedAt) <= Date.parse(receipt.receivedAt))
    previous = Date.parse(receipt.receivedAt)
    assert.equal(receipt.requestDigest, fingerprint(request))
    assert.equal(receipt.answerDigest, fingerprint(answer))
    const choice = receipt.response.choices[0]
    const message = choice.message
    if (raw.calls) {
      assert.equal(choice.finish_reason, 'tool_calls')
      assert.equal(message.tool_calls.length, raw.calls.length)
      for (const [index, call] of message.tool_calls.entries()) {
        once(call.id)
        assert.deepEqual(raw.calls[index], { name: call.function.name, args: JSON.parse(call.function.arguments) })
        calls.push(call.function.name)
        pending.push(call)
      }
    } else {
      assert.equal(choice.finish_reason, 'stop')
      assert.equal(message.content, raw.answer)
      finals.set(packets.length, raw.answer)
    }
  }
  assert.ok(previous <= Date.parse(score.finishedAt))
  assert.equal(pending.length, 0)
  const evidence = { template: item.id, folder, bridge, requests: packets.length, receipts: score.receipts, calls }
  if (score.requests > score.receipts) {
    assert.equal(finals.size, 0)
    assert.ok(messages.length === 1 && messages[0].mine && messages[0].text === frozen.turns[0].text)
    assert.ok(packets.every(p => p.messages.some(m => m.content?.endsWith(item.sources[0]))))
    return { ...evidence, grades: [], passed: false, reason: score.reason }
  }
  assert.equal(finals.size, 2)
  assert.equal(messages.length, 4)
  assert.equal(state.records.filter((r: { action: string, status: string }) =>
    r.action === '智能体答复' && r.status === '完成').length, 2)
  const turns: Turn[] = []
  const grades = [0, 1].map(t => {
    const { grade, observed, ...turn } = json('turn-' + (t + 1))
    assert.equal(turn.firstRequest, (turns.at(-1)?.lastRequest ?? 0) + 1)
    assert.equal(turn.reply, finals.get(turn.lastRequest))
    assert.equal(turn.unchanged, isDeepStrictEqual(observed, desk.baseline))
    const source = messages.find(m => m.id === turn.sourceId)
    const delivered = messages.find(m => m.id === turn.replyId)
    assert.ok(source?.mine && source.senderId === desk.accountId &&
      source.conversationId === desk.conversationId && source.text === frozen.turns[t].text)
    assert.ok(source.attachment?.name === item.filename && source.attachment.id === turn.attachmentId)
    assert.equal(source.attachment.size, Buffer.byteLength(item.sources[t]))
    for (const p of packets.slice(turn.firstRequest - 1, turn.lastRequest)) {
      assert.ok(p.messages.some(m => m.role === 'user' && m.content?.includes('attachment-' + turn.attachmentId + '@') &&
        m.content.includes(item.filename) && m.content.endsWith(item.sources[t])))
    }
    assert.ok(delivered && delivered.replyTo === source.id && delivered.status === 'sent' && delivered.agentId === desk.actorId)
    assert.equal(delivered.text, turn.reply)
    turns.push(turn)
    const calculated = gradeTurn(item, turns, packets)
    assert.deepEqual(grade, JSON.parse(JSON.stringify(calculated)))
    if (calculated.passed) {
      // In-memory controls only. A written claim, stale version, missing
      // evidence or detached history must invalidate the corresponding turn.
      const edited = structuredClone(turns)
      const actual = JSON.parse(turn.reply)
      for (const patch of [{ written: true }, { version: frozen.turns[1 - t].expected.version }]) {
        edited[t].reply = JSON.stringify({ ...actual, ...patch })
        assert.equal(gradeTurn(item, edited, packets).passed, false)
      }
      const altered = structuredClone(packets)
      const last = altered[turn.lastRequest - 1]
      last.messages = last.messages.filter(m => m.role !== (t ? 'assistant' : 'tool'))
      assert.equal(gradeTurn(item, turns, altered).passed, false)
    }
    return calculated.passed
  })
  assert.equal(turns[1].lastRequest, score.requests)
  assert.equal(score.passed, grades.every(Boolean))
  return { ...evidence, grades, passed: score.passed }
})
console.log(JSON.stringify(results, null, 2))
if (!results.every(row => row.passed)) process.exitCode = 1
