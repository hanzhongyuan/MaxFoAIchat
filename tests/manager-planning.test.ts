import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'
import { coreAgents } from '../src/shared/system-agents.ts'

const goal = '对照清单核对季度报表并准备英文摘要'
const roles = ['数据核对', '报告写作']
const draft = {
  steps: [
    { title: '核对数据', acceptance: '总数和明细匹配', assignee: 1, requiredRole: roles[0], dependsOn: [] },
    { title: '撰写摘要', acceptance: '列出差异', assignee: 2, requiredRole: roles[1], dependsOn: [1] },
    { title: '翻译', acceptance: '中英文数字一致', assignee: 0, requiredRole: '英语翻译', dependsOn: [1, 2] },
  ],
  notes: ['缺少翻译人员'],
}
type Proposal = {
  steps: { title: string, assigneeId?: string, requiredRole: string, dependsOn: number[] }[]
  notes: string[]
}
type Packet = {
  model: string, reasoning_effort?: string, tools?: unknown[]
  messages: {role: string, content: string}[]
}

function current(state: AppState) {
  const conversationId = state.activeId
  const room = state.conversations.find(item => item.id === conversationId)
  const project = state.projects.find(item => item.conversationId === conversationId)
  assert.ok(room?.managerId && typeof room.revision === 'number' && project && state.modelCatalog)
  return {
    conversationId: room.id, revision: room.revision, goal: project.goal, goalVersion: project.goalVersion ?? 0,
    catalogRevision: state.modelCatalog.revision, confirmed: true,
  }
}

async function fixture(t: TestContext, enabled = true) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'plan-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const sessions: Session[] = []
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network') })
  const plannerKey = randomUUID()
  const packets: {url:string, planner:boolean, body:Packet}[] = []
  let reply: unknown = draft
  t.after(async () => {
    try {
      for (const session of sessions) await session.close()
      db.close()
      assert.equal(network.mock.callCount(), 0)
    } finally { dir.remove() }
  })
  async function connect(username: string) {
    const home = join(realpathSync.native(dir.path), username)
    const config = installation(home, 'remote', randomBytes(32).toString('base64'))
    config.requireModelSetup = true
    config.modelPort = {fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Packet
      const planner = new Headers(init?.headers).get('authorization') === 'Bearer ' + plannerKey
      packets.push({url:String(url), planner, body})
      const message = {role:'assistant', content:JSON.stringify(reply)}
      return Response.json({model:body.model, choices:[{message, finish_reason:'stop'}]})
    }}
    const session = new Session(config, cloud)
    sessions.push(session)
    const call = (action:string, input:Input = {}) => session.call(action,
      action.startsWith('model.') ? input : {requestId:randomUUID(), ...input})
    await call('register', {username, password:randomUUID()})
    const initial = await call('model.configure', {
      model:{provider:'api', endpoint:'https://chat.invalid/v1', model:'daily', effort:'low', roles:['chat']},
      apiKey:randomUUID(),
    })
    if (enabled) {
      const {data} = await call('model.save', {
        revision:initial.data.modelCatalog!.revision, apiKey:plannerKey,
        profile:{name:'规划专用', provider:'api', endpoint:'https://planning.invalid/v1', model:'plans', effort:'medium'},
      })
      const {profiles, assignments, revision} = data.modelCatalog!
      const profileId = profiles.find(row => row.name === '规划专用')!.id
      await call('model.assign', {revision, assignments:{...assignments, planning:{profileId, effort:'high'}}})
    }
    return call
  }
  const call = await connect('项目群主')
  const ids: string[] = []
  for (const role of [...roles, '英语翻译']) {
    const {data} = await call('agent.create', {name:'专属称呼' + ids.length, role, profile:{instructions:'私人习惯不参与排期'}})
    ids.push(data.conversations.find(c => c.id === data.activeId)!.agentIds[0])
  }
  // The third assistant belongs to the same owner but is outside this project.
  const {data} = await call('create', {kind:'project', title:'内部季度项目', goal, agentIds:ids.slice(0, 2)})
  const input = current(data)
  const suggest = (overrides:Input = {}) => call('project.suggestPlan', {...input, ...overrides})
  return {call, connect, ids, input, data, suggest, packets, respond:(value:unknown) => {reply = value}}
}

test('管理员委托已授权的规划模型，只传目标和本群岗位，缺人留空，草稿不触发派工', async t => {
  const {ids, input, data, suggest, packets} = await fixture(t)
  assert.equal(packets.length, 0)
  const result = await suggest()
  assert.equal(packets.length, 1)
  const [{url, planner, body}] = packets
  assert.equal(url, 'https://planning.invalid/v1/chat/completions')
  assert.ok(planner)
  assert.equal(body.model, 'plans')
  assert.equal(body.reasoning_effort, 'high')
  assert.ok(!body.tools?.length)
  assert.ok(body.messages.some(m => m.role === 'system' && m.content.includes(coreAgents.planning.instructions)))
  const user = body.messages.filter(m => m.role === 'user')
  assert.equal(user.length, 1)
  const material = JSON.parse(user[0].content) as {goal:string, members:{index:number, role:string}[]}
  assert.deepEqual(Object.keys(material).sort(), ['goal', 'members'])
  assert.equal(material.goal, goal)
  assert.deepEqual(material.members.map(item => item.role).sort(), [...roles].sort())
  for (const [i, member] of material.members.entries()) assert.deepEqual(member, {index:i + 1, role:member.role})
  assert.doesNotMatch(JSON.stringify(body), /私人习惯|专属称呼|内部季度项目/)
  const proposal = result.result as Proposal
  assert.deepEqual(proposal.notes, draft.notes)
  assert.deepEqual(proposal.steps.map(item => item.dependsOn), [[], [0], [0, 1]])
  for (const [index, step] of proposal.steps.entries()) {
    const raw = draft.steps[index]
    assert.ok(step.title.includes(raw.title) && step.title.includes(raw.acceptance))
    assert.equal(step.requiredRole, raw.requiredRole)
    const member = material.members[raw.assignee - 1]
    assert.equal(step.assigneeId, member ? ids[roles.indexOf(member.role)] : undefined)
  }
  assert.equal(result.data.activeId, input.conversationId)
  assert.deepEqual(current(result.data), input)
  assert.deepEqual(result.data.projects[0].tasks, [])
  assert.deepEqual(result.data.messages.map(m => m.id), data.messages.map(m => m.id))
  assert.deepEqual(result.data.agents, data.agents)
})

