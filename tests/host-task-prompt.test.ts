import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { PromptManager } from '../src/harness/roles/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, TaskPromptView, TaskView } from '../src/shared/api.ts'

function answer(content: string) {
  return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
}

async function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), 'tests') : tmpdir()
  const dir = mkdtempDisposableSync(join(root, 'maxfo-task-prompt-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const packets: { messages: { role: string, content: string }[] }[] = []
  const replies: Promise<Response>[] = []
  config.modelPort = { fetch: async (_, init) => {
    packets.push(JSON.parse(String(init?.body)))
    return replies.shift() ?? answer('原稿' + packets.length)
  } }
  let session = new Session(config, cloud)
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const call = (action: string, input: Input = {}) => session.call(action, input)
  const credentials = { username: '月报编辑', password: randomUUID() }
  const defaults = (await call('register', credentials)).data.settings!
  await call('settings.save', { settings: { ...defaults, retryCount: 0, model: {
    ...defaults.model, provider: 'local', model: 'writer', roles: ['chat'],
  } } })
  const actor = await call('agent.create', { name: '小程', role: '编辑', requestId: randomUUID() })
  const agentId = actor.data.agents.find(a => a.name === '小程')!.id
  const project = await call('create', { kind: 'project', title: '报表', agentIds: [agentId], requestId: randomUUID() })
  const conversationId = project.data.activeId!
  const target = (taskId: string) => ({ conversationId, taskId })
  const assign = (text: string) => call('send', { conversationId, agentId, text, requestId: randomUUID() })
  const save = (id: string, version: number, text: string) => call('prompt.save', { id, version, text })
  const list = async (taskId: string) => (await call('task.prompt.list', target(taskId))).result as TaskPromptView[]
  const selection = (taskId: string, expectedVersion: number, version: number) => ({
    ...target(taskId), id: 'scene', expectedVersion, version, confirmed: true, requestId: randomUUID(),
  })
  const task = (data: AppState, title: string) => data.projects.find(p => p.conversationId === conversationId)!
    .tasks.find(t => t.title === title)
  async function until(title: string, status: TaskView['status']) {
    const deadline = performance.now() + 12_000
    do {
      const current = task((await call('state')).data, title)
      if (current?.status === status && (status !== 'running' || packets.length > 0)) return current
      if (current?.status === 'failed') assert.fail(current.reason)
      await delay(25)
    } while (performance.now() < deadline)
    assert.fail(title + ' 状态未到达 ' + status)
  }
  async function restart() {
    await session.close()
    session = new Session(config, cloud)
    return (await call('login', credentials)).data
  }
  return { call, save, assign, task, until, list, selection, target, restart, packets, replies, agentId }
}

test('任务提示词 · 在途请求保留原场景，切换只影响指定任务下一次生成，重启和重放不改动已选版本', async t => {
  const { call, save, assign, until, target, list, selection, restart, packets, replies, task } = await fixture(t)
  await save('scene', 1, '{{name}}按时间写作。')
  await save('agent', 1, '旧岗位：{{role}}。')
  const held = Promise.withResolvers<Response>()
  replies.push(held.promise)
  try {
    await assign('编写月报')
    const month = await until('编写月报', 'running')
    await save('scene', 2, '{{name}}按风险写作。')
    await save('agent', 2, '新岗位：{{role}}。')
    const before = await list(month.id)
    assert.deepEqual(before.map(row => row.id).sort(), ['agent', 'framework', 'persona', 'scene'])
    const scene = before.find(row => row.id === 'scene')!
    assert.equal(scene.version, 2)
    assert.equal(scene.activeVersion, 3)
    assert.deepEqual(scene.versions.map(v => v.version), [3, 2, 1])
    assert.equal(scene.versions[0].text, '{{name}}按风险写作。')
    const change = selection(month.id, 2, 3)
    const applied = await call('task.prompt.switch', change)
    const rows = applied.result as TaskPromptView[]
    assert.equal(rows.find(row => row.id === 'scene')?.version, 3)
    assert.equal(rows.find(row => row.id === 'agent')?.version, 2)
    assert.equal(task(applied.data, month.title)?.status, 'running')
    assert.equal(packets.length, 1)
    const paused = await call('project.pause', { ...target(month.id), requestId: randomUUID() })
    const pauseId = task(paused.data, month.title)!.pauseId
    held.resolve(answer('迟到的旧稿'))
    await save('scene', 3, '{{name}}按部门写作。')
    await assign('编写周报')
    const week = await until('编写周报', 'submitted')
    await restart()
    assert.equal((await list(month.id)).find(row => row.id === 'scene')?.version, 3)
    const resume = { ...target(month.id), pauseId, requestId: randomUUID() }
    await call('project.resume', resume)
    const submitted = await until(month.title, 'submitted')
    const system = packets.map(p => p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n'))
    assert.deepEqual(system.map(s => s.match(/小程按[^。]+写作。|[新旧]岗位：编辑。/gu)), [
      ['旧岗位：编辑。', '小程按时间写作。'],
      ['新岗位：编辑。', '小程按部门写作。'],
      ['旧岗位：编辑。', '小程按风险写作。'],
    ])
    await call('task.prompt.switch', selection(month.id, 3, 2))
    const replay = await call('task.prompt.switch', change)
    assert.equal((replay.result as TaskPromptView[]).find(row => row.id === 'scene')?.version, 2)
    await assert.rejects(call('task.prompt.switch', { ...change, version: 1 }), /请求/)
    const unchanged = (await call('project.resume', resume)).data
    assert.equal(task(unchanged, month.title)?.text, submitted.text)
    assert.equal(task(unchanged, week.title)?.text, week.text)
    assert.equal(unchanged.prompts.find(row => row.id === 'scene')?.version, 4)
    assert.equal((await list(week.id)).find(row => row.id === 'scene')?.version, 4)
    assert.equal(packets.length, 3)
  } finally {
    held.resolve(answer('结束'))
  }
})

test('任务提示词 · 派工后等待前置成果仍用原版，拒绝未启用草稿、过期确认和越界选择', async t => {
  const { call, save, target, list, selection, until, task, agentId, packets, replies, restart } = await fixture(t)
  const { conversationId } = target('source')
  await call('project.plan', { conversationId, requestId: randomUUID(), steps: [
    { id: 'source', title: '核实金额', assigneeId: agentId },
    { id: 'summary', title: '撰写摘要', assigneeId: agentId, dependsOn: ['source'] },
  ] })
  const source = await until('核实金额', 'submitted')
  await save('scene', 1, '新版场景按金额排序。')
  const trial = { id: 'framework', version: 1, trial: true }
  await assert.rejects(call('prompt.save', { ...trial, text: '不合格的试跑草稿' }), /试跑没有通过/)
  replies.push(Promise.resolve(answer('尚未交付。')))
  await call('prompt.save', { ...trial, text: '新版框架核对回执。' })
  const versions = await list(source.id)
  assert.deepEqual(versions.find(row => row.id === 'framework')?.versions.map(v => v.version), [3, 1])
  assert.doesNotMatch(JSON.stringify(versions), /不合格的试跑草稿/)
  const choice = { ...selection(source.id, 1, 2), expectedActiveVersion: 2, expectedAssigneeId: agentId }
  for (const patch of [
    { confirmed: false }, { expectedVersion: 2 }, { expectedActiveVersion: 1 }, { expectedAssigneeId: 'other' },
    { version: 99 }, { version: 1.5 }, { id: 'special' }, { id: 'framework', expectedActiveVersion: 3 },
    { taskId: 'missing' }, { workId: 'other' }, { accountId: 'other' }, { variables: { name: '外部' } },
  ]) {
    await assert.rejects(call('task.prompt.switch', { ...choice, ...patch }))
  }
  assert.deepEqual(await list(source.id), versions)
  assert.equal(packets.length, 3)
  const switched = await call('task.prompt.switch', choice)
  assert.equal(task(switched.data, source.title)?.text, source.text)
  assert.equal(task(switched.data, source.title)?.version, source.version)
  assert.equal(packets.length, 3)
  await restart()
  const waiting = await list('summary')
  assert.deepEqual(waiting.map(row => [row.id, row.version, row.activeVersion]), [
    ['framework', 1, 3], ['persona', 1, 1], ['agent', 1, 1], ['scene', 1, 2],
  ])
  await call('project.accept', { ...target(source.id), version: source.version, requestId: randomUUID() })
  await until('撰写摘要', 'submitted')
  const system = packets[3].messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
  assert.doesNotMatch(system, /新版场景按金额排序|新版框架核对回执|不合格的试跑草稿/)
  for (const row of waiting.filter(r => r.id === 'framework' || r.id === 'scene')) {
    assert.ok(system.includes(row.versions.find(v => v.version === 1)!.text))
  }
  await assert.rejects(call('task.prompt.switch', choice), /任务已经结束/)
  await assert.rejects(list(source.id), /任务已经结束/)
})

test('任务提示词 · 派工时未启用对话岗位，启用后首次重试仍沿用原版，独立新任务用新版', async t => {
  const { call, save, assign, until, target, list, restart, packets } = await fixture(t)
  const settings = (await call('state')).data.settings!
  await call('settings.save', { settings: { ...settings, model: { ...settings.model, provider: 'demo', roles: [] } } })
  await save('scene', 1, '原场景按时间排序。')
  await assign('整理原周报')
  const draft = await until('整理原周报', 'failed')
  assert.equal(packets.length, 0)
  await save('scene', 2, '新场景按地区排序。')
  await call('settings.save', { settings })
  await restart()
  const selected = (await list(draft.id)).find(row => row.id === 'scene')!
  assert.deepEqual([selected.version, selected.activeVersion], [2, 3])
  await call('project.retry', { ...target(draft.id), requestId: randomUUID() })
  await until(draft.title, 'submitted')
  await assign('整理新周报')
  await until('整理新周报', 'submitted')
  assert.deepEqual(packets.map(p => p.messages.filter(m => m.role === 'system')
    .map(m => m.content).join('\n').match(/[原新]场景按..排序。/gu)), [
    ['原场景按时间排序。'], ['新场景按地区排序。'],
  ])
})

test('任务提示词 · 等待时可单独切换，验收后关联修订沿用该选择，原成果保持不变', async t => {
  const { call, save, target, list, selection, until, task, agentId, packets } = await fixture(t)
  await call('project.plan', { conversationId: target('facts').conversationId, requestId: randomUUID(), steps: [
    { id: 'facts', title: '核实资料', assigneeId: agentId },
    { id: 'draft', title: '起草简报', assigneeId: agentId, dependsOn: ['facts'] },
  ] })
  const facts = await until('核实资料', 'submitted')
  await save('scene', 1, '切换到重点先行。')
  await save('persona', 1, '新版人格改用口语。')
  await call('task.prompt.switch', selection('draft', 1, 2))
  assert.equal(packets.length, 1)
  const accept = (item: TaskView) => call('project.accept', {
    ...target(item.id), version: item.version, requestId: randomUUID(),
  })
  await accept(facts)
  const draft = await until('起草简报', 'submitted')
  const system = packets[1].messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
  assert.match(system, /切换到重点先行/)
  assert.doesNotMatch(system, /新版人格改用口语/)
  await accept(draft)
  await save('scene', 2, '第三版按部门排序。')
  const revised = await call('project.revise', { ...target(draft.id), version: draft.version,
    text: '手工修订后的简报。', requestId: randomUUID() })
  const next = (revised.result as { taskId: string }).taskId
  assert.notEqual(next, draft.id)
  const rows = await list(next)
  assert.deepEqual(rows.filter(r => r.id === 'scene' || r.id === 'persona').map(r => [r.id, r.version, r.activeVersion]),
    [['persona', 1, 2], ['scene', 2, 3]])
  assert.equal(task(revised.data, draft.title)?.text, draft.text)
  assert.equal(packets.length, 2)
})

test('任务提示词 · 同一窗口换账号后不能读取或切换上一账号的任务和历史版本', async t => {
  const { call, save, assign, until, list, selection, restart, packets } = await fixture(t)
  await assign('核对上月账目')
  const ownerTask = await until('核对上月账目', 'submitted')
  await save('scene', 1, '账号甲专用场景。')
  const change = selection(ownerTask.id, 1, 2)
  await call('task.prompt.switch', change)
  await call('logout')
  const other = await call('register', { username: '月报复核', password: randomUUID() })
  assert.equal(other.data.prompts.find(row => row.id === 'scene')?.version, 1)
  assert.doesNotMatch(JSON.stringify(other.data), /账号甲专用场景/)
  await assert.rejects(list(ownerTask.id))
  await assert.rejects(call('task.prompt.switch', change))
  await save('scene', 1, '账号乙专用场景。')
  await restart()
  const current = (await list(ownerTask.id)).find(row => row.id === 'scene')!
  assert.equal(current.version, 2)
  assert.equal(current.versions[0].text, '账号甲专用场景。')
  assert.doesNotMatch(JSON.stringify(current), /账号乙专用场景/)
  assert.equal(packets.length, 1)
})

test('任务提示词 · 两个项目同名步骤隔离，先后确认同一旧版本时只应用第一项选择', async t => {
  const { call, save, target, selection, list, until, agentId, packets } = await fixture(t)
  const step = { id: 'chapter', title: '核实第三章', assigneeId: agentId }
  const plan = (conversationId: string) => call('project.plan', { conversationId, steps: [step], requestId: randomUUID() })
  await plan(target(step.id).conversationId)
  await until(step.title, 'submitted')
  const other = (await call('create', {
    kind: 'project', title: '另一份报告', agentIds: [agentId], requestId: randomUUID(),
  })).data.activeId!
  await plan(other)
  const otherStep = { conversationId: other, taskId: step.id }
  const deadline = performance.now() + 10_000
  while ((await call('state')).data.projects.find(p => p.conversationId === other)?.tasks[0]?.status !== 'submitted') {
    assert.ok(performance.now() < deadline, '另一个项目未提交候选稿')
    await delay(25)
  }
  await save('scene', 1, '第二版场景。')
  const saved = await save('scene', 2, '第三版场景。')
  const first = selection(step.id, 1, 2)
  const [applied, stale] = await Promise.allSettled([
    call('task.prompt.switch', first), call('task.prompt.switch', selection(step.id, 1, 3)),
  ])
  assert.equal(applied.status, 'fulfilled')
  assert.equal(stale.status, 'rejected')
  assert.match(stale.reason.message, /版本已有变化/)
  await assert.rejects(call('task.prompt.switch', { ...first, ...otherStep }), /原切换请求/)
  const otherView = await call('task.prompt.list', otherStep)
  assert.equal((otherView.result as TaskPromptView[]).find(row => row.id === 'scene')?.version, 1)
  assert.equal((await list(step.id)).find(row => row.id === 'scene')?.version, 2)
  assert.deepEqual(otherView.data.prompts, saved.data.prompts)
  assert.deepEqual(otherView.data.agents, saved.data.agents)
  assert.equal(packets.length, 2)
})

test('提示词版本查询按工作和范围复查读取权限，不能泄露旧稿或回退到默认版', t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  let restricted = false
  const manager = new PromptManager(store, {
    accountId: 'owner',
    authorize: (action, version, workId) => !(restricted && action === 'read' && workId === 'old' && version.revision === 1),
  })
  const prompt = { id: 'writing', kind: 'scene' as const, purpose: 'chat', scopeId: 'room' }
  const input = { ...prompt, workId: 'old' }
  manager.draft({ ...prompt, text: '旧版' })
  manager.activate(prompt.id, 1)
  assert.equal(manager.render(input).revision, 1)
  manager.draft({ ...prompt, text: '新版' })
  manager.activate(prompt.id, 2)
  assert.throws(() => manager.selection({ ...input, scopeId: 'elsewhere' }), /out of scope/)
  restricted = true
  assert.throws(() => manager.selection(input), /unavailable/)
  assert.equal(manager.selection({ ...input, workId: 'another' }).versions.length, 2)
  manager.switchToCurrent(input)
  assert.deepEqual(manager.selection(input).versions.map(v => v.revision), [2])
})
