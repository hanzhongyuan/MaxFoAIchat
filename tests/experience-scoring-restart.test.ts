import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ExperienceManager, learningManifest, type Outcome } from '../src/harness/skills/index.ts'
import { Learning } from '../src/host/learning.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, ProjectView, Settings, TaskView } from '../src/shared/api.ts'

const actor = { agentId: 'writer', scopeId: 'reports' }
const observation = { taskSummary: '编制月报', methodSummary: '按栏目核对原始资料', sourceRefs: ['checklist'] }

function disk(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'xp-'))
  const path = join(dir.path, 'data.sqlite')
  let db = new SqliteStore(path)
  t.after(() => { db.close(); dir.remove() })
  return { get db() { return db }, reopen() { db.close(); return db = new SqliteStore(path) } }
}

function success(taskId: string, version = 'v1'): Outcome {
  const run = taskId + '/' + version
  return {
    taskId, deliveryId: taskId + '-report', executionId: run, artifactVersion: version,
    requirements: '月报包括进展和预算', steps: observation.methodSummary, methodConfirmed: true,
    eventId: run + '/self', sourceRef: run + '/self', outcome: 'success', feedback: 'self',
  }
}

test('经验排序按当前 K 重算，重开数据库后覆盖值仍有效且成败证据不变', t => {
  const store = disk(t)
  const first = new ExperienceManager(store.db)
  const one = first.recordObservation(actor, observation)
  const two = first.recordObservation(actor, { ...observation, methodSummary: '按编号核对原始资料' })
  first.reportOutcome(actor, one, success('A'))
  for (const id of ['B', 'C', 'D']) {
    first.reportOutcome(actor, two, {
      ...success(id), steps: '按编号核对原始资料', outcome: id === 'D' ? 'failure' : 'success',
    })
  }
  const ranking = (manager: ExperienceManager) =>
    manager.findLessons(actor, '月报').map(hit => [hit.experienceId, hit.score])
  const evidence = first.readCases(actor, two)
  assert.equal(first.get(actor, one).score, 1 / 3)
  assert.equal(first.get(actor, two).score, 2 / 6)
  first.setRecommendationOffset(5)
  assert.deepEqual(ranking(first), [[two.experienceId, 2 / 9], [one.experienceId, 1 / 6]])

  const next = new ExperienceManager(store.reopen(), { recommendationOffset: 1 })
  assert.deepEqual(ranking(next), [[two.experienceId, 2 / 9], [one.experienceId, 1 / 6]])
  next.setRecommendationOffset(0)
  for (const invalid of [-1, Infinity, NaN]) assert.throws(() => next.setRecommendationOffset(invalid))
  assert.deepEqual(ranking(next), [[one.experienceId, 1], [two.experienceId, 2 / 4]])
  next.setRecommendationOffset()
  assert.deepEqual(ranking(next), [[one.experienceId, 1 / 2], [two.experienceId, 2 / 5]])
  const restored = new ExperienceManager(store.reopen())
  assert.equal(restored.get(actor, two).score, 2 / 6)
  assert.deepEqual(restored.readCases(actor, two), evidence)
})

