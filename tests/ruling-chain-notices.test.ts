import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { assignment, decision, expected, filename, goal, issue } from '../scripts/scenarios/bilingual-weekly/case.ts'
import { ProjectAutomation, type AutomationOptions, type Generation } from '../src/app/automation/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Conversation, Input } from '../src/shared/api.ts'

const room: Conversation = {
  id: 'weekly', title: goal, ownerId: 'owner', kind: 'project', managerId: 'manager',
  memberIds: ['owner'], agentIds: ['writer', 'editor', 'manager'],
  archived: false, unread: 0, lastText: '', lastAt: 0, draft: '',
}
const agents: Agent[] = ['writer', 'editor'].map(id => ({
  id, name: id === 'writer' ? '阿桥' : '阿湾', ownerId: room.ownerId, ownerName: '主编', role: '撰稿', shared: false,
}))
const estimate = expected('estimate')
const signed = expected('signed')
const initial = estimate.zh.join('\n') + '\n\n' + estimate.en.join('\n')
const merged = signed.zh.join('\n') + '\n\n' + signed.en.join('\n')
const nextDecision = '本轮改为分站列示，仅写各站签收数量和单号，不列合计和差值。'
const finalDraft = '松桥 59 箱 S-SQ18\n河湾 66 箱 S-HW18'

async function weekly(t: TestContext, options: { persist?: boolean, stall?: boolean } = {}) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'weekly-notices-'))
  const workspace = realpathSync.native(dir.path)
  const path = options.persist ? join(workspace, 'session.sqlite') : ':memory:'
  const calls: Generation[] = []
  const posts: { text: string, agentId?: string }[] = []
  let now = 1000
  const ports: AutomationOptions = {
    accountId: room.ownerId, workspace, now: () => now,
    post: async (_, text, agentId) => { posts.push({ text, agentId }) },
    generate: async call => {
      calls.push(call)
      if (calls.length === 1 || call.sourceMessageId === 'new-source') return estimate.zh.join('\n')
      if (calls.length === 2) return signed.zh.join('\n')
      if (!options.stall || call.agentId === 'editor') return finalDraft
      // The second dispute stalls until a real reassignment revokes this run.
      await new Promise(resolve => call.signal.addEventListener('abort', resolve, { once: true }))
      return '已失效的旧稿'
    },
  }
  let store = new SqliteStore(path)
  let app = new ProjectAutomation(store, ports)
  const close = async () => {
    app.stop()
    await app.idle()
    store.close()
  }
  const restart = async () => {
    await close()
    store = new SqliteStore(path)
    app = new ProjectAutomation(store, ports)
    app.ensure(room, agents)
    app.recover(room.id)
    await app.idle()
  }
  t.after(async () => {
    await close()
    dir.remove()
  })
  app.ensure(room, agents)
  const cmd = (action: string, requestId: string, input: Input) =>
    app.command('project.' + action, { conversationId: room.id, requestId, ...input })
  const view = () => app.view(room.id)!
  const task = (id: string) => view().tasks.find(item => item.id === id)!
  const direct = (key: string) => cmd('direct', key, { agentId: 'writer', text: assignment })
  const dispute = (taskId: string, version: string, issue: string) =>
    cmd('openDispute', 'issue-' + version, { taskId, version, issue }) as Promise<{ taskId: string, disputeId: string }>
  const followUp = async () => { now += 180_000; await app.review(room.id) }
  await direct('source')
  await app.idle()
  const original = view().tasks[0].id
  await cmd('revise', 'merge-estimate', { taskId: original, version: 'v1', text: initial })
  await cmd('accept', 'approve-estimate', { taskId: original, version: 'v2' })
  const { taskId, disputeId } = await dispute(original, 'v2', issue)
  assert.notEqual(taskId, original)
  const before = view().events
  await cmd('resolveDispute', 'rule', { disputeId, decision, needsRevision: true })
  await app.idle()
  const current = task(taskId)
  assert.deepEqual([current.version, current.revisionDecision, current.text], ['v3', decision, signed.zh.join('\n')])
  const merge = () => cmd('revise', 'merge-signed', { taskId, version: 'v3', text: merged })
  const notice = (action: RegExp, agentId = 'manager', basis = '改按签收量') => {
    const post = posts.findLast(p => p.agentId === agentId && action.test(p.text))
    assert.ok(post, agentId + ' 缺少通知 ' + action)
    const position = post.text.indexOf(basis)
    assert.ok(position >= 0, '通知缺少当前要求「' + basis + '」\n' + post.text)
    for (const old of ['按预估量编写', '签收量暂不入稿', ...(basis === '分站列示' ? ['改按签收量'] : [])]) {
      const index = post.text.indexOf(old)
      if (index < 0) continue
      assert.ok(index > position, '旧要求不能先于当前裁定出现')
      assert.match(post.text.slice(position, index), /历史|原始?任务|原始?要求|旧要求|已替代/)
    }
  }
  return { idle: () => app.idle(), restart, cmd, direct, dispute, followUp, task, view, posts, calls,
    notice, merge, original, taskId, before, workspace }
}

