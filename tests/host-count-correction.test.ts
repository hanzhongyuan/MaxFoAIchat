import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { AgentLoop } from '../src/harness/runtime/index.ts'
import { ExperienceManager, learningManifest } from '../src/harness/skills/index.ts'
import { createTextStats, ToolManager } from '../src/harness/tools/index.ts'
import { installation } from '../src/host/config.ts'
import { generationId } from '../src/host/jobs.ts'
import { Learning } from '../src/host/learning.ts'
import { Session } from '../src/host/session.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Input, ProjectView, TaskView } from '../src/shared/api.ts'

function toolCall(id: string, name: string, args: object) {
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant',
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  } }] })
}

const wrong = '【本机统计】共 3 个字符，1 行，UTF-8 占 7 字节。'
const fixed = '【本机统计】共 2 个字符，1 行，UTF-8 占 7 字节。'

test('Session 重启后只把已核实的单次计数转述错误归给统计方法，重放旧修订不会扣新版', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100 ? import.meta.dirname : tmpdir()
  const dir = mkdtempDisposableSync(join(root, 'stat-correction-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const server = new SqliteStore()
  const cloud = createCloud(server)
  const credentials = { username: 'stat-correction', password: randomUUID() }
  let host = new Session(config, cloud)
  let db: SqliteStore | undefined
  t.after(async () => { await host.close(); db?.close(); server.close(); dir.remove() })
  let args: string[] = []
  let answer = wrong
  const outputs: unknown[] = []
  let checked = 0
  config.modelPort = { fetch: async (_, init) => {
    const { messages } = JSON.parse(String(init?.body))
    const last = messages.at(-1)
    if (messages[0].content.includes('本轮只核验工具适用性')) {
      const {tools}: {tools:{id:number,name:string,service:string,inputSchema:{properties:object}}[]} = JSON.parse(last.content)
      const allowed = tools.filter(t => t.name === 'text_stats' && t.service === 'local.text' &&
        Object.hasOwn(t.inputSchema.properties,'text')).map(t => t.id)
      checked++
      const content = JSON.stringify({allowed,reason:'可接收文本并返回字数、行数和字节数。'})
      return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] })
    }
    if (last.role !== 'tool' && args.length) return toolCall('load', 'find_tool', { name: 'text_stats', service: 'local.text' })
    if (last.role === 'tool' && last.tool_call_id !== 'load') outputs.push(JSON.parse(last.content))
    if (args.length) return toolCall('count-' + args.length, 'text_stats', { text: args.shift() })
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: answer } }] })
  } }
  const run = async (action: string, input: Input = {}) => (await host.call(action, { requestId: randomUUID(), ...input })).data
  const state = await run('register', credentials)
  db = SqliteStore.forAccount(join(config.home, 'accounts'), state.session!.accountId)
  const lessons = new ExperienceManager(db)
  const settings = state.settings!
  await run('settings.save', { settings: { ...settings, model: { ...settings.model, provider: 'local', roles: ['chat'] } } })
  const agentId = (await run('agent.create', { name: '小陈', role: '核对' })).agents[0].id
  const conversationId = (await run('create', { title: '本地核对', kind: 'project', agentIds: [agentId] })).activeId!
  const actor = { agentId, scopeId: conversationId }
  const find = () => lessons.findLessons(actor, '统计字数').find(l => l.methodSummary.includes('本地文本统计'))
  const edit = (task: TaskView, corrected: boolean) => ({
    conversationId, taskId: task.id, version: task.version, text: fixed, corrected, requestId: randomUUID(),
  })
  async function submit(value: string, calls: string[], attachment = false, text = wrong) {
    const before = checked
    args = [...calls]
    answer = text
    const title = '统计字数：' + value
    await run('send', { conversationId, agentId, text: title,
      ...(attachment && { attachment: { name: '材料.txt', base64: Buffer.from('另附材料').toString('base64') } }) })
    const deadline = performance.now() + 12_000
    do {
      const status = await run('state')
      const project = status.projects.find(p => p.conversationId === conversationId)
      const task = project?.tasks.find(t => t.title === title)
      if (task?.status === 'failed') assert.fail(task.reason ?? status.notice)
      if (task?.status === 'submitted') {
        assert.equal(task.text, text)
        assert.equal(args.length, 0)
        assert.equal(checked-before, calls.length ? 1 : 0)
        return task
      }
      await delay(20)
    } while (performance.now() < deadline)
    assert.fail('缺少统计候选')
  }
  const original = await submit('茶🫖', ['茶🫖'])
  assert.deepEqual(outputs, [{ status: 'succeeded', output: { characters: 2, lines: 1, bytes: 7 } }])
  assert.equal(learningManifest(db).observations, 0)
  await host.close()
  host = new Session(config, cloud)
  await run('login', credentials)
  const correction = edit(original, true)
  await run('project.revise', correction)
  const method = find()
  assert.ok(method, '缺少经明确纠错的已验证统计方法')
  assert.deepEqual([method.successCount, method.failureCount, method.caseCount, method.warnings], [0, 1, 0, []])
  const [fact] = lessons.readCases(actor, method).unresolved
  assert.deepEqual([fact.artifactVersion, fact.outcome, fact.feedback], ['v1', 'correction', 'user'])
  assert.match(fact.steps, /转述/)
  assert.ok(!JSON.stringify([method, fact, lessons.evidence(actor, method)]).includes('茶🫖'))
  const snapshot = learningManifest(db)
  await run('project.revise', correction)
  assert.deepEqual(learningManifest(db), snapshot)
  await run('project.revise', { ...edit(original, false), version: 'v2', text: fixed.replace('【本机统计】', '') })
  await run('project.revise', correction)
  assert.equal(lessons.readCases(actor, method).unresolved.length, 1)
  await run('project.accept', { conversationId, taskId: original.id, version: 'v3' })
  const repaired = lessons.get(actor, method)
  assert.deepEqual([repaired.successCount, repaired.failureCount, repaired.caseCount, repaired.score], [1, 1, 1, 1 / 5])
  assert.equal(lessons.readCases(actor, method).unresolved.length, 0)
  await host.close()
  host = new Session(config, cloud)
  await run('login', credentials)
  await run('project.revise', correction)
  assert.deepEqual(lessons.get(actor, method), repaired)

  for (const [value, calls, attachment, corrected, text] of [
    ['竹🍵', [], false, true, wrong],
    ['麦🌻', ['花🌻'], false, true, wrong],
    ['花🍀', ['花🍀', '草🌱'], false, true, wrong],
    ['雨🌧', ['雨🌧'], true, true, wrong],
    ['月🌙', ['月🌙'], false, false, wrong],
    ['林🌲', ['林🌲'], false, true, '计数结果待确认'],
  ] as const) {
    const pending = await submit(value, [...calls], attachment, text)
    await run('project.revise', edit(pending, corrected))
    assert.deepEqual(lessons.get(actor, method), repaired, value)
  }

  // A revision after acceptance gets a new scheduler id. Credit only its original delivery.
  const late = await submit('ab\nc', ['ab\nc'], false, '共 4 个字符，1 行，UTF-8 占 4 字节。')
  await run('project.accept', { conversationId, taskId: late.id, version: 'v1' })
  assert.deepEqual(lessons.get(actor, method), repaired)
  const lateEdit = { ...edit(late, true), text: '共 4 个字符，2 行，UTF-8 占 4 字节。' }
  const reply = (await host.call('project.revise', lateEdit)).result as { taskId: string; version: string }
  assert.notEqual(reply.taskId, late.id)
  assert.equal(lessons.get(actor, method).failureCount, 2)
  await run('project.revise', lateEdit)
  assert.equal(lessons.readCases(actor, method).unresolved.length, 1)
  await run('project.accept', { conversationId, taskId: reply.taskId, version: reply.version })
  const last = lessons.get(actor, method)
  assert.deepEqual([last.successCount, last.failureCount, last.caseCount, last.score], [2, 2, 2, 1 / 4])
  assert.equal(lessons.readCases(actor, method).unresolved.length, 0)
})

