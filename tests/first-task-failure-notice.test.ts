import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions, type Generation } from '../src/app/automation/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'warehouse', ownerId: 'owner', kind: 'project', title: '库存月报', managerId: 'manager',
  memberIds: ['owner', 'peer'], agentIds: ['writer', 'next', 'manager'],
  archived: false, unread: 0, lastText: '', lastAt: 0, draft: '',
}
const agents: Agent[] = ['writer', 'next'].map(id => ({
  id, name: id, role: '撰稿', ownerId: room.ownerId, ownerName: '群主', shared: false,
}))
const step = { id: 'stock', title: '核对库存清单', assigneeId: 'writer' }
const failure = new Error('private-provider-error')
const guidance = '本机附件权限已变化，请重新指派'

function fixture(t: TestContext, authorize?: AutomationOptions['authorize']) {
  const store = new SqliteStore()
  const posts: { id: string, text: string, sender?: string, operation?: string }[] = []
  const calls: Generation[] = []
  const started = Promise.withResolvers<void>()
  const first = Promise.withResolvers<string>()
  let now = 100
  const app = new ProjectAutomation(store, {
    accountId: room.ownerId, workspace: '', now: () => now, authorize,
    generate: async input => {
      calls.push(input)
      if (calls.length > 1) return '新候选'
      started.resolve()
      return first.promise
    },
    generationError: error => error === failure ? guidance : undefined,
    post: async (id, text, sender, operation) => { posts.push({ id, text, sender, operation }) },
  })
  app.ensure(room, agents)
  t.after(async () => {
    app.stop()
    first.resolve('过期')
    await app.idle()
    store.close()
  })
  const cmd = (action: string, input: Input = {}) =>
    app.command('project.' + action, { conversationId: room.id, requestId: action, ...input })
  const plan = () => cmd('plan', { steps: [step] })
  const direct = () => cmd('direct', { text: step.title, agentId: step.assigneeId })
  const task = () => app.view(room.id)!.tasks[0]
  const follow = async () => { now += 180_000; await app.review(room.id) }
  return { app, cmd, plan, direct, task, follow, posts, calls, started: started.promise, first }
}

for (const mode of ['plan', 'direct'] as const) {
  const label = mode === 'plan' ? '计划首次生成抛错' : '点名首次生成只返回空白'
  test(label + '，管理员仅发一次通用暂停通知，原请求重放不重复派工', async t => {
    const f = fixture(t)
    await f[mode]()
    await f.started
    if (mode === 'plan') f.first.reject(failure)
    else f.first.resolve(' \t\n ')
    await f.app.idle()
    await f[mode]()
    await f.app.idle()
    const task = f.task()
    assert.equal(task.status, 'failed')
    assert.equal(task.text, undefined)
    assert.ok(task.pauseId)
    assert.equal(f.calls.length, 1)
    assert.doesNotMatch(JSON.stringify(f.app.view(room.id)), /private-provider-error/)
    assert.doesNotMatch(JSON.stringify(f.posts), /private-provider-error|本机附件权限|重新指派|候选稿已生成/)
    if (mode === 'plan') {
      assert.equal(task.reason, guidance)
      assert.match(f.posts[0].text, /工作计划/)
    }
    assert.equal(f.posts.length, mode === 'plan' ? 2 : 1)
    const notice = f.posts.at(-1)!
    assert.equal(notice.id, room.id)
    assert.equal(notice.sender, room.managerId)
    assert.ok(notice.operation)
    if (mode === 'plan') assert.notEqual(notice.operation, f.posts[0].operation)
    assert.ok(notice.text.includes(task.id) || notice.text.includes(task.title))
    assert.match(notice.text, /已暂停/)
    assert.match(notice.text, /任务.*(?:查看|处理|重试|核对)/)
    await f.cmd('retry', { taskId: task.id })
    await f.app.idle()
    assert.equal(f.task().text, '新候选')
    assert.equal(f.posts.at(-1)!.sender, step.assigneeId)
    assert.equal(f.posts.filter(p => p.text.includes('已暂停')).length, 1)
  })
}

for (const action of ['pause', 'close', 'reassign'] as const) {
  const label = { pause: '主动暂停', close: '结项', reassign: '改派' }[action]
  test(label + '后旧执行者迟到的异常不触发失败通知，也不覆盖新的状态', async t => {
    const f = fixture(t)
    await f.plan()
    await f.started
    const taskId = step.id
    if (action === 'reassign') {
      await f.follow()
      const { attempt, nudgedAt } = f.task().reassignment!
      await f.cmd('reassign', {
        taskId, attempt, nudgedAt, expectedAssigneeId: step.assigneeId,
        assigneeId: 'next', confirmed: true, reason: '原执行者无法继续',
      })
    } else if (action === 'close') {
      await f.cmd('close', { checklist: await f.cmd('checklist') })
    } else await f.cmd('pause', { taskId })
    assert.ok(f.calls[0].signal.aborted)
    f.first.reject(failure)
    await f.app.idle()
    if (action === 'reassign') {
      assert.equal(f.task().assigneeId, 'next')
      assert.equal(f.task().text, '新候选')
      assert.equal(f.posts.at(-1)!.sender, 'next')
      assert.equal(f.posts.filter(p => p.text.includes('已改派')).length, 1)
      assert.doesNotMatch(JSON.stringify(f.posts), /已暂停/)
    } else {
      assert.equal(f.task().status, action === 'pause' ? 'paused' : 'cancelled')
      assert.equal(f.task().text, undefined)
      assert.equal(f.posts.length, 2)
      assert.match(f.posts.at(-1)!.text, action === 'pause' ? /已暂停/ : /已结项/)
    }
    assert.doesNotMatch(JSON.stringify(f.posts), /private-provider-error|本机附件权限|未完成|重试/)
  })
}

for (const close of [true, false]) {
  test('等待失败通知授权期间' + (close ? '已结项' : '失去执行权') + '，旧暂停通知作废', async t => {
    const checking = Promise.withResolvers<void>()
    const release = Promise.withResolvers<boolean>()
    let hold = false
    const f = fixture(t, async (_, kind) => {
      if (!hold || kind !== 'generate') return true
      checking.resolve()
      return release.promise
    })
    await f.direct()
    await f.started
    hold = true
    f.first.reject(failure)
    await checking.promise
    try {
      assert.equal(f.task().status, 'failed')
      if (close) await f.cmd('close', { checklist: await f.cmd('checklist') })
    } finally {
      hold = false
      release.resolve(close)
    }
    await f.app.idle()
    assert.equal(f.task().status, close ? 'cancelled' : 'failed')
    assert.equal(f.task().text, undefined)
    assert.equal(f.posts.length, close ? 1 : 0)
    if (close) assert.match(f.posts[0].text, /已结项/)
  })
}
