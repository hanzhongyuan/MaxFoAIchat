import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions, type ManagerAnswer } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'study', ownerId: 'owner', title: '不应提供给模型的群标题', kind: 'project',
  agentIds: ['worker', 'manager'], managerId: 'manager', memberIds: ['owner'], revision: 1,
  unread: 0, archived: false, lastAt: 0, lastText: '', draft: '',
}
const shared = { ...room, memberIds: ['owner', 'peer'] }
const first = '帮我分析一下，有没有AI社区的聊天软件'
const second = '看看都有哪些产品，都有什么功能'

function fixture(t: TestContext, answer: NonNullable<AutomationOptions['answerManager']>, initial = room,
  managerCandidates?:AutomationOptions['managerCandidates']) {
  const store = new SqliteStore()
  const turns: ManagerAnswer[] = []
  const posts: { text: string, by?: string, clientId?: string, replyTo?: string }[] = []
  const state = { allowed: true, now: 0, scope: 'active', generated: 0, reviews: 0, fail: '' }
  let current = initial
  let app: ProjectAutomation
  const ensure = (group: Conversation) => {
    current = group
    const agents: Agent[] = group.agentIds.map(id => ({
      id, name: id === 'worker' ? '小满' : '管理员', role: id, ownerId: 'owner', ownerName: '群主',
      shared: false, manager: id === group.managerId,
    }))
    app.ensure(group, agents, '未在群里公开的项目目标')
  }
  const open = () => {
    app = new ProjectAutomation(store, {
      accountId: 'owner', workspace: '', now: () => state.now, publicScope: () => state.scope,
      authorize: async () => state.allowed,
      generate: async () => { state.generated++; return '不应进入对话的候选稿' },
      reviewClarifications: async () => { state.reviews++; return [] },
      managerCandidates,
      answerManager: async input => { turns.push(input); return answer(input) },
      post: async (_id, text, by, clientId, replyTo) => {
        posts.push({ text, by, clientId, replyTo })
        if (state.fail === 'lost') throw new Error('lost receipt')
        return { id: 'published-' + posts.length, clientId: state.fail === 'wrong' ? 'wrong' : clientId! }
      },
    })
    ensure(current)
  }
  open()
  t.after(async () => { app.stop(); await app.idle(); store.close() })
  const send = (id: string, text: string, replyTo?: string) =>
    app.observe(room.id, { id, authorId: 'owner', text, replyTo })
  const peer = (id: string, text: string, authorId = 'peer') =>
    app.observeMembers(room.id, [{ id, text, authorId, agent: authorId === 'worker' }], state.scope)
  const tick = async (ms = 0) => { state.now += ms; await app.review(room.id) }
  return { get app() { return app }, turns, posts, ensure, send, peer, state, tick,
    group: () => new ProjectService(store).getGroup(room.id),
    restart: async () => { app.stop(); await app.idle(); open() } }
}

test('AI 管理员按顺序回答连发的问题，发送、进度查询和巡查都不等待模型', async t => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const d = fixture(t, async input => {
    if (input.messageId === 'a') { entered.resolve(); await release.promise }
    return '答复 ' + input.messageId
  })
  try {
    await d.send('a', first)
    await entered.promise
    await Promise.all([d.send('b', second), d.send('b', second)])
    await d.tick()
    await d.send('progress', '进度如何？')
    assert.equal(d.turns.length, 1)
    assert.match(d.posts[0].text, /没有可核实的公开分工/)
  } finally { release.resolve() }
  await d.app.idle()
  assert.deepEqual(d.turns.map(r => [r.managerId, r.text]), [['manager', first], ['manager', second]])
  assert.deepEqual(d.turns[0].history, [])
  assert.deepEqual(d.turns[1].history, [{ role: 'user', content: first }, { role: 'assistant', content: '答复 a' }])
  assert.deepEqual(d.posts.map(p => [p.by, p.replyTo]), [['manager', 'progress'], ['manager', 'a'], ['manager', 'b']])
  await d.send('c', '只看国内的。', 'published-2')
  await d.app.idle()
  assert.deepEqual(d.turns[2].history, d.turns[1].history)
  await d.send('d', '继续按功能分类')
  await d.app.idle()
  assert.deepEqual(d.turns[3].history.map(m => m.content), [first, '答复 a', '只看国内的。', '答复 c'])
  await d.send('b', second)
  await d.tick(600_000)
  assert.deepEqual(d.posts.slice(1).map(p => p.text), ['答复 a', '答复 b', '答复 c', '答复 d'])
  assert.deepEqual([d.state.generated, d.state.reviews, d.group().tasks], [0, 0, []])
})

