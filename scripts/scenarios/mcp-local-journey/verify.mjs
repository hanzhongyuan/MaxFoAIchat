import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fingerprint, writeNew } from '../../review/bridge.ts'
import { criteria, questions } from './plan.ts'
import { samples } from './fixture.ts'

const id = process.argv[2]
assert.match(id, /^(run|replay)-[A-Za-z0-9]{6}$/)
assert.ok(process.argv.length === 3 || process.argv.length === 4 && process.argv[3] === '--check-only')
const dir = resolve('artifacts/mcp-local-journey', id)
const read = (...path) => readFileSync(join(dir, ...path))
const json = (...path) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(read(...path)))
const plan = json('plan.json'), end = json('end.json'), network = json('network.json')
const chat = ['upgrade', 'interrupt', 'reopen']
const stages = [...chat, 'project']
const snapshots = Object.fromEntries(stages.map(stage => [stage, json(stage + '.json')]))
const packets = ['chat', 'project'].flatMap(area =>
  readdirSync(join(dir, area, 'requests')).sort().map(file => ({
    area, file, request: json(area, 'requests', file), proposal: json(area, 'answers', file),
    captured: json(area, 'captured', file),
  })))
const events = stage => network.filter(e => e.stage === stage)
const rpc = stage => events(stage).filter(e => e.kind === 'rpc')
const methods = stage => rpc(stage).map(e => e.rpc.method)
const rows = stage => packets.filter(p => p.captured.stage === stage)
const functions = p => p.request.tools.map(t => t.function)
const receipts = p => p.request.messages.filter(m => m.role === 'tool')
const lookup = p => functions(p).find(t => t.name === 'lookup_bin')
const response = p => p.captured.response.choices[0].message
const checks = {}
function check(key, fn) {
  try { fn(); checks[key] = { ok: true } }
  catch (error) {
    checks[key] = { ok: false, error: String(error).slice(0, 1200) }
    console.error(key, error)
  }
}
function delivered(stage, value) {
  const { runs, user, reply, actorId, privateId } = snapshots[stage]
  assert.equal(runs.length, 1)
  assert.equal(runs[0].status, 'answered')
  assert.equal(user.text, questions[stage])
  assert.equal(reply.conversationId, privateId)
  assert.equal(reply.agentId, actorId)
  assert.equal(reply.replyTo, user.id)
  assert.equal(reply.status, 'sent')
  assert.equal(reply.text, runs[0].text)
  assert.equal(reply.text, response(rows(stage).at(-1)).content)
  assert.deepEqual(JSON.parse(reply.text), value)
}
const handshake = ['initialize', 'notifications/initialized', 'tools/list']
const direct = [...handshake, 'tools/call']

