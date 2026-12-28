/** Offline check of saved records. --strict also checks product outcomes. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const root = resolve(import.meta.dirname, '../../..')
const base = join(root, 'artifacts', 'skill-replay')
const runs = process.argv.slice(2).filter(arg => arg !== '--strict')
assert.ok(runs.length, '请指定本轮输出的一个或多个证据目录名（harness-、edges- 或 desktop- 开头）')
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const id = n => String(n).padStart(2, '0')
const failures = []
const differs = []
function checkInputs(name, input) {
  const sources = input.inputs ?? input
  const entries = [...Object.entries(sources), ...Object.entries(input.dist ?? {}).map(([k, v]) => ['dist/' + k, v])]
  for (const [file, expected] of entries) {
    assert.match(file, /^(?:dist|ui|src|scripts)\/[a-z0-9/.\-_]+$/iu)
    assert.ok(!file.includes('..'))
    const path = join(root, file)
    if (!existsSync(path) || digest(path) !== expected) differs.push(name + '/' + file)
  }
}
function desktop(read, folder) {
  const result = read('result')
  const actions = Array.from({ length: result.actions }, (_, n) => read('action-' + id(n + 1)))
  assert.deepEqual(result.errors, [])
  assert.deepEqual(actions.map(a => a.action), ['skill.save', 'skill.trial', 'skill.save', 'skill.trial',
    'skill.save', 'skill.trial', 'skill.rollback', 'skill.get', 'skill.rollback', 'skill.copy'])
  assert.deepEqual(actions.map(a => [a.result.revision, a.result.activeRevision ?? null, a.result.status]), [
    [1, null, '待试跑'], [1, 1, '已启用'], [2, 1, '待试跑'], [2, 1, '试跑未通过'], [3, 1, '待试跑'],
    [3, 3, '已启用'], [3, 1, '已验证'], [3, 1, '已验证'], [3, 3, '已启用'], [1, null, '待试跑'],
  ])
  const original = actions[0].result, copy = actions.at(-1).result
  for (const { result: detail } of actions.slice(0, -1)) assert.equal(detail.id, original.id)
  assert.notEqual(copy.id, original.id)
  assert.deepEqual(copy.copiedFrom, { skillId: original.id, revision: 3 })
  assert.equal(copy.instructions, actions[8].result.instructions)
  assert.equal(result.requests.length, 3)
  for (const [i, pair] of result.requests.entries()) {
    const seq = id(i + 1)
    assert.equal(pair.incoming, 'request-' + seq + '.json')
    assert.equal(pair.reply, 'answer-' + seq + '.json')
    assert.equal(digest(join(folder, pair.incoming)), pair.requestHash)
    assert.equal(digest(join(folder, pair.reply)), pair.replyHash)
    const request = read('request-' + seq)
    const reply = read('answer-' + seq).answer
    const detail = actions[i * 2 + 1].result
    assert.deepEqual(request.messages, [
      { role: 'system', content: detail.instructions + '\n只输出样例处理结果。' },
      { role: 'user', content: detail.sample },
    ])
    assert.equal(request.tools, undefined)
    const values = detail.sample.split(',')
    const duplicates = [...new Set(values.filter(v => values.indexOf(v) !== values.lastIndexOf(v)))]
    if (detail.instructions.includes('降序')) duplicates.sort().reverse()
    else if (detail.instructions.includes('升序')) duplicates.sort()
    else assert.match(detail.instructions, /首次出现/)
    assert.equal(reply, duplicates.join(','))
    assert.equal(detail.checks[0].passed, reply === detail.expected)
  }
  for (const [prefix, marker] of [['01-editor', '试跑输入'], ['02-original', '已启用'], ['03-failed', '试跑未通过'],
    ['04-revised', '已启用'], ['05-rollback', '选用 v1'], ['06-relogin', '选用 v1'], ['07-copy', '待试跑']]) {
    const shot = read(prefix)
    assert.equal(digest(join(folder, prefix + '.png')), shot.hash)
    assert.ok(shot.screen.includes(marker), prefix + ' 缺少预期界面内容')
  }
}
function harness(read) {
  const { a, b } = read('01-sent')
  const { A, B, current, receipts } = read('02-received')
  assert.equal(receipts.length, 7)
  for (const [sent, local] of [[a.packet, A], [b.packet, B]]) {
    const child = sent.children[0]
    assert.deepEqual([sent.skillId, sent.revision, child.skillId, child.revision], ['42', 1, '17', 2])
    assert.notEqual(local.copied.identity, sent.identity)
    assert.deepEqual(local.before.copiedFrom, local.parent)
    assert.equal(local.before.status, 'draft')
    assert.deepEqual(local.copied.dependencies, [local.child])
    for (const [node, ref] of [[sent, local.parent], [child, local.child]]) {
      const receipt = receipts.find(r => r.forwardedBy === sent.creatorAgentId && r.incomingSkillId === node.skillId &&
        r.incomingRevision === node.revision)
      assert.deepEqual(receipt.local, ref)
    }
  }
  assert.notEqual(A.parent.skillId, B.parent.skillId)
  assert.notEqual(A.child.skillId, B.child.skillId)
  assert.equal(current.skillId, A.child.skillId)
  assert.equal(current.revision, 3)
  const trial = read('03-handover'), after = read('04-resume'), repair = read('05-repairs')
  for (const batch of [trial.approved, trial.failed, repair.failed, repair.fixed, repair.noBackup.batch]) {
    for (const row of batch.cases) assert.equal(row.passed, isDeepStrictEqual(row.expected, row.output))
    assert.equal(batch.status, batch.cases.every(row => row.passed) ? 'passed' : 'failed')
  }
  assert.equal(trial.evaluations, 1)
  assert.equal(trial.running.activeRuns, 1)
  assert.equal(after.final.activeRuns, 0)
  assert.deepEqual(trial.approved.affected, ['北仓计数', '南仓计数', '汇总'])
  assert.equal(trial.approved.status, 'passed')
  assert.equal(trial.failed.status, 'failed')
  assert.deepEqual(after.events.slice(0, trial.events.length), trial.events)
  const runs = { 本月: [2, 2], 下月: [3, 3], 甲原件: [2, 2], 周报: [2, 2], 乙副本: [2, 2] }
  for (const [label, versions] of Object.entries(runs)) {
    const calls = after.events.filter(e => e.runId === label && e.path.length === 2)
    const childId = label === '乙副本' ? B.child.skillId : A.child.skillId
    assert.deepEqual(calls.map(e => e.path[1]), versions.map(v => [childId, v]))
  }
  assert.deepEqual(after.copiedPins, [current])
  assert.deepEqual(after.resumed.value, [13, 11])
  assert.deepEqual(after.weekly.value, ['13件', '11件'])
  assert.deepEqual(after.alternate.value, [2, 1])
  assert.deepEqual(repair.failed.cases.map(c => c.passed), [true, false, true])
  assert.equal(repair.fallbackVersion.revision, 1)
  assert.equal(repair.fixed.root.revision, 4)
  assert.equal(repair.fixed.status, 'passed')
  assert.equal(repair.noBackup.current, null)
  const { visited, reasons } = read('06-cycles')
  assert.deepEqual(visited, ['复核', '转交'])
  for (const k of ['recursiveRevision', 'static', 'dynamic']) assert.match(reasons[k], /Recursive skill path/)
  assert.match(reasons.depth, /Skill depth limit 2/)
  assert.match(reasons.crossOrigin, /No matching child/)
  assert.match(reasons.conflict, /Conflicting forwarding record/)
  const host = read('07-host')
  assert.match(host.dependencies, /只能|请只提交/)
  assert.equal(Object.keys(host.blocked).length, 4)
  for (const msg of Object.values(host.blocked)) assert.match(msg, /暂不支持/)
  assert.deepEqual(read('result').reasons, reasons)
}
function edges(read) {
  const rows = read('01-reselect'), control = read('02-uninterrupted'), resumed = read('03-interrupted')
  assert.deepEqual(rows.map(r => r.wanted.revision), [2, 1, 2])
  assert.deepEqual(rows.map(r => r.expected), ['k21', 'K21', 'k21'])
  assert.equal(resumed.beforeRestart.status, 'running')
  const fallback = data => {
    assert.equal(data.manifest.trialsInProgress, 0)
    assert.equal(data.resume.status, 'failed')
    assert.deepEqual(data.resume.attempts.map(attempt => attempt.passed), [true, false])
    assert.equal(data.history.find(item => item.revision === 1).status, 'ready')
    return isDeepStrictEqual(data.prior, data.current)
  }
  const observed = {
    reselectAfterRollback: rows.every(r => r.verdict === 'passed' && isDeepStrictEqual(r.wanted, r.pin) &&
      r.output.status === 'complete' && r.output.value === r.expected),
    fallbackWithoutInterruption: fallback(control),
    fallbackAfterTrialResume: fallback(resumed),
  }
  assert.deepEqual(read('result'), observed)
  for (const [item, ok] of Object.entries(observed)) if (!ok) failures.push(item)
}
for (const name of runs) {
  assert.ok(/^(desktop|harness|edges)-[A-Za-z0-9]+$/.test(name) && basename(name) === name)
  const folder = join(base, name)
  const read = stem => JSON.parse(readFileSync(join(folder, stem + '.json'), 'utf8').replace(/^\uFEFF/u, ''))
  checkInputs(name, read('inputs'))
  if (name.startsWith('desktop-')) desktop(read, folder)
  else if (name.startsWith('harness-')) harness(read)
  else edges(read)
  console.log(name, '留档一致')
}
if (differs.length) console.warn('相对本次留档已变动或缺失的文件', differs)
if (failures.length) {
  console.warn('产品行为未达到预期', failures)
  if (process.argv.includes('--strict')) process.exitCode = 1
}