test('revisionDecision 原地合稿及重启仍有效，同任务新裁定取代旧裁定并保留两次记录', async t => {
  const f = await weekly(t, { persist: true })
  await f.merge()
  const current = () => f.task(f.taskId)
  assert.deepEqual([current().version, current().text], ['v4', merged])
  const afterMerge = current().revisionDecision
  await f.restart()
  const restored = current().revisionDecision
  const { taskId, disputeId } = await f.dispute(f.taskId, 'v4', '本次应按哪种格式列示？')
  assert.equal(taskId, f.taskId)
  await f.cmd('resolveDispute', 'replace', { disputeId, decision: nextDecision, needsRevision: true })
  await f.idle()
  assert.deepEqual([current().version, current().text, current().revisionDecision], ['v5', finalDraft, nextDecision])
  await f.restart()
  assert.equal(current().revisionDecision, nextDecision)
  assert.deepEqual(f.view().disputes?.map(d => [d.version, d.decision]), [['v2', decision], ['v4', nextDecision]])
  assert.equal(afterMerge, decision, '合稿后 v4 应保留生效裁定')
  assert.equal(restored, decision, '重启后 v4 应保留生效裁定')
})

test('已验收预估稿改按签收量重算，撰稿人的 v3 通知与正文一致，原派工和历史事件不改写', async t => {
  const f = await weekly(t)
  const old = f.task(f.original)
  assert.deepEqual([old.title, old.status, old.version, old.text], [assignment, 'accepted', 'v2', initial])
  assert.equal(f.task(f.taskId).title, assignment)
  assert.deepEqual(f.view().events.slice(0, f.before.length), f.before)
  assert.ok(f.posts.some(p => p.text.includes('v1') && p.text.includes(assignment)))
  f.notice(/v3.*候选稿已生成/, 'writer')
})

test('群主判定需重算时，管理员撤回旧候选的通知立即指向新裁定', async t => {
  const f = await weekly(t)
  f.notice(/撤回/)
})

test('群主合成 v4 后，保存、验收和正式交付通知保留签收口径，实际交付字节与合稿一致', async t => {
  const f = await weekly(t)
  await f.merge()
  const selected = { taskId: f.taskId, version: 'v4' }
  await f.cmd('accept', 'approve-signed', selected)
  await f.cmd('deliver', 'publish', { ...selected, filename, backup: false })
  assert.equal(readFileSync(join(f.workspace, filename), 'utf8'), merged)
  assert.deepEqual(f.task(f.taskId).history, [{ version: 'v4', path: filename }])
  f.notice(/v4.*正式交付/)
  f.notice(/v4.*已验收/)
  f.notice(/已保存修订版\s*v4/)
  assert.equal(f.task(f.taskId).revisionDecision, decision)
})

test('再对已验收合稿提出争议并改派，催问和接手只认最新要求，两次裁定仍可追溯', async t => {
  const f = await weekly(t, { stall: true })
  await f.merge()
  await f.cmd('accept', 'approve-signed', { taskId: f.taskId, version: 'v4' })
  const { taskId, disputeId } = await f.dispute(f.taskId, 'v4', '是否仍要比较两个站点？')
  assert.notEqual(taskId, f.taskId)
  await f.cmd('resolveDispute', 'rule-again', { disputeId, decision: nextDecision, needsRevision: true })
  await f.followUp()
  const offer = f.task(taskId).reassignment
  assert.ok(offer && offer.candidates.includes('editor'))
  await f.cmd('reassign', 'switch', { taskId, expectedAssigneeId: 'writer', assigneeId: 'editor',
    attempt: offer.attempt, nudgedAt: offer.nudgedAt, confirmed: true, reason: '由接手人核验分站数据' })
  await f.idle()
  const current = f.task(taskId)
  assert.deepEqual([current.assigneeId, current.version, current.text, current.revisionDecision],
    ['editor', 'v5', finalDraft, nextDecision])
  assert.deepEqual(f.view().disputes?.map(d => [d.taskId, d.version, d.decision]),
    [[f.taskId, 'v2', decision], [taskId, 'v4', nextDecision]])
  const prompt = f.calls.at(-1)!.prompt
  assert.ok(prompt.includes(nextDecision) && prompt.includes(merged) && prompt.includes(assignment))
  assert.match(prompt.slice(0, prompt.indexOf(assignment)), /历史/)
  f.notice(/已改派给阿湾/, 'manager', '分站列示')
  f.notice(/请说明当前进度/, 'manager', '分站列示')
  f.notice(/v5.*候选稿已生成/, 'editor', '分站列示')
  f.notice(/v4.*专业分歧/)
})

test('同群另一次点名即使标题相同，也不能沿用前一条任务链的裁定', async t => {
  const f = await weekly(t)
  await f.direct('new-source')
  await f.idle()
  const fresh = f.view().tasks.find(task => task.sourceMessageId === 'new-source')!
  assert.deepEqual([fresh.version, fresh.revisionDecision, fresh.text], ['v1', undefined, estimate.zh.join('\n')])
  assert.equal(f.calls.at(-1)!.inlineTitle, assignment)
  assert.ok(f.posts.at(-1)!.text.includes(assignment))
  assert.doesNotMatch(f.posts.at(-1)!.text, /改按签收量/)
})

test('群主调整项目目标并撤下旧安排，新派工按新目标执行，旧裁定只在原记录中保留', async t => {
  const f = await weekly(t)
  const goal = '另外编制预估量简报供运力调配。'
  await f.cmd('proposeGoal', 'capacity', { goal, baseVersion: 1, affected: [f.taskId] })
  await f.cmd('decideGoal', 'approve-capacity', { goal, ids: ['capacity'], expectedVersion: 1 })
  assert.equal(f.task(f.taskId).status, 'cancelled')
  await f.direct('new-source')
  await f.idle()
  const call = f.calls.at(-1)!
  assert.ok(call.prompt.includes(goal) && call.prompt.includes(assignment))
  assert.doesNotMatch(call.prompt, /改按签收量/)
  assert.equal(f.task(call.taskId).revisionDecision, undefined)
  assert.equal(f.view().disputes?.find(d => d.taskId === f.taskId)?.decision, decision)
})