test('同名服务、错回执、换执行者、资料失权和旧证据不足都不扣分，错误数字不能合并其他正确案例', async t => {
  const db = new SqliteStore()
  const actor = { agentId: 'writer', scopeId: 'local' }
  const writer: Agent = { id: actor.agentId, name: '小林', role: '统计', ownerId: 'me', ownerName: '我', shared: false }
  let mode = ''
  const learning = new Learning(db, {
    accountId: 'me', agents: () => [writer, { ...writer, id: 'other' }],
    canRun: () => mode !== 'lost',
    inlineAssignment: () => {
      if (mode === 'revoked') throw new Error('unavailable')
      return mode !== 'attachment'
    },
    settings: () => ({
      workspace: '', notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
      model: { provider: 'demo', model: 'fixture', endpoint: '', effort: 'default', roles: ['chat'] },
    }),
  })
  t.after(async () => { await learning.close(); db.close() })
  const project = (task: TaskView): ProjectView => ({
    conversationId: actor.scopeId, status: 'active', goal: '本地统计', tasks: [task], events: [],
  })
  const correct: TaskView = { id: 'first', title: '统计字数：甲乙a', assigneeId: writer.id,
    status: 'accepted', dependsOn: [], version: 'v1', text: wrong }
  await learning.observe(project(correct), correct, 'accepted')
  const lessons = new ExperienceManager(db)
  const [prior] = lessons.findLessons(actor, '统计字数')
  assert.deepEqual([prior.successCount, prior.failureCount, prior.caseCount], [1, 0, 1])
  for (mode of ['same-name', 'bad-receipt', 'different-task', 'different-answer', 'different-run',
    'other-agent', 'lost', 'revoked', 'attachment', 'missing-source', 'new-version', 'ruling', 'upstream',
    'old-replay', 'forged-operation', 'missing-ledger', 'correct-proof']) {
    const requestId = randomUUID()
    const task: TaskView = { ...correct, id: mode, title: '统计字数：茶🫖', sourceMessageId: 'signed', status: 'submitted' }
    const work = generationId({ scopeId: actor.scopeId, actorId: writer.id, requestId, taskId: task.id, prompt: task.title })
    const taskRef = new TaskModels(db, writer.ownerId).key(actor.scopeId, mode === 'different-task' ? 'other' : task.id)
    const tools = new ToolManager(db, { authorize: () => true })
    const stat = createTextStats()
    if (mode === 'same-name') stat.service = 'another.service'
    if (mode === 'bad-receipt') stat.execute = () => ({ output: { characters: 2, lines: 1, bytes: 8 } })
    const ref = tools.register(stat)
    const loop = new AgentLoop(db, { tools, authorize: () => true, model: async ({ messages }) =>
      messages.at(-1)?.role === 'tool' ? { kind: 'answer', text: wrong }
        : { kind: 'tools', calls: [{ id: 'count', ref, args: { text: '茶🫖' } }] } })
    const state = await loop.run({ id: work, actorId: writer.id, prompt: task.title, taskId: taskRef })
    const op = state.operations[0]
    assert.equal(op.result?.status, 'succeeded', mode)
    if (mode === 'forged-operation') {
      op.result!.digest = 'mismatch'
      db.set('harness.runtime.runs', work, state)
    }
    if (mode === 'missing-ledger') db.delete('harness.tools.operations.v1', JSON.stringify([taskRef, op.id]))
    if (mode === 'different-answer') task.text = wrong.replace('3 个', '4 个')
    if (mode === 'other-agent') task.assigneeId = 'other'
    if (mode === 'missing-source') delete task.sourceMessageId
    if (mode === 'new-version') task.version = 'v2'
    if (mode === 'ruling') task.revisionDecision = '以新任务为准'
    if (mode === 'upstream') task.dependsOn = ['first']
    if (mode === 'old-replay') await learning.observe(project(task), task, 'corrected')
    await learning.observe(project(task), task, 'corrected', mode === 'different-run' ? 'different' : requestId)
    const hit = lessons.get(actor, prior)
    assert.deepEqual([hit.successCount, hit.failureCount, hit.caseCount], [1, mode === 'correct-proof' ? 1 : 0, 1], mode)
  }
})
