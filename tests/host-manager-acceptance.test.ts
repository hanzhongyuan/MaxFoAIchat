import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { ModelManager } from '../src/harness/model/index.ts'
import { installation, type Installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { defaultAgent, defaultAgents } from '../src/shared/agent-templates.ts'
import type { AppState, Input, TaskView } from '../src/shared/api.ts'
import { coreAgents, projectTurnRules } from '../src/shared/system-agents.ts'

const worker = defaultAgent('assistant')!
const personal = '私聊回答请使用短句并标注日期。'
const goal = '计算仓库两批样品的总数'
const title = '仓库有两批样品，分别为三件和五件。列出算式与合计件数。'
const result = '两批合计为 3 + 5 = 8 件。'
const approved = '两批数量和合计数相符，算式完整。'
const marker = '本轮只审核本任务的候选成果'
type Room = { id: string, managerId: string, goal: string }
type Payload = { goal: string, title: string, criteria: string, requirements: string[], evidence: string[], content: string }
type Packet = { model: string, reasoning_effort?: string, tools?: unknown[], messages: {role: string, content: string}[] }
type Turn = {
  url: string, auth: number, packet: Packet, system: string, reply: (content: string | number) => void
}
const project = (state: AppState, room: Room) => state.projects.find(p => p.conversationId === room.id)!
const task = (state: AppState, room: Room) => project(state, room).tasks[0]
const decision = (value: 'deliver'|'revise'|'clarify', reason: string) => JSON.stringify({decision:value, reason})

async function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, {recursive:true})
  const dir = mkdtempDisposableSync(join(root, 'manager-accept-'))
  const db = new SqliteStore()
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('不允许外部网络请求') })
  // Observe the real ModelManager without replacing its request handling or authorization.
  const requests = t.mock.method(ModelManager.prototype, 'complete')
  const reviews = () => requests.mock.calls.map(c => c.arguments[0]).filter(r => r.purpose === 'project.manager-review')
  const keys = [randomUUID(), randomUUID()]
  const turns: Turn[] = []
  const modelPort: Installation['modelPort'] = {fetch: async (url, init) => {
    const packet = JSON.parse(String(init?.body)) as Packet
    const auth = keys.findIndex(key => new Headers(init?.headers).get('authorization') === 'Bearer ' + key)
    const system = packet.messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
    const gate = Promise.withResolvers<string | number>()
    const abort = () => gate.resolve(503)
    init?.signal?.throwIfAborted()
    init?.signal?.addEventListener('abort', abort, {once:true})
    turns.push({url:String(url), auth, packet, system, reply:gate.resolve})
    const timeout = setTimeout(abort, 20_000)
    const content = await gate.promise.finally(() => {
      clearTimeout(timeout)
      init?.signal?.removeEventListener('abort', abort)
    })
    if (typeof content === 'number') return new Response('模拟上游错误，不应显示原文', {status:content})
    return Response.json({model:packet.model, choices:[{message:{role:'assistant', content}, finish_reason:'stop'}]})
  }}
  const config = {...installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64')),
    requireModelSetup:true, managerReview:true as const, modelPort}
  const cloud = createCloud(db)
  const session = new Session(config, cloud)
  const login = {username:'审核联测', password:randomUUID()}
  let other: Session | undefined
  async function secondWindow() {
    other = new Session(config, cloud)
    await other.call('login', login)
    return other
  }
  t.after(async () => {
    try {
      for (const turn of turns) turn.reply(503)
      await other?.close()
      await session.close()
      db.close()
      assert.equal(network.mock.callCount(), 0)
    } finally { dir.remove() }
  })
  const call = async (action:string, input:Input = {}) => (await session.call(action,
    action === 'state' || action.startsWith('model.') ? input : {requestId:randomUUID(), ...input})).data
  await call('register', login)
  const initial = await call('model.configure', {model:{provider:'api', endpoint:'https://worker.invalid/v1',
    model:'worker', effort:'low', roles:['chat']}, apiKey:keys[0]})
  const saved = await call('model.save', {revision:initial.modelCatalog!.revision, apiKey:keys[1],
    profile:{name:'管理员专用', provider:'api', endpoint:'https://manager.invalid/v1', model:'manager', effort:'medium'}})
  const {revision, profiles, assignments} = saved.modelCatalog!
  const profileId = profiles.find(p => p.name === '管理员专用')!.id
  await call('model.assign', {revision, assignments:{...assignments, manager:{profileId, effort:'high'}}})
  const owned = await call('agent.create', {templateId:worker.id, name:worker.name, role:worker.role,
    profile:{instructions:personal}})
  const privateId = owned.activeId!
  const agentId = owned.conversations.find(r => r.id === privateId)!.agentIds[0]
  const workspace = owned.settings!.workspace
  async function group(target: string, parentId?: string): Promise<Room> {
    const data = await call('create', {kind:parentId ? 'task' : 'project', parentId,
      title:parentId ? '配货组' : '样品核查', goal:target, agentIds:[agentId]})
    const room = data.conversations.find(r => r.id === data.activeId)!
    assert.ok(room.managerId && room.managerId !== agentId && room.agentIds.includes(room.managerId))
    assert.ok(data.agents.some(a => a.manager && a.id === room.managerId && a.ownerId === data.session!.accountId))
    return {id:room.id, managerId:room.managerId, goal:target}
  }
  const room = await group(goal)
  const plan = (target = room, requirement = title) => call('project.plan', {conversationId:target.id,
    steps:[{id:'verify', title:requirement, assigneeId:agentId}]})
  async function until(check: (state:AppState) => unknown) {
    const end = Date.now() + 15_000
    let state: AppState
    do {
      state = await call('state')
      if (check(state)) return state
      await delay(25)
    } while (Date.now() < end)
    assert.fail(JSON.stringify({models:turns.map(r => r.packet.model), notice:state.notice,
      tasks:state.projects.flatMap(p => p.tasks.map(t => [t.id, t.status, t.reason, t.managerReview]))}))
  }
  let next = 0
  async function turn(role: 'worker'|'manager') {
    await until(() => turns.length > next)
    const api = turns[next++]
    const manager = role === 'manager'
    assert.equal(api.url, 'https://' + role + '.invalid/v1/chat/completions')
    assert.equal(api.auth, manager ? 1 : 0)
    assert.equal(api.packet.model, role)
    assert.equal(api.packet.reasoning_effort, manager ? 'high' : 'low')
    assert.equal(api.system.includes(marker), manager)
    return api
  }
  async function submit(text: string, required?: string) {
    const api = await turn('worker')
    assert.ok(api.system.includes(worker.instructions) && api.system.includes(projectTurnRules))
    assert.ok(!api.system.includes(personal))
    if (required) assert.ok(api.packet.messages.some(m => m.content.includes(required)))
    api.reply('[[RESULT]]\n' + text)
  }
  async function review(attempt: number, content: string, target = room) {
    const api = await turn('manager')
    const state = await call('state')
    const current = task(state,target)
    assert.equal(project(state,target).managerReview, true)
    assert.equal(current.assigneeId, agentId)
    assert.ok(current.version && current.status !== 'delivered' && current.status !== 'accepted')
    assert.equal(current.managerReview?.state, 'reviewing')
    assert.equal(current.managerReview.attempt, attempt)
    assert.equal(current.managerReview.version, current.version)
    assert.equal(current.managerReview.managerId, target.managerId)
    const request = reviews().at(-1)!
    assert.deepEqual([request.actorId, request.workId, request.taskId], [target.managerId, target.id, current.id])
    assert.ok(api.system.includes(coreAgents.manager.instructions))
    assert.ok(!JSON.stringify(api.packet).includes(personal))
    assert.ok(!api.packet.tools?.length)
    assert.deepEqual(api.packet.messages.map(m => m.role), ['system','user'])
    const payload = JSON.parse(api.packet.messages[1].content) as Payload
    assert.deepEqual(Object.keys(payload).sort(), ['content','criteria','evidence','goal','requirements','title'])
    assert.equal(payload.goal, target.goal)
    assert.equal(payload.title, current.title)
    assert.equal(payload.content, content)
    assert.ok(typeof payload.criteria === 'string' && payload.criteria.trim())
    assert.ok(Array.isArray(payload.requirements) && Array.isArray(payload.evidence))
    return {current, payload, reply:api.reply, requestId:request.requestId}
  }
  const wait = async (check:(task: TaskView) => boolean, target=room) => task(await until(s => {
    const item = task(s,target)
    return item && check(item)
  }),target)
  async function deliver(content: string, attempt: number, target = room) {
    const item = await wait(current => current.status === 'delivered', target)
    assert.equal(item.text,content)
    assert.equal(item.managerReview?.state,'delivered')
    assert.equal(item.managerReview.managerId,target.managerId)
    assert.equal(item.managerReview.reason,approved)
    assert.equal(item.managerReview.version,item.version)
    assert.equal(item.managerReview.attempt,attempt)
    assert.equal(item.path,undefined)
    assert.deepEqual(readdirSync(workspace), [], '没有预授权时只在任务中交付')
    return item
  }
  return {call,agentId,room,group,plan,submit,review,deliver,wait,until,turn,turns,reviews,privateId,secondWindow}
}

