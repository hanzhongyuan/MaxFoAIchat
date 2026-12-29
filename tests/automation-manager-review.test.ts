import assert from 'node:assert/strict'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import type { ManagerReviewDecision, ManagerReviewInput } from '../src/app/automation/contracts.ts'
import { ProjectAutomation, type AutomationOptions, type Generation } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { TaskScheduler } from '../src/harness/tasks/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const owner = 'owner', manager = 'manager', writer = 'writer', translator = 'translator'
const room: Conversation = {
  id: 'annual', ownerId: owner, title: '双语年报', kind: 'project', memberIds: [owner],
  managerId: manager, managerRoleId: manager, managerGeneration: 1, agentIds: [manager, writer, translator],
  archived: false, unread: 0, lastAt: 0, lastText: '', draft: '',
}
const replacement: Conversation = { ...room, managerId: 'successor', managerGeneration: 2,
  agentIds: ['successor', writer, translator] }
const draft = { id: 'sales', title: '核对年度销售总额', assigneeId: writer }
const translation = { id: 'english', title: '翻译已审核的年度销售总额', assigneeId: translator, dependsOn: [draft.id] }
const original = '已核对全年销售总额 315 万元。'
const pass = (reason: string): ManagerReviewDecision => ({ decision: 'deliver', reason })
const request = (requestId: string, fields: Input = {}) => ({ conversationId: room.id, requestId, ...fields })
const target = { taskId: draft.id, version: 'v1' }

function roster(channel: Conversation): Agent[] {
  return channel.agentIds.map(id => ({
    id, name: id, role: id, ownerId: owner, ownerName: '群主', shared: true, manager: id === channel.managerId,
  }))
}

function fixture(t: TestContext, extra: Partial<AutomationOptions> = {}) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'manager-jobs-'))
  const workspace = realpathSync.native(dir.path)
  const path = join(workspace, 'project.sqlite')
  let store = new SqliteStore(path)
  const jobs: { input: ManagerReviewInput, result: PromiseWithResolvers<ManagerReviewDecision> }[] = []
  const generated: Generation[] = []
  const reviewed: string[][] = []
  const posts: { id: string, text: string, by?: string }[] = []
  const options: AutomationOptions = {
    accountId: owner, workspace, concurrency: 3,
    generate: async input => {
      generated.push(input)
      return input.taskId === draft.id ? original : 'Annual revenue totalled CNY 3.15 million.'
    },
    reviewCandidate: async input => {
      // Deliberately let the adapter finish even after an abort. The application
      // must fence a late verdict independently of the adapter's cooperation.
      const result = Promise.withResolvers<ManagerReviewDecision>()
      jobs.push({ input, result })
      return result.promise
    },
    onReviewed: (id, taskId, version) => { reviewed.push([id, taskId, version]) },
    post: async (id, text, by) => { posts.push({ id, text, by }) },
    ...extra,
  }
  const open = () => {
    const app = new ProjectAutomation(store, options)
    app.ensure(room, roster(room))
    return app
  }
  let app = open()
  const peers: { app: ProjectAutomation, db: SqliteStore }[] = []
  const anotherWindow = (channel: Conversation) => {
    const db = new SqliteStore(path)
    const peer = new ProjectAutomation(db, options)
    peers.push({ app: peer, db })
    peer.ensure(channel, roster(channel))
    return peer
  }
  const restart = async () => {
    app.stop()
    await app.idle()
    store.close()
    store = new SqliteStore(path)
    app = open()
    return app
  }
  const cmd = (name: string, key: string, fields: Input = {}) => app.command('project.' + name, request(key, fields))
  const plan = async (channel = room, dependent = false) => {
    await cmd('plan', 'publish', { conversationId: channel.id, steps: dependent ? [draft, translation] : [draft] })
    await turn()
  }
  const group = (id = room.id) => new ProjectService(store).getGroup(id)
  const scheduled = (taskId: string) => new TaskScheduler(store, {
    scopeId: room.id, authorize: access => access.actorId === owner,
  }).get(taskId, owner)
  const task = (taskId = draft.id, id = room.id) => {
    const row = app.view(id)?.tasks.find(item => item.id === taskId)
    assert.ok(row)
    return row
  }
  const review = (index: number) => {
    const job = jobs[index]
    assert.ok(job, '预期的管理员审核尚未启动')
    return job
  }
  t.after(async () => {
    app.stop()
    for (const peer of peers) peer.app.stop()
    for (const job of jobs) job.result.resolve(pass('清理迟到回执'))
    await app.idle()
    for (const peer of peers) {
      await peer.app.idle()
      peer.db.close()
    }
    store.close()
    dir.remove()
  })
  return { app, cmd, plan, task, group, scheduled, restart, anotherWindow, review, jobs, reviewed, posts, generated }
}

