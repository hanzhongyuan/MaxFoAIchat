import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input, Settings } from '../src/shared/api.ts'

test('验收后返工保留原要求和原稿，模型能区分历史指令与本轮裁定', async t => {
  const assignment = '只按下单量比较各季，不扣除取消量。\n写出最高季度和合计。'
  const csv = '季度,下单量,取消量\n一季度,124,6\n二季度,171,34\n三季度,159,5'
  const issue = '经营简报是否应扣除已取消的订单？'
  const decision = '改用有效订单量，逐季扣除取消量再比较。\n重新计算合计。'
  const v1 = '二季度下单量最高。\n合计 454 单。'
  const v2 = '三季度有效订单量最高。\n合计 409 单。'
  const writer: Agent = { id: 'writer', name: '小雨', role: '撰稿', ownerId: 'owner', ownerName: '店长', shared: false }
  const room: Conversation = {
    id: 'bookshop', kind: 'project', title: '书屋经营简报', ownerId: writer.ownerId, managerId: 'manager',
    memberIds: [writer.ownerId], agentIds: [writer.id, 'manager'], archived: false, unread: 0, lastAt: 0, lastText: '', draft: '',
  }
  const store = new SqliteStore()
  const settings: Settings = {
    workspace: process.cwd(), notifications: false, retryCount: 0, retentionDays: 0, skillDepth: 1,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'writer', effort: 'default', roles: ['chat'] },
  }
  const requests: string[] = []
  const brain = new Intelligence(store, {
    accountId: writer.ownerId, deviceId: 'desktop', settings: () => settings, agents: () => [writer],
    canRun: () => true, memory: async () => [],
    attachment: async ({ conversationId, messageId }) => messageId === 'original'
      ? { kind: 'evidence', scope: conversationId, id: 'orders', version: '1', text: csv } : undefined,
    modelPort: { fetch: async (_, init) => {
      const { messages }: { messages: { role: string, content: string }[] } = JSON.parse(String(init?.body))
      requests.push(messages.filter(m => m.role === 'user').map(m => m.content).join('\n'))
      const content = requests.length === 1 ? v1 : v2
      return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
    } },
  })
  const app = new ProjectAutomation(store, {
    accountId: writer.ownerId, workspace: settings.workspace, post: async () => {},
    generate: ({ conversationId, agentId, prompt, taskId, runId, signal, sourceMessageId }) =>
      brain.answer({ scopeId: conversationId, actorId: agentId, prompt, taskId, requestId: runId, sourceMessageId }, signal),
  })
  t.after(async () => {
    app.stop()
    await app.idle()
    await brain.close()
    store.close()
  })
  await brain.start()
  app.ensure(room, [writer])
  const command = (action: string, requestId: string, input: Input) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...input })
  const tasks = () => app.view(room.id)!.tasks
  await command('direct', 'original', { agentId: writer.id, text: assignment })
  await app.idle()
  const first = tasks()[0]
  assert.deepEqual([first.status, first.version, first.text], ['submitted', 'v1', v1])
  const prior = { taskId: first.id, version: 'v1' }
  await command('accept', 'accept-v1', prior)
  const { taskId, disputeId } = await command('openDispute', 'challenge', { ...prior, issue }) as {
    taskId: string, disputeId: string
  }
  assert.notEqual(taskId, first.id)
  assert.equal(requests.length, 1)
  await command('resolveDispute', 'rule', { disputeId, decision, needsRevision: true })
  await app.idle()

  assert.equal(requests.length, 2)
  const [original, revised] = requests
  for (const request of requests) {
    assert.ok(request.includes(csv))
    assert.ok(request.includes(assignment))
    assert.equal(request.indexOf(assignment), request.lastIndexOf(assignment), '同一指令不能另以当前要求重复出现')
  }
  for (const part of [issue, decision, v1]) {
    assert.ok(!original.includes(part))
    assert.ok(revised.includes(part))
  }
  const old = tasks().find(task => task.id === first.id)!
  const current = tasks().find(task => task.id === taskId)!
  assert.deepEqual([old.title, old.status, old.version, old.text], [assignment, 'accepted', 'v1', v1])
  assert.deepEqual([current.title, current.status, current.version, current.text], [assignment, 'submitted', 'v2', v2])
  const history = /原始?(要求|指令).*历史|历史.*原始?(要求|指令)/
  const priority = /(冲突|不一致).*(本轮|本次)(群主)?裁定.*(为准|优先)/
  assert.doesNotMatch(original, history)
  assert.doesNotMatch(original, priority)
  assert.match(revised.slice(0, revised.indexOf(assignment)), history, '首次出现旧指令前须明确标记为历史要求')
  assert.match(revised, priority, '返工指令应明确本轮裁定优先')
})
