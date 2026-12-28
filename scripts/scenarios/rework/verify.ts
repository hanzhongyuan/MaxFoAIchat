import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AppState, ProjectView } from '../../../src/shared/api.ts'
import { fingerprint, type Question } from '../../review/bridge.ts'
import { assignment, csv, decision, expected, goal, grade, issue, name } from './score.ts'

// Offline consistency only. Never write back, replay replies or merge attempts.
const root = resolve('artifacts/rework')
const selected = process.argv.slice(2)
const attempts = selected.length ? selected : readdirSync(root).filter(s => s.startsWith('round-'))
assert.ok(attempts.length, '没有可核对记录')
const seen = new Set<string>()
type Snapshot = { project: ProjectView, records: AppState['records'], files: string[], outbox: unknown[] }

function verify(round: string) {
  assert.match(round, /^round-[a-zA-Z\d_-]+$/)
  const directory = join(root, round)
  const read = (file: string) => readFileSync(join(directory, file), 'utf8')
  const json = (file: string) => JSON.parse(read(file + '.json'))
  const frozen = json('frozen'), score = json('score')
  assert.equal(score.passed, true, score.reason)
  const files = ['score.ts', 'run.ts', '../../review/bridge.ts', '../../../src/app/automation/index.ts']
  assert.deepEqual(frozen.hashes, Object.fromEntries(files.map(file =>
    [file, fingerprint(readFileSync(join(import.meta.dirname, file), 'utf8'))])))
  assert.deepEqual([frozen.goal, frozen.assignment, frozen.csv, frozen.name, frozen.issue, frozen.decision],
    [goal, assignment, csv, name, issue, decision])
  assert.deepEqual(frozen.expected, { v1: expected('v1'), v2: expected('v2') })
  const { result, packets, receipts } = score
  assert.equal(receipts.length, 2)
  assert.equal(packets.length, 2)
  assert.equal(readdirSync(join(directory, 'requests')).length, 2)
  assert.equal(readdirSync(join(directory, 'answers')).length, 2)
  const old = result.original.taskId, current = result.revised.taskId
  assert.ok(current && old && old !== current)
  assert.deepEqual([result.reopened, result.outbound, result.backups], [true, 0, 0])
  assert.deepEqual([result.delivery.taskId, result.delivery.version], [current, 'v2'])
  const path = '白榆书屋有效订单简报.md'
  assert.equal(result.delivery.path, path)
  const texts = [read('v1-验收稿.md'), read(path)]
  let source: string | undefined
  let timestamp = Date.parse(frozen.started)
  for (const [i, version] of (['v1', 'v2'] as const).entries()) {
    const receipt = receipts[i], packet = packets[i]
    assert.ok(timestamp <= Date.parse(packet.issuedAt) && Date.parse(packet.issuedAt) <= Date.parse(score.finished))
    timestamp = Date.parse(packet.issuedAt)
    assert.match(receipt.ref, /^[a-f0-9]{64}$/)
    assert.ok(!seen.has(receipt.ref))
    seen.add(receipt.ref)
    const base = 'auxiliary-' + receipt.ref.slice(0, 16)
    assert.deepEqual([packet.request, packet.reply], [base + '.json', base + '.md'])
    const q: Question = json('requests/' + base)
    assert.deepEqual([q.ref, q.reply], [receipt.ref, packet.reply])
    assert.equal(fingerprint(JSON.stringify(q.input.messages)), packet.digest)
    const users = q.input.messages.filter(m => m.role === 'user').map(m => m.content)
    assert.equal(users.length, 2)
    source ??= users[0]
    assert.ok(users[0] === source && source.endsWith(csv) && source.includes(name))
    assert.ok(users[1].includes(assignment) && users[1].includes(goal))
    for (const part of [texts[0], issue, decision]) assert.equal(users[1].includes(part), i === 1)
    const text = read('answers/' + packet.reply).replace(/^\uFEFF/, '').trim()
    assert.equal(fingerprint(text), receipt.digest)
    assert.equal(texts[i], text)
    assert.deepEqual(json('checked-' + version), grade(version, text))
    assert.throws(() => grade(i ? 'v1' : 'v2', text))
  }
  // These deliberately wrong variants run in memory after the live session.
  // Each keeps the new title, so rejecting a stale title alone cannot pass.
  const [first, second] = texts
  const valid = expected('v2'), prior = expected('v1')
  const changes = [
    second.replace(valid.peak, prior.peak),
    second.replace(String(valid.counts[0]), String(prior.counts[0])),
    second.replace(String(valid.counts.at(-1)), String(prior.counts.at(-1))),
    second.replace(valid.metric, prior.metric),
    second.replace(valid.metric, 'BY-81' + valid.metric),
    second.replace(/一季度\s*\d+\s*单，[^\n]+$/u, first.split('\n').at(-1)!),
  ]
  for (const changed of changes) {
    assert.notEqual(changed, second)
    assert.throws(() => grade('v2', changed))
  }
  const inspect = (stage: string, id: string, status: string, index: number, delivered = false) => {
    const { project, files, outbox } = json(stage) as Snapshot
    assert.equal(project.conversationId, result.conversationId)
    const task = project.tasks.find(t => t.id === id)
    assert.ok(task && task.assigneeId === result.agentId)
    assert.deepEqual([task.status, task.version, task.text], [status, 'v' + (index + 1), texts[index]])
    assert.deepEqual(files, delivered ? [path] : [])
    assert.deepEqual(outbox, [])
    return task
  }
  assert.equal(inspect('submitted-v1', old, 'submitted', 0).sourceMessageId, result.messageId)
  inspect('accepted-v1', old, 'accepted', 0)
  assert.ok(inspect('review', current, 'submitted', 0).blockers?.includes('专业分歧待复核'))
  inspect('submitted-v2', current, 'submitted', 1)
  inspect('accepted-v2', current, 'accepted', 1)
  inspect('delivered', current, 'delivered', 1, true)
  assert.equal(inspect('reopened', old, 'accepted', 0, true).reason, '已关联修订任务')
  const revised = inspect('reopened', current, 'delivered', 1, true)
  assert.deepEqual(revised.history, [{ version: 'v2', path }])
  assert.deepEqual([revised.revisionDiff?.beforeVersion, revised.revisionDiff?.afterVersion], ['v1', 'v2'])
  const { project, records } = json('reopened') as Snapshot
  assert.equal(project.tasks.length, 2)
  const d = project.disputes?.find(item => item.id === result.disputeId)
  assert.ok(d && d.taskId === current && d.status === 'resolved' && d.needsRevision && d.issue === issue && d.decision === decision)
  for (const id of [old, current]) {
    const actions = records.filter(r => r.task === id).map(r => r.action)
    for (const action of ['生成候选稿', '验收候选', '确认交付']) {
      assert.equal(actions.filter(a => a === action).length, id === old && action === '确认交付' ? 0 : 1)
    }
  }
  console.log(round, '通过。两次模型请求，原稿验收', prior.counts.at(-1), '单，重写后交付', valid.counts.at(-1), '单。')
  console.log('六份故意混入错误的样本均被拒绝。')
}

for (const round of attempts) {
  try { verify(round) } catch (error) {
    console.error(round, error)
    process.exitCode = 1
  }
}