test('自动补做逐轮重验同一执行者的前稿，只提供精简回执，不转交审核材料', async t => {
  const calls: Parameters<NonNullable<AutomationOptions['reviewEvidence']>>[0][] = []
  const receipt = '已核对 12 个月，全年合计 315 万元'
  const material = '仅供审核的逐月明细'
  const f = fixture(t, { reviewEvidence: input => {
    calls.push(input)
    return { receipts: [receipt], materials: [material] }
  } })
  await f.plan()
  assert.ok(!f.generated[0].prompt.includes(receipt))
  for (const index of [0, 1]) {
    const review = f.review(index)
    assert.deepEqual(review.input.evidence, [material])
    review.result.resolve({ decision: 'revise', reason: '仅修改文字，注明金额单位' })
    await turn()
    assert.deepEqual(calls[index * 2 + 1], {
      scopeId: room.id, taskId: draft.id, actorId: writer, title: draft.title,
      requestId: f.generated[index].runId, text: original,
      previous: index ? [{ requestId: f.generated[0].runId, text: original }] : [],
    })
    const prompt = f.generated[index + 1].prompt
    assert.ok(prompt.includes(receipt))
    assert.ok(!prompt.includes(material))
    assert.match(prompt, /仅需修订文字.*直接沿用.*有疑问.*必须重新查询/u)
  }
  f.review(2).result.resolve(pass('合计与单位准确'))
  await f.app.idle()
  assert.equal(f.task().status, 'delivered')
})

for (const change of ['回执失效', '超过半小时', '依据版本改变', '依赖前置成果', '项目目标改变'] as const) {
  test('自动补做不沿用前稿回执 · ' + change, async t => {
    let now = Date.now(), basis = 'initial'
    const receipt = '首稿的独有核验值'
    const calls: Parameters<NonNullable<AutomationOptions['reviewEvidence']>>[0][] = []
    const f = fixture(t, {
      now: () => now, basis: () => basis,
      reviewEvidence: input => {
        const expired = change === '回执失效' && calls.some(call => call.requestId === input.requestId)
        calls.push(input)
        return { receipts: expired ? [] : [receipt], materials: ['审核材料原文'] }
      },
      post: async (_, text) => {
        if (change === '依据版本改变' && text.includes('退回原执行者补做')) basis = 'updated'
      },
    })
    const dependent = change === '依赖前置成果'
    await f.plan(room, dependent)
    if (dependent) {
      f.review(0).result.resolve(pass('全年合计已核对'))
      await turn()
    }
    if (change === '项目目标改变') {
      const goal = '只统计本年境内销售额'
      await f.cmd('proposeGoal', 'scope', { goal, baseVersion: 1 })
      await f.cmd('decideGoal', 'choose', { goal, expectedVersion: 1, ids: ['scope'], keep: [draft.id] })
      f.review(0).result.resolve(pass('旧口径意见已失效'))
      await turn()
      await f.cmd('retryReview', 'review-new-scope', target)
      await turn()
    }
    const index = dependent ? 1 : 0
    const review = f.jobs.length - 1
    const before = calls.length
    if (change === '超过半小时') now += 30 * 60_000 + 1
    f.review(review).result.resolve({ decision: 'revise', reason: '按要求补做' })
    await turn()
    const prompt = f.generated[index + 1].prompt
    assert.doesNotMatch(prompt, /已核验的前稿工具回执|首稿的独有核验值|审核材料原文/u)
    assert.equal(calls.slice(before).filter(call => call.requestId === f.generated[index].runId).length,
      change === '回执失效' ? 1 : 0)
    if (change !== '回执失效') assert.deepEqual(calls.at(-1)?.previous, [])
    f.review(review + 1).result.resolve(pass('补做通过'))
    await f.app.idle()
  })
}

