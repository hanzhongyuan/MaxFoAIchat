import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { ExperienceManager, learningManifest } from '../src/harness/skills/index.ts'
import { installation } from '../src/host/config.ts'
import { Learning } from '../src/host/learning.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Input, ProjectView, Settings, TaskView } from '../src/shared/api.ts'

const one = '共 2 个字符，1 行，UTF-8 占 7 字节。'
const two = '共 3 个字符，2 行，UTF-8 占 3 字节。'

test('生成后只给可验算的本机候选记自评，两个独立验收才启用技能，同版验收只补证据', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? import.meta.dirname : tmpdir()
  const dir = mkdtempDisposableSync(join(root, 'assess-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const cloud = new SqliteStore()
  const replies = ['## 进展\n已整理\n## 风险\n无', '共 2 个字符，1 行，UTF-8 占 2 字节。', one, one, two]
  const prompts: string[] = []
  config.modelPort = { fetch: async (_, init) => {
    const messages: { content: string }[] = JSON.parse(String(init?.body)).messages
    prompts.push(messages.map(m => m.content).join('\n'))
    return Response.json({ choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: replies[prompts.length - 1] } }] })
  } }
  const host = new Session(config, createCloud(cloud))
  let db: SqliteStore | undefined
  t.after(async () => { await host.close(); db?.close(); cloud.close(); dir.remove() })
  const run = async (action: string, input: Input = {}) =>
    (await host.call(action, { requestId: randomUUID(), ...input })).data
  const state = await run('register', { username: 'self-check', password: randomUUID() })
  db = SqliteStore.forAccount(join(config.home, 'accounts'), state.session!.accountId)
  const lessons = new ExperienceManager(db)
  const settings = state.settings!
  await run('settings.save', { settings: { ...settings, model: { ...settings.model, provider: 'local', roles: ['chat'] } } })
  const agentId = (await run('agent.create', { name: '小陈', role: '核对' })).agents[0].id
  const conversationId = (await run('create', { title: '本地核对', kind: 'project', agentIds: [agentId] })).activeId!
  const actor = { agentId, scopeId: conversationId }
  async function submit(text: string, attachment?: { name: string; base64: string }) {
    await run('send', { conversationId, agentId, text, attachment })
    const deadline = performance.now() + 12_000
    do {
      const project = (await run('state')).projects.find(p => p.conversationId === conversationId)
      const task = project?.tasks.find(t => t.title === text)
      if (task?.status === 'submitted') return task
      if (task?.status === 'failed' || task?.status === 'accepted') assert.fail(task.reason ?? task.status)
      await delay(20)
    } while (performance.now() < deadline)
    assert.fail('缺少候选稿 ' + text)
  }
  await submit('整理月报')
  await submit('统计字数：中文')
  await submit('统计字数：乙🌱', { name: '原文.txt', base64: Buffer.from('附件另有原文').toString('base64') })
  assert.match(prompts[2], /附件另有原文/)
  assert.equal(learningManifest(db).observations, 0)
  const first = await submit('统计字符：甲🌱')
  assert.match(prompts[3], /统计字符：甲🌱\n\n项目目标\n本地核对/)
  const [ref] = lessons.findLessons(actor, '统计字数')
  assert.ok(ref, '独立验算通过的已提交版本缺少自评')
  assert.equal(ref.score, 1 / 3)
  assert.deepEqual(lessons.evidence(actor, ref).map(e => e.feedback), ['self'])
  const second = await submit('统计字数：a\nb')
  assert.equal(lessons.get(actor, ref).successCount, 2)
  assert.deepEqual((await run('state')).skills, [])
  const accept = (task: TaskView) => ({
    conversationId, taskId: task.id, version: task.version, requestId: randomUUID(),
  })
  await run('project.accept', accept(first))
  assert.deepEqual((await run('state')).skills, [])
  assert.deepEqual(lessons.readCases(actor, ref).facts.map(f => f.feedbackTypes), [['self', 'accepted'], ['self']])
  const request = accept(second)
  await run('project.accept', request)
  const deadline = performance.now() + 5000
  let enabled = (await run('state')).skills
  while (!enabled.some(s => s.status === '已启用') && performance.now() < deadline) {
    await delay(20)
    enabled = (await run('state')).skills
  }
  assert.deepEqual(enabled.map(s => [s.status, s.source]), [['已启用', 'learned']])
  assert.equal(lessons.get(actor, ref).score, 2 / 4)
  assert.deepEqual(lessons.readCases(actor, ref).facts.map(f => f.feedbackTypes), [['self', 'accepted'], ['self', 'accepted']])
  const snapshot = learningManifest(db)
  await run('project.accept', request)
  assert.deepEqual(learningManifest(db), snapshot)
  const correction = { ...accept(first), corrected: true, text: '【本机统计】' + one }
  await run('project.revise', correction)
  await run('project.revise', correction)
  await run('project.revise', { ...accept(second), corrected: false, text: '【本机统计】' + two })
  const counts = lessons.get(actor, ref)
  assert.deepEqual([counts.successCount, counts.failureCount, counts.score], [2, 1, 2 / 6])
  assert.deepEqual(lessons.evidence(actor, ref).map(e => e.feedback), ['self', 'self', 'accepted', 'accepted', 'user', 'user'])
  await run('settings.save', { settings })
  const demo = await submit('统计字数：甲乙丙')
  assert.equal(demo.text, '【本机统计】共 3 个字符，1 行，UTF-8 占 9 字节。')
  assert.equal(lessons.get(actor, ref).successCount, 3)
  assert.equal(prompts.length, replies.length)
})