test('自评后漏做原要求另计一次失败，重复回执和新增需求跨重启不重复计分', t => {
  const store = disk(t)
  const first = new ExperienceManager(store.db)
  const ref = first.recordObservation(actor, observation)
  const self = success('A')
  const correction: Outcome = {
    ...self, feedback: 'user', outcome: 'correction', correctionId: 'missing-budget',
    sourceRef: 'user/漏写原定预算', eventId: 'correction-1',
  }
  const change: Outcome = {
    ...self, feedback: 'user', outcome: 'change', sourceRef: 'user/新增风险分析', eventId: 'change-1',
  }
  first.reportOutcome(actor, ref, self)
  assert.equal(first.get(actor, ref).score, 1 / 3)
  first.reportOutcome(actor, ref, correction)
  assert.equal(first.get(actor, ref).score, 1 / 5)
  first.reportOutcome(actor, ref, change)
  const before = first.evidence(actor, ref)
  assert.deepEqual(before.map(event => event.outcome), ['success', 'correction', 'change'])

  const next = new ExperienceManager(store.reopen())
  assert.deepEqual(next.recordObservation(actor, observation), ref)
  for (const row of [change, correction, self]) assert.equal(next.reportOutcome(actor, ref, row).replay, true)
  assert.throws(() => next.reportOutcome(actor, ref, { ...correction, outcome: 'change' }), /conflict/)
  assert.deepEqual(next.evidence(actor, ref), before)
  next.reportOutcome(actor, ref, { ...correction, eventId: 'forward', sourceRef: 'forwarded' })
  const pending = next.get(actor, ref)
  assert.deepEqual([pending.successCount, pending.failureCount, pending.score, pending.caseCount], [1, 1, 1 / 5, 0])
  assert.deepEqual(next.readCases(actor, ref).unresolved[0].proofRefs, [correction.sourceRef, 'forwarded'])
  assert.deepEqual(pending.warnings, [])
  next.reportOutcome(actor, ref, { ...success('A', 'v2'), resolves: ['missing-budget'] })
  const fixed = next.get(actor, ref)
  assert.deepEqual([fixed.successCount, fixed.failureCount, fixed.score, fixed.caseCount], [2, 1, 2 / 6, 1])
})

test('宿主重开后补齐原交付，与另一独立任务共同生成并试跑一个技能，重放不重复生成', async t => {
  const store = disk(t)
  const agent: Agent = { id: actor.agentId, name: '小陈', role: '统计', ownerId: 'me', ownerName: '我', shared: false }
  const settings: Settings = {
    workspace: '', notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: { provider: 'demo', model: 'fixture', endpoint: 'http://127.0.0.1:11434/v1', effort: 'default', roles: ['chat'] },
  }
  const options = { accountId: 'me', agents: () => [agent], settings: () => settings }
  let learning = new Learning(store.db, options)
  const original: TaskView = {
    id: 'A', title: '统计字数：甲', text: '共 1 个字符，1 行，UTF-8 占 3 字节。',
    version: 'v1', status: 'accepted', dependsOn: [], assigneeId: agent.id,
  }
  const other = { ...original, id: 'B', title: '统计字数：乙丙', text: '【本机统计】共 2 个字符，1 行，UTF-8 占 6 字节。' }
  const fixed = { ...original, id: 'A-edit', version: 'v2', text: '【本机统计】' + original.text }
  function observe(task: TaskView, feedback: Parameters<Learning['observe']>[2] = 'accepted') {
    const project: ProjectView = {
      conversationId: actor.scopeId, goal: '统计字数，标明本机统计', status: 'active', events: [], tasks: [task],
    }
    return learning.observe(project, task, feedback)
  }
  try {
    await observe(original)
    learning.linkRevision(actor.scopeId, original.id, fixed.id)
    await observe(original, 'corrected')
    await observe(other)
    await observe(other, 'changed')
    assert.deepEqual(learning.list(), [])
    await learning.close()
    learning = new Learning(store.reopen(), options)
    await observe(original, 'corrected')
    await observe(other)
    assert.deepEqual(learning.list(), [])
    assert.match(learning.suggest(agent.id, actor.scopeId, '统计字数')[0], /2 成，1 败/)
    await observe(fixed)
    const enabled = learning.list()
    assert.deepEqual(enabled.map(s => [s.source, s.status, s.activeRevision]), [['learned', '已启用', 1]])
    const detail = await learning.command('skill.get', { id: enabled[0].id })
    assert.ok(!Array.isArray(detail))
    assert.deepEqual(detail.checks.map(check => check.passed), [true, true, true])
    const [hit] = new ExperienceManager(store.db).findLessons(actor, '统计字数')
    assert.deepEqual([hit.successCount, hit.failureCount, hit.score, hit.caseCount], [3, 1, 3 / 7, 2])
    const snapshot = learningManifest(store.db)
    await learning.close()
    learning = new Learning(store.reopen(), options)
    await Promise.all([observe(fixed), observe(other), observe(fixed), observe(original, 'corrected')])
    assert.deepEqual(learningManifest(store.db), snapshot)
    assert.deepEqual(learning.list(), enabled)
    assert.match(learning.suggest(agent.id, actor.scopeId, '统计字数：丁')[0], /可选技能/)
  } finally { await learning.close() }
})
