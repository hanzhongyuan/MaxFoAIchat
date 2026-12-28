import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ExperienceManager } from '../src/harness/skills/index.ts'
import { Learning } from '../src/host/learning.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, ProjectView, Settings, TaskView } from '../src/shared/api.ts'

function setup(t: TestContext) {
  const db = new SqliteStore()
  const writer: Agent = { id: 'writer', name: '小林', role: '写作', ownerId: 'me', ownerName: '我', shared: false }
  const actor = { agentId: writer.id, scopeId: 'project' }
  const settings: Settings = {
    workspace: '', notifications: false, retryCount: 3, retentionDays: 7, skillDepth: 8,
    model: { provider: 'demo', model: 'fixture', endpoint: '', effort: 'default', roles: ['chat'] },
  }
  const learning = new Learning(db, { accountId: 'me', agents: () => [writer], settings: () => settings })
  const lessons = new ExperienceManager(db)
  t.after(async () => { await learning.close(); db.close() })

  async function observe(task: TaskView, feedback: 'accepted' | 'corrected' | 'changed') {
    const project: ProjectView = {
      conversationId: actor.scopeId, goal: '核实月报', status: 'active', events: [], tasks: [task],
    }
    await learning.observe(project, task, feedback)
  }
  function read(section = '预算') {
    const hit = lessons.findLessons(actor, '月报').find(item => item.methodSummary.includes(section))
    assert.ok(hit, '缺少含有' + section + '栏的月报经验')
    return { ...hit, ...lessons.readCases(actor, hit) }
  }
  return { learning, observe, read }
}

function report(id: string, month: number, version: string, budget: string, accepted = false): TaskView {
  return {
    id, version, title: month + ' 月月报', status: accepted ? 'accepted' : 'submitted',
    dependsOn: [], assigneeId: 'writer', text: '## 进展\n' + month + ' 月已交付\n## 预算\n' + budget,
  }
}

test('同一月报连续纠错两版，第三版验收恢复一例，另一份月报验收才起草', async t => {
  const { learning, observe, read } = setup(t)
  const first = report('A', 1, 'v1', '尚未核对', true)
  await observe(first, 'accepted')
  learning.linkRevision('project', 'A', 'A-edit')
  await observe(first, 'corrected')
  const second = report('A-edit', 1, 'v2', '含税 100 元，税额待补')
  await observe(second, 'corrected')
  await observe(second, 'corrected')
  assert.equal(read().unresolved.length, 2)

  const fixed = report('A-edit', 1, 'v3', '含税 100 元，其中税额 5 元', true)
  await observe(fixed, 'accepted')
  await observe(fixed, 'accepted')
  const repaired = read()
  assert.deepEqual([repaired.successCount, repaired.failureCount, repaired.score], [2, 2, 1 / 4])
  assert.deepEqual(repaired.unresolved.map(item => item.artifactVersion), [])
  assert.equal(repaired.caseCount, 1)
  assert.deepEqual(learning.list(), [])

  await observe(report('B', 2, 'v1', '含税 200 元，其中税额 10 元', true), 'accepted')
  const both = read()
  assert.deepEqual([both.successCount, both.failureCount, both.score, both.caseCount], [3, 2, 1 / 3, 2])
  assert.deepEqual(learning.list().map(item => item.status), ['待试跑'])
})

test('纠错后又追加要求，追加本身不扣分也不解决旧错，最终验收才恢复案例', async t => {
  const { observe, read } = setup(t)
  await observe(report('A', 1, 'v1', '未填金额'), 'corrected')
  await observe(report('A', 1, 'v2', '100 元'), 'changed')
  const pending = read()
  assert.deepEqual([pending.successCount, pending.failureCount, pending.caseCount], [0, 1, 0])
  assert.deepEqual(pending.unresolved.map(item => item.artifactVersion), ['v1'])

  await observe(report('A', 1, 'v3', '100 元，另附明细', true), 'accepted')
  const fixed = read()
  assert.deepEqual([fixed.successCount, fixed.failureCount, fixed.score], [1, 1, 1 / 5])
  assert.deepEqual([fixed.caseCount, fixed.unresolved.length], [1, 0])
})

test('两份月报都收到纠错，修复一月不能顺带解决二月的问题', async t => {
  const { learning, observe, read } = setup(t)
  await observe(report('A', 1, 'v1', '金额待核'), 'corrected')
  const january = read().unresolved[0].correctionId
  await observe(report('B', 2, 'v1', '金额待核'), 'corrected')
  const february = read().unresolved.find(item => item.correctionId !== january)
  assert.ok(february)

  await observe(report('A', 1, 'v2', '100 元', true), 'accepted')
  const partial = read()
  assert.deepEqual(partial.unresolved.map(item => item.correctionId), [february.correctionId])
  assert.equal(partial.caseCount, 1)
  assert.deepEqual(learning.list(), [])

  await observe(report('B', 2, 'v2', '200 元', true), 'accepted')
  const both = read()
  assert.deepEqual([both.failureCount, both.caseCount, both.unresolved.length], [2, 2, 0])
  assert.deepEqual(learning.list().map(item => item.status), ['待试跑'])
})

test('同一任务换过栏目组合，恢复预算写法后只解决该写法的纠错', async t => {
  const { observe, read } = setup(t)
  await observe(report('A', 1, 'v1', '待核'), 'corrected')
  await observe({ ...report('A', 1, 'v2', ''), text: '## 进展\n一月已交付\n## 风险\n待确认' }, 'corrected')
  const risk = read('风险').unresolved[0].correctionId
  await observe(report('A', 1, 'v3', '100 元', true), 'accepted')
  const other = read('风险')
  assert.deepEqual(other.unresolved.map(item => item.correctionId), [risk])
  assert.deepEqual([other.successCount, other.failureCount, other.caseCount], [0, 1, 0])
  const fixed = read('预算')
  assert.deepEqual([fixed.successCount, fixed.failureCount, fixed.caseCount, fixed.unresolved.length], [1, 1, 1, 0])
})

test('第二版已被纠错，迟到的第一版和第二版验收都不能代替第三版修复', async t => {
  const { observe, read } = setup(t)
  const first = report('A', 1, 'v1', '100 元')
  const second = report('A', 1, 'v2', '含税 100 元，其中税额 50 元')
  await observe(first, 'changed')
  await observe(second, 'corrected')

  for (const prior of [first, second]) {
    await observe({ ...prior, status: 'accepted' }, 'accepted')
    const pending = read()
    assert.deepEqual(pending.unresolved.map(item => item.artifactVersion), ['v2'], prior.version)
    assert.equal(pending.caseCount, 0)
  }

  await observe(report('A', 1, 'v3', '含税 100 元，其中税额 5 元', true), 'accepted')
  const fixed = read()
  assert.deepEqual([fixed.failureCount, fixed.caseCount, fixed.unresolved.length], [1, 1, 0])
})
