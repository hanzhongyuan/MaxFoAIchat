import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, ModelSettings } from '../src/shared/api.ts'

const primary: ModelSettings = {
  provider: 'api', endpoint: 'https://model.invalid/v1', model: 'daily', effort: 'medium', roles: ['chat'],
}
const secondary = {
  name: '个人审稿', provider: 'api', endpoint: primary.endpoint, model: 'personal', effort: 'low',
}
const first = '私聊摘录甲，先给出候选标题。'
const second = '私聊摘录乙，先给出建议摘要。'
const updated = '私聊摘录丙，按时间由近到远排列。'
const projectFirst = '项目岗位甲，逐项核对样品批次。'
const projectNext = '项目岗位乙，按供应商列出抽检记录。'
const credentials = () => ({ username: 'profile-' + randomUUID(), password: randomUUID() })
const identity = { name: '小程', role: '校对' }

async function desktop(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'personal-agent-'))
  const db = new SqliteStore()
  const service = createCloud(db)
  const keys = [randomUUID(), randomUUID(), randomUUID()]
  const localOnly = [...keys, first, second, updated, projectFirst, projectNext]
  const forwarded: string[] = []
  const cloud: Cloud = {
    ...service,
    async call(action, input, token) {
      if (localOnly.some(field => JSON.stringify(input)?.includes(field))) forwarded.push(action)
      return service.call(action, input, token)
    },
  }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network') })
  const requests: { model: string, key: number, effort?: string, system: string, body: string }[] = []
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  config.requireModelSetup = true
  config.modelPort = { fetch: async (url, init) => {
    const body = String(init?.body)
    const { model, reasoning_effort: effort, messages } = JSON.parse(body) as {
      model: string, reasoning_effort?: string, messages: { role: string, content: string }[],
    }
    const auth = new Headers(init?.headers).get('authorization')
    const key = keys.findIndex(value => auth === 'Bearer ' + value)
    const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
    assert.equal(String(url), primary.endpoint + '/chat/completions')
    assert.equal(keys.some(value => body.includes(value)), false)
    requests.push({ model, key, effort, system, body })
    return Response.json({ model, choices: [{
      message: { role: 'assistant', content: '候选稿 ' + requests.length }, finish_reason: 'stop',
    }] })
  } }
  const session = new Session(config, cloud)
  t.after(async () => {
    try {
      await session.close()
      db.close()
      assert.equal(network.mock.callCount(), 0)
      assert.deepEqual(forwarded, [], '私人指令和模型密钥不应出现在同步请求中')
    } finally { dir.remove() }
  })
  async function run(action: string, input: Input = {}) {
    const { data } = await session.call(action, input)
    assert.equal(keys.some(value => JSON.stringify(data).includes(value)), false)
    return data
  }
  async function waitFor(ready: (state: AppState) => boolean) {
    const end = Date.now() + 12_000
    do {
      const state = await run('state')
      if (ready(state)) return state
      if (state.notice) assert.fail(state.notice)
      await delay(20)
    } while (Date.now() < end)
    assert.fail('等待已授权模型答复超时，收到 ' + requests.length + ' 个请求')
  }
  function active(state: AppState) {
    const room = state.conversations.find(r => r.id === state.activeId)
    assert.ok(room && room.kind === 'ai' && room.agentIds.length === 1)
    return { state, agentId: room.agentIds[0], conversationId: room.id }
  }
  async function create(input: Input) {
    return active(await run('agent.create', { ...identity, requestId: randomUUID(), ...input }))
  }
  async function ask(conversationId: string) {
    await run('open', { conversationId })
    const index = requests.length
    const text = '请校对第 ' + (index + 1) + ' 句。'
    const sent = await run('send', { conversationId, text, requestId: randomUUID() })
    const source = sent.messages.find(m => m.mine && m.text === text)
    assert.ok(source)
    await waitFor(s => s.messages.some(m => m.replyTo === source.id && m.status === 'sent'))
    assert.equal(requests.length, index + 1)
    return requests[index]
  }
  const owner = credentials()
  await run('register', owner)
  const configure = (index: number) => run('model.configure', { model: primary, apiKey: keys[index] })
  const initial = await configure(0)
  async function additionalModel() {
    const state = await run('model.save', {
      revision: initial.modelCatalog!.revision, profile: secondary, apiKey: keys[1],
    })
    const catalog = state.modelCatalog!
    const extra = catalog.profiles.find(m => m.name === secondary.name)
    assert.ok(extra)
    assert.ok(Object.values(catalog.assignments).every(row => row.profileId !== extra.id))
    return { profileId: extra.id, catalogRevision: catalog.revision }
  }
  return { owner, initial, run, active, ask, create, additionalModel, configure, requests, waitFor }
}