test('只授权日常对话时不能借用该模型起草分工', async t => {
  const {suggest, packets} = await fixture(t, false)
  await assert.rejects(suggest(), /规划|岗位/)
  assert.equal(packets.length, 0)
})

test('未确认、旧版本、目标待裁定、成员变更和暂停期间均不发送规划请求', async t => {
  const {call, input, suggest, packets, ids} = await fixture(t)
  const {conversationId, goalVersion} = input
  for (const invalid of [{confirmed:false}, {catalogRevision:randomUUID()}, {goal:'未经确认的新要求'},
    {goalVersion:goalVersion + 1}, {revision:input.revision + 1}]) {
    await assert.rejects(suggest(invalid))
  }
  const id = randomUUID()
  const next = '只需核对总数'
  await call('project.proposeGoal', {conversationId, requestId:id, baseVersion:goalVersion, goal:next})
  await assert.rejects(suggest())
  const decided = await call('project.decideGoal', {conversationId, ids:[id], expectedVersion:goalVersion, goal:next})
  await assert.rejects(suggest())
  const latest = current(decided.data)
  assert.equal(latest.goal, next)
  const changed = await call('group.member', {conversationId, agentId:ids[1], remove:true})
  assert.notEqual(current(changed.data).revision, latest.revision)
  await assert.rejects(suggest(latest))
  const paused = await call('control.pause', {conversationId})
  await assert.rejects(suggest(current(paused.data)))
  assert.equal(packets.length, 0)
})

test('项目成员即使启用了规划岗位也不能代替群主请求分工草稿', async t => {
  const {connect, call, input, packets} = await fixture(t)
  const member = await connect('协助者')
  const me = (await member('state')).data.session!
  await call('friend.request', {username:me.username})
  const request = (await member('state')).data.requests[0]
  await member('friend.respond', {requestId:request.id, accept:true})
  const {conversationId} = input
  const added = await call('group.member', {conversationId, accountId:me.accountId, memoryHistory:true, remove:false})
  const opened = await member('open', {conversationId})
  await assert.rejects(member('project.suggestPlan', {
    ...current(added.data), catalogRevision:opened.data.modelCatalog!.revision,
  }), /派工权限|群主/)
  assert.equal(packets.length, 0)
})

test('任务小群单独起草，只使用本群执行者，父群目标待裁定时暂停起草', async t => {
  const {call, ids, input, data, packets, respond, suggest} = await fixture(t)
  const {data:child} = await call('create', {
    kind:'task', parentId:input.conversationId, title:'核数小组', goal:'核实一个合计数', agentIds:[ids[0]],
  })
  const childRequest = current(child)
  assert.notEqual(child.conversations.find(c => c.id === child.activeId)?.managerId,
    data.conversations.find(c => c.id === data.activeId)?.managerId)
  await assert.rejects(suggest())
  assert.equal(packets.length, 0)
  respond({steps:[draft.steps[0]], notes:[]})
  const result = await suggest(childRequest)
  assert.equal((result.result as Proposal).steps[0].assigneeId, ids[0])
  const message = packets[0].body.messages.find(m => m.role === 'user')!
  assert.deepEqual(JSON.parse(message.content), {goal:childRequest.goal, members:[{index:1, role:roles[0]}]})
  await call('open', {conversationId:input.conversationId})
  await call('project.proposeGoal', {
    conversationId:input.conversationId, baseVersion:input.goalVersion, goal:'修改报表范围',
  })
  const back = await call('open', {conversationId:childRequest.conversationId})
  await assert.rejects(suggest(current(back.data)))
  assert.equal(packets.length, 1)
})

test('拒绝群外执行者编号、自依赖、向后依赖或循环，不发布部分任务', async t => {
  const {call, suggest, respond, packets} = await fixture(t)
  for (const invalid of [{assignee:3}, {dependsOn:[1]}, {dependsOn:[2]}, {dependsOn:[3]}]) {
    respond({...draft, steps:[{...draft.steps[0], ...invalid}, ...draft.steps.slice(1)]})
    await assert.rejects(suggest())
  }
  for (const dependsOn of [[0], [1, 1], [3]]) {
    respond({...draft, steps:[...draft.steps.slice(0, 2), {...draft.steps[2], dependsOn}]})
    await assert.rejects(suggest())
  }
  assert.equal(packets.length, 7)
  const {data} = await call('state')
  assert.equal(data.projects[0].tasks.length, 0)
  assert.equal(data.messages.length, 0)
})
