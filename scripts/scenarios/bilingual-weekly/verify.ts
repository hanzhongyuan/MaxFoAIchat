import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AppState } from '../../../src/shared/api.ts'
import { fingerprint, type Question } from '../../review/bridge.ts'
import { assignment, csv, decision, expected, filename, grade, issue, source, translation } from './case.ts'
import { project, task } from './desk.ts'

const round = process.argv[2]
assert.match(round, /^round-[A-Za-z0-9]{6}$/)
const path = realpathSync.native(resolve('artifacts/bilingual-weekly', round))
const read = (name: string) => readFileSync(join(path, name))
const json = (name: string) => JSON.parse(read(name + '.json').toString('utf8'))
const snapshot = (name: string) => json(name) as AppState & { files: string[] }
const frozen = json('frozen'), score = json('score')
const replay = existsSync(join(path, 'REPLAY.json')) ? json('REPLAY') : undefined
assert.equal(frozen.csv, csv)
assert.equal(frozen.source, source)
assert.equal(frozen.filename, filename)
assert.equal(frozen.assignment, assignment)
assert.equal(frozen.decision, decision)
assert.equal(frozen.issue, issue)
assert.deepEqual(frozen.estimate, expected('estimate'))
assert.deepEqual(frozen.signed, expected('signed'))
const names = ['estimate-zh', 'estimate-en', 'signed-zh', 'signed-en']
const seen = new Set<string>()
const answers: string[] = []
assert.equal(score.receipts.length, score.prompts.length)
for (const [i, row] of score.receipts.entries()) {
  const { name, reply, digest } = score.prompts[i]
  assert.equal(name, names[i])
  assert.match(reply, /^auxiliary-[0-9a-f]{16}\.md$/u)
  const q = json('requests/' + reply.slice(0, -3)) as Question
  assert.equal(q.reply, reply)
  assert.equal(q.ref, row.ref)
  assert.equal(q.role, row.role)
  assert.equal(reply, row.role + '-' + row.ref.slice(0, 16) + '.md')
  assert.match(row.transmission, /^[0-9a-f-]{36}$/u)
  assert.ok(!seen.has(row.transmission))
  seen.add(row.transmission)
  assert.equal(fingerprint(JSON.stringify([row.transmission, row.role, q.input])), q.ref)
  assert.equal(fingerprint(JSON.stringify(q.input)), digest)
  const raw = read('captured/' + reply)
  assert.equal(fingerprint(raw), row.captured)
  if (replay) {
    assert.equal(replay.mode, 'capture-replay')
    assert.notEqual(replay.originalReceipts[i].ref, row.ref)
    assert.equal(replay.originalReceipts[i].captured, row.captured)
  }
  assert.ok(read('answers/' + reply).equals(raw))
  const body = raw.toString('utf8').trim()
  assert.equal(fingerprint(body), row.digest)
  const basis = i < 2 ? 'estimate' : 'signed'
  const language = i % 2 ? 'en' : 'zh'
  const inputs = q.input.messages.filter(m => m.role === 'user').map(m => m.content)
  if (language === 'en') {
    assert.deepEqual(inputs, [translation(basis, answers[i - 1])])
    assert.doesNotMatch(JSON.stringify(q.input), /RACK-/u)
  } else {
    const text = inputs.join('\n')
    assert.ok(text.includes(csv) && text.includes(assignment))
    for (const requirement of [issue, decision, answers.slice(0, 2).join('\n\n')].filter(Boolean))
      assert.equal(text.includes(requirement), i === 2)
  }
  grade(basis, language, body)
  answers.push(body)
}