test('私聊指令按身份隔离，修改后下一问生效，陈旧编辑与创建回执重放不会回滚修改', async t => {
  const { create, ask, run } = await desktop(t)
  const input = { requestId: randomUUID(), profile: { instructions: first } }
  const a = await create(input)
  const b = await create({ profile: { instructions: second } })
  assert.notEqual(a.agentId, b.agentId)
  assert.equal(JSON.stringify(b.state.agents).includes(first), false)
  const original = await ask(a.conversationId)
  assert.ok(original.system.includes(first) && !original.body.includes(second))
  const other = await ask(b.conversationId)
  assert.ok(other.system.includes(second) && !other.body.includes(first))

  const revision = a.state.agentProfiles![a.agentId].revision
  const changed = await run('agent.configure', { agentId: a.agentId, revision, profile: { instructions: updated } })
  assert.notEqual(changed.agentProfiles![a.agentId].revision, revision)
  await assert.rejects(run('agent.configure', { agentId: a.agentId, revision, profile: {} }), /更新|重新/)
  const replay = await create(input)
  assert.equal(replay.agentId, a.agentId)
  assert.equal(replay.state.agents.length, 2)
  const next = await ask(a.conversationId)
  assert.equal(next.system.split(updated).length, 2)
  assert.ok(!next.body.includes(first) && !next.body.includes(second))
  assert.ok((await ask(b.conversationId)).system.includes(second))
})

test('个人对话可使用未分配给岗位的独立连接，复制、退出和其他账号均不继承，重登可复用', async t => {
  const { create, owner, ask, run, active, configure, additionalModel } = await desktop(t)
  const { profileId, catalogRevision } = await additionalModel()
  const a = await create({ shared: true, catalogRevision,
    profile: { instructions: first, projectInstructions: projectFirst, profileId, effort: 'high' } })
  const route = ({ model, key, effort }: Awaited<ReturnType<typeof ask>>) => [model, key, effort]
  assert.deepEqual(route(await ask(a.conversationId)), ['personal', 1, 'high'])
  await assert.rejects(run('model.delete', { revision: catalogRevision, id: profileId }), /智能体/)
  const copy = active(await run('agent.copy', { requestId: randomUUID(), agentId: a.agentId }))
  assert.notEqual(copy.agentId, a.agentId)
  assert.equal(copy.state.agentProfiles?.[copy.agentId]?.projectInstructions, undefined)
  const copied = await ask(copy.conversationId)
  assert.deepEqual(route(copied), ['daily', 0, 'medium'])
  assert.ok(!copied.body.includes(first))
  assert.equal((await run('logout')).agentProfiles, undefined)
  await run('register', credentials())
  const other = await configure(2)
  assert.equal(other.agentProfiles?.[a.agentId], undefined)
  assert.ok(!JSON.stringify(other).includes(first))
  assert.ok(!JSON.stringify(other).includes(projectFirst))
  const otherReply = await ask((await create({})).conversationId)
  assert.deepEqual(route(otherReply), ['daily', 2, 'medium'])
  assert.ok(!otherReply.body.includes(first))
  await run('logout')
  const restored = await run('login', owner)
  const saved = restored.agentProfiles![a.agentId]
  assert.equal(saved.profileId, profileId)
  assert.equal(saved.projectInstructions, projectFirst)
  const reply = await ask(a.conversationId)
  assert.deepEqual(route(reply), ['personal', 1, 'high'])
  assert.ok(reply.system.includes(first))
  assert.ok(!reply.body.includes(projectFirst))
  await run('agent.configure', { agentId: a.agentId, revision: saved.revision, profile: {} })
  await run('model.delete', { revision: catalogRevision, id: profileId })
  const reset = await ask(a.conversationId)
  assert.deepEqual(route(reset), ['daily', 0, 'medium'])
  assert.ok(!reset.body.includes(first))
})

test('项目指派保留岗位原模板与对话模型，不使用执行者私聊指令和个人模型', async t => {
  const { create, initial, ask, run, waitFor, requests, additionalModel } = await desktop(t)
  const template = initial.templates!.find(entry => entry.id === 'planning')
  assert.ok(template?.instructions)
  const { profileId, catalogRevision } = await additionalModel()
  const a = await create({ templateId: template.id, name: template.name, role: template.role,
    catalogRevision, profile: { instructions: second, profileId } })
  const own = await ask(a.conversationId)
  assert.equal(own.effort, 'low')
  assert.ok(own.system.includes(second) && !own.system.includes(template.instructions))
  const project = await run('create', { kind: 'project', title: '审核报告', agentIds: [a.agentId] })
  const conversationId = project.activeId
  const managerId = project.conversations.find(room => room.id === conversationId)?.managerId
  assert.ok(managerId)
  await assert.rejects(run('agent.configure', {
    agentId: managerId, revision: '', profile: { instructions: first },
  }), /自己的|普通智能体/)
  await run('project.plan', { conversationId, requestId: randomUUID(),
    steps: [{ id: 'review', title: '给出校对计划', assigneeId: a.agentId }] })
  await waitFor(state => state.projects.find(p => p.conversationId === conversationId)?.tasks[0]?.status === 'submitted')
  assert.equal(requests.length, 2)
  const delegated = requests[1]
  assert.deepEqual([delegated.model, delegated.key, delegated.effort], ['daily', 0, 'medium'])
  assert.ok(delegated.system.includes(template.instructions))
  assert.ok(!delegated.body.includes(second))
})

