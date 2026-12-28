import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'monthly', title: '内部年报', kind: 'project', ownerId: 'owner', managerId: 'manager', revision: 1,
  memberIds: ['owner', 'peer'], agentIds: ['manager', 'writer', 'editor'], unread: 0, archived: false,
  lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map((id, index) => ({
  id, name: ['管理员', '小林', '小周'][index], role: id, ownerId: 'owner', ownerName: '群主',
  manager: id === room.managerId, shared: false,
}))
const one = { id: 'private-step', title: '未公开材料甲', assigneeId: 'writer' }

function fixture(t: TestContext, extra: Partial<AutomationOptions> = {}) {
  const store = new SqliteStore()
  const posts: { text: string, sender?: string, reply?: string, clientId?: string }[] = []
  const controls = { scope: 'public', authorize: true, generates: 0, models: 0, drop: '', wrong: '' }
  const setup = (): AutomationOptions => ({
    accountId: 'owner', workspace: '',
    publicScope: () => controls.scope,
    authorize: async () => controls.authorize,
    generate: async () => { controls.generates++; return '草稿原文乙' },
    reviewClarifications: async () => { controls.models++; return [] },
    post: async (_, text, sender, clientId, reply) => {
      if (controls.drop && text.includes(controls.drop)) throw new Error('synthetic lost receipt')
      posts.push({ text, sender, reply, clientId })
      return { id: 'message-' + posts.length, clientId: controls.wrong && text.includes(controls.wrong) ? 'wrong' : clientId! }
    },
    ...extra,
  })
  const open = () => { const app = new ProjectAutomation(store, setup()); app.ensure(room, roster); return app }
  let app = open()
  const restart = async () => { app.stop(); await app.idle(); app = open() }
  t.after(async () => { app.stop(); await app.idle(); store.close() })
  const ask = (id: string, text = '@管理员 现在工作进展如何？') =>
    app.observe(room.id, { authorId: 'owner', id, text })
  const peer = (id: string, text = '＠AI 管理员，目前谁在负责？', scope = controls.scope) =>
    app.observeMembers(room.id, [{ id, text, authorId: 'peer', agent: false }], scope)
  const command = (action: string, requestId: string, data: Input) =>
    app.command('project.' + action, { requestId, conversationId: room.id, ...data })
  return { get app() { return app }, controls, ask, peer, command, posts, restart }
}

test('明确点名只读回应本群已发布的进展和分工，普通成员和群主均可查询，不触发模型或改派', async t => {
  const d = fixture(t)
  await d.command('plan', 'p', { steps: [one, { id: 'other', title: '敏感标题丙', assigneeId: 'editor', dependsOn: [one.id] }] })
  await d.app.idle()
  const before = d.app.view(room.id)
  await Promise.all([d.ask('a', '@管理员 现在工作进展怎么样？谁在负责？'), d.ask('a', '@管理员 现在工作进展怎么样？谁在负责？'), d.peer('b')])
  const responses = d.posts.filter(p => p.reply)
  assert.equal(responses.length, 2)
  for (const { text, sender } of responses) {
    assert.equal(sender, 'manager')
    assert.match(text, /共 2 项/)
    assert.match(text, /已派发 1 项/)
    assert.match(text, /待验收 1 项/)
    assert.match(text, /小林 1 项（待验收）/)
    assert.match(text, /小周 1 项（已派发）/)
    assert.doesNotMatch(text, /材料甲|原文乙|标题丙|内部年报|private-step|v1|other/)
  }
  assert.deepEqual(d.app.view(room.id), before)
  assert.equal(d.controls.generates, 1)
  assert.equal(d.controls.models, 0)
  await d.command('accept', 'accept', { taskId: one.id, version: 'v1' })
  await d.app.idle()
  await d.ask('c', '@管理员 报告一下当前项目进度')
  assert.match(d.posts.at(-1)!.text, /已验收 1 项/)
  assert.match(d.posts.at(-1)!.text, /待验收 1 项/)
  assert.doesNotMatch(d.posts.at(-1)!.text, /已交付/)
  await d.restart()
  await d.ask('a')
  await d.peer('b')
  assert.equal(d.posts.filter(p => p.reply).length, 3)
  await d.ask('d', '@管理员 项目负责人是谁？')
  assert.match(d.posts.at(-1)!.text, /已验收 1 项/)
})

