import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

// Offline evidence check only. Never infer a group or generate a model response.
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const inputs = process.argv.slice(2)
assert.ok(inputs.length, '传入一个或多个 run-xxxxxx、roles-xxxxxx 或 manual-xxxxxx 目录名')
for (const name of inputs) {
  assert.match(name, /^(run|roles|manual)-[a-zA-Z0-9]{6}$/u)
  const base = resolve('artifacts/triage-limit', name)
  assert.equal(realpathSync.native(base), base)
  const bytes = path => readFileSync(join(base, path))
  const json = path => JSON.parse(bytes(path + '.json').toString('utf8'))
  const step = path => json('steps/' + path)
  const setup = json('setup')
  const summary = json('summary')
  const selected = name.startsWith('manual-')
  const control = selected || name.startsWith('roles-')
  assert.equal(summary.passed, true)
  assert.equal(summary.requests, summary.receipts)
  for (const folder of ['traffic', 'requests', 'answers', 'captured', 'receipts']) {
    assert.equal(readdirSync(join(base, folder)).length, summary.requests)
  }
  const final = step(control ? '04-reported' : '09-final')
  const refs = new Set()
  const reviewed = []
  let manual = 0
  for (const file of readdirSync(join(base, 'receipts')).sort()) {
    const row = json('receipts/' + file.slice(0, -5))
    const payload = bytes('traffic/' + file)
    const packet = JSON.parse(payload.toString('utf8'))
    assert.equal(hash(payload), row.requestDigest)
    assert.ok(row.issuedAt < row.receivedAt && row.receivedAt <= summary.finishedAt)
    assert.ok(row.transmission && !refs.has(row.transmission))
    refs.add(row.transmission)
    const ref = hash(JSON.stringify([row.transmission, row.receipt.role, packet]))
    assert.equal(ref, row.receipt.ref)
    assert.equal(row.answer, 'auxiliary-' + ref.slice(0, 16) + '.md')
    const envelope = json('requests/' + row.answer.slice(0, -3))
    assert.equal(envelope.ref, ref)
    assert.equal(envelope.reply, row.answer)
    assert.deepEqual(envelope.input, packet)
    const answer = bytes('answers/' + row.answer)
    assert.ok(answer.equals(bytes('captured/' + row.answer)))
    assert.equal(hash(answer), row.answerDigest)
    const result = row.response.choices[0].message.content
    assert.equal(row.response.id, 'review-' + ref)
    assert.equal(answer.toString('utf8').trim(), result)
    assert.equal(hash(result), row.receipt.digest)
    const system = packet.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
    const audit = system.includes(setup.templates.find(t => t.id === 'audit').instructions)
    if (audit) manual++
    if (packet.reasoning_effort !== 'high') continue
    assert.equal(audit, false)
    assert.match(system, /只读核查同一轮的任务/)
    assert.equal(packet.tools, undefined)
    const items = JSON.parse(packet.messages[1].content).items
    const finding = JSON.parse(result)
    const report = final.reports.find(r => r.reason === finding.reason)
    assert.ok(report && report.count === items.length)
    const group = final.groups.find(g => g.id === report.groupId && g.revision === report.revision)
    assert.deepEqual(group.items.map(i => i.id), items.map(i => i.id))
    for (const key of ['suspects', 'reason', 'contrary', 'uncertain']) assert.deepEqual(report[key], finding[key])
    assert.ok(final.records.some(r => r.status.includes(report.reason)))
    assert.ok(!final.messages.some(m => m.text.includes(report.reason)))
    const pending = step(reviewed.length ? '08-matching' : '03-pending')
    const after = step(reviewed.length ? '09-final' : '04-reported')
    assert.ok(row.issuedAt <= pending.observedAt && pending.observedAt <= row.receivedAt)
    for (const key of ['scheduled', 'tasks', 'stats', 'batches']) assert.deepEqual(after[key], pending[key])
    reviewed.push({ file, items: items.length })
  }
  assert.equal(manual, 1)
  assert.equal(reviewed.length, summary.automaticReviewRequests)
  assert.equal(reviewed.length, final.records.length)
  assert.equal(reviewed.length, final.reports.length)
  if (control) {
    assert.deepEqual(setup.initialLocal.roles, setup.original.roles)
    assert.equal(step('01-off').inspections, 0)
    assert.equal(step('02-on').inspections, 0)
    if (selected) {
      const pick = step('03-selected')
      const replay = step('05-replayed')
      const neighbor = step('01-neighbor')
      assert.equal(pick.selection.conversationId, setup.conversationId)
      assert.equal(pick.selection.confirmed, true)
      assert.deepEqual(final.counts, [1, 10, 11])
      assert.equal(neighbor.tasks.length, 12)
      assert.deepEqual(neighbor.tasks, replay.other.tasks)
      assert.deepEqual(replay.other.records, [])
      assert.deepEqual(replay.records, final.records)
      assert.equal(replay.reviewCalls, 1)
      assert.ok(replay.inspectedRounds.every(id => id === setup.conversationId))
    }
  } else {
    const done = step('02-delivered')
    assert.equal(done.scheduled.length, 10)
    assert.ok(done.scheduled.every(t => t.status === 'DONE'))
    assert.equal(done.reviewCalls, 0)
    for (const d of json('deliveries')) {
      assert.equal(d.digest, hash(d.content))
      assert.equal(d.content, done.tasks.find(t => t.id === d.taskId).text)
    }
    assert.deepEqual(step('04-reported').records, step('05-replayed').records)
    assert.deepEqual(step('06-divided').groups, step('04-reported').groups)
    assert.deepEqual(step('07-overlap').counts, [5, 6, 11])
    assert.deepEqual(final.counts, [5, 11, 11])
  }
  console.log(JSON.stringify({ name, receipts: refs.size, manual, reviewed, verified: true }))
}
