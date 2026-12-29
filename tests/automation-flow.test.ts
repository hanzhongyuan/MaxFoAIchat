import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'project', title: '周报', kind: 'project', ownerId: 'owner', managerId: 'manager',
  agentIds: ['worker', 'next', 'manager'], memberIds: ['owner'],
  unread: 0, archived: false, lastText: '', lastAt: 0, draft: '',
}
const roster: Agent[] = room.agentIds.map(id => ({
  id, name: id, ownerId: room.ownerId, manager: id === 'manager', role: id, ownerName: '群主', shared: true,
}))
const privateText = '仅供任务内部查看的原文'
const plan = { steps: [{ id: 'task', title: privateText, assigneeId: 'worker' }] }
const approved = { decision: 'deliver' as const, reason: privateText }
type Event = Parameters<NonNullable<AutomationOptions['onFlow']>>[2]

function fixture(t: TestContext, options: Partial<AutomationOptions> = {}) {
  const store = new SqliteStore(':memory:')
  const events: Event[] = []
  const origins: [string, string, boolean][] = []
  const app = new ProjectAutomation(store, {
    accountId: room.ownerId, workspace: '', generate: async () => privateText,
    post: async (_, __, ___, clientId) => ({ id: 'posted-' + clientId, clientId: clientId! }),
    reviewCandidate: async () => approved,
    ...options,
    onFlow: (id, taskId, event) => {
      origins.push([id, taskId, store.inTransaction])
      events.push(event)
      return options.onFlow?.(id, taskId, event)
    },
  })
  app.ensure(room, roster)
  const cmd = (key: string, requestId: string, fields: Input = {}) =>
    app.command('project.' + key, { conversationId: room.id, requestId, ...fields })
  const task = () => app.view(room.id)!.tasks[0]
  const steps = () => events.map(e => e.kind + '/' + e.status)
  t.after(async () => {
    const taskId = task()?.id
    app.stop()
    await app.idle()
    store.close()
    assert.ok(origins.every(([id, key, transaction]) => id === room.id && key === taskId && !transaction))
    assert.ok(!JSON.stringify(events).includes(privateText))
    assert.ok(events.every(e => !e.note || /^候选稿 v\d+$/u.test(e.note)))
  })
  return { app, cmd, task, events, steps }
}

test('管理员正式派工、两轮补做、通过逐项记录，回调失败和重复刷新不干预工作', async t => {
  let reviews = 0
  const f = fixture(t, {
    managerCandidates: () => [{ id: 'worker', name: 'worker', role: '编写', abilities: [] }],
    answerManager: async () => ({ assigneeId: 'worker' }),
    reviewCandidate: async () => ++reviews < 3 ? { decision: 'revise', reason: privateText } : approved,
    onFlow: (_, __, event) => {
      if (event.kind === 'result') return Promise.reject(new Error('界面已关闭'))
      throw new Error('流程记录暂不可用')
    },
  })
  const message = { id: 'source', authorId: room.ownerId, text: '@管理员 请安排撰写周报，' + privateText }
  await f.app.observe(room.id, message)
  await f.app.idle()
  await f.app.observe(room.id, message)
  f.app.recover(room.id)
  await f.app.review(room.id)
  await f.app.idle()
  assert.equal(f.task().status, 'delivered')
  assert.deepEqual(f.steps(), [
    'assignment/succeeded', 'result/succeeded', 'review/revising', 'retry/succeeded',
    'result/succeeded', 'review/revising', 'retry/succeeded', 'result/succeeded', 'review/succeeded',
    'delivery/succeeded',
  ])
  assert.match(f.events[0].title, /管理员已派工/u)
  assert.match(f.events[6].title, /再次补做/u)
  assert.equal(f.events.at(-1)?.title, '成果已交付到任务详情')
  assert.equal(f.events.at(-1)?.note, '候选稿 v3')
  assert.deepEqual(f.events.filter(e => e.kind === 'review').map(e => e.note), ['候选稿 v1', '候选稿 v2', '候选稿 v3'])
})

test('点名任务中执行者追问、管理员追问都要等补充，重复提交不重复记入流程', async t => {
  let run = 0, reviewed = false
  const f = fixture(t, {
    generate: async () => ++run === 1 ? '[[NEEDS_INPUT]]' + privateText : privateText,
    reviewCandidate: async () => {
      if (reviewed) return approved
      reviewed = true
      return { decision: 'clarify', reason: privateText }
    },
  })
  await f.cmd('direct', 'direct', { agentId: 'worker', text: privateText })
  await f.app.idle()
  assert.match(f.events[0].title, /点名/u)
  for (const requestId of ['city', 'date']) {
    const { id: taskId, version } = f.task()
    const input = { taskId, version, text: privateText, expectedAssigneeId: 'worker' }
    await f.cmd('reply', requestId, input)
    await f.cmd('reply', requestId, input)
    await f.app.idle()
  }
  assert.equal(f.task().status, 'delivered')
  assert.deepEqual(f.steps(), ['assignment/succeeded', 'wait/waiting', 'request/succeeded', 'result/succeeded',
    'review/waiting', 'request/succeeded', 'result/succeeded', 'review/succeeded', 'delivery/succeeded'])
})