test('版本、权限、原始输入或任一统计量无法核实时不写自评，重启重放不重复计分', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'check-'))
  const path = join(dir.path, 'account.sqlite')
  const agent: Agent = { id: 'writer', name: '小陈', role: '统计', ownerId: 'me', ownerName: '我', shared: false }
  const settings: Settings = {
    workspace: '', notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: { provider: 'demo', model: 'stub', endpoint: 'http://127.0.0.1:11434/v1', effort: 'default', roles: ['chat'] },
  }
  let allowed = false
  const options = { accountId: agent.ownerId, agents: () => [agent], settings: () => settings, canRun: () => allowed }
  let db = new SqliteStore(path)
  let learning = new Learning(db, options)
  t.after(async () => { await learning.close(); db.close(); dir.remove() })
  const candidate: TaskView = {
    id: 'A', title: '统计字符：甲🌱', text: one, assigneeId: agent.id, dependsOn: [], status: 'submitted', version: 'v1',
  }
  const view = (task: TaskView): ProjectView =>
    ({ conversationId: 'project', status: 'active', goal: '统计字数', events: [], tasks: [task] })
  const actor = { agentId: agent.id, scopeId: 'project' }
  function assess(changes: Partial<TaskView> = {}) {
    const task = { ...candidate, ...changes }
    learning.assess(view(task), task.id, task.version!)
  }
  assess()
  allowed = true
  learning.assess(view(candidate), 'A', 'v2')
  learning.assess({ ...view(candidate), status: 'closed' }, 'A', 'v1')
  for (const invalid of [
    { status: 'accepted' }, { status: 'running' }, { version: 'v2' }, { assigneeId: 'other' },
    { sourceMessageId: 'unverified' }, { dependsOn: ['unknown'] }, { revisionDecision: '改为统计其他原文' },
    { text: one.replace('2 个', '3 个') }, { text: one.replace('1 行', '2 行') }, { text: one.replace('7 字节', '6 字节') },
    { text: one + '本地演示候选稿' }, { title: '整理月报', text: '## 进展\n已整理\n## 风险\n无' },
  ] satisfies Partial<TaskView>[]) assess(invalid)
  assert.equal(learningManifest(db).observations, 0)
  assess()
  const before = learningManifest(db)
  assert.equal(before.observations, 1)
  assert.match(learning.suggest(actor.agentId, actor.scopeId, '统计字数')[0], /1 成，0 败.*1 次成功仅有程序自评/)
  await learning.close()
  db.close()
  db = new SqliteStore(path)
  learning = new Learning(db, options)
  assess()
  assert.deepEqual(learningManifest(db), before)
  const lessons = new ExperienceManager(db)
  const [ref] = lessons.findLessons(actor, '统计字符')
  await learning.observe(view(candidate), candidate, 'corrected')
  await learning.observe(view(candidate), candidate, 'corrected')
  const hit = lessons.get(actor, ref)
  assert.deepEqual([hit.successCount, hit.failureCount, hit.score, hit.caseCount], [1, 1, 1 / 5, 0])
  const other = { ...candidate, id: 'B', title: '统计字数：a\nb', text: two }
  assess(other)
  await learning.observe(view(other), other, 'changed')
  assert.equal(lessons.get(actor, ref).failureCount, 1)
  const accepted = { ...other, status: 'accepted' as const }
  await learning.observe(view(accepted), accepted, 'accepted')
  assert.deepEqual(learning.list(), [])
  assert.equal(lessons.get(actor, ref).successCount, 2)
})
