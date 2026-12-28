import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const project: Conversation = {
  id: 'exhibit', kind: 'project', title: '展台样册', ownerId: 'owner', managerId: 'manager',
  memberIds: ['owner'], agentIds: ['writer', 'manager'], archived: false, unread: 0, lastText: '', lastAt: 0, draft: '',
}
const shared: Conversation = { ...project, memberIds: ['owner', 'peer'] }
const agents: Agent[] = [
  { id: 'writer', name: '云杉', role: '撰稿', ownerId: 'owner', ownerName: '展务统筹', shared: false },
]
const draft = '按每箱 36 册装箱'
const title = '核对装箱定额'

function fixture(t: TestContext, room: Conversation, generate: AutomationOptions['generate'] = async () => draft) {
  const posts: { id: string, text: string, sender?: string }[] = []
  const start = (accountId: string, roster = room) => {
    const store = new SqliteStore()
    const app = new ProjectAutomation(store, {
      accountId, workspace: '', generate,
      post: async (id, text, sender) => { posts.push({ id, text, sender }) },
    })
    t.after(async () => { app.stop(); await app.idle(); store.close() })
    if (roster.parentId) app.ensure(project, agents)
    app.ensure(roster, agents)
    return app
  }
  const owner = start('owner')
  const command = (action: string, input: Input) =>
    owner.command('project.' + action, { conversationId: room.id, requestId: action, ...input })
  const assign = async () => {
    await command('direct', { text: title, agentId: 'writer' })
    await owner.idle()
    return owner.view(room.id)!.tasks[0]
  }
  return { owner, command, assign, posts, start }
}

function forOwner(text: string) {
  assert.match(text, /群主/, '公开进度应说明由群主处理')
  assert.doesNotMatch(text, /请(?:在|到|打开|点击)[「“]?任务|请(?:重新)?验收|请在新版验收后重试/)
}

test('只有群主和本人智能体时，群主能按候选通知找到对应的待验收稿', async t => {
  const f = fixture(t, project)
  const task = await f.assign()
  assert.deepEqual([task.status, task.text, task.version], ['submitted', draft, 'v1'])
  assert.match(f.posts[0].text, /核对装箱定额.*v1.*任务.*验收/)
  await f.command('accept', { taskId: task.id, version: task.version })
  assert.equal(f.owner.view(project.id)!.tasks[0].status, 'accepted')
  assert.match(f.posts.at(-1)!.text, /v1.*已验收.*尚未写入/)
})

test('生成期间普通成员入群，发布时按当前成员提示群主验收，成员没有任务卡', async t => {
  const f = fixture(t, project, async () => {
    f.owner.ensure(shared, agents)
    return draft
  })
  const task = await f.assign()
  const peer = f.start('peer', shared)
  assert.equal(peer.view(shared.id), undefined)
  await assert.rejects(peer.command('project.accept', {
    conversationId: shared.id, requestId: 'accept', taskId: task.id, version: task.version,
  }), /调度方/)
  assert.equal(task.text, draft)
  assert.equal(f.posts.length, 1)
  const [notice] = f.posts
  assert.equal(notice.sender, 'writer')
  assert.match(notice.text, /核对装箱定额.*v1.*候选稿已生成.*验收/)
  assert.ok(!notice.text.includes(draft))
  forOwner(notice.text)
})

test('有代理成员的任务小群只发布修订进度，群主在原群查看新版并重新验收', async t => {
  const room: Conversation = {
    ...shared, kind: 'task', id: 'packing', parentId: project.id, managerId: 'packing-manager',
    agentIds: ['writer', 'packing-manager', 'guest'], members: [
      { accountId: 'owner', username: '展务统筹' }, { accountId: 'peer', username: '印务', asAgentId: 'guest' },
    ],
  }
  const f = fixture(t, room)
  const task = await f.assign()
  const text = '按每箱 48 册装箱'
  await f.command('revise', { taskId: task.id, version: task.version, text })
  const revised = f.owner.view(room.id)!.tasks[0]
  assert.deepEqual([revised.version, revised.text, revised.status], ['v2', text, 'submitted'])
  assert.equal(f.posts.length, 2)
  const notice = f.posts[1]
  assert.equal(notice.id, room.id)
  assert.equal(notice.sender, room.managerId)
  assert.match(notice.text, /已保存修订版.*v2.*验收/)
  assert.ok(!notice.text.includes(text))
  forOwner(notice.text)
  forOwner(f.posts[0].text)
  await f.command('accept', { taskId: revised.id, version: revised.version })
  assert.equal(f.owner.view(room.id)!.tasks[0].status, 'accepted')
  assert.match(f.posts.at(-1)!.text, /v2.*已验收.*尚未写入/)
})

test('独立复核人可在群内回复，分歧解决后由群主重新验收', async t => {
  const f = fixture(t, shared)
  const task = await f.assign()
  const { disputeId } = await f.command('openDispute', {
    taskId: task.id, version: task.version, issue: '每箱册数有误？', reviewerId: 'peer',
  }) as { disputeId: string }
  assert.match(f.posts.at(-1)!.text, /@peer.*本群回复/)
  await f.owner.reviewFromMessage({
    conversationId: shared.id, requestId: 'review', disputeId, resolved: true, messageId: 'review-source',
  }, { id: 'review-source', authorId: 'peer', text: '已核对印务清单，册数无误。' })
  assert.equal(f.owner.view(shared.id)!.tasks[0].status, 'submitted')
  const notice = f.posts.at(-1)!.text
  assert.match(notice, /分歧已解决.*验收/)
  forOwner(notice)
})

test('多人群生成失败，管理员只向群主提示处理暂停，不向普通成员公开本地故障', async t => {
  const f = fixture(t, shared, async () => { throw new Error('本机测试故障') })
  const task = await f.assign()
  assert.equal(task.status, 'failed')
  assert.equal(f.posts.length, 1)
  const [notice] = f.posts
  assert.equal(notice.sender, shared.managerId)
  assert.ok(notice.text.includes(task.id))
  assert.match(notice.text, /已暂停/)
  assert.doesNotMatch(notice.text, /本机测试故障|候选稿已生成/)
  forOwner(notice.text)
})