check('cold', () => {
  assert.deepEqual(events('upgrade').slice(0, 3).map(e => e.kind), ['listen', 'configured', 'send'])
  const [first] = rows('upgrade')
  assert.deepEqual(functions(first).map(f => f.name), ['find_tool'])
  assert.ok(rpc('upgrade').length, '本机服务未收到握手请求')
  assert.ok(Date.parse(first.captured.receivedAt) <= Date.parse(rpc('upgrade')[0].at))
  assert.deepEqual(methods('upgrade').slice(0, 4), direct)
})
check('upgrade', () => {
  const wire = rpc('upgrade')
  assert.deepEqual(methods('upgrade'), [...direct, 'tools/list', 'tools/call'])
  assert.deepEqual(wire[3].rpc.params.arguments, { bin: 'A17' })
  assert.equal(wire[3].response[0].method, 'notifications/tools/list_changed')
  assert.deepEqual(wire[5].rpc.params.arguments, { location: samples.A17.next })
  assert.equal(wire[3].session, wire[5].session)
  const sequence = rows('upgrade')
  const first = sequence.findIndex(p => lookup(p)?.parameters?.required.includes('bin'))
  const next = sequence.findIndex(p => lookup(p)?.parameters?.required.includes('location'))
  assert.ok(first >= 0 && next > first)
  assert.ok(sequence.slice(first + 1, next).some(p => !lookup(p)))
  assert.ok(sequence.slice(next).every(p => !lookup(p)?.parameters?.properties.bin))
  const loads = snapshots.upgrade.runs[0].operations.map(o => o.result.output).filter(entry => entry?.inputSchema)
  assert.equal(loads.length, 2)
  assert.equal(loads[0].bindingRef, loads[1].bindingRef)
  assert.notEqual(loads[0].version, loads[1].version)
  assert.notEqual(loads[0].ref, loads[1].ref)
  assert.deepEqual(sequence.filter(p => p.proposal.calls?.some(c => c.name === 'lookup_bin'))
    .map(p => lookup(p).parameters), loads.map(t => t.inputSchema))
  const both = snapshots.upgrade.runs[0].operations.map(o => o.result.output)
    .find(list => Array.isArray(list) && list.some(row => row.ref === loads[1].ref))
  assert.equal(both.find(row => row.ref === loads[1].ref).availability, 'ready')
  assert.ok(!both.some(row => row.ref === loads[0].ref && row.availability === 'ready'))
  delivered('upgrade', { 首位: 'A17', 首数: 18, 次位: 'R42', 次数: 27, 合计: 45 })
})
check('interrupt', () => {
  const wire = rpc('interrupt')
  assert.deepEqual(methods('interrupt'), ['initialize', ...direct])
  assert.equal(wire[0].response, 'socket closed during initialize')
  assert.notEqual(wire[0].epoch, wire[1].epoch)
  assert.deepEqual(events('interrupt').slice(1, 5).map(e => e.kind), ['rpc', 'close', 'listen', 'rpc'])
  assert.ok(rows('interrupt').some(p => receipts(p).some(m => {
    const r = JSON.parse(m.content)
    return r.status === 'failed' || Array.isArray(r.output) && !r.output.length
  })))
  assert.deepEqual(wire.at(-1).rpc.params.arguments, { location: 'Z08' })
  delivered('interrupt', { 货位: 'Z08', 件数: 61 })
})
check('refresh', () => {
  const sequence = events('reopen')
  assert.deepEqual(sequence.slice(0, 3).map(e => e.kind), ['close', 'offline-refresh', 'listen'])
  assert.deepEqual(sequence[1].data, [{ service: 'ledger', error: 'NETWORK' }])
  assert.deepEqual(sequence.find(e => e.kind === 'online-refresh')?.data, [{ service: 'ledger', count: 1 }])
  assert.equal(sequence[6].kind, 'online-refresh')
  assert.deepEqual(methods('reopen').slice(0, 3), handshake)
  assert.equal(sequence[0].epoch + 1, sequence[2].epoch)
})
check('reopen', () => {
  const reopened = events('reopen').find(e => e.kind === 'reopened')
  assert.deepEqual(reopened.data, events('upgrade').find(e => e.kind === 'configured').data)
  assert.equal(snapshots.reopen.privateId, snapshots.upgrade.privateId)
  assert.equal(snapshots.reopen.actorId, snapshots.upgrade.actorId)
  assert.deepEqual(methods('reopen'), [...handshake, ...direct])
  assert.notEqual(rpc('reopen')[0].issued, rpc('reopen')[3].issued)
  assert.deepEqual(rpc('reopen').at(-1).rpc.params.arguments, { location: 'K56' })
  const [p] = rows('reopen')
  assert.deepEqual(functions(p).map(f => f.name), ['find_tool'])
  assert.equal(receipts(p).length, 0)
  assert.ok(!p.request.messages.some(m => m.tool_calls))
  assert.ok(p.request.messages.some(m => m.role === 'user' && m.content.includes(questions.upgrade)))
  delivered('reopen', { 货位: 'K56', 件数: 32 })
})
check('project', () => {
  const { target, first, original, changed, restored, last, runs, defaultModel } = snapshots.project
  const unavailable = json('unavailable.json')
  assert.equal(unavailable.status, 400)
  assert.equal(unavailable.body.model, 'desk-alpha')
  assert.equal(defaultModel, 'desk-alpha')
  assert.equal(first.status, 'failed')
  assert.ok(first.pauseId)
  assert.equal(first.id, target.taskId)
  assert.ok(unavailable.body.messages.some(m => m.role === 'user' && m.content.includes(questions.project)))
  for (const task of [changed, restored, last]) {
    assert.equal(task.id, first.id)
    assert.deepEqual(task.modelOverride, { model: 'desk-beta', effort: 'high' })
    assert.equal(task.assigneeId, first.assigneeId)
  }
  assert.ok(original.length === 1 && runs.length === 1 && original[0].taskId === runs[0].taskId && runs[0].taskId)
  assert.equal(last.status, 'submitted')
  assert.equal(last.text, '无法核验')
  assert.equal(last.text, response(rows('project').at(-1)).content)
  assert.ok(rows('project').every(p => p.request.model === 'desk-beta' && p.request.reasoning_effort === 'high'))
  assert.ok(rows('project')[0].request.messages.some(m => m.role === 'user' && m.content.includes(questions.project)))
  assert.ok(rows('project').some(p => p.proposal.calls?.some(c => c.name === 'find_tool'
    && c.args.name === 'lookup_bin' && c.args.service === 'ledger')))
  assert.ok(rows('project').some(p => receipts(p).some(m => {
    const receipt = JSON.parse(m.content)
    return receipt.status === 'failed' && receipt.reason === 'UNAVAILABLE'
  })))
  assert.equal(rpc('model-offline').length + rpc('project').length, 0)
  for (const p of rows('project')) {
    assert.ok(!lookup(p))
    assert.ok(!JSON.stringify(p.request).includes('A17'))
  }
})
check('integrity', () => {
  assert.equal(end.error, undefined)
  assert.deepEqual(plan.hashes, end.hashes)
  assert.deepEqual(plan.questions, questions)
  assert.deepEqual(plan.criteria, criteria)
  assert.deepEqual(plan.samples, samples)
  assert.deepEqual(Object.keys(checks), Object.keys(criteria).slice(0, -1))
  assert.ok(!network.some(e => e.kind === 'serverError' || e.credential))
  const ids = new Set([json('unavailable.json').transmission])
  const sessions = new Set()
  const messages = new Set()
  const wireIds = new Set()
  for (const e of network.filter(e => e.kind === 'rpc')) {
    assert.ok(!JSON.stringify(e.rpc).includes('东库'))
    assert.equal(e.protocol, '2025-11-25')
    if (e.rpc.method === 'initialize') {
      assert.equal(e.session, undefined)
      if (e.issued) { assert.ok(!sessions.has(e.issued)); sessions.add(e.issued) }
    } else assert.ok(sessions.has(e.session))
    if (e.rpc.id) {
      assert.ok(!wireIds.has(e.rpc.id))
      wireIds.add(e.rpc.id)
    }
  }
  for (const stage of stages) {
    const list = rows(stage)
    const [run] = snapshots[stage].runs
    assert.equal(run.actorId, snapshots[stage].actorId)
    assert.equal(run.modelRequests.length, list.length)
    assert.equal(run.operations.length, list.flatMap(p => p.proposal.calls ?? []).length)
    const sent = []
    for (const [i, p] of list.entries()) {
      const { captured, proposal, request, area, file } = p
      assert.equal(captured.requestDigest, fingerprint(read(area, 'requests', file)))
      assert.equal(captured.answerDigest, fingerprint(read(area, 'answers', file)))
      assert.ok(!ids.has(captured.transmission) && captured.transmission)
      ids.add(captured.transmission)
      assert.ok(Date.parse(captured.receivedAt) >= Date.parse(captured.issuedAt))
      assert.equal(captured.response.model, request.model)
      if ('answer' in proposal) {
        assert.equal(i, list.length - 1)
        assert.equal(response(p).content, proposal.answer)
        continue
      }
      const calls = response(p).tool_calls
      assert.deepEqual(calls.map(c => ({ name: c.function.name, args: JSON.parse(c.function.arguments) })), proposal.calls)
      for (const c of calls) {
        assert.ok(!messages.has(c.id))
        messages.add(c.id)
        const op = run.operations.find(o => o.call.id === c.id)
        assert.ok(functions(p).some(t => t.name === c.function.name))
        assert.equal(op.effect, 'read')
        assert.equal(op.stage, 'settled')
        assert.equal(op.id, op.result.id)
        assert.equal(op.call.ref, op.result.ref)
        assert.deepEqual(op.call.args, JSON.parse(c.function.arguments))
        const evidence = receipts(list[i + 1]).filter(m => m.tool_call_id === c.id)
        assert.equal(evidence.length, 1)
        const { status, output, reason, receipt } = op.result
        assert.deepEqual(JSON.parse(evidence[0].content), JSON.parse(JSON.stringify({ status, output, reason, receipt })))
        if (c.function.name !== 'lookup_bin') continue
        assert.equal(status, 'succeeded')
        const e = rpc(stage).find(e => e.rpc.id === op.result.requestId)
        assert.equal(e.rpc.method, 'tools/call')
        assert.equal(e.rpc.params.name, c.function.name)
        assert.deepEqual(e.rpc.params.arguments, op.call.args)
        const frame = Array.isArray(e.response) ? e.response.at(-1) : e.response
        assert.equal(frame.id, e.rpc.id)
        assert.deepEqual(frame.result.content, output.content)
        assert.equal(output.source.name, c.function.name)
        assert.equal(output.source.service, 'ledger')
        const selected = run.operations.find(o => o.step < op.step && o.result?.output?.ref === op.call.ref)
        assert.equal(selected.result.output.version, output.source.version)
        assert.equal(selected.result.output.bindingRef, output.source.bindingRef)
        sent.push(e.rpc.id)
      }
    }
    assert.deepEqual(sent, rpc(stage).filter(e => e.rpc.method === 'tools/call').map(e => e.rpc.id))
  }
})
const evidence = [...stages.map(stage => stage + '.json'), 'plan.json', 'network.json', 'end.json', 'unavailable.json',
  ...packets.flatMap(p => ['requests', 'answers', 'captured'].map(s => p.area + '/' + s + '/' + p.file))]
const score = { id, source: plan.source ?? null, checks,
  responses: packets.length, businessReads: network.filter(e => e.rpc?.method === 'tools/call').length,
  evidence: Object.fromEntries(evidence.map(file => [file, fingerprint(read(file))])) }
const file = join(dir, 'score.json')
if (existsSync(file)) assert.deepEqual(score, json('score.json'))
else if (process.argv[3] !== '--check-only') writeNew(file, score)
console.log(id, checks, score.responses, '模型答复，', score.businessReads, '业务读取')
if (Object.values(checks).some(c => !c.ok)) process.exitCode = 1