test('没有可靠依据时明确说明，不引用未发布的计划、其他群信息或无效回执', async t => {
  const d = fixture(t)
  await d.ask('empty')
  assert.match(d.posts.at(-1)!.text, /本群暂时没有可核实/)
  d.controls.drop = '工作计划'
  await d.command('plan', 'p', { steps: [one] })
  d.controls.drop = ''
  await d.ask('unconfirmed')
  assert.match(d.posts.at(-1)!.text, /本群暂时没有可核实/)
  d.controls.wrong = '候选稿'
  await d.command('direct', 'group-source', { text: '核对另一份内部资料', agentId: 'editor' })
  await d.app.idle()
  await d.peer('direct')
  assert.match(d.posts.at(-1)!.text, /小周 1 项/)
  assert.doesNotMatch(d.posts.at(-1)!.text, /待验收|小林|内部资料/)
  d.app.ensure({ ...room, revision: 2 }, roster)
  await d.ask('new-audience')
  assert.match(d.posts.at(-1)!.text, /本群暂时没有可核实/)
  const taskRoom = { ...room, id: 'inner', kind: 'task' as const, parentId: room.id, managerId: 'manager-b',
    agentIds: ['manager-b', 'writer', 'editor'] }
  d.app.ensure(taskRoom, [{ ...roster[0], id: 'manager-b' }, ...roster.slice(1)])
  await d.app.observe('inner', { id: 'inner-q', authorId: 'owner', text: '@管理员 目前进展如何' })
  assert.equal(d.posts.at(-1)!.sender, 'manager-b')
  assert.match(d.posts.at(-1)!.text, /本群暂时没有可核实/)
})

test('私聊暂缓不进入公开状态，群主授权转达且收到回执后才能汇报暂停', async t => {
  const started = Promise.withResolvers<void>()
  const d = fixture(t, { generate: async ({ signal }) => {
    started.resolve()
    await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
    return '过时内容'
  } })
  await d.command('plan', 'p', { steps: [one] })
  await started.promise
  const privatePause = { taskId: one.id, privateConversationId: 'personal', agentId: 'writer' }
  await d.command('pausePrivate', 'personal-pause', privatePause)
  await d.app.idle()
  await d.ask('before')
  const before = d.posts.at(-1)!.text
  assert.match(before, /已派发 1 项/)
  assert.doesNotMatch(before, /暂停|私聊|personal|材料甲/)
  await d.command('relayPause', 'approved', privatePause)
  await d.ask('after')
  assert.match(d.posts.at(-1)!.text, /已暂停 1 项/)
  assert.doesNotMatch(d.posts.at(-1)!.text, /私聊|personal|材料甲/)
})

test('明确的进度问题遵守调度权、成员范围和管理员代次，普通聊天、免回、引用和混合要求保持原规则', async t => {
  const d = fixture(t)
  d.controls.authorize = false
  await d.ask('blocked')
  d.controls.authorize = true
  await d.peer('other-scope', undefined, 'other')
  await d.ask('quoted', '小程说：“@管理员 现在进展如何？”')
  await d.ask('decline', '@管理员 只作记录，进展如何？不用回复。')
  await d.ask('not-addressed', '@小程 进展如何？')
  assert.equal(d.posts.length, 0)
  await d.ask('mixed', '@管理员 现在进展如何？请把第三章改成英文。')
  assert.equal(d.posts.length, 1)
  assert.match(d.posts[0].text, /请确认/)
  assert.equal(d.controls.generates, 0)
  const started = Promise.withResolvers<void>(), allowed = Promise.withResolvers<boolean>()
  const other = fixture(t, { authorize: async () => { started.resolve(); return allowed.promise } })
  const pending = other.ask('delayed')
  await started.promise
  other.app.ensure({ ...room, managerId: 'second', managerGeneration: 2, managerRoleId: 'manager',
    agentIds: ['second', 'writer', 'editor'] }, [{ ...roster[0], id: 'second' }, ...roster.slice(1)])
  allowed.resolve(true)
  await pending
  assert.deepEqual(other.posts, [])
})