test('本群管理员用独立模型审核普通成员成果，通过后仅在任务交付，群主不能代替审核',async t=>{
  const {room,plan,call,submit,review,deliver,turns,reviews} = await fixture(t)
  assert.ok(defaultAgents.every(a => a.instructions.includes('本群 AI 管理员')))
  await plan()
  await submit(result)
  const first = await review(1,result)
  assert.equal(first.payload.title,title)
  const input = {conversationId:room.id, taskId:first.current.id, version:first.current.version}
  await assert.rejects(call('project.accept',input),/不能人工验收|管理员审核/)
  await assert.rejects(call('project.retryReview',input))
  first.reply(decision('deliver',approved))
  const done = await deliver(result,1)
  assert.equal(done.version,first.current.version)
  await assert.rejects(call('project.accept',input),/不能人工验收|管理员审核/)
  await assert.rejects(call('project.retryReview',input))
  assert.equal(turns.length,2)
  assert.equal(reviews().length,1)
})

test('管理员退回缺项时原执行者按原因补做，同一任务的新版本重新送审',async t=>{
  const {room,agentId,call,submit,review,deliver,turns,until} = await fixture(t)
  const draft = '共八件。'
  const reason = '缺少两批数量相加的算式，请补充算式。'
  await call('send',{conversationId:room.id,agentId,text:title})
  await submit(draft)
  const first = await review(1,draft)
  first.reply(decision('revise',reason))
  const state = await until(s => task(s,room)?.managerReview?.state === 'revising')
  assert.equal(task(state,room).managerReview?.reason,reason)
  assert.ok(!state.messages.some(m => m.agentId === agentId && m.text === draft))
  await submit(result,reason)
  const second = await review(2,result)
  assert.equal(first.current.id,second.current.id)
  assert.notEqual(first.current.version,second.current.version)
  assert.notEqual(first.requestId,second.requestId)
  second.reply(decision('deliver',approved))
  assert.equal((await deliver(result,2)).version,second.current.version)
  const released = await call('state')
  assert.ok(!released.messages.some(m => m.agentId === agentId && m.text === draft))
  assert.deepEqual(turns.map(r=>r.packet.model),['worker','manager','worker','manager'])
})

