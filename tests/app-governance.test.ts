import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions, type Generation } from '../src/app/automation/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const owner = 'owner'
const room: Conversation = {
  id: 'annual', kind: 'project', title: '保留双语', ownerId: owner, managerId: 'manager',
  memberIds: [owner, 'chen', 'li'], agentIds: ['writer', 'manager'],
  archived: false, unread: 0, lastText: '', lastAt: 0, draft: '',
}
const agents: Agent[] = [{ id: 'writer', name: '小程', role: '撰稿', ownerId: owner, ownerName: '张', shared: false }]
const draft = { id: 'draft', title: '年报合稿', assigneeId: 'writer' }
const candidate = { taskId: draft.id, version: 'v1' }
const issue = { ...candidate, issue: '两种语言的销售额不符', reviewerId: 'li' }
const input = (requestId: string, data: Input = {}) => ({ conversationId: room.id, requestId, ...data })

function fixture(t: TestContext, options: Partial<AutomationOptions> = {}, group = room) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-governance-'))
  const workspace = realpathSync.native(temp.path)
  const store = new SqliteStore()
  const calls: Generation[] = []
  const posts: string[] = []
  const { generate, ...ports } = options
  const app = new ProjectAutomation(store, {
    accountId: owner, workspace,
    generate: async call => { calls.push(call); return generate ? generate(call) : '双语候选 ' + calls.length },
    post: async (_, text) => { posts.push(text) }, ...ports,
  })
  app.ensure(group, agents)
  t.after(async () => {
    app.stop()
    await app.idle()
    store.close()
    temp.remove()
  })
  const cmd = (action: string, key: string, data: Input = {}) => app.command('project.' + action, input(key, data))
  const view = () => app.view(room.id)!
  const task = (id = draft.id) => view().tasks.find(t => t.id === id)!
  const plan = async (steps: Input[] = [draft]) => {
    await cmd('plan', 'plan', { steps })
    await app.idle()
  }
  return { app, store, view, task, cmd, plan, workspace, posts, calls }
}

test('P30 two signed proposals freeze only affected work and survive transfer without carrying editor powers', async t => {
  const a = fixture(t)
  const b = fixture(t)
  await a.plan([draft, { ...draft, id: 'independent' }, { ...draft, id: 'merge', dependsOn: [draft.id] }])
  await a.cmd('accept', 'accepted', candidate)
  await a.app.idle()
  for (const editorId of ['chen', 'li']) await a.cmd('grantGoalEditor', editorId, { editorId, allowed: true })
  await assert.rejects(a.cmd('grantGoalEditor', 'agent', { editorId: 'writer', allowed: true }), /真人/)
  await assert.rejects(a.cmd('proposeGoal', 'fake', { authorId: 'chen', goal: '只交中文', baseVersion: 1 }), /代替/)
  const first = { id: 'm1', authorId: 'chen', text: '只交中文' }
  const other = { id: 'm2', authorId: 'li', text: '保留双语' }
  const proposal = input('first', { baseVersion: 1, affected: [draft.id], messageId: first.id })
  await assert.rejects(a.app.proposeFromMessage(proposal, other), /原消息/)
  await assert.rejects(a.app.proposeFromMessage({ ...proposal, goal: '伪造原话' }, first), /改写/)
  const [before] = await Promise.all([a.app.proposeFromMessage(proposal, first),
    a.app.proposeFromMessage({ ...proposal, requestId: 'second', messageId: other.id }, other)])
  assert.deepEqual(await a.app.proposeFromMessage(proposal, first), before)
  assert.deepEqual(a.view().goals?.map(g => [g.authorId, g.status]), [['chen', 'conflict'], ['li', 'conflict']])
  assert.ok(a.task().text)
  assert.ok(a.task('merge').blockers?.includes('目标待裁定'))
  await assert.rejects(a.cmd('accept', 'hold', { taskId: 'merge' }))
  await assert.rejects(a.cmd('deliver', 'early', candidate), /目标待裁定/)
  await assert.rejects(a.cmd('openDispute', 'cannot-fork', issue), /目标待裁定/)
  await assert.rejects(a.cmd('revise', 'early-edit', { ...candidate, text: '改为中文' }), /目标/)
  await assert.rejects(a.cmd('plan', 'new', { steps: [{ ...draft, id: 'late', dependsOn: ['merge'] }] }), /目标/)
  await a.cmd('accept', 'independent', { taskId: 'independent' })
  assert.deepEqual(readdirSync(a.workspace), [])
  const decision = { ids: ['m1', 'm2'], goal: room.title, expectedVersion: 1 }
  await assert.rejects(a.cmd('decideGoal', 'incomplete', { ...decision, ids: ['m1'] }), /一并核对/)
  await assert.rejects(a.cmd('decideGoal', 'stale', { ...decision, expectedVersion: 2 }), /版本已变化/)
  await a.app.suspendForTransfer(room.id)
  const packet = JSON.parse(JSON.stringify(a.app.snapshot(room.id)))
  b.app.restore(room.id, packet)
  assert.deepEqual(b.view().editors, [])
  await assert.rejects(b.cmd('deliver', 'hold', candidate), /目标待裁定/)
  await b.cmd('decideGoal', 'keep', decision)
  await b.app.suspendForTransfer(room.id)
  a.app.restore(room.id, b.app.snapshot(room.id), packet.digest)
  a.app.recover(room.id)
  assert.equal(a.view().goalVersion, 2)
  assert.equal(a.view().goal, room.title)
  assert.ok(a.view().goals?.every(g => g.decision?.ownerId === owner && g.decision.version === 2))
  await a.cmd('deliver', 'final', { ...candidate, filename: '双语.md' })
  assert.equal(readFileSync(join(a.workspace, '双语.md'), 'utf8'), a.task().text)
  await a.app.proposeFromMessage(input('late', { baseVersion: 1 }), { ...first, id: 'm3' })
  assert.equal(a.view().goals?.at(-1)?.status, 'conflict')
  assert.equal(a.view().goal, room.title)
})

