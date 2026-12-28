import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { adjusted, assignment, csv, draft, edit, file, final, hashes, ids, initial, material, originalTitle, source } from './case.ts'
import type { ProjectView } from '../../../src/shared/api.ts'

const name = process.argv[2]
assert.match(name, /^round-[a-zA-Z0-9]{6}$/)
const dir = resolve('artifacts/weekly-replay', name)
const read = (rel: string) => readFileSync(join(dir, rel))
const json = (rel: string) => JSON.parse(read(rel).toString('utf8'))
const frozen = json('frozen.json')
assert.deepEqual(frozen.material, material)
const live = hashes()
const driftNow = Object.keys(frozen.hashes).filter(key => live[key] !== frozen.hashes[key])
const run = json('run.json')
if (run.drift.length) {
  assert.deepEqual(run.drift, ['run.ts'])
  const original = read('frozen-run.ts.txt')
  assert.equal(fingerprint(original), frozen.hashes['run.ts'])
  const corrected = original.toString('utf8').replace('() => config.master.fill(0)', '() => { config.master.fill(0) }')
  assert.equal(fingerprint(corrected), live['run.ts'])
}
assert.equal(run.stage, 'completed', run.reason)
const { inbox } = json('channel.json')
assert.match(inbox, /^artifacts\/live-desk\/run-[a-zA-Z0-9]{6}$/)
type Step = { phase: 'draft'|'old'|'new', name: string, digest: string, transmitted: string, aborted?: string, received?: string }
type Invocation = { id: string, type: string, function: {name: string, arguments: string} }
type Message = { role: string, content: string, tool_calls?: Invocation[], tool_call_id?: string }
type Definition = { type: string, function: { name: string, parameters: unknown, description: string } }
type Packet = { model: string, messages: Message[], tools: Definition[] }
const calls: Step[] = run.calls
const names = calls.map(c => c.name)
assert.deepEqual(names, calls.map((_, i) => String(i + 1).padStart(2, '0') + '.json'))
const expected = names.filter(n => n !== run.paused)
for (const sub of ['requests', 'answers', 'captured']) {
  assert.deepEqual(readdirSync(join(dir, inbox, sub)).sort(), sub === 'requests' ? names : expected)
}
const packets: Packet[] = names.map(n => json(join(inbox, 'requests', n)))
const transmissions = new Set<string>()
const toolIds = new Set<string>()
const tools: string[] = []
const texts: string[] = []
let discovered = '', loaded = ''
let definition: Definition | undefined
let resume = 0
const newStart = calls.findIndex(row => row.phase === 'new')
assert.ok(newStart > 1 && calls[newStart - 1].name === run.paused)
assert.deepEqual(calls.map(c => c.phase),
  ['draft', ...Array(newStart - 1).fill('old'), ...Array(calls.length - newStart).fill('new')])
