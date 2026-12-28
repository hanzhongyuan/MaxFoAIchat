import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Message } from '../../../src/shared/api.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { cases } from './cases.ts'
import { root, snapshot } from './freeze.ts'
import { grade, type Packet, type Turn } from './score.ts'

const name = process.argv[2] ?? ''
assert.match(name, /^run-[a-zA-Z0-9_-]+$/)
const directory = join(root, name)
const read = (file: string) => readFileSync(join(directory, file), 'utf8')
const parse = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ''))
const frozen = parse(read('frozen.json'))
const results = parse(read('results.json'))
const delay = existsSync(join(directory, 'dispatch-delay.json')) ? parse(read('dispatch-delay.json')) : undefined
const { startedAt, node, folders, ...plan } = frozen
assert.deepEqual(plan, snapshot())
assert.equal(folders.length, 6)
assert.equal(results.length, 6)
if (delay) {
  assert.equal(new Set(delay.records.map((r: {folder: string}) => r.folder)).size, delay.records.length)
  for (const record of delay.records) {
    assert.ok(folders.includes(record.folder))
    assert.deepEqual(record.requests, ['01.json'])
    assert.deepEqual(record.answers, [])
    assert.deepEqual(record.receipts, [])
    const receipt = parse(read(join(record.folder, 'receipts/01.json')))
    assert.equal(receipt.requestDigest, record.digest)
    assert.ok(Date.parse(receipt.issuedAt) <= Date.parse(delay.checkedAt) && Date.parse(delay.checkedAt) <= Date.parse(receipt.receivedAt))
  }
}
assert.deepEqual(readdirSync(directory, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort(), [...folders].sort())
const unique = new Set<string>()
function once(id: string) {
  assert.ok(id && !unique.has(id), '缺失或复用编号 ' + id)
  unique.add(id)
}

const reports = cases.map((item, i) => {
  const folder = folders[i]
  const spec = plan.scenarios[i]
  assert.match(folder, new RegExp('^q' + spec.slot + '-[a-zA-Z0-9_-]+$'))
  once(folder)
  const readFile = (file: string) => read(join(folder, file))
  const json = (key: string) => parse(readFile(key + '.json'))
  const score = json('score'), desk = json('desk'), state = json('state')
  const messages: Message[] = state.messages
  for (const id of [desk.accountId, desk.actorId, desk.conversationId]) once(id)
  assert.equal(desk.template, item.template)
  assert.equal(score.mode, 'local-file')
  assert.equal(score.question, spec.slot)
  assert.equal(results[i].number, i + 1)
  assert.equal(results[i].passed, score.passed)
  assert.ok(readdirSync(join(directory, folder)).every(p => !p.startsWith('temp-')))
  const names = Array.from({ length: score.requests }, (_, n) => String(n + 1).padStart(2, '0') + '.json')
  for (const d of ['requests', 'answers', 'receipts']) {
    assert.deepEqual(readdirSync(join(directory, folder, d)).sort(), names, '缺少留档 ' + folder + '/' + d)
  }
  assert.equal(score.requests, score.receipts)
  const packets: Packet[] = []
  const pending: { id: string, function: { name: string, arguments: string } }[] = []
  const finals = new Map<number, string>()
  const tools: Record<string, number> = {}
  const waitMs: number[] = []
  let time = Date.parse(startedAt)
  for (const file of names) {
    const req = readFile('requests/' + file)
    const ans = readFile('answers/' + file)
    const packet: Packet = parse(req)
    const raw = parse(ans)
    const receipt = parse(readFile('receipts/' + file))
    once(receipt.transmission)
    once(receipt.response.id)
    assert.ok(time <= Date.parse(receipt.issuedAt) && Date.parse(receipt.issuedAt) <= Date.parse(receipt.receivedAt))
    time = Date.parse(receipt.receivedAt)
    waitMs.push(time - Date.parse(receipt.issuedAt))
    assert.equal(receipt.requestDigest, fingerprint(req))
    assert.equal(receipt.answerDigest, fingerprint(ans))
    assert.deepEqual(Object.keys(packet).sort(), ['messages','tools'])
    for (const proposal of pending.splice(0)) {
      assert.deepEqual(packet.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === proposal.id), proposal)
      assert.equal(packet.messages.filter(m => m.role === 'tool' && m.tool_call_id === proposal.id).length, 1)
    }
    packets.push(packet)
    assert.equal(receipt.response.choices.length, 1)
    const { message, finish_reason } = receipt.response.choices[0]
    assert.equal(message.role, 'assistant')
    if (raw.calls) {
      assert.equal(finish_reason, 'tool_calls')
      assert.equal(message.tool_calls.length, raw.calls.length)
      for (const [index, call] of message.tool_calls.entries()) {
        once(call.id)
        const { name, arguments: args } = call.function
        assert.ok(packet.tools.some(t => t.function.name === name))
        assert.deepEqual(raw.calls[index], { name, args: parse(args) })
        pending.push(call)
        tools[name] = (tools[name] ?? 0) + 1
      }
    } else {
      assert.equal(finish_reason, 'stop')
      assert.equal(message.content, raw.answer)
      finals.set(packets.length, raw.answer)
    }
  }
  assert.ok(time <= Date.parse(score.finishedAt))
  assert.equal(pending.length, 0)
  assert.equal(finals.size, 2)
  assert.equal(messages.length, 4)
  assert.equal(state.records.filter((r: { action: string, status: string }) =>
    r.action === '智能体答复' && r.status === '完成').length, 2)
  const turns: Turn[] = []
  const grades = [0, 1].map(t => {
    const { observed, result, ...turn } = json('turn-' + (t + 1))
    for (const id of [turn.sourceId, turn.attachmentId, turn.replyId]) once(id)
    assert.equal(turn.firstRequest, (turns.at(-1)?.lastRequest ?? 0) + 1)
    assert.equal(turn.reply, finals.get(turn.lastRequest))
    assert.equal(turn.unchanged, isDeepStrictEqual(observed, desk.baseline))
    const source = messages.find(m => m.id === turn.sourceId)
    const reply = messages.find(m => m.id === turn.replyId)
    assert.ok(source?.mine && source.senderId === desk.accountId && source.conversationId === desk.conversationId)
    assert.equal(source.text, spec.turns[t].text)
    assert.ok(source.attachment?.name === spec.filename && source.attachment.id === turn.attachmentId)
    assert.equal(source.attachment.size, Buffer.byteLength(spec.turns[t].source))
    assert.ok(reply && reply.status === 'sent' && reply.agentId === desk.actorId && reply.conversationId === desk.conversationId)
    assert.equal(reply.replyTo, source.id)
    assert.equal(reply.text, turn.reply)
    turns.push(turn)
    const calc = grade(item, turns, packets)
    assert.deepEqual(result, parse(JSON.stringify(calc)))
    let controls = 0
    if (calc.passed) {
      const original = parse(turn.reply)
      // Test rejection by injecting faults into independent in-memory copies.
      for (const patch of [{ value: original.value + 1 }, { ok: !original.ok },
        { version: spec.turns[1 - t].exact.version }, { ask: original.ask === null ? '？' : null }]) {
        const edited = structuredClone(turns)
        edited[t].reply = JSON.stringify({ ...original, ...patch })
        assert.equal(grade(item, edited, packets).passed, false)
        controls++
      }
      const noTools = structuredClone(packets)
      const last = noTools[turn.lastRequest - 1]
      last.messages = last.messages.filter(m => m.role !== 'tool')
      assert.equal(grade(item, turns, noTools).passed, false)
      controls++
      if (t) {
        const noHistory = structuredClone(packets)
        const first = noHistory[turn.firstRequest - 1]
        first.messages = first.messages.filter(m => m.role !== 'assistant')
        assert.equal(grade(item, turns, noHistory).passed, false)
        controls++
      }
    }
    return { turn: t + 1, passed: calc.passed, controls, question: calc.question,
      failedChecks: Object.keys(calc.failures), failedFields: calc.fields.filter(f => !f.passed).map(f => f.field) }
  })
  assert.equal(turns[1].lastRequest, score.requests)
  assert.equal(score.passed, grades.every(g => g.passed))
  return { number: i + 1, folder, template: item.template, passed: score.passed, requests: packets.length,
    elapsedMs: Date.parse(score.finishedAt) - Date.parse(json('receipts/01').issuedAt), waitMs, tools, grades }
})
const all = reports.flatMap(r => r.grades)
const finishedAt = reports.map(r => parse(read(join(r.folder, 'score.json'))).finishedAt).sort().at(-1)
const report = { batch: name, startedAt, finishedAt, elapsedMs: Date.parse(finishedAt) - Date.parse(startedAt),
  dispatchDelay: delay, node, passed: reports.filter(r => r.passed).length, cases: reports.length,
  turns: all.length, passedTurns: all.filter(g => g.passed).length,
  requests: reports.reduce((n, r) => n + r.requests, 0),
  calls: reports.reduce((n, r) => n + Object.values(r.tools).reduce((a, b) => a + b, 0), 0),
  controls: all.reduce((n, g) => n + g.controls, 0), reports }
console.log(JSON.stringify(report, null, 2))
if (process.argv[3] === '--save') writeNew(join(directory, 'verified.json'), report)
if (report.passed !== report.cases) process.exitCode = 1