test('多人群只接待开场和点名的真人，按作者和可见范围隔离，普通跟进仍等三分钟', async t => {
  const d = fixture(t, async input => '回答 ' + input.messageId, shared)
  await d.send('intro', '你好')
  await d.app.idle()
  await d.send('wait', first)
  await d.peer('ordinary', '大家早上好')
  await d.peer('member', '@管理员 解释一下什么是社区？')
  await d.app.idle()
  assert.deepEqual(d.turns[1].history, [])
  await d.peer('agent', '@管理员 请问负责人？', 'worker')
  await d.peer('progress', '@管理员 当前进展如何')
  await d.send('own', '@管理员 哪些软件支持群聊？')
  await d.app.idle()
  assert.deepEqual(d.turns.map(r => r.messageId), ['intro', 'member', 'own'])
  assert.deepEqual(d.turns[2].history.map(m => m.content), ['你好', '回答 intro'])
  assert.doesNotMatch(JSON.stringify(d.turns), /不应提供|未在群里公开|大家早上好/)
  await d.tick(179_999)
  assert.equal(d.group().requests.find(r => r.messageId === 'wait')?.status, 'open')
  await d.tick(1)
  assert.equal(d.group().requests.find(r => r.messageId === 'wait')?.status, 'clarifying')
  await d.app.idle()
  assert.equal(d.turns[3].messageId, 'wait')
  d.ensure({ ...shared, revision: 2 })
  await d.send('new-room', '@管理员 再说说')
  await d.app.idle()
  assert.deepEqual(d.turns[4].history, [])
  assert.deepEqual([d.state.generated, d.group().tasks], [0, []])
})

test('不接管其他人的消息、转述或免回，也不会把尚未送达的答案放入上下文', async t => {
  const d = fixture(t, async input => '回答 ' + input.messageId)
  for (const text of ['@小满 帮我核对', '小满，帮我核对', '“请帮忙核对”', '原文：@管理员 请帮忙核对', '不用回复。',
    '仅作记录，材料留在本群。', '预算初稿，不能交给其他人。']) {
    await d.send(text, text)
  }
  await d.send('other', '请补充细节', 'unknown')
  d.state.fail = 'lost'
  await d.send('a', first)
  await d.app.idle()
  d.state.fail = ''
  await d.send('b', second)
  await d.app.idle()
  await d.send('close', '不用回复。', 'published-2')
  await d.app.idle()
  assert.deepEqual(d.turns.map(r => r.messageId), ['a', 'b'])
  assert.deepEqual(d.turns[1].history, [])
  assert.equal(d.group().requests[1].followUpOptOut, true)
})

test('演示模式说明配置方法，失败提示可重试，授权变化则不发布', async t => {
  const d = fixture(t, async input => {
    if (input.messageId === 'demo') return null
    if (input.messageId === 'error') throw new Error('不要公开的服务详情')
    if (input.messageId === 'retry') return '这次可以回答了'
  })
  for (const id of ['demo', 'error', 'silent', 'retry']) await d.send(id, first)
  await d.app.idle()
  assert.deepEqual(d.posts.map(p => p.replyTo), ['demo', 'error', 'retry'])
  assert.match(d.posts[0].text, /^当前未启用管理员可用的模型，未调用大模型。.*设置 → 岗位.*日常对话.*单独选择模型/)
  assert.match(d.posts[0].text, /尚未派工.*小满/)
  assert.match(d.posts[1].text, /重新发送.*设置 → 模型/)
  assert.doesNotMatch(d.posts[1].text, /服务详情/)
  assert.equal(d.posts[2].text, '这次可以回答了')
  assert.deepEqual(d.turns[3].history, [])
})