test('前置候选必须等待本群管理员，审核通过后自动派发依赖任务并传入已验收版本', async t => {
  const f = fixture(t, { concurrency: 1 })
  await f.plan(room, true)
  const first = f.review(0)
  assert.equal(first.input.current(), true)
  assert.equal(first.input.content, original)
  assert.equal(f.task().managerReview?.state, 'reviewing')
  assert.equal(f.task(translation.id).status, 'waiting')
  assert.equal(f.scheduled(translation.id).status, 'BLOCKED')
  assert.deepEqual(f.generated.map(g => g.taskId), [draft.id])
  const impersonate = () => f.cmd('accept', 'review.' + first.input.reviewId, target)
  await assert.rejects(impersonate(), /不能人工验收/)
  f.app.recover(room.id)
  f.app.recover(room.id)
  await turn()
  assert.equal(f.jobs.length, 1)
  assert.equal(f.group().tasks[0].accepted, undefined)
  first.result.resolve(pass('全年合计已核对'))
  await turn()
  const second = f.review(1)
  assert.deepEqual(f.generated.map(g => g.taskId), [draft.id, translation.id])
  assert.ok(f.generated[1].prompt.includes('v1\n' + original))
  assert.equal(second.input.taskId, translation.id)
  assert.deepEqual(second.input.evidence, ['已通过的前置成果 1 · v1\n' + original])
  assert.equal(f.task().status, 'delivered')
  assert.equal(f.task(translation.id).status, 'submitted')
  assert.deepEqual(f.scheduled(draft.id).accepted, { actorId: manager, version: 'v1', evidence: '全年合计已核对' })
  await assert.rejects(impersonate(), /不能人工验收/)
  second.result.resolve(pass('译文金额与原稿一致'))
  await f.app.idle()
  assert.equal(f.task(translation.id).status, 'delivered')
  assert.deepEqual(f.reviewed, [[room.id, draft.id, 'v1'], [room.id, translation.id, 'v1']])
  assert.deepEqual(f.group().events.filter(e => e.kind === 'accepted').map(e => e.taskId), [draft.id, translation.id])
})

test('管理员返回通过后、调度授权尚在复核时换人，旧意见不能提交或覆盖新管理员', async t => {
  const permission = Promise.withResolvers<boolean>()
  let hold = false, waiting = false
  const f = fixture(t, {
    authorize: async (_, kind) => {
      if (kind !== 'dispatch' || !hold) return true
      waiting = true
      return permission.promise
    },
  })
  await f.plan()
  const old = f.review(0)
  try {
    hold = true
    old.result.resolve(pass('旧管理员的意见'))
    await turn()
    assert.equal(waiting, true)
    f.app.ensure(replacement, roster(replacement))
    assert.equal(old.input.signal.aborted, true)
    assert.equal(old.input.current(), false)
    assert.equal(f.group().tasks[0].accepted, undefined)
  } finally {
    hold = false
    permission.resolve(true)
  }
  await turn()
  const current = f.review(1)
  assert.equal(current.input.managerId, 'successor')
  assert.notEqual(current.input.reviewId, old.input.reviewId)
  assert.equal(current.input.content, old.input.content)
  assert.equal(f.task().managerReview?.state, 'reviewing')
  assert.equal(f.task().managerReview?.managerId, 'successor')
  assert.equal(f.generated.length, 1)
  assert.equal(f.reviewed.length, 0)
  assert.equal(f.scheduled(draft.id).accepted, undefined)
  current.result.resolve(pass('新管理员重新核实'))
  await f.app.idle()
  assert.deepEqual(f.group().tasks[0].accepted, { reviewerId: manager, version: 'v1', evidence: '新管理员重新核实' })
  assert.equal(f.task().managerReview?.managerId, 'successor')
  assert.equal(f.reviewed.length, 1)
  assert.deepEqual(f.posts.filter(p => p.text.includes('审核通过')).map(p => p.by), ['successor'])
})

test('同机另一窗口已登记新管理员，尚未刷新名单的旧窗口不能再批准原候选', async t => {
  const f = fixture(t)
  await f.plan()
  const old = f.review(0)
  const peer = f.anotherWindow(replacement)
  // The other window has seen the change, but has not started its own review.
  // A competing claim must not be the only thing that fences the old manager.
  assert.equal(old.input.current(), false)
  old.result.resolve(pass('来自旧管理员的迟到意见'))
  await turn()
  assert.equal(f.group().tasks[0].accepted, undefined)
  assert.equal(f.scheduled(draft.id).accepted, undefined)
  assert.equal(f.reviewed.length, 0)
  peer.recover(room.id)
  await turn()
  const current = f.review(1)
  assert.equal(current.input.managerId, replacement.managerId)
  // An old window's ordinary wake-up cannot take this review back.
  f.app.recover(room.id)
  await turn()
  assert.equal(f.jobs.length, 2)
  assert.equal(current.input.current(), true)
  current.result.resolve(pass('现任管理员同意'))
  await peer.idle()
  assert.equal(f.group().tasks[0].accepted?.evidence, '现任管理员同意')
  assert.equal(f.reviewed.length, 1)
  assert.equal(f.generated.length, 1)
})