assert.equal(answers.length, 4, '没有收齐四次实收答复')
assert.ok(score.deliveryVerified && score.result && score.stage === 'completed', '全链路交付尚未核实')
const { old, chosen, parent, room, grants, delivery, hash } = score.result
const before = answers.slice(0, 2).join('\n\n')
const after = answers.slice(2).join('\n\n')
const initial = snapshot('01-zh-estimate')
const acceptedBefore = snapshot('03-bilingual-estimate')
const dispute = snapshot('04-dispute')
const rewritten = snapshot('06-zh-signed')
const merged = snapshot('08-bilingual-signed')
const accepted = snapshot('09-accepted')
const delivered = snapshot('10-delivered')
const reopened = snapshot('11-reopened')
const translations = snapshot('12-translations')
assert.notEqual(old.taskId, chosen.taskId)
assert.equal(task(initial, parent, old.taskId).text, answers[0])
assert.equal(task(acceptedBefore, parent, old.taskId).text, before)
assert.equal(task(dispute, parent, chosen.taskId).text, before)
assert.equal(task(rewritten, parent, chosen.taskId).text, answers[2])
assert.equal(task(reopened, parent, old.taskId).text, before)
assert.equal(task(reopened, parent, old.taskId).reason, '已关联修订任务')
assert.equal(project(reopened, parent).disputes?.find(d => d.id === score.result.disputeId)?.decision, decision)
assert.equal(new Set(grants).size, 2)
for (const [i, basis] of (['estimate', 'signed'] as const).entries()) {
  const state = snapshot(i ? '07-en-signed' : '02-en-estimate')
  const g = state.collaborations.find(c => c.id === grants[i])
  assert.ok(g?.status === 'active' && g.duration === 'once' && g.payerId === g.requesterId && g.ownerId !== g.payerId)
  assert.ok(Object.values(g.approvals).every(Boolean))
  assert.equal(g.materialVersion, fingerprint(translation(basis, answers[i * 2])))
  const reply = task(translations, room, g.taskId)
  assert.equal(reply.text, answers[i * 2 + 1])
  assert.equal(reply.status, 'accepted')
  assert.equal(translations.collaborations.find(c => c.id === g.id)?.status, 'finished')
}
for (const s of [initial, acceptedBefore, dispute, rewritten, merged, accepted]) assert.deepEqual(s.files, [])
assert.equal(task(merged, parent, chosen.taskId).status, 'submitted')
assert.equal(task(accepted, parent, chosen.taskId).status, 'accepted')
for (const s of [merged, accepted, delivered, reopened]) {
  const current = task(s, parent, chosen.taskId)
  assert.equal(current.version, chosen.version)
  assert.equal(current.text, after)
}
assert.deepEqual(read('official/' + filename), Buffer.from(after))
assert.deepEqual(readdirSync(join(path, 'official')), [filename])
assert.equal(fingerprint(after), hash)
assert.equal(read('confirm.txt').toString('utf8').trim(), 'APPROVE ' + hash)
assert.equal(delivery.path, filename)
assert.equal(delivery.taskId, chosen.taskId)
assert.equal(delivery.version, chosen.version)
assert.ok(delivery.deliveryId)
assert.deepEqual(task(reopened, parent, chosen.taskId).history, [{ version: chosen.version, path: filename }])
assert.deepEqual(score.denials.map((d: {action:string}) => d.action),
  ['guest-accept-estimate', 'superseded-deliver', 'guest-accept-signed', 'stale-accept', 'unapproved-deliver'])
const headings = [rewritten, merged, accepted, delivered, reopened].map(s => task(s, parent, chosen.taskId))
const current = headings.map(t => t.revisionDecision === decision || (t.title.includes('签收量') && !t.title.includes('预估')))
assert.deepEqual(score.headings.map((entry: { current: boolean }) => entry.current), current)
const notices = reopened.messages.filter(m => m.agentId && m.text.includes(chosen.version + ' 已'))
assert.deepEqual(notices.map(({ seq, text }) => ({ seq, text })), score.result.notices)
const stale = notices.filter(m => m.text.includes('按预估量')).map(m => m.seq)
const lastReview = snapshot('05-ruling').messages.at(-1)!.seq
const obsolete = reopened.messages.filter(m => m.seq > lastReview && m.agentId && m.text.includes('按预估量')).map(m => m.seq)
const passed = current.every(Boolean) && notices.length >= 2 && !stale.length
assert.equal(score.passed, passed)
console.log(JSON.stringify({ round, replayFrom: replay?.source, evidenceVerified: true, deliveryVerified: true,
  requests: seen.size, digest: hash, currentRuling: current, staleDeliveryNotices: stale,
  staleAfterRuling: obsolete, driftDuringRun: score.drift, passed }, null, 2))
if (!passed) process.exitCode = 1