test('P30 early revocation, suggestions, scope changes and cancellation require current authority', async t => {
  let allowed = true
  const a = fixture(t, { authorize: async () => allowed })
  await a.plan([draft, { ...draft, id: 'other' }])
  await a.cmd('grantGoalEditor', 'grant', { editorId: 'chen', allowed: true })
  a.app.ensure({ ...room, memberIds: [owner, 'li'] }, agents)
  const source = { id: 'advice', authorId: 'chen', text: '只交中文' }
  await assert.rejects(a.app.proposeFromMessage(input('removed', { baseVersion: 1 }), source), /成员资格/)
  a.app.ensure(room, agents)
  await a.app.proposeFromMessage(input('advice', { baseVersion: 1 }), source)
  assert.equal(a.view().goals?.[0].status, 'suggested')
  assert.deepEqual(a.task().blockers, [])
  allowed = false
  await assert.rejects(a.cmd('proposeGoal', 'edit', { goal: '只交中文', baseVersion: 1 }), /调度资格/)
  assert.equal(a.view().goals?.length, 1)
  allowed = true
  await a.cmd('proposeGoal', 'edit', { goal: '只交中文', baseVersion: 1 })
  await assert.rejects(a.cmd('direct', 'not-allowed', { agentId: 'writer', text: '交付' }), /目标/)
  await a.cmd('decideGoal', 'choose', { goal: '只交中文', expectedVersion: 1, ids: ['edit'], keep: ['other'] })
  assert.equal(a.task().status, 'cancelled')
  assert.equal(a.task('other').status, 'submitted')
  await assert.rejects(a.cmd('accept', 'cannot-accept', candidate))
  const b = fixture(t)
  b.app.restore(room.id, a.app.snapshot(room.id))
  assert.equal(b.view().goalVersion, 2)
  assert.equal(b.task().status, 'cancelled')
  await b.cmd('accept', 'retained', { taskId: 'other' })
})

test('P30 running direct work is fenced immediately and resumes against the original message on decision', async t => {
  const calls: Generation[] = []
  const started = Promise.withResolvers<void>()
  const a = fixture(t, { generate: async call => {
    calls.push(call)
    if (calls.length > 1) return '最新稿'
    started.resolve()
    await new Promise(resolve => call.signal.addEventListener('abort', resolve, { once: true }))
    return '已过期'
  } })
  await a.cmd('direct', 'original', { text: '翻译第三章', agentId: 'writer' })
  await started.promise
  await a.cmd('proposeGoal', 'proposal', { goal: '只交中文', baseVersion: 1 })
  assert.equal(calls[0].signal.aborted, true)
  await a.app.idle()
  assert.equal(a.view().tasks[0].text, undefined)
  await a.cmd('decideGoal', 'decision', { goal: room.title, expectedVersion: 1, ids: ['proposal'] })
  await a.app.idle()
  assert.deepEqual(calls.map(call => call.sourceMessageId), ['original', 'original'])
  assert.equal(a.view().tasks[0].text, '最新稿')
})