test('问候、追问与进度分析都需要模型，只有单纯的分工或进度查询直接读回执', async t => {
  const d = fixture(t, async input => '模型已理解 ' + input.messageId)
  await d.send('hello', '在吗？')
  await d.send('follow', '讲讲你能做什么')
  await d.send('mixed', '@管理员 查进度，帮我分析瓶颈并给建议。')
  await d.app.idle()
  await d.send('plain', '@管理员 查进度')
  await d.app.idle()
  assert.deepEqual(d.turns.map(r => r.messageId), ['hello', 'follow', 'mixed'])
  assert.equal(d.turns[0].publicProgress, undefined)
  assert.match(d.turns[2].publicProgress!, /本群暂时没有可核实/)
  assert.equal(d.posts[2].text, '模型已理解 mixed')
  assert.match(d.posts[3].text, /本群暂时没有可核实/)
  assert.deepEqual([d.state.generated, d.group().tasks], [0, []])
})

test('进度建议只传本群已送达的公开状态，任务标题、草稿和目标不进入模型', async t => {
  const d = fixture(t, async () => '建议先核对待验收的内容')
  await d.app.command('project.plan', { conversationId: room.id, requestId: 'plan',
    steps: [{ id: 'private-step', assigneeId: 'worker', title: '本地敏感标题' }] })
  await d.app.idle()
  await d.send('ask', '@管理员 现在进度如何？请给出下一步建议。')
  await d.app.idle()
  assert.match(d.turns[0].publicProgress!, /待验收 1 项/)
  assert.match(d.turns[0].publicProgress!, /小满/)
  assert.doesNotMatch(JSON.stringify(d.turns), /敏感标题|候选稿|群标题|项目目标|private-step/)
  assert.equal(d.posts.at(-1)?.replyTo, 'ask')
})

test('多人群等待期内的补充一并交给模型，发布范围改变时原文不会交给新范围', async t => {
  const d = fixture(t, async input => '回答 ' + input.messageId, shared)
  await d.send('welcome', '你好')
  await d.app.idle()
  await d.send('question', first)
  await d.send('detail', '请只看国内市场', 'question')
  await d.tick(179_999)
  await d.app.idle()
  assert.equal(d.turns.length, 1)
  await d.tick(1)
  await d.app.idle()
  assert.equal(d.turns[1].text, first + '\n请只看国内市场')
  await d.send('prior', '请帮我比较旧范围中的资料')
  d.ensure({ ...shared, revision: 2 })
  await d.tick(600_000)
  await d.app.idle()
  assert.equal(d.turns.length, 2)
  assert.equal(d.state.reviews, 0)
  assert.deepEqual(d.posts.map(p => p.replyTo), ['welcome', 'question'])
})

test('管理员答复投递失败后，重放、重启及定时重试沿用原正文和操作号', async t => {
  const d = fixture(t, async () => '同一份答复')
  d.state.fail = 'lost'
  await d.send('a', first)
  await d.app.idle()
  assert.equal(d.group().requests[0].questionMessageId, undefined)
  await d.restart()
  d.state.fail = 'wrong'
  await Promise.all([d.send('a', first), d.send('a', first)])
  await d.app.idle()
  assert.equal(d.group().requests[0].questionMessageId, undefined)
  d.state.fail = ''
  await d.tick(60_000)
  await d.app.idle()
  await d.send('a', first)
  await d.tick(600_000)
  await d.app.idle()
  assert.equal(d.turns.length, 1)
  assert.equal(d.posts.length, 3)
  assert.ok(d.posts.every(p => p.clientId === d.posts[0].clientId && p.replyTo === 'a' && p.text === '同一份答复'))
  assert.equal(d.group().requests[0].questionMessageId, 'published-3')
})