for (const [i, row] of calls.entries()) {
  const packet = packets[i]
  const digest = fingerprint(read(join(inbox, 'requests', row.name)))
  assert.equal(row.digest, digest)
  const content = packet.messages.filter(m => m.role === 'user').map(m => m.content).join('\n')
  assert.ok(content.includes(row.phase === 'draft' ? assignment : edit))
  assert.ok(content.includes(row.phase === 'new' ? adjusted : initial))
  assert.ok(!content.includes(row.phase === 'new' ? initial : adjusted))
  assert.ok(content.includes(row.phase === 'draft' ? csv : draft))
  if (row.phase !== 'draft') assert.doesNotMatch(content, /LOCKER-/)
  if (i === newStart) {
    assert.ok(definition)
    assert.deepEqual(packet.tools.find(t => t.function.name === 'text_stats'), definition)
    assert.deepEqual(packet.messages.map(m => m.role), ['system', 'user'])
  }
  if (row.name === run.paused) {
    assert.ok(row.aborted && !row.received)
    assert.ok(row.aborted >= row.transmitted && row.aborted <= calls[newStart].transmitted)
    continue
  }
  assert.ok(row.received && !row.aborted)
  const record = json(join(inbox, 'captured', row.name))
  const answer = json(join(inbox, 'answers', row.name))
  assert.equal(digest, record.requestDigest)
  assert.equal(fingerprint(read(join(inbox, 'answers', row.name))), record.answerDigest)
  assert.ok(row.transmitted <= record.issuedAt && record.issuedAt <= record.receivedAt && record.receivedAt <= row.received)
  assert.ok(record.transmission && !transmissions.has(record.transmission))
  transmissions.add(record.transmission)
  assert.equal(record.response.model, packet.model)
  assert.equal(record.response.choices.length, 1)
  const choice = record.response.choices[0]
  if (i === 0 || i === calls.length - 1) {
    const body = i ? final : draft
    assert.deepEqual(answer, { answer: body })
    assert.equal(choice.finish_reason, 'stop')
    assert.deepEqual(choice.message, { role: 'assistant', content: body })
    continue
  }
  assert.equal(choice.finish_reason, 'tool_calls')
  const invocations: Invocation[] = choice.message.tool_calls
  assert.equal(invocations.length, 1)
  const [invoke] = invocations
  const tool = invoke.function.name, args = JSON.parse(invoke.function.arguments)
  assert.deepEqual(answer, { calls: [{ name: tool, args }] })
  assert.equal(invoke.type, 'function')
  assert.ok(invoke.id && !toolIds.has(invoke.id))
  toolIds.add(invoke.id)
  assert.ok(packet.tools.some(t => t.function.name === tool))
  assert.equal(calls[i + 1].phase, row.phase)
  const next = packets[i + 1]
  assert.deepEqual(next.messages.slice(0, -2), packet.messages)
  assert.deepEqual(next.messages.at(-2), { role: 'assistant', content: '', tool_calls: invocations })
  const response = next.messages.at(-1)!
  assert.equal(response.role, 'tool')
  assert.equal(response.tool_call_id, invoke.id)
  const { status, output } = JSON.parse(response.content)
  assert.equal(status, 'succeeded')
  if (tool === 'find_tool') {
    if (row.phase === 'new') resume++
    assert.ok(!packet.tools.some(t => t.function.name === 'text_stats'))
    if (args.query) {
      discovered = output.find((o: {name: string}) => o.name === 'text_stats')?.ref
      assert.ok(discovered)
      tools.push('search')
    } else {
      assert.ok(discovered && args.ref === discovered && output.ref === discovered)
      assert.equal(output.name, 'text_stats')
      loaded = output.ref
      definition = next.tools.find(t => t.function.name === 'text_stats')
      assert.ok(definition)
      assert.deepEqual(definition.function.parameters, output.inputSchema)
      tools.push('load')
    }
  } else {
    assert.equal(tool, 'text_stats')
    assert.ok(loaded && definition)
    assert.deepEqual(packet.tools.find(t => t.function.name === tool), definition)
    assert.deepEqual(Object.keys(args), ['text'])
    const text = args.text
    texts.push(text)
    assert.deepEqual(output, { characters: [...text].length, bytes: Buffer.byteLength(text), lines: 1 })
    tools.push(row.phase + '-stats')
  }
}
assert.deepEqual(tools, ['search', 'load', 'old-stats', 'new-stats', 'new-stats'])
assert.deepEqual(texts, [originalTitle, ...final.split('\n').slice(0, 2)])
assert.equal(resume, 0)

const stages = ['01-draft', '02-accepted', '03-assigned', '04-interrupt', '05-proposed', '06-decided',
  '07-candidate', '08-approved', '09-delivered', '10-reopened']