test('P10 signed independent review, risk and ruling require a new bilingual candidate and explicit acceptance', async t => {
  let now = 1_000_000
  const a = fixture(t, { now: () => now, generate: async () => '销售额 315 万元。Revenue CNY 3.05 million.' })
  const dueAt = now + 11 * 60_000
  await a.plan([{ ...draft, dueAt }])
  await a.app.review(room.id)
  assert.equal(a.task().riskReportedAt, undefined)
  now += 60_000
  await Promise.all([a.app.review(room.id), a.app.review(room.id)])
  await a.app.review(room.id)
  assert.equal(a.task().riskReportedAt, now)
  assert.equal(a.posts.filter(post => post.includes('核实交期')).length, 1)
  await a.cmd('reportRisk', 'risk', { ...candidate, reason: '英译待复核，可能延至周一，建议先看中文稿' })
  assert.equal(a.task().dueAt, dueAt)
  assert.ok(a.posts.some(p => p.includes('延至周一') && p.includes('原交付要求不变')))
  await assert.rejects(a.cmd('openDispute', 'invalid', { ...issue, reviewerId: 'writer' }), /独立/)
  await assert.rejects(a.cmd('openDispute', 'outdated', { ...issue, version: 'v0' }), /候选版本/)
  await a.cmd('openDispute', 'open', issue)
  const dispute = a.view().disputes![0]
  assert.equal(dispute.openedAt, now)
  assert.equal(dispute.status, 'independent')
  const ruling = { disputeId: dispute.id, decision: '按已核准底表调整两种语言的金额', needsRevision: true }
  await assert.rejects(a.cmd('resolveDispute', 'premature', ruling), /尚未进入裁定/)
  await assert.rejects(a.cmd('accept', 'early', candidate), /专业分歧/)
  await assert.rejects(a.cmd('deliver', 'preview', candidate), /专业分歧/)
  assert.deepEqual(readdirSync(a.workspace), [])
  const review = input('review', { disputeId: dispute.id, resolved: false, messageId: 'evidence' })
  const source = { id: 'evidence', authorId: 'li', text: '底表与译文相差十万元', createdAt: now }
  await assert.rejects(a.app.command('project.reviewDispute', { ...review, evidence: '伪造' }), /原消息/)
  await assert.rejects(a.app.reviewFromMessage(review, { ...source, authorId: 'chen' }), /非本次/)
  await assert.rejects(a.app.reviewFromMessage(review, { ...source, createdAt: now - 1 }), /提出后/)
  await a.app.reviewFromMessage(review, source)
  assert.equal(a.view().disputes![0].status, 'owner')
  assert.equal(a.view().disputes![0].review, source.text)
  const corrected = '销售额 315 万元。Revenue CNY 3.15 million.'
  const b = fixture(t, { generate: async () => corrected })
  b.app.restore(room.id, a.app.snapshot(room.id))
  await b.cmd('resolveDispute', 'rule', ruling)
  await b.app.idle()
  assert.equal(b.task().version, 'v2')
  assert.equal(b.task().status, 'submitted')
  assert.ok(b.calls[0].prompt.includes(source.text))
  assert.ok(b.calls[0].prompt.includes(ruling.decision))
  assert.ok(b.calls[0].prompt.includes(room.title))
  assert.ok(b.calls[0].prompt.includes(a.task().text!))
  assert.equal(b.calls[0].sourceMessageId, undefined)
  await assert.rejects(b.cmd('accept', 'stale', candidate), /候选版本/)
  await assert.rejects(b.cmd('deliver', 'automatic', { ...candidate, version: 'v2' }), /尚未验收/)
  assert.deepEqual(readdirSync(b.workspace), [])
  await b.cmd('accept', 'ok', { ...candidate, version: 'v2' })
  await b.cmd('deliver', 'publish', { ...candidate, version: 'v2', filename: '正式.md' })
  assert.equal(readFileSync(join(b.workspace, '正式.md'), 'utf8'), corrected)
})