test('进度查询的回执未确认时复用原操作，确认后即使重放也不二次回复', async t => {
  const d = fixture(t)
  d.controls.wrong = '本群暂时没有'
  await d.ask('stale')
  d.controls.wrong = ''
  await d.ask('stale')
  await d.ask('stale')
  assert.equal(d.posts.length, 2)
  assert.equal(d.posts[0].clientId, d.posts[1].clientId)
  assert.equal(d.posts[0].reply, 'stale')
  assert.deepEqual(d.app.view(room.id)!.tasks, [])
})

test('本机进度历史逐字对应群主和成员的公开问题及答复，不记录未授权、重放或私有内容', async t => {
  const started: string[] = []
  const finished: [string, boolean, string?][] = []
  const d = fixture(t, { beginProgress: demand => {
    started.push(demand)
    return (ok, response) => { finished.push([demand, ok, response]) }
  } })
  const opening = '目前进度如何？'
  await d.ask('opening', opening)
  await d.command('plan', 'p', { steps: [one] })
  await d.app.idle()
  const owner = '@管理员 现在工作进展怎么样？谁在负责？'
  const member = '＠AI 管理员，目前谁在负责？'
  await Promise.all([d.ask('owner-query', owner), d.ask('owner-query', owner)])
  await d.peer('member-query', member)
  await d.peer('member-query', member)
  await d.peer('other-room', member, 'other')
  d.controls.authorize = false
  await d.ask('denied', owner)
  const replies = d.posts.filter(p => p.reply)
  assert.deepEqual(replies.map(p => p.reply), ['opening', 'owner-query', 'member-query'])
  assert.deepEqual(started, [opening, owner, member])
  assert.deepEqual(finished, [[opening, true, replies[0].text], [owner, true, replies[1].text], [member, true, replies[2].text]])
  assert.match(replies[1].text, /小林 1 项/)
  assert.doesNotMatch(JSON.stringify(finished), /未公开材料甲|草稿原文乙|private-step|内部年报/)
  assert.equal(d.controls.models, 0)
})

test('发布失败、回执错配或发送中群范围变化时，进度历史不把未确认的文本记作公开答复', async t => {
  const outcomes: [boolean, string?][] = []
  const beginProgress = () => (ok: boolean, response?: string) => { outcomes.push([ok, response]) }
  const d = fixture(t, { beginProgress })
  d.controls.drop = '本群暂时没有'
  await d.ask('lost')
  d.controls.drop = ''
  d.controls.wrong = '本群暂时没有'
  await d.ask('wrong')
  d.controls.wrong = ''
  await d.ask('wrong')
  assert.deepEqual(outcomes, [[false, undefined], [false, undefined], [true, d.posts.at(-1)!.text]])

  const posting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const stale = fixture(t, { beginProgress, post: async (_, _text, _sender, clientId) => {
    posting.resolve()
    await release.promise
    return { id: 'sent', clientId: clientId! }
  } })
  const pending = stale.ask('stale')
  await posting.promise
  stale.controls.scope = 'new-audience'
  release.resolve()
  await pending
  assert.equal(outcomes.length, 4)
  assert.deepEqual(outcomes.at(-1), [false, undefined])
})

test('公开进度只依据最新已送达的回执，迟到的候选通知不能把已验收倒退为待验收', async t => {
  const started = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>()
  const queryReplies: string[] = []
  const d = fixture(t, { post: async (_, text, _sender, clientId, reply) => {
    if (text.includes('候选稿已生成')) { started.resolve(); await pending.promise }
    if (reply) queryReplies.push(text)
    return { id: 'synthetic-' + clientId, clientId: clientId! }
  } })
  try {
    await d.command('plan', 'p', { steps: [one] })
    await started.promise
    await d.ask('before')
    assert.match(queryReplies[0], /已派发 1 项/)
    await d.command('accept', 'accept', { taskId: one.id, version: 'v1' })
  } finally { pending.resolve() }
  await d.app.idle()
  await d.peer('after')
  assert.match(queryReplies[1], /已验收 1 项/)
  assert.doesNotMatch(queryReplies[1], /待验收/)
})