test('分工回执丢失时先等确认，重启后同一选择只建一次任务',async t=>{
  const d=fixture(t,async()=>({assigneeId:'worker'}),room,
    ()=>[{id:'worker',name:'小满',role:'助手',abilities:[]}])
  d.state.fail='lost'
  await d.send('a',first)
  await d.app.idle()
  assert.equal(d.state.generated,0)
  assert.equal(d.group().tasks.length,0)
  assert.match(d.posts[0].text,/本次分工由「小满」/)
  await d.restart()
  d.state.fail=''
  await Promise.all([d.send('a',first),d.send('a',first)])
  await d.app.idle()
  assert.deepEqual(d.posts[0],d.posts[1])
  assert.equal(d.state.generated,1)
  assert.equal(d.group().tasks.length,1)
  const task=d.group().tasks[0]
  assert.equal(task.title,first)
  assert.equal(task.assigneeId,'worker')
  assert.ok(d.app.managerAssigned(room.id,task.id,'a','worker'))
  assert.equal(d.app.managerAssigned(room.id,task.id,'other','worker'),false)
  await d.restart()
  await d.send('a',first)
  await d.tick(600_000)
  await d.app.idle()
  assert.equal(d.turns.length,1)
  assert.equal(d.state.generated,1)
  assert.equal(d.group().tasks.length,1)
})

test('分工待确认时撤回接单资格，撤销提示另用操作号，重新开通也不执行旧计划',async t=>{
  let accepts=true
  const d=fixture(t,async()=>({assigneeId:'worker'}),room,
    ()=>accepts?[{id:'worker',name:'小满',role:'助手',abilities:[]}]:[])
  d.state.fail='lost'
  await d.send('a',first)
  await d.app.idle()
  accepts=false
  await d.tick(60_000)
  await d.app.idle()
  assert.match(d.posts[1].text,/尚未派工/)
  assert.notEqual(d.posts[1].clientId,d.posts[0].clientId)
  accepts=true
  d.state.fail=''
  await d.restart()
  await d.tick(60_000)
  await d.app.idle()
  assert.deepEqual(d.posts[1],d.posts[2])
  assert.equal(d.turns.length,1)
  assert.equal(d.group().tasks.length,0)
  assert.equal(d.state.generated,0)
})

test('停机、换卡、成员变化、交接、免回或失去调度权均丢弃迟到的模型答复', async t => {
  for (const action of ['stop', 'manager', 'members', 'scope', 'transfer', 'close', 'denied']) {
    const entered = Promise.withResolvers<ManagerAnswer>(), release = Promise.withResolvers<string>()
    const d = fixture(t, async input => { entered.resolve(input); return release.promise })
    await d.send('a', first)
    const input = await entered.promise
    let freeze: Promise<void> | undefined
    try {
      if (action === 'stop') d.app.stop()
      if (action === 'manager') d.ensure({ ...room, managerId: 'new', managerGeneration: 2,
        managerRoleId: room.managerId, agentIds: ['new', 'worker'] })
      if (action === 'members') d.ensure(shared)
      if (action === 'scope') d.state.scope = 'changed'
      if (action === 'transfer') freeze = d.app.suspendForTransfer(room.id)
      if (action === 'close') await d.send('close', '无需回复。', 'a')
      if (action === 'denied') d.state.allowed = false
      if (action !== 'denied') assert.equal(input.current(), false, action)
    } finally { release.resolve('过时答复') }
    await freeze
    await d.app.idle()
    assert.deepEqual(d.posts, [], action)
  }
})

test('管理员应答在途时可直接指派，执行者照常提交，旧答复不能再提示派工', async t => {
  const entered = Promise.withResolvers<ManagerAnswer>(), release = Promise.withResolvers<string>()
  const d = fixture(t, async input => { entered.resolve(input); return release.promise })
  await d.send('a', first)
  const input = await entered.promise
  try {
    const assignment = { conversationId: room.id, requestId: 'confirmed', replyTo: 'a', agentId: 'worker', text: first }
    await d.app.command('project.direct', assignment)
    assert.equal(input.current(), false)
    assert.equal(d.group().requests[0].status, 'assigned')
  } finally { release.resolve('尚未派工') }
  await d.app.idle()
  assert.equal(d.state.generated, 1)
  assert.equal(d.group().tasks[0].status, 'submitted')
  assert.equal(d.posts.some(p => p.replyTo === 'a'), false)
})