test('P10 a challenge after acceptance preserves old evidence and blocks release even after handoff', async t => {
  const a = fixture(t)
  await a.plan([draft, { ...draft, id: 'merged', dependsOn: [draft.id] }])
  await a.cmd('accept', 'approved', candidate)
  await a.app.idle()
  await a.cmd('accept', 'merged-ok', { taskId: 'merged' })
  const { taskId, disputeId } = await a.cmd('openDispute', 'challenge', issue) as { taskId: string, disputeId: string }
  assert.notEqual(taskId, draft.id)
  assert.equal(a.task(taskId).text, a.task().text)
  assert.equal(a.task(taskId).version, 'v1')
  await assert.rejects(a.cmd('deliver', 'old', candidate))
  await assert.rejects(a.cmd('deliver', 'child', { taskId: 'merged' }))
  const b = fixture(t)
  b.app.restore(room.id, a.app.snapshot(room.id))
  assert.equal(b.view().disputes![0].status, 'owner')
  await b.cmd('resolveDispute', 'confirmed', { disputeId, decision: '核对原表，双语稿正确', needsRevision: false })
  await assert.rejects(b.cmd('deliver', 'early', { taskId }), /尚未验收/)
  await b.cmd('accept', 'ok', { taskId })
  await b.cmd('deliver', 'final', { taskId })
  assert.equal(b.task(taskId).status, 'delivered')
  await assert.rejects(b.cmd('deliver', 'still-old', candidate))
})

test('P10 reviewer departure hands the issue back to the owner and multiple disputes trigger one revision', async t => {
  const a = fixture(t)
  await a.plan()
  await a.cmd('openDispute', 'open', issue)
  await a.cmd('openDispute', 'extra', { ...issue, reviewerId: 'chen', issue: '汇总口径不同' })
  const [first, second] = a.view().disputes!
  a.app.ensure({ ...room, memberIds: [owner, 'chen'] }, agents)
  await a.app.review(room.id)
  assert.equal(a.view().disputes![0].status, 'owner')
  await a.cmd('resolveDispute', 'rule', { disputeId: first.id, decision: '按原表重做', needsRevision: true })
  assert.equal(a.task().version, 'v1')
  await assert.rejects(a.cmd('accept', 'early', candidate))
  await a.app.reviewFromMessage(input('review', { disputeId: second.id, resolved: true }),
    { id: 'review-message', authorId: 'chen', text: '口径已确认' })
  await a.app.idle()
  assert.equal(a.task().version, 'v2')
  assert.equal(a.calls.length, 2)
  assert.ok(a.calls[1].prompt.includes('按原表重做'))
})

test('generation errors only expose mapped guidance locally and never post sensitive details to the group', async t => {
  const known = new Error('private path')
  const a = fixture(t, { generate: async () => { throw known },
    generationError: error => error === known ? '附件权限已变化，请重新指派' : undefined })
  await a.plan()
  assert.match(a.task().reason!, /附件权限/)
  assert.doesNotMatch(JSON.stringify(a.view()), /private path/)
  assert.doesNotMatch(a.posts.join(''), /private path|附件权限/)
})

test('delegated agent seats cannot edit goals or supply independent human reviews', async t => {
  const a = fixture(t, {}, { ...room, members: [
    { accountId: owner, username: '群主' }, { accountId: 'li', username: '受托人', asAgentId: 'guest' },
    { accountId: 'chen', username: '编辑' },
  ] })
  await a.plan()
  await assert.rejects(a.cmd('grantGoalEditor', 'guest', { editorId: 'li', allowed: true }), /真人/)
  await assert.rejects(a.app.proposeFromMessage(input('forged', { baseVersion: 1 }),
    { id: 'guest', authorId: 'li', text: '改变目标' }), /成员资格/)
  await assert.rejects(a.cmd('openDispute', 'guest-review', issue))
  await a.cmd('openDispute', 'authorized', { ...issue, reviewerId: 'chen' })
  assert.equal(a.view().disputes![0].reviewerId, 'chen')
})

test('P30 a goal can retire accepted unpublished work on another device without rewriting its approval', async t => {
  const a = fixture(t)
  const b = fixture(t)
  await a.plan()
  await a.cmd('accept', 'approved', candidate)
  await a.app.suspendForTransfer(room.id)
  const outgoing = JSON.parse(JSON.stringify(a.app.snapshot(room.id)))
  b.app.restore(room.id, outgoing)
  await b.cmd('proposeGoal', 'edit', { goal: '改为年度访谈', baseVersion: 1 })
  await b.cmd('decideGoal', 'replace', { goal: '改为年度访谈', expectedVersion: 1, ids: ['edit'] })
  await b.app.suspendForTransfer(room.id)
  a.app.restore(room.id, b.app.snapshot(room.id), outgoing.digest)
  a.app.recover(room.id)
  assert.equal(a.task().status, 'cancelled')
  assert.equal(a.task().text, outgoing.documents[0][1].text)
  assert.deepEqual(new ProjectService(a.store).getGroup(room.id).tasks[0].accepted, outgoing.project.tasks[0].accepted)
  await assert.rejects(a.cmd('deliver', 'old', candidate), /尚未验收/)
})