test('调整目标但保留原任务，旧目标下的同版本审核失效，新审核按新目标复核原文', async t => {
  const f = fixture(t)
  await f.plan()
  const old = f.review(0)
  const goal = '仅核实本年度境内销售总额'
  await f.cmd('proposeGoal', 'scope', { goal, baseVersion: 1 })
  assert.ok(f.task().blockers?.includes('目标待裁定'))
  assert.equal(old.input.current(), false)
  await f.cmd('decideGoal', 'choose', { goal, expectedVersion: 1, ids: ['scope'], keep: [draft.id] })
  assert.equal(f.group().goalVersion, 2)
  assert.equal(f.task().version, old.input.version)
  assert.equal(old.input.current(), false)
  old.result.resolve(pass('旧口径通过'))
  await turn()
  assert.equal(f.reviewed.length, 0)
  assert.equal(f.task().status, 'submitted')
  assert.equal(f.group().tasks[0].accepted, undefined)
  assert.equal(f.scheduled(draft.id).accepted, undefined)
  await assert.rejects(f.cmd('accept', 'manual', target), /不能人工验收/)
  assert.equal(f.task().managerReview?.state, 'blocked')
  assert.equal(f.task().managerReview?.retryable, true)
  await f.cmd('retryReview', 'review-new-scope', target)
  await turn()
  const current = f.review(1)
  assert.equal(current.input.goal, goal)
  assert.equal(current.input.current(), true)
  assert.notEqual(current.input.reviewId, old.input.reviewId)
  assert.equal(current.input.content, old.input.content)
  assert.equal(f.generated.length, 1)
  current.result.resolve(pass('新口径已复核'))
  await f.app.idle()
  assert.equal(f.task().status, 'delivered')
  assert.equal(f.group().tasks[0].accepted?.evidence, '新口径已复核')
  assert.equal(f.reviewed.length, 1)
})

test('项目结项同步中断父子群审核，迟到意见不验收，被保留的候选和其他项目不受影响', async t => {
  const f = fixture(t)
  const child: Conversation = { ...room, id: 'sub', kind: 'task', parentId: room.id, title: '汇总小群',
    managerId: 'sub-manager', managerRoleId: 'sub-manager', agentIds: ['sub-manager', writer] }
  const neighbor: Conversation = { ...room, id: 'another', title: '另一份年报',
    managerId: 'other-manager', managerRoleId: 'other-manager', agentIds: ['other-manager', writer] }
  for (const channel of [room, child, neighbor]) {
    f.app.ensure(channel, roster(channel))
    await f.plan(channel)
  }
  const active = f.jobs.map(job => job.input)
  assert.deepEqual(active.map(i => i.conversationId), [room.id, child.id, neighbor.id])
  const checklist = await f.cmd('checklist', 'inspect')
  await f.cmd('close', 'close', { checklist })
  assert.deepEqual(active.map(i => i.signal.aborted), [true, true, false])
  assert.deepEqual(active.map(i => i.current()), [false, false, true])
  for (const job of f.jobs) job.result.resolve(pass('核对应收合计'))
  await f.app.idle()
  for (const id of [room.id, child.id]) {
    assert.equal(f.group(id).status, 'closed')
    assert.equal(f.task(draft.id, id).text, original)
    assert.equal(f.group(id).tasks[0].accepted, undefined)
    assert.ok(!f.group(id).events.some(e => e.kind === 'accepted'))
    await assert.rejects(f.cmd('retryReview', 'reopen', { ...target, conversationId: id }), /结项/)
  }
  assert.deepEqual(f.reviewed, [[neighbor.id, draft.id, 'v1']])
  assert.equal(f.task(draft.id, neighbor.id).status, 'delivered')
  assert.deepEqual(f.posts.filter(p => p.text.includes('审核通过')).map(p => p.id), [neighbor.id])
})