test('本人项目岗位指令在派工时冻结，等待中的任务保留旧版，新任务使用新版，清空后回到岗位默认', async t => {
  const { create, ask, run, requests, waitFor, additionalModel, initial } = await desktop(t)
  const { profileId, catalogRevision } = await additionalModel()
  const template = initial.templates!.find(entry => entry.id === 'planning')!
  assert.ok(template.instructions)
  const profile = { instructions: first, projectInstructions: projectFirst, profileId }
  const a = await create({ shared: true, templateId: template.id, name: template.name, role: template.role,
    catalogRevision, profile })
  const assigneeId = a.agentId
  const saved = a.state.agentProfiles![assigneeId]
  assert.equal(saved.projectInstructions, projectFirst)
  assert.ok(!JSON.stringify(a.state.agents).includes(projectFirst))
  const privateReply = await ask(a.conversationId)
  assert.ok(privateReply.system.includes(first) && !privateReply.body.includes(projectFirst))
  assert.equal(privateReply.key, 1)
  const { activeId: conversationId } = await run('create', { kind: 'project', title: '抽检报告', agentIds: [assigneeId] })
  const plan = (id: string, title: string) => run('project.plan', {
    conversationId, requestId: randomUUID(), steps: [{ id, title, assigneeId }],
  })
  const submitted = async (id: string) => {
    const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)?.tasks.find(t => t.id === id)
    const state = await waitFor(s => task(s)?.status === 'submitted')
    assert.ok(!JSON.stringify(state.projects).includes(projectFirst))
    const answer = requests.at(-1)!
    assert.equal(answer.key, 0)
    assert.ok(!answer.body.includes(first))
    return { version: task(state)!.version, system: answer.system }
  }
  await run('project.plan', { conversationId, requestId: randomUUID(), steps: [
    { id: 'data', title: '核对数据', assigneeId },
    { id: 'summary', title: '整理摘要', assigneeId, dependsOn: ['data'] },
  ] })
  const firstTask = await submitted('data')
  assert.ok(firstTask.system.includes(projectFirst) && !firstTask.system.includes(template.instructions))
  const edit = (revision: string, projectInstructions: string) => run('agent.configure',
    { agentId: assigneeId, revision, catalogRevision, profile: { ...profile, projectInstructions } })
  await assert.rejects(edit(saved.revision, '甲'.repeat(8001)))
  const changed = await edit(saved.revision, '  ' + projectNext + '  ')
  assert.equal(changed.agentProfiles![assigneeId].projectInstructions, projectNext)
  await run('project.accept', { conversationId, taskId: 'data', version: firstTask.version, requestId: randomUUID() })
  const waiting = await submitted('summary')
  assert.ok(waiting.system.includes(projectFirst) && !waiting.system.includes(projectNext))
  await plan('new', '检查供应商清单')
  const next = await submitted('new')
  assert.ok(next.system.includes(projectNext) && !next.system.includes(projectFirst))
  const reset = await edit(changed.agentProfiles![assigneeId].revision, ' ')
  assert.equal(reset.agentProfiles![assigneeId].projectInstructions, undefined)
  await plan('empty', '撰写建议')
  const empty = await submitted('empty')
  assert.ok(empty.system.includes(template.instructions) && !empty.system.includes(projectNext))
})

test('在原智能体上另选个人模型，旧模型列表不能创建名片或覆盖设置', async t => {
  const { initial, create, ask, run, additionalModel } = await desktop(t)
  const a = await create({})
  const { profileId, catalogRevision } = await additionalModel()
  const stale = { catalogRevision: initial.modelCatalog!.revision,
    profile: { profileId, effort: 'high', instructions: updated } }
  await assert.rejects(create(stale), /模型列表/)
  const edit = { ...stale, agentId: a.agentId, revision: a.state.agentProfiles?.[a.agentId]?.revision ?? '' }
  await assert.rejects(run('agent.configure', edit), /模型列表/)
  const before = await run('state')
  assert.deepEqual(before.agents.map(card => card.id), [a.agentId])
  const unchanged = await ask(a.conversationId)
  assert.equal(unchanged.key, 0)
  assert.ok(!unchanged.body.includes(updated))
  await run('agent.configure', { ...edit, catalogRevision })
  const changed = await ask(a.conversationId)
  assert.deepEqual([changed.key, changed.model, changed.effort], [1, 'personal', 'high'])
  assert.ok(changed.system.includes(updated))
})