test('已经自动补做两轮仍被退回时暂停，保留最后一版，不继续调用模型也不能手工放行',async t=>{
  const {room,plan,call,submit,review,wait,turns} = await fixture(t)
  await plan()
  const drafts = ['有两批。','合计八件。','三件和五件合计八件。']
  const reasons = ['请给出两批合计数。','请列出两批明细和算式。','请补齐计算式。']
  const versions = new Set<string>()
  for (const [i,draft] of drafts.entries()) {
    await submit(draft,reasons[i-1])
    const current = await review(i+1,draft)
    versions.add(current.current.version!)
    current.reply(decision('revise',reasons[i]))
  }
  assert.equal(versions.size,3)
  const blocked = await wait(item => item.managerReview?.state === 'blocked')
  assert.equal(blocked.text,drafts.at(-1))
  assert.equal(blocked.managerReview?.attempt,3)
  assert.equal(blocked.managerReview?.version,blocked.version)
  const reason = blocked.managerReview?.reason
  assert.ok(reason && reason.includes(reasons[2]))
  assert.match(reason,/补做.*暂停/)
  const input = {conversationId:room.id,taskId:blocked.id,version:blocked.version}
  await assert.rejects(call('project.accept',input),/不能人工验收|管理员审核/)
  assert.equal(task(await call('state'),room).managerReview?.state,'blocked')
  assert.equal(turns.length,6)
})

test('同设备另一个窗口打开已有群，共用审核进度，审核中或失败后都不能绕过管理员',async t=>{
  const {room,plan,call,submit,review,wait,turns,secondWindow} = await fixture(t)
  await plan()
  await submit(result)
  const first = await review(1,result)
  const other = await secondWindow()
  const state = (await other.call('open',{conversationId:room.id})).data
  assert.equal(project(state,room).managerReview,true)
  assert.equal(task(state,room).managerReview?.state,'reviewing')
  const input = {conversationId:room.id,taskId:first.current.id,version:first.current.version}
  const accept = () => other.call('project.accept',{...input,requestId:randomUUID()})
  await assert.rejects(accept(),/不能人工验收|管理员审核/)
  assert.equal(turns.length,2)
  first.reply(503)
  await wait(item=>item.managerReview?.state === 'blocked')
  assert.equal(task((await other.call('state',{})).data,room).managerReview?.state,'blocked')
  await assert.rejects(accept(),/不能人工验收|管理员审核/)
  await assert.rejects(call('project.accept',input),/不能人工验收|管理员审核/)
  assert.equal(turns.length,2)
})