test('P30 and P10 a return cannot replace prior proposals, evidence or rulings', async t => {
  const a = fixture(t)
  await a.plan()
  await a.cmd('proposeGoal', 'proposal', { goal: '冷门语言附加版', baseVersion: 1, affected: [draft.id] })
  await a.cmd('decideGoal', 'keep', { ids: ['proposal'], goal: room.title, expectedVersion: 1 })
  await a.cmd('openDispute', 'open', issue)
  const disputeId = a.view().disputes![0].id
  await a.app.reviewFromMessage(input('evidence', { disputeId, resolved: false }),
    { id: 'proof', authorId: 'li', text: '两个数的单位不一致' })
  await a.cmd('resolveDispute', 'decide', { disputeId, decision: '原表正确', needsRevision: false })
  const p = new ProjectService(a.store)
  const frozen = p.exportGroup(room.id, owner)
  const tampered = structuredClone(frozen)
  tampered.goals[0].goal = '改写的目标'
  assert.throws(() => p.importGroup(room.id, owner, tampered, frozen), /原目标/)
  const missing = structuredClone(frozen)
  missing.goals = []
  assert.throws(() => p.importGroup(room.id, owner, missing, frozen), /目标/)
  const changed = structuredClone(frozen)
  changed.disputes[0].review = '复核后完全一致'
  assert.throws(() => p.importGroup(room.id, owner, changed, frozen), /复核/)
  const decision = structuredClone(frozen)
  decision.disputes[0].needsRevision = true
  assert.throws(() => p.importGroup(room.id, owner, decision, frozen), /裁定/)
  assert.deepEqual(p.exportGroup(room.id, owner), frozen)
})

test('P30 a manual pause during a conflict cannot auto-resume after handoff or a root decision', async t => {
  const started = Promise.withResolvers<void>()
  const a = fixture(t, { generate: async ({ signal }) => {
    started.resolve()
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    return '迟到的旧稿'
  } })
  await a.cmd('plan', 'start', { steps: [draft] })
  await started.promise
  await a.cmd('proposeGoal', 'pending', { goal: '附加新版', baseVersion: 1 })
  await a.app.idle()
  const b = fixture(t)
  b.app.restore(room.id, a.app.snapshot(room.id))
  assert.equal(b.task().status, 'paused')
  await b.cmd('pause', 'manual', { taskId: draft.id })
  await b.cmd('decideGoal', 'keep', { ids: ['pending'], expectedVersion: 1, goal: room.title })
  await b.app.idle()
  assert.equal(b.task().status, 'paused')
  assert.equal(b.calls.length, 0)
  await b.cmd('resume', 'explicit', { taskId: draft.id })
  await b.app.idle()
  assert.equal(b.task().status, 'submitted')
})

test('P30 root and task-group decisions independently block the same run until both decisions are recorded', async t => {
  const started = Promise.withResolvers<void>()
  const a = fixture(t, { generate: async call => {
    started.resolve()
    await new Promise(resolve => call.signal.addEventListener('abort', resolve, { once: true }))
    return '旧要求结果'
  } })
  const child: Conversation = { ...room, id: 'sub', parentId: room.id, title: '英语组',
    kind: 'task', agentIds: ['writer', 'sub-manager'], managerId: 'sub-manager' }
  a.app.ensure(child, agents)
  const sub = { conversationId: child.id }
  await a.cmd('plan', 'plan', { ...sub, steps: [draft] })
  await started.promise
  await a.cmd('proposeGoal', 'root', { baseVersion: 1, goal: '改为只交中文' })
  await a.app.idle()
  assert.equal(a.calls[0].signal.aborted, true)
  await a.cmd('proposeGoal', 'child', { ...sub, baseVersion: 1, goal: '增加附表' })
  const b = fixture(t)
  b.app.ensure(child, agents)
  b.app.restore(room.id, a.app.snapshot(room.id))
  b.app.restore(child.id, a.app.snapshot(child.id))
  await b.cmd('decideGoal', 'root-decision', { expectedVersion: 1, ids: ['root'], goal: room.title })
  await b.app.idle()
  assert.equal(b.calls.length, 0)
  assert.ok(b.app.view(child.id)!.tasks[0].blockers?.includes('目标待裁定'))
  await b.cmd('decideGoal', 'child-decision', { ...sub, expectedVersion: 1, ids: ['child'], goal: child.title })
  await b.app.idle()
  assert.equal(b.calls.length, 1)
  assert.equal(b.app.view(child.id)!.tasks[0].status, 'submitted')
})