test('调度器关闭立即中断在途审核，重开数据库保留候选，仅显式重试一次且无需重做', async t => {
  const f = fixture(t)
  await f.plan()
  const old = f.review(0)
  f.app.stop()
  assert.equal(old.input.signal.aborted, true)
  assert.equal(old.input.current(), false)
  old.result.resolve(pass('已关闭窗口的迟到意见'))
  const reopened = await f.restart()
  reopened.recover(room.id)
  await turn()
  assert.equal(f.jobs.length, 1)
  assert.equal(f.reviewed.length, 0)
  assert.equal(f.scheduled(draft.id).accepted, undefined)
  const saved = f.task()
  assert.equal(saved.status, 'submitted')
  assert.equal(saved.text, original)
  assert.equal(saved.managerReview?.state, 'blocked')
  assert.equal(saved.managerReview?.retryable, true)
  await assert.rejects(f.cmd('accept', 'manual', target), /不能人工验收/)
  await assert.rejects(f.cmd('retryReview', 'wrong-version', { ...target, version: 'v2' }), /审核|版本/)
  await Promise.all([f.cmd('retryReview', 'again', target), f.cmd('retryReview', 'again', target)])
  reopened.recover(room.id)
  await turn()
  const retry = f.review(1)
  assert.equal(f.jobs.length, 2)
  assert.notEqual(retry.input.reviewId, old.input.reviewId)
  assert.equal(retry.input.content, original)
  assert.equal(f.task().managerReview?.attempt, 2)
  assert.equal(f.generated.length, 1)
  await assert.rejects(f.cmd('retryReview', 'already-running', target), /受阻/)
  retry.result.resolve(pass('重试后核对完成'))
  await reopened.idle()
  assert.equal(f.group().tasks[0].accepted?.evidence, '重试后核对完成')
  const final = await f.restart()
  final.recover(room.id)
  await turn()
  assert.equal(f.task().status, 'delivered')
  assert.equal(f.task().managerReview?.reason, '重试后核对完成')
  assert.equal(f.generated.length, 1)
  assert.equal(f.jobs.length, 2)
  assert.equal(f.reviewed.length, 1)
})

test('管理员追问跨设备交接后仍等补充，回复再审核只交付新版，二次交接保留结果和原时间', async t => {
  let time = 1_790_000_000_000
  const now = () => time
  const question = '315 万元采用含税还是不含税口径？'
  const answer = '请按不含税口径列示。'
  const revised = '核对后全年不含税销售总额 315 万元。'
  const first = fixture(t, { now })
  await first.plan()
  first.review(0).result.resolve({ decision: 'clarify', reason: question })
  await first.app.idle()
  const asked = first.task()
  assert.equal(asked.status, 'awaitingReply')
  assert.equal(asked.text, question)
  assert.equal(asked.managerReview?.attempt, 1)
  await first.app.suspendForTransfer(room.id)
  const snapshot = JSON.parse(JSON.stringify(first.app.snapshot(room.id)))
  time += 300_000
  const runs: Generation[] = []
  const next = fixture(t, { now, generate: async input => { runs.push(input); return revised } })
  next.app.restore(room.id, snapshot)
  next.app.recover(room.id)
  await turn()
  assert.equal(next.task().status, 'awaitingReply')
  assert.equal(next.task().text, question)
  assert.deepEqual(next.task().managerReview, asked.managerReview)
  assert.equal(next.task().updatedAt, asked.updatedAt)
  assert.equal(next.jobs.length, 0)
  assert.equal(runs.length, 0)
  await assert.rejects(next.cmd('accept', 'manual', target), /不能人工验收/)
  await next.cmd('reply', 'answer', { ...target, expectedAssigneeId: writer, text: answer })
  await turn()
  assert.equal(runs.length, 1)
  assert.equal(runs[0].agentId, writer)
  assert.ok(runs[0].prompt.includes(question) && runs[0].prompt.includes(answer))
  const current = next.review(0)
  assert.equal(current.input.content, revised)
  assert.equal(current.input.version, 'v2')
  assert.equal(next.task().managerReview?.attempt, 2)
  for (const text of [question, answer]) assert.ok(current.input.requirements.some(line => line.includes(text)))
  time += 120_000
  current.result.resolve(pass('不含税口径及年度合计已核对'))
  await next.app.idle()
  const delivered = next.task()
  assert.equal(delivered.status, 'delivered')
  assert.equal(delivered.version, 'v2')
  assert.equal(delivered.text, revised)
  const deliveredAt = time
  assert.deepEqual(next.reviewed, [[room.id, draft.id, 'v2']])
  await next.app.suspendForTransfer(room.id)
  const receipt = JSON.parse(JSON.stringify(next.app.snapshot(room.id)))
  time += 86_400_000
  const final = fixture(t, { now })
  final.app.restore(room.id, receipt)
  final.app.recover(room.id)
  await turn()
  assert.deepEqual(final.task(), delivered)
  assert.deepEqual(final.group().tasks[0].accepted, next.group().tasks[0].accepted)
  assert.deepEqual(final.scheduled(draft.id).accepted, next.scheduled(draft.id).accepted)
  assert.deepEqual([final.jobs.length, final.generated.length, final.reviewed.length], [0, 0, 0])
  assert.equal(final.task().updatedAt, deliveredAt)
})