const frames = stages.map(id => json(id + '.json'))
const project = (i: number): ProjectView => frames[i - 1].project
const task = (i: number, id: string) => {
  const item = project(i).tasks.find(t => t.id === id)
  assert.ok(item)
  return item
}
const original = task(1, run.draftId)
const editor = task(3, ids.editor)
assert.ok(original.sourceMessageId && original.version && editor.assigneeId !== original.assigneeId)
assert.equal(original.title, assignment)
assert.equal(editor.title, edit)
assert.equal(frames[3].paused, run.paused)
assert.deepEqual(frames[4].change, { baseVersion: 1, goal: adjusted })
const proposalId = frames[4].receipt.proposalId
assert.deepEqual(frames[4].receipt, { proposalId, goalVersion: 1, status: 'pending' })
assert.deepEqual(frames[5].decision, { ids: [proposalId], expectedVersion: 1, goal: adjusted, keep: [run.draftId, ids.editor] })
assert.deepEqual(frames[5].receipt, { goalVersion: 2, status: 'resolved' })
const stateNames = ['running', 'running', 'paused', 'running', 'submitted', 'accepted', 'delivered', 'delivered']
for (let i = 1; i <= stages.length; i++) {
  const g = project(i), frame = frames[i - 1]
  assert.equal(g.conversationId, run.projectId)
  assert.equal(g.goal, i <= 5 ? initial : adjusted)
  assert.equal(g.goalVersion, i <= 5 ? 1 : 2)
  assert.equal(g.tasks.length, i <= 2 ? 1 : 3)
  assert.deepEqual(frame.files, i <= 8 ? [] : [file])
  const first = task(i, run.draftId)
  assert.deepEqual([first.text, first.sourceMessageId, first.version, first.assigneeId, first.status],
    [draft, original.sourceMessageId, original.version, original.assigneeId, i === 1 ? 'submitted' : 'accepted'])
  assert.deepEqual(first.history, [])
  if (i < 3) continue
  const review = task(i, ids.editor), appendix = task(i, ids.appendix)
  assert.deepEqual(review.dependsOn, [first.id])
  assert.deepEqual(appendix.dependsOn, [ids.editor])
  assert.equal(review.assigneeId, editor.assigneeId)
  assert.equal(review.status, stateNames[i - 3])
  assert.equal(review.text, i <= 6 ? undefined : final)
  assert.equal(appendix.status, i <= 5 ? 'waiting' : 'cancelled')
  assert.equal(appendix.text, undefined)
  assert.equal(appendix.version, undefined)
  for (const t of g.tasks) assert.equal(t.blockers?.includes('目标待裁定'), i === 5)
  if (i < 5) continue
  assert.equal(g.goals?.length, 1)
  const proposal = g.goals![0]
  assert.equal(proposal.id, proposalId)
  assert.equal(proposal.status, i === 5 ? 'pending' : 'resolved')
  if (i > 5) assert.deepEqual(proposal.decision, { ownerId: proposal.authorId, version: 2, goal: adjusted })
  if (i < 7) continue
  const version = task(7, ids.editor).version
  assert.ok(version && review.version === version)
  assert.deepEqual(review.history, i < 9 ? [] : [{ version, path: file }])
  if (i >= 9) assert.equal(review.path, file)
}
const last = frames.at(-1)
type Event = { action: string, status: string, task?: string, scopeId?: string, actor?: string }
const audit = (last.records as Event[]).filter(event => event.scopeId === run.projectId)
const finished = audit.filter(event => event.action === '生成候选稿' && event.status === '完成')
assert.deepEqual(finished.map(event => event.task).sort(), [run.draftId, ids.editor].sort())
const stopped = audit.filter(event => event.action === '模型调用' && event.status === 'stopped')
assert.deepEqual(stopped.map(event => event.task), [ids.editor])
const deliveries = audit.filter(event => event.action === '确认交付' && event.status === '已处理')
assert.deepEqual(deliveries.map(event => event.task), [ids.editor])
assert.deepEqual(last.downloaded, { name: source, base64: Buffer.from(csv).toString('base64') })
for (const queue of [last.backups, last.outbound, last.outbox]) assert.deepEqual(queue, [])
assert.deepEqual(readdirSync(join(dir, 'official')), [file])
const actual = read(join('official', file))
assert.ok(actual.equals(Buffer.from(final)))
const denialReasons = new Map([
  ['held-delivery', /目标待裁定/], ['stale-version', /版本已变化/],
  ['missing-dependency', /保留的任务仍依赖已撤步骤/], ['not-accepted', /验收|交付/],
])
assert.deepEqual(run.denials.map((d: { operation: string }) => d.operation), [...denialReasons.keys()])
for (const denial of run.denials) assert.match(denial.reason, denialReasons.get(denial.operation)!)
const summary = {
  verified: true, run: name, stage: run.stage, requests: calls.length, receipts: transmissions.size,
  replayOf: existsSync(join(dir, 'replay-source.json')) ? json('replay-source.json').source : null,
  cancelled: run.paused, textsDeliveredByModel: finished.length, toolExecutions: toolIds.size,
  hostStops: stopped.length, officialDeliveries: deliveries.length,
  searches: tools.filter(t => t === 'search').length, loads: tools.filter(t => t === 'load').length,
  resumedDirectoryCalls: resume, statistics: texts.map(text => ({ text, bytes: Buffer.byteLength(text) })),
  loadedRef: loaded, adjustment: { from: project(4).goalVersion, to: project(10).goalVersion,
    preserved: frames[5].decision.keep, removed: task(10, ids.appendix).id },
  denials: run.denials, official: { file, bytes: actual.length, digest: fingerprint(actual) },
  frames: Object.fromEntries(stages.map(id => [id, fingerprint(read(id + '.json'))])),
  observedDrift: run.drift, frozen: fingerprint(read('frozen.json')), trace: fingerprint(read('run.json')),
}
if (process.argv.includes('--record')) writeNew(join(dir, 'score.json'), summary)
if (existsSync(join(dir, 'score.json'))) assert.deepEqual(json('score.json'), summary)
console.log(JSON.stringify({ ...summary, frames: undefined, driftNow }, null, 2))