test('只有用户能补充的必要信息缺失时管理员追问，得到补充后原任务重新执行和审核',async t=>{
  const {room,agentId,plan,call,submit,review,wait,deliver,turns} = await fixture(t)
  const draft = '第一批有三件，第二批尚缺数量。'
  const question = '第二批实际有几件样品？'
  const answer = '第二批有五件。'
  await plan(room,'第一批有三件，请计算两批样品合计数并列出算式。')
  await submit(draft)
  const first = await review(1,draft)
  first.reply(decision('clarify',question))
  const asked = await wait(item => item.managerReview?.state === 'awaitingReply')
  assert.equal(asked.status,'awaitingReply')
  assert.equal(asked.managerReview?.reason,question)
  assert.equal(turns.length,2)
  assert.ok(asked.version)
  await call('project.reply',{conversationId:room.id,taskId:asked.id,version:asked.version,
    expectedAssigneeId:agentId,text:answer})
  await submit(result,answer)
  const second = await review(2,result)
  assert.equal(second.current.id,asked.id)
  assert.ok(second.payload.requirements.some(line=>line.includes(answer)))
  second.reply(decision('deliver',approved))
  await deliver(result,2)
})

test('审核连接失败或无效返回均保留待审版本，重试只调用管理员，不能手动放行',async t=>{
  const {room,plan,call,submit,review,wait,deliver,turns} = await fixture(t)
  await plan()
  await submit(result)
  const first = await review(1,result)
  const input = {conversationId:room.id, taskId:first.current.id, version:first.current.version}
  first.reply(503)
  const blocked = async (attempt:number) => {
    const item = await wait(value => value.managerReview?.state === 'blocked')
    assert.equal(item.managerReview?.attempt,attempt)
    assert.equal(item.managerReview?.retryable,true)
    assert.ok(item.managerReview.reason && !item.managerReview.reason.includes('模拟上游错误'))
    assert.equal(item.version,input.version)
    assert.equal(item.text,result)
    assert.ok(item.status !== 'delivered' && item.status !== 'accepted')
    assert.equal(item.path,undefined)
    await assert.rejects(call('project.accept',input),/不能人工验收|管理员审核/)
  }
  await blocked(1)
  await assert.rejects(call('project.retryReview',{...input,version:'stale'}))
  await call('project.retryReview',input)
  const second = await review(2,result)
  assert.deepEqual(second.payload,first.payload)
  assert.notEqual(first.requestId,second.requestId)
  second.reply('{"decision":"deliver","reason":"通过","unexpected":true}')
  await blocked(2)
  await call('project.retryReview',input)
  const third = await review(3,result)
  assert.notEqual(second.requestId,third.requestId)
  third.reply(decision('deliver',approved))
  assert.equal((await deliver(result,3)).version,input.version)
  assert.deepEqual(turns.map(r=>r.packet.model),['worker','manager','manager','manager'])
})

test('父子群同名步骤分别由各自管理员审核，个人私聊不触发审核',async t=>{
  const {room,group,plan,submit,review,deliver,privateId,call,turn,until,turns,reviews} = await fixture(t)
  const child = await group('核算配货组的样品数量',room.id)
  assert.notEqual(room.managerId,child.managerId)
  for (const target of [room,child]) {
    await plan(target)
    await submit(result)
    const current = await review(1,result,target)
    current.reply(decision('deliver',approved))
    await deliver(result,1,target)
  }
  assert.deepEqual(reviews().map(r => r.actorId), [room.managerId,child.managerId])
  await call('open',{conversationId:privateId})
  const sent = await call('send',{conversationId:privateId,text:title})
  const source = sent.messages.find(m=>m.mine && m.text === title)!
  const personalReply = await turn('worker')
  assert.ok(personalReply.system.includes(personal) && !personalReply.system.includes(projectTurnRules))
  personalReply.reply(result)
  await until(s=>s.messages.some(m=>m.replyTo===source.id && m.text===result && m.status==='sent'))
  assert.equal(turns.length,5)
  assert.equal(reviews().length,2)
})