test('执行失败、执行受阻、审核异常和用尽补做次数各有记录，重审不重复生成首稿', async t => {
  let run = 0, reviews = 0
  const f = fixture(t, {
    generate: async () => {
      if (++run === 1) throw new Error(privateText)
      return run === 2 ? '[[BLOCKED]]' + privateText : privateText
    },
    reviewCandidate: async () => {
      if (++reviews === 1) throw new Error(privateText)
      return { decision: 'revise', reason: privateText }
    },
    generationError: () => privateText, reviewError: () => privateText,
  })
  await f.cmd('plan', 'plan', plan)
  await f.app.idle()
  for (const requestId of ['retry1', 'retry2']) {
    await f.cmd('retry', requestId, { taskId: 'task' })
    await f.app.idle()
  }
  await f.cmd('retryReview', 'review', { taskId: 'task', version: 'v1' })
  await f.app.idle()
  assert.equal(f.task().managerReview?.state, 'blocked')
  assert.deepEqual(f.steps(), [
    'assignment/succeeded', 'result/failed', 'run/succeeded', 'result/blocked', 'run/succeeded',
    'result/succeeded', 'review/blocked', 'retry/succeeded', 'review/revising', 'retry/succeeded',
    'result/succeeded', 'review/revising', 'retry/succeeded', 'result/succeeded', 'review/blocked',
  ])
  assert.match(f.events.at(-1)!.title, /连续补做两次/u)
})

const waitForStop: AutomationOptions['generate'] = ({ signal }) => new Promise(resolve => {
  signal.addEventListener('abort', () => resolve(privateText), { once: true })
})

test('待批计划只在批准后派工，检查点的模拟中断、重复暂停和结项重放不制造额外节点', async t => {
  const f = fixture(t, { generate: waitForStop })
  const target = { taskId: 'task' }
  await f.cmd('setPlanReview', 'on', { enabled: true, confirmed: true })
  await f.cmd('plan', 'plan', plan)
  assert.deepEqual(f.steps(), ['wait/waiting'])
  await f.cmd('approvePlan', 'go', { planId: 'plan', goalVersion: 1, confirmed: true })
  await turn()
  f.app.checkpoint(room.id)
  f.app.checkpoint(room.id)
  assert.deepEqual(f.steps(), ['wait/waiting', 'assignment/succeeded'])
  await f.app.suspendForTransfer(room.id)
  f.app.recover(room.id)
  await f.cmd('resume', 'resume', target)
  await turn()
  await f.cmd('pause', 'pause', target)
  await f.cmd('pause', 'pause-again', target)
  const checklist = await f.cmd('checklist', 'inspect')
  await f.cmd('close', 'close', { checklist })
  await f.cmd('close', 'close', { checklist })
  await f.app.idle()
  assert.deepEqual(f.steps(), ['wait/waiting', 'assignment/succeeded', 'run/interrupted',
    'run/succeeded', 'wait/waiting', 'run/cancelled'])
})

test('改派回滚不留节点，成功改派后迟到的原执行者不生成候选记录', async t => {
  let now = 100, refuse = true
  const f = fixture(t, {
    now: () => now,
    generate: async input => input.agentId === 'worker' ? waitForStop(input) : privateText,
    onReassign: () => { if (refuse) throw new Error('改派失败') },
  })
  await f.cmd('plan', 'plan', plan)
  await turn()
  now += 180_000
  await f.app.review(room.id)
  const input = { taskId: 'task', expectedAssigneeId: 'worker', attempt: 1, nudgedAt: now,
    assigneeId: 'next', confirmed: true, reason: privateText }
  await assert.rejects(f.cmd('reassign', 'no', input), /改派失败/u)
  assert.deepEqual(f.steps(), ['assignment/succeeded'])
  refuse = false
  await f.cmd('reassign', 'yes', input)
  await f.app.idle()
  assert.deepEqual(f.steps(), ['assignment/succeeded', 'assignment/succeeded', 'result/succeeded', 'review/succeeded', 'delivery/succeeded'])
  assert.match(f.events[1].title, /改派/u)
})
