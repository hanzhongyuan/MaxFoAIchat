import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { Workspace } from '../src/app/workspace/index.ts'
import {
  ProjectService, RemoteWorkspace, type Collaboration, type ProjectOptions,
  type RemoteRequest, type WorkspaceCapability, type Member, type PlanStep, type PartnerResult,
} from '../src/app/projects/index.ts'

const owner = 'owner'
const writer: Member = { id: 'writer', name: '小程', kind: 'agent' }
const peer: Member = { id: 'peer', name: '会会', kind: 'agent' }
const guest: Member = { id: 'guest', name: '晓衡', kind: 'agent', ownerId: 'chen' }
const groupId = 'annual'
const report = { version: 'candidate-1', evidence: '源表第 8 行', result: '草稿引用' }

function fixture(t: TestContext, options: ProjectOptions = {}) {
  let clock = 100_000
  const store = new SqliteStore()
  t.after(() => store.close())
  const settings = { now: () => clock, ...options }
  const reopen = () => new ProjectService(store, settings)
  const p = reopen()
  const initial = p.createGroup({ groupId, ownerId: owner, name: '年度报告', goal: '双语年报', members: [writer, peer] })
  function publish(steps: PlanStep[], id = 'plan') {
    return p.publishPlan(groupId, owner, { id, steps })
  }
  function get(id: string, group = groupId) {
    return p.getGroup(group).tasks.find(task => task.id === id)!
  }
  function child(id = 'translation') {
    return p.createGroup({ groupId: id, ownerId: owner, parentId: groupId, name: '翻译小群', goal: '英文年报' })
  }
  return { p, store, reopen, initial, get, publish, tick(ms: number) { clock += ms }, child }
}

test('P07 独立管理员、唯一调度域、创建权限及绑定失败原子撤销', t => {
  let available = true
  const { p, initial, child } = fixture(t, {
    bindAdmin: group => group.groupId !== 'invalid',
    canCreateSubgroup: (_group, actor) => actor === writer.id,
    canSchedule(projectId) { assert.equal(projectId, groupId); return available },
  })
  const sub = p.createGroup({ groupId: 'sub', parentId: groupId, creatorId: writer.id, ownerId: owner, adminId: 'sub-manager',
    name: '第三章', goal: '翻译第三章', members: [writer] })
  assert.equal(sub.projectId, initial.groupId)
  assert.equal(sub.ownerId, initial.ownerId)
  assert.notEqual(sub.adminId, initial.adminId)
  assert.equal(sub.adminId, 'sub-manager')
  assert.throws(() => p.createGroup({ groupId: 'other', parentId: groupId, ownerId: owner,
    adminId: sub.adminId, name: '其他群', goal: '另一工作' }), /占用/)
  assert.notEqual(sub.adminId, writer.id)
  assert.throws(() => child('invalid'), /绑定失败/)
  assert.throws(() => p.getGroup('invalid'), /不存在/)
  assert.throws(() => p.createGroup({ groupId: 'third', parentId: sub.groupId,
    ownerId: owner, name: '三层', goal: '三层' }), /第三层/)
  assert.throws(() => p.createGroup({ groupId: 'wrong', parentId: groupId, ownerId: 'other',
    name: '新群', goal: '翻译' }), /群主/)
  assert.equal(p.listGroups().length, 2)
  p.publishPlan(sub.groupId, sub.adminId, { steps: [{ id: 'a', title: '翻译', assigneeId: writer.id }] })
  assert.equal(p.getGroup('sub').tasks[0].status, 'assigned')
  available = false
  assert.throws(() => p.claimTask('sub', 'a', writer.id), /调度端/)
  assert.throws(() => p.review(groupId), /调度端/)
  available = true
  p.setPaused(groupId, owner, true)
  assert.throws(() => p.claimTask('sub', 'a', writer.id), /未运行/)
  p.setPaused(groupId, owner, false)
  const first = p.claimTask('sub', 'a', writer.id)
  assert.equal(first.status, 'running')
  p.setPaused(groupId, owner, true)
  p.setPaused(groupId, owner, false)
  assert.equal(p.claimTask('sub', 'a', writer.id).attempt, first.attempt + 1)
  assert.throws(() => p.submitTask('sub', 'a', writer.id, report, first.attempt), /代次失效/)
  assert.throws(() => p.submitTask('sub', 'a', writer.id, report), /代次失效/)
})

test('P02/P07/P33 原请求去重、独立同文分开、观察者和引用不得接单', t => {
  const { p, reopen } = fixture(t)
  const message = { id: 'msg', authorId: owner, source: 'project' as const,
    parts: [{ id: '1', text: '翻译第三章', assigneeId: writer.id, confirmed: true }] }
  for (const source of ['private', 'forward', 'echo', 'tool', 'observer'] as const) {
    assert.deepEqual(p.receiveMessage(groupId, { ...message, source }), [])
  }
  const [task] = p.receiveMessage(groupId, message)
  assert.equal(task.status, 'assigned')
  assert.equal(reopen().receiveMessage(groupId, message)[0].id, task.id)
  assert.throws(() => p.claimTask(groupId, task.id, peer.id), /无权执行/)
  p.claimTask(groupId, task.id, writer.id)
  assert.throws(() => p.claimTask(groupId, task.id, writer.id), /已认领/)
  p.review(groupId)
  assert.equal(p.getGroup(groupId).tasks.length, 1)
  const second = p.receiveMessage(groupId, { ...message, id: 'msg2' })[0]
  assert.notEqual(second.id, task.id)
  assert.deepEqual(p.getGroup(groupId).tasks.map(task => task.status), ['running', 'assigned'])
  const edit = { ...message, revision: 2, parts: [{ ...message.parts[0], text: '改译第四章' }] }
  p.receiveMessage(groupId, edit)
  p.receiveMessage(groupId, message)
  p.receiveMessage(groupId, edit)
  assert.equal(p.getGroup(groupId).events.filter(e => e.kind === 'edited-request').length, 1)
  assert.equal(p.getGroup(groupId).tasks[0].title, '翻译第三章')
})

test('P07 计划审查、乱序依赖和循环校验；收到不等于通过', t => {
  const { p, get, publish } = fixture(t)
  assert.throws(() => publish([
    { id: 'a', title: 'A', dependsOn: ['b'] }, { id: 'b', title: 'B', dependsOn: ['a'] },
  ]), /成环/)
  assert.equal(p.getGroup(groupId).plans.length, 0)
  const steps = [
    { id: 'a', title: 'A', assigneeId: peer.id, dependsOn: ['b'] },
    { id: 'b', title: 'B', assigneeId: writer.id, formal: true },
  ]
  const plan = publish(steps)
  assert.deepEqual(publish(steps), plan)
  assert.throws(() => publish(steps.slice(0, 1)), /编号与内容冲突/)
  assert.equal(get('a').status, 'waiting')
  p.claimTask(groupId, 'b', writer.id)
  p.submitTask(groupId, 'b', writer.id, report)
  assert.equal(get('a').status, 'waiting')
  p.acceptTask(groupId, 'b', owner, report.version, '检查通过')
  assert.equal(get('a').status, 'waiting')
  p.recordDelivery(groupId, 'b', owner, report.version, 'receipt')
  assert.equal(get('a').status, 'assigned')
  p.createGroup({ groupId: 'review', name: '先审', goal: '先审', ownerId: owner, members: [writer], reviewPlans: true })
  p.publishPlan('review', owner, { id: 'plan', steps })
  assert.throws(() => p.claimTask('review', 'b', writer.id), /待审批/)
  p.approvePlan('review', 'plan', owner)
  assert.equal(p.claimTask('review', 'b', writer.id).status, 'running')
})

test('P08 私聊只暂停相关工作，催办和改派不能绕开，群内不含私聊指令', t => {
  const { p, get, publish, tick } = fixture(t)
  publish([
    { id: '2', title: '第二章', assigneeId: peer.id },
    { id: '3', title: '第三章', assigneeId: writer.id },
    { id: 'all', title: '合稿', assigneeId: writer.id, dependsOn: ['3'] },
  ])
  const task = p.claimTask(groupId, '3', writer.id)
  p.pauseTask(groupId, '3', owner, true)
  assert.equal(get('3').status, 'paused')
  assert.equal(get('all').status, 'waiting')
  assert.equal(p.claimTask(groupId, '2', peer.id).status, 'running')
  const event = p.getGroup(groupId).events.at(-2)!
  assert.equal(event.kind, 'impact')
  assert.equal(event.actorId, writer.id)
  assert.match(event.text, /@管理员/)
  assert.ok(!event.text.includes('经群主同意'))
  tick(600_000)
  assert.ok(!p.review(groupId).some(e => e.taskId === '3' || e.taskId === 'all'))
  assert.throws(() => p.reassign(groupId, '3', owner, peer.id), /暂停/)
  assert.throws(() => p.relayPause(groupId, '3', peer.id), /群主/)
  p.relayPause(groupId, '3', owner)
  p.relayPause(groupId, '3', owner)
  assert.equal(p.getGroup(groupId).events.filter(e => e.kind === 'pause-relay').length, 1)
  p.resumeTask(groupId, '3', owner)
  const resumed = p.claimTask(groupId, '3', writer.id)
  assert.throws(() => p.submitTask(groupId, '3', writer.id, report, task.attempt), /代次失效/)
  p.submitTask(groupId, '3', writer.id, report, resumed.attempt)
  p.acceptTask(groupId, '3', owner, report.version, '核对通过')
  assert.equal(get('all').status, 'assigned')
})

test('已在等用户答复的任务不催问，其他任务仍可催问，等待结束后恢复巡查',t=>{
  let waiting=true
  const {p,tick,publish,get}=fixture(t,{handlingRequest:(room,task,actor)=>
    waiting&&room===groupId&&task==='a'&&actor===writer.id})
  publish([{id:'a',title:'核对',assigneeId:writer.id},{id:'b',title:'汇总',assigneeId:peer.id}])
  p.claimTask(groupId,'a',writer.id)
  p.claimTask(groupId,'b',peer.id)
  tick(180_001)
  assert.deepEqual(p.review(groupId).filter(e=>e.kind==='follow-up').map(e=>e.taskId),['b'])
  assert.equal(get('a').nudgedAt,undefined)
  waiting=false
  tick(180_001)
  assert.deepEqual(p.review(groupId).filter(e=>e.kind==='follow-up').map(e=>e.taskId),['a'])
})

test('P12 接单未动先催问再确认不能执行，撤旧资格仅一次', t => {
  const { p, tick, publish, initial } = fixture(t)
  publish([{ id: 'a', title: '核对', assigneeId: writer.id }])
  p.claimTask(groupId, 'a', writer.id)
  assert.throws(() => p.markUnavailable(groupId, 'a', owner, '不在岗'), /催问/)
  tick(180_001)
  assert.equal(p.review(groupId).filter(e => e.kind === 'follow-up').length, 1)
  tick(180_001)
  assert.deepEqual(p.review(groupId), [])
  p.markUnavailable(groupId, 'a', initial.adminId, '已核实缺少工具')
  p.reassign(groupId, 'a', owner, peer.id)
  const rerun = p.claimTask(groupId, 'a', peer.id)
  assert.throws(() => p.reportProgress(groupId, 'a', writer.id, '迟到结果'), /失效/)
  assert.throws(() => p.submitTask(groupId, 'a', writer.id, report), /失效/)
  p.reportProgress(groupId, 'a', peer.id, '已查证', rerun.attempt)
  p.reportProgress(groupId, 'a', peer.id, '已有结果', rerun.attempt)
  assert.equal(p.getGroup(groupId).events.filter(e => e.kind === 'progress').length, 2)
})

test('P08/P13 调度端离线时私聊只停止本项，恢复先处理本地暂停再检查其他工作', t => {
  let online = true
  const { p, reopen, publish, get } = fixture(t, { canSchedule: () => online })
  publish([
    { id: 'a', title: '第三章', assigneeId: writer.id },
    { id: 'b', title: '第二章', assigneeId: peer.id },
  ])
  const original = p.claimTask(groupId, 'a', writer.id)
  p.claimTask(groupId, 'b', peer.id)
  online = false
  assert.throws(() => p.pauseTask(groupId, 'a', peer.id, true), /群主/)
  p.pauseTask(groupId, 'a', owner, true)
  p.pauseTask(groupId, 'a', owner, true)
  assert.equal(reopen().getGroup(groupId).tasks[0].status, 'paused')
  assert.equal(get('b').status, 'running')
  assert.equal(p.getGroup(groupId).status, 'active')
  assert.equal(p.getGroup(groupId).events.filter(e => e.kind === 'impact').length, 0)
  online = true
  assert.throws(() => p.submitTask(groupId, 'a', writer.id, report, original.attempt), /代次失效/)
  assert.deepEqual(reopen().review(groupId).map(e => e.kind), ['impact'])
  assert.deepEqual(p.review(groupId), [])
  assert.equal(get('a').attempt, original.attempt + 1)
  assert.equal(get('a').pause?.authorizedRelay, false)
  p.submitTask(groupId, 'b', peer.id, report)
  p.resumeTask(groupId, 'a', owner)
  assert.equal(get('a').status, 'assigned')
})

test('P29 逐项回看，澄清前无写入，催问及管理员回声不能结案', t => {
  const { p, tick, initial, reopen } = fixture(t)
  p.receiveMessage(groupId, { id: 'm', authorId: owner, source: 'project',
    parts: [{ id: 'a', text: '截止日期？' }, { id: 'b', text: '把那份报告改成英文' }] })
  p.markAnswered(groupId, 'm', 'a', peer.id, 'reply')
  tick(179_999)
  assert.deepEqual(p.review(groupId), [])
  tick(1)
  assert.deepEqual(p.review(groupId).map(e => e.kind), ['clarify'])
  assert.equal(p.getGroup(groupId).tasks.length, 0)
  assert.throws(() => p.markAnswered(groupId, 'm', 'b', initial.adminId, 'echo'))
  tick(600_001)
  assert.deepEqual(reopen().review(groupId), [])
  const task = p.clarify(groupId, 'm', 'b', owner, '只译甲报告第三章', writer.id)
  assert.equal(p.clarify(groupId, 'm', 'b', owner, '只译甲报告第三章', writer.id).id, task.id)
  assert.deepEqual(p.review(groupId), [])
  assert.deepEqual(p.getGroup(groupId).tasks.map(t => t.title), ['只译甲报告第三章'])
})

test('P10 专业争议阻止旧版本放行，审议后须修订和重验', t => {
  const { p, initial, publish, get } = fixture(t, { canReview: (_, id) => id === peer.id })
  publish([{ id: 'merge', title: '双语合稿', assigneeId: writer.id, formal: true }])
  p.claimTask(groupId, 'merge', writer.id)
  p.submitTask(groupId, 'merge', writer.id, report)
  p.acceptTask(groupId, 'merge', initial.adminId, report.version, '初审')
  p.reportRisk(groupId, 'merge', writer.id, '交期临近')
  assert.throws(() => p.openDispute(groupId, 'merge', owner, '金额冲突', writer.id), /独立/)
  const dispute = p.openDispute(groupId, 'merge', initial.adminId, '金额冲突', peer.id)
  assert.throws(() => p.assertDelivery(groupId, 'merge', owner, report.version), /分歧/)
  p.reviewDispute(groupId, dispute.id, peer.id, '来源仍有差异')
  assert.throws(() => p.acceptTask(groupId, 'merge', owner, report.version, '试图放行'), /分歧/)
  p.resolveDispute(groupId, dispute.id, owner, '按最新源表调整')
  const run = p.claimTask(groupId, 'merge', writer.id)
  assert.throws(() => p.submitTask(groupId, 'merge', writer.id, report, run.attempt), /新版本/)
  p.submitTask(groupId, 'merge', writer.id, { ...report, version: 'v2' }, run.attempt)
  assert.throws(() => p.assertDelivery(groupId, 'merge', owner, 'v2'), /尚未验收/)
  p.acceptTask(groupId, 'merge', initial.adminId, 'v2', '双语核对')
  p.recordDelivery(groupId, 'merge', owner, 'v2', 'receipt')
  assert.deepEqual(get('merge').priorSubmissions, [report])
  assert.equal(p.getGroup(groupId).goal, '双语年报')
})

test('P30 同版冲突只冻结受影响范围，迟到异议不能覆盖，变更保留有效步骤', t => {
  const { p, publish, get } = fixture(t)
  for (const id of ['a', 'b']) {
    p.addMember(groupId, owner, { id, name: id, kind: 'human' })
    p.grantGoalEditor(groupId, owner, id)
  }
  publish([
    { id: 'cn', title: '中文', assigneeId: writer.id },
    { id: 'en', title: '英文', assigneeId: peer.id },
    { id: 'all', title: '合稿', assigneeId: writer.id, dependsOn: ['en'] },
  ])
  const proposal = { id: 'a1', goal: '只交中文', baseVersion: 1, affected: ['en'] }
  p.proposeGoal(groupId, 'a', proposal)
  const conflict = p.proposeGoal(groupId, 'b', { ...proposal, id: 'b1', goal: '双语年报' })
  assert.equal(conflict.status, 'conflict')
  p.claimTask(groupId, 'cn', writer.id)
  assert.throws(() => p.claimTask(groupId, 'en', peer.id), /待裁定/)
  assert.ok(get('all').blockers.includes('目标待裁定'))
  const decision = { ids: ['a1', 'b1'], expectedVersion: 1, goal: '双语年报' }
  assert.throws(() => p.decideGoal(groupId, 'a', decision), /群主/)
  assert.throws(() => p.decideGoal(groupId, owner, { ...decision, ids: ['b1'] }), /一并核对/)
  p.decideGoal(groupId, owner, decision)
  assert.equal(get('en').status, 'assigned')
  const late = p.proposeGoal(groupId, 'a', { ...proposal, id: 'a2' })
  assert.equal(late.status, 'conflict')
  assert.equal(p.getGroup(groupId).goal, '双语年报')
  p.decideGoal(groupId, owner, { ids: ['a2'], expectedVersion: 2, goal: '仅交中文版' })
  assert.equal(get('en').status, 'cancelled')
  assert.equal(get('all').status, 'cancelled')
  assert.equal(get('cn').status, 'running')
  assert.equal(p.getGroup(groupId).goals[0].decision?.goal, '双语年报')
})

function external(t: TestContext) {
  let permit: Collaboration = {}
  const all: Collaboration = { invite: true, collaborate: true, history: ['v1', 'v2'],
    materials: ['sheet-8', 'sheet-9'], payment: { payerId: owner, modelId: 'chosen' } }
  const f = fixture(t, { authorize: (_group, proposal) => proposal.candidate.id === guest.id ? permit : undefined })
  const { p, child } = f
  const area = child().groupId
  p.setMemoryRevisions(area, owner, ['v1', 'v2'])
  p.publishPlan(area, owner, { id: 'p', steps: [{ id: 'translation', title: '翻译', materials: ['sheet-8'] }] })
  const proposal = { id: 'join', taskId: 'translation', candidate: guest, modelId: 'chosen' }
  p.proposeInvitation(area, owner, proposal)
  return { ...f, area, proposal, all, allow(value: Collaboration) { permit = value } }
}

test('P11 超时不生成新权利，入群与披露分别重验，验收即结束单次协作', t => {
  const { p, tick, allow, area, all, proposal, child, reopen } = external(t)
  allow(all)
  tick(700_000)
  assert.deepEqual(p.review(area), [])
  const start = p.invitationPublished(area, 'join').publishedAt
  tick(599_999)
  assert.equal(p.proposeInvitation(area, owner, proposal).publishedAt, start)
  assert.deepEqual(p.review(area), [])
  tick(1)
  for (const permissions of [{}, { ...all, history: ['v2'] }, { ...all, materials: [] },
    { ...all, payment: undefined }, { ...all, payment: { modelId: 'other', payerId: owner } }]) {
    allow(permissions)
    reopen().review(area)
    assert.equal(p.getGroup(area).members.length, 1)
    assert.throws(() => p.claimTask(area, 'translation', guest.id))
  }
  const sibling = child('new')
  assert.deepEqual(sibling.memoryRevisions, [])
  assert.deepEqual(sibling.invitations, [])
  assert.deepEqual(sibling.members.map(m => m.id), [owner])
  allow(all)
  p.review(area)
  p.review(area)
  assert.equal(p.getGroup(area).events.filter(e => e.kind === 'joined').length, 1)
  assert.ok(!p.getGroup(groupId).members.some(m => m.id === guest.id))
  assert.throws(() => p.historyReferences(groupId, guest.id))
  allow({ ...all, history: [] })
  assert.throws(() => p.historyReferences(area, guest.id), /披露/)
  allow(all)
  assert.deepEqual(p.historyReferences(area, guest.id), ['v1', 'v2'])
  p.setMemoryRevisions(area, owner, ['v1', 'v2', 'v3'])
  assert.throws(() => p.historyReferences(area, guest.id), /披露/)
  allow({ ...all, history: 'all' })
  const task = p.claimTask(area, 'translation', guest.id)
  const permit = p.workPermit(area, task.id, guest.id, task.attempt)
  assert.deepEqual(permit.materials, ['sheet-8'])
  assert.deepEqual(permit.payment, all.payment)
  allow({ ...all, history: 'all', payment: { payerId: 'other', modelId: 'chosen' } })
  assert.throws(() => p.workPermit(area, task.id, guest.id, task.attempt), /付款/)
  allow({ ...all, history: 'all' })
  p.submitTask(area, task.id, guest.id, report)
  p.acceptTask(area, task.id, owner, report.version, '已验收')
  assert.throws(() => p.historyReferences(area, guest.id), /不在本群/)
  assert.equal(p.getGroup(area).invitations[0].status, 'ended')
  assert.deepEqual(p.getGroup(area).tasks[0].submission, report)
})

test('P11 等待或拒绝后即使超时也不邀请，群内合适人选优先', t => {
  const { p, area, tick, all, allow } = external(t)
  const profile = { context: 1, quality: 1, load: 0, availability: 1 }
  const order = p.candidates(groupId, [{ ...guest, ...profile, fit: 1 }, { ...writer, ...profile, fit: 0.6 }])
  assert.deepEqual(order.map(person => person.id), [writer.id])
  assert.throws(() => p.addMember(area, owner, guest), /授权邀请/)
  assert.throws(() => p.addMember(groupId, owner, { ...guest, ownerId: undefined }), /身份/)
  p.invitationPublished(area, 'join')
  allow(all)
  p.decideInvitation(area, 'join', owner, 'hold')
  tick(700_000)
  p.review(area)
  assert.equal(p.getGroup(area).members.length, 1)
  p.decideInvitation(area, 'join', owner, 'reject')
  p.review(area)
  assert.equal(p.getGroup(area).members.length, 1)
  assert.equal(p.assignTask(area, 'translation', owner, owner).status, 'assigned')
})

test('P31 付款与材料独立校验，离线保存编号，禁脚本和越权字段，重送不重做', async t => {
  const { p, area, all, allow, store } = external(t)
  p.invitationPublished(area, 'join')
  allow({ ...all, payment: undefined })
  p.decideInvitation(area, 'join', owner, 'approve')
  assert.throws(() => p.claimTask(area, 'translation', guest.id))
  allow(all)
  p.review(area)
  const task = p.claimTask(area, 'translation', guest.id)
  p.recommendHelper(area, task.id, guest.id, task.attempt, peer)
  assert.equal(p.getGroup(area).tasks.length, 1)
  assert.throws(() => p.publishPlan(area, guest.id, { steps: [{ title: '转派', assigneeId: peer.id }] }), /原派工方/)
  let enabled = false
  let online = false
  let calls = 0
  const capability: WorkspaceCapability = {
    name: 'total', version: 'rev1', fields: ['total'], allows: req => req.inputs[0] === 'sheet-8',
    run() { calls++; return { total: 123, internal: '不允许返回的列' } },
  }
  const remote = () => new RemoteWorkspace(store, p, {
    online: () => online, lookup: () => enabled ? capability : undefined,
  })
  const req: RemoteRequest = { id: 'op', groupId: area, taskId: task.id, actorId: guest.id,
    attempt: task.attempt, capability: 'total', version: 'rev1', inputs: ['sheet-8'], fields: ['total'] }
  await assert.rejects(remote().request({ ...req, script: 'example' } as RemoteRequest), /固定字段/)
  await assert.rejects(remote().request({ ...req, inputs: ['D:/file'] }), /编号/)
  await assert.rejects(remote().request({ ...req, inputs: ['sheet-9'] }), /资料超出/)
  assert.equal((await remote().request(req)).status, 'waiting')
  online = true
  assert.equal((await remote().request(req)).status, 'enable-or-reassign')
  assert.equal(calls, 0)
  enabled = true
  await assert.rejects(remote().request({ ...req, id: 'other', fields: ['internal'] }), /未授权/)
  const [first, second] = await Promise.all([remote().request(req), remote().request(req)])
  assert.deepEqual(first.output, { total: 123 })
  assert.equal(second.status, 'checking')
  assert.deepEqual(await remote().request(req), first)
  assert.equal(calls, 1)
  allow({ ...all, payment: undefined })
  await assert.rejects(remote().request(req), /付款/)
  assert.equal(calls, 1)
  allow(all)
  capability.run = () => { calls++; throw new Error('未返回回执') }
  const req2 = { ...req, id: 'second' }
  assert.equal((await remote().request(req2)).status, 'checking')
  assert.equal((await remote().request(req2)).status, 'checking')
  assert.equal(calls, 2)
  assert.equal(remote().reconcile('second', { total: 321 }).output?.total, 321)
})

test('P20 仅群主按最新清单结项，覆盖子群、周期和未决回执，迟到结果不重启', t => {
  const { p, child, publish, get, reopen } = fixture(t)
  const area = child().groupId
  publish([{ id: 'a', title: '未完成', assigneeId: writer.id }])
  p.claimTask(groupId, 'a', writer.id)
  p.registerObligation(area, owner, { id: 'op', kind: 'external', label: '外发查询中' })
  p.registerObligation(area, owner, { id: 'grant', kind: 'grant', label: '临时协作' })
  const old = p.closeChecklist(groupId)
  p.registerObligation(groupId, owner, { id: 'weekly', kind: 'periodic', label: '周报' })
  assert.throws(() => p.closeProject(groupId, owner, old), /清单/)
  assert.equal(get('a').status, 'running')
  const pending = p.closeChecklist(groupId)
  assert.equal(pending.length, 4)
  assert.equal(p.refreshChecklist(groupId, old).matched.length, 3)
  assert.deepEqual(p.refreshChecklist(groupId, old).pending.map(i => i.id), ['weekly'])
  const invalid = pending.map(item => item.kind === 'external' ? { ...item, action: 'stop' as const } : item)
  assert.throws(() => p.closeProject(groupId, owner, invalid), /必须保留/)
  assert.throws(() => p.closeProject(groupId, writer.id, pending), /群主/)
  p.closeProject(groupId, owner, pending.map(item =>
    item.kind === 'periodic' ? { ...item, action: 'preserve' } : item))
  assert.equal(get('a').status, 'cancelled')
  assert.equal(p.getGroup(groupId).obligations[0].status, 'closed')
  assert.equal(p.getGroup(groupId).closedItems?.find(i => i.id === 'weekly')?.action, 'preserve')
  assert.equal(p.getGroup(area).status, 'closed')
  assert.equal(p.getGroup(area).obligations[0].status, 'checking')
  assert.equal(p.getGroup(area).obligations[1].status, 'closed')
  assert.throws(() => p.review(area), /已结项/)
  p.recordReceipt(area, 'op', 'receipt')
  reopen().recordReceipt(area, 'op', 'receipt')
  assert.equal(p.getGroup(area).events.filter(e => e.kind === 'receipt').length, 1)
  assert.equal(p.getGroup(area).status, 'closed')
})

test('P10 上游撤回版本使已验收的合稿重新核验，复核撤权后转群主', t => {
  let canReview = true
  const { p, publish, get } = fixture(t, { canReview: (_, id) => canReview && id === peer.id })
  publish([
    { id: 'source', title: '底表', assigneeId: writer.id },
    { id: 'final', title: '总表', assigneeId: writer.id, dependsOn: ['source'] },
  ])
  for (const id of ['source', 'final']) {
    p.claimTask(groupId, id, writer.id)
    p.submitTask(groupId, id, writer.id, report)
    p.acceptTask(groupId, id, owner, report.version, '核实金额')
  }
  const dispute = p.openDispute(groupId, 'source', owner, '底表与公式冲突')
  assert.equal(dispute.reviewerId, peer.id)
  assert.throws(() => p.assertDelivery(groupId, 'final', owner, report.version))
  canReview = false
  p.review(groupId)
  p.resolveDispute(groupId, dispute.id, owner, '更新底表')
  assert.equal(get('final').status, 'waiting')
  assert.deepEqual(get('final').priorSubmissions, [report])
  const corrected = p.claimTask(groupId, 'source', writer.id)
  p.submitTask(groupId, 'source', writer.id, { ...report, version: 'updated' }, corrected.attempt)
  p.acceptTask(groupId, 'source', owner, 'updated', '已核对')
  assert.equal(get('final').status, 'assigned')
  assert.throws(() => p.assertDelivery(groupId, 'final', owner, report.version), /尚未验收/)
})

test('P31 群主工作区在本地核对获准版本，仅返回许可的统计值', async t => {
  const { p, store, area, allow, all } = external(t)
  const root = mkdtempSync(join(tmpdir(), 'maxfo-project-'))
  const file = join(root, 'sales.txt')
  writeFileSync(file, '7\n10\n')
  t.after(() => {
    unlinkSync(file)
    rmdirSync(root)
  })
  const workspace = new Workspace(store, { ownerId: owner, projectId: groupId })
  workspace.bind(root, owner)
  const authorizedVersion = workspace.snapshot('sales.txt').version
  allow(all)
  p.invitationPublished(area, 'join')
  p.decideInvitation(area, 'join', owner, 'approve')
  const run = p.claimTask(area, 'translation', guest.id)
  const capability: WorkspaceCapability = {
    name: 'sum', version: '1', fields: ['total'],
    allows: req => req.inputs[0] === 'sheet-8' && workspace.snapshot('sales.txt').version === authorizedVersion,
    run() {
      const { version, content } = workspace.snapshot('sales.txt')
      assert.equal(version, authorizedVersion)
      const total = content.toString().trim().split('\n').map(Number).reduce((a, b) => a + b)
      return { total, source: content.toString() }
    },
  }
  const remote = new RemoteWorkspace(store, p, { online: () => true, lookup: () => capability })
  const request = { id: 'read1', groupId: area, taskId: run.id, actorId: guest.id, attempt: run.attempt,
    capability: 'sum', version: '1', inputs: ['sheet-8'], fields: ['total'] }
  assert.deepEqual((await remote.request(request)).output, { total: 17 })
  writeFileSync(file, '9\n10\n')
  await assert.rejects(remote.request({ ...request, id: 'read2' }), /未授权/)
})

test('定时回看仅在当前调度端执行，重启补查后不重复提醒', t => {
  let online = true
  const { p, tick, publish, reopen } = fixture(t, { warnBeforeMs: 60_000, canSchedule: () => online })
  publish([{ id: 'a', title: '即将到期', assigneeId: writer.id, dueAt: 340_000 }])
  tick(180_000)
  const events: string[] = []
  function scheduledScan() {
    const stop = reopen().startReviews({
      onEvents: batch => events.push(...batch.map(e => e.kind)),
      onError: err => { throw err },
    })
    stop()
  }
  online = false
  scheduledScan()
  assert.deepEqual(events, [])
  online = true
  scheduledScan()
  scheduledScan()
  assert.deepEqual(events, ['deadline-risk', 'follow-up'])
  assert.equal(p.getGroup(groupId).tasks[0].status, 'assigned')
})

test('P11 真实磁盘库重启后沿用群内可见时间，按当前人选重排，无重复邀请', t => {
  const root = mkdtempSync(join(tmpdir(), 'maxfo-project-restart-'))
  const path = join(root, 'project.sqlite')
  let store = new SqliteStore(path)
  t.after(() => {
    store.close()
    for (const file of [path, path + '-wal', path + '-shm']) {
      if (existsSync(file)) unlinkSync(file)
    }
    rmdirSync(root)
  })
  let time = 0
  const options: ProjectOptions = {
    now: () => time,
    authorize: () => ({ invite: true, collaborate: true, materials: [], history: 'all',
      payment: { payerId: owner, modelId: 'local' } }),
    candidateScore: (_, invitation) => invitation.candidate.id === guest.id ? 10 : 1,
  }
  const p = new ProjectService(store, options)
  p.createGroup({ groupId, ownerId: owner, goal: '翻译', name: '英语组' })
  p.publishPlan(groupId, owner, { steps: [{ id: 'a', title: '第一章' }] })
  for (const person of [{ ...guest, id: 'older' }, guest]) {
    p.proposeInvitation(groupId, owner, { id: person.id, taskId: 'a', candidate: person, modelId: 'local' })
    p.invitationPublished(groupId, person.id)
  }
  store.close()
  time = 600_001
  store = new SqliteStore(path)
  const recovered = new ProjectService(store, options)
  assert.deepEqual(recovered.review(groupId).map(e => e.kind), ['joined'])
  assert.deepEqual(recovered.review(groupId), [])
  assert.equal(recovered.getGroup(groupId).tasks[0].assigneeId, guest.id)
  assert.equal(recovered.getGroup(groupId).invitations[0].status, 'ended')
})

test('跨机交接保留证据，拒绝未停止的工作和绑定错位，不复制本地授权', t => {
  const { p, initial, publish } = fixture(t)
  p.addMember(groupId, owner, { id: 'editor', kind: 'human', name: '编辑' })
  p.grantGoalEditor(groupId, owner, 'editor')
  p.setMemoryRevisions(groupId, owner, ['old'])
  p.registerObligation(groupId, owner, { id: 'scope', kind: 'grant', label: '原目录写权' })
  p.registerObligation(groupId, owner, { id: 'mail', kind: 'external', label: '待查发送' })
  publish([
    { id: 'a', title: '第三章', assigneeId: writer.id },
    { id: 'b', title: '附录', assigneeId: peer.id },
    { id: 'c', title: '校对' },
  ])
  p.proposeInvitation(groupId, owner, { id: 'invite', candidate: guest, modelId: 'local', taskId: 'c' })
  p.claimTask(groupId, 'a', writer.id)
  assert.throws(() => p.exportGroup(groupId, owner), /停止在途/)
  p.submitTask(groupId, 'a', writer.id, report)
  p.requestRevision(groupId, 'a', owner, '补齐空白处')
  const run = p.claimTask(groupId, 'a', writer.id)
  p.submitTask(groupId, 'a', writer.id, { ...report, version: 'v2' }, run.attempt)
  p.acceptTask(groupId, 'a', owner, 'v2', '来源已核实')
  const snapshot = p.exportGroup(groupId, owner)
  assert.equal(snapshot.members.length, 0)
  assert.equal(snapshot.invitations.length, 0)
  assert.equal(snapshot.editors.length, 0)
  assert.deepEqual(snapshot.obligations.map(i => [i.id, i.status]), [['mail', 'checking']])
  const store = new SqliteStore()
  t.after(() => store.close())
  const target = new ProjectService(store)
  target.createGroup({ groupId, ownerId: owner, name: '本机名称', goal: '待交接',
    adminId: initial.adminId, members: [writer] })
  for (const patch of [{ ownerId: 'wrong' }, { groupId: 'wrong' }, { adminId: 'wrong' }, { parentId: 'wrong' },
    { members: [guest] }, { editors: ['editor'] }, { workspaceGrant: 'old' }]) {
    assert.throws(() => target.importGroup(groupId, owner, { ...snapshot, ...patch }))
  }
  assert.equal(target.getGroup(groupId).tasks.length, 0)
  target.importGroup(groupId, owner, snapshot)
  target.importGroup(groupId, owner, structuredClone(snapshot))
  const group = target.getGroup(groupId)
  assert.deepEqual(group.tasks[0].priorSubmissions, [report])
  assert.equal(group.tasks[0].accepted?.evidence, '来源已核实')
  assert.equal(group.tasks[0].submission?.version, 'v2')
  assert.equal(group.tasks[1].status, 'waiting')
  assert.deepEqual(group.members.map(m => m.id), [owner, writer.id])
  assert.equal(group.name, '本机名称')
  target.addMember(groupId, owner, peer)
  target.claimTask(groupId, 'b', peer.id)
  assert.throws(() => target.importGroup(groupId, owner, snapshot), /已变化/)
  assert.equal(target.getGroup(groupId).tasks[1].status, 'running')
})

test('跨机交接不覆盖接收端独立工作，未决专业复核不继承旧委托', t => {
  const { p, initial, publish } = fixture(t, { canReview: () => true })
  publish([{ id: 'a', title: '月报', assigneeId: writer.id }])
  p.claimTask(groupId, 'a', writer.id)
  p.submitTask(groupId, 'a', writer.id, report)
  p.openDispute(groupId, 'a', owner, '数字冲突', peer.id)
  const snapshot = p.exportGroup(groupId, owner)
  assert.equal(snapshot.disputes[0].status, 'owner')
  assert.equal(snapshot.disputes[0].reviewerId, undefined)
  assert.equal(p.getGroup(groupId).disputes[0].reviewerId, peer.id)
  const store = new SqliteStore()
  t.after(() => store.close())
  const target = new ProjectService(store)
  target.createGroup({ groupId, ownerId: owner, adminId: initial.adminId, name: '月报', goal: '月报' })
  target.publishPlan(groupId, owner, { steps: [{ id: 'own', title: '本机已有的工作' }] })
  assert.throws(() => target.importGroup(groupId, owner, snapshot), /不可覆盖/)
  assert.equal(target.getGroup(groupId).tasks[0].id, 'own')
})

test('A→B→A 只接收冻结点的后续工作，不继承 B 的群权、不退回验收或回执', t => {
  const { p: a, publish, initial, get } = fixture(t)
  a.addMember(groupId, owner, { id: 'editor-a', name: '编辑甲', kind: 'human' })
  a.grantGoalEditor(groupId, owner, 'editor-a')
  a.setMemoryRevisions(groupId, owner, ['memory-a'])
  publish([{ id: 'first', title: '原报告', assigneeId: writer.id, formal: true }])
  a.claimTask(groupId, 'first', writer.id)
  a.submitTask(groupId, 'first', writer.id, report)
  a.acceptTask(groupId, 'first', owner, report.version, '原验收意见')
  a.recordDelivery(groupId, 'first', owner, report.version, 'receipt-first')
  const frozenA = a.exportGroup(groupId, owner)
  const store = new SqliteStore()
  t.after(() => store.close())
  const b = new ProjectService(store)
  b.createGroup({ groupId, ownerId: owner, adminId: initial.adminId, name: 'B', goal: '接收任务', members: [writer] })
  b.importGroup(groupId, owner, frozenA)
  b.addMember(groupId, owner, { id: 'editor-b', name: '编辑乙', kind: 'human' })
  b.grantGoalEditor(groupId, owner, 'editor-b')
  b.publishPlan(groupId, owner, { steps: [{ id: 'second', title: 'B 的新增任务', assigneeId: writer.id }] })
  b.claimTask(groupId, 'second', writer.id)
  b.submitTask(groupId, 'second', writer.id, { ...report, result: 'second-output' })
  const frozenB = b.exportGroup(groupId, owner)
  const badEvidence = structuredClone(frozenB)
  badEvidence.tasks[0].accepted!.evidence = '伪造依据'
  assert.throws(() => a.importGroup(groupId, owner, badEvidence, frozenA), /验收事实/)
  const badReceipt = structuredClone(frozenB)
  badReceipt.tasks[0].deliveryReceipt = 'changed-receipt'
  assert.throws(() => a.importGroup(groupId, owner, badReceipt, frozenA), /交付回执/)
  const missing = structuredClone(frozenB)
  missing.tasks[0].submission!.evidence = '另一来源'
  assert.throws(() => a.importGroup(groupId, owner, missing, frozenA), /候选证据/)
  const running = structuredClone(frozenB)
  running.tasks[1].status = 'running'
  assert.throws(() => a.importGroup(groupId, owner, running, frozenA), /停止在途/)
  assert.equal(a.getGroup(groupId).tasks.length, 1)
  a.importGroup(groupId, owner, frozenB, frozenA)
  assert.equal(get('first').deliveryReceipt, 'receipt-first')
  assert.equal(get('second').submission?.result, 'second-output')
  assert.deepEqual(a.getGroup(groupId).editors, ['editor-a'])
  assert.deepEqual(a.getGroup(groupId).memoryRevisions, ['memory-a'])
  a.acceptTask(groupId, 'second', owner, report.version, '核对新增任务')
  assert.throws(() => a.importGroup(groupId, owner, frozenB, frozenA), /偏离/)
  assert.equal(get('second').status, 'accepted')
  b.importGroup(groupId, owner, a.exportGroup(groupId, owner), frozenB)
  assert.equal(b.getGroup(groupId).tasks[1].status, 'accepted')
  assert.deepEqual(b.getGroup(groupId).editors, ['editor-b'])
})

test('回程移交期间本机出现新增任务或在途执行即拒绝替换', t => {
  const { p, publish, get } = fixture(t)
  const frozen = p.exportGroup(groupId, owner)
  publish([{ id: 'new', title: '本机新增', assigneeId: writer.id }])
  assert.throws(() => p.importGroup(groupId, owner, frozen, frozen), /偏离/)
  p.claimTask(groupId, 'new', writer.id)
  assert.throws(() => p.importGroup(groupId, owner, frozen, frozen), /停止在途/)
  assert.equal(get('new').status, 'running')
})

function partnerFixture(t: TestContext) {
  const f = fixture(t, { canWork: (_, task) => task.assigneeId === writer.id })
  const room = f.child()
  const input: PartnerResult = {
    grant: {
      id: 'grant-1', conversationId: room.groupId, taskId: 'english', agentId: guest.id, ownerId: guest.ownerId!,
      requesterId: owner, materialVersion: 'extract-v1', modelId: 'model-1', payerId: owner,
      duration: 'once', status: 'active', revision: 3, createdAt: 100_000, expiresAt: 900_000,
      approvals: { invite: true, cooperate: true, memoryHistory: true, materials: true, payment: true },
    },
    agentName: guest.name, title: '翻译年报', submission: report, requestId: 'assignment-1', replyId: 'result-1',
  }
  const receive = (packet = input) => f.p.receivePartnerResult(room.groupId, owner, packet)
  return { ...f, room, input, receive, id: room.groupId }
}

test('P27 外部候选只收件不在派工端执行，验收复核授权，完成即退群，重送不复活', t => {
  const { p, room, id, input, receive } = partnerFixture(t)
  const task = receive()
  assert.equal(task.id, input.grant.taskId)
  assert.equal(task.status, 'submitted')
  assert.equal(task.assigneeId, guest.id)
  assert.equal(task.partner?.ownerId, guest.ownerId)
  assert.equal(task.partner?.requestId, input.requestId)
  assert.equal(task.partner?.replyId, input.replyId)
  assert.equal(task.partner?.grantId, input.grant.id)
  assert.equal(p.getGroup(id).members.find(m => m.id === guest.id)?.ownerId, guest.ownerId)
  assert.ok(!p.getGroup(groupId).members.some(m => m.id === guest.id))
  assert.equal(receive().id, task.id)
  assert.equal(p.getGroup(id).events.filter(e => e.kind === 'partner-submitted').length, 1)
  assert.throws(() => p.claimTask(id, task.id, guest.id))
  assert.throws(() => p.workPermit(id, task.id, guest.id, task.attempt))
  assert.throws(() => p.retireCandidate(id, task.id, owner, report.version), /本机/)
  assert.throws(() => p.assertDelivery(id, task.id, owner, report.version), /验收/)
  assert.throws(() => p.acceptTask(id, task.id, room.adminId, report.version, '通过', input.grant), /群主/)
  assert.throws(() => p.acceptTask(id, task.id, owner, report.version, '通过'), /失效/)
  for (const grant of [
    { ...input.grant, payerId: 'someone' },
    { ...input.grant, modelId: 'new-model' },
    { ...input.grant, materialVersion: 'v2' },
    { ...input.grant, status: 'revoked' as const },
    { ...input.grant, approvals: { ...input.grant.approvals, cooperate: false } },
  ]) {
    assert.throws(() => p.acceptTask(id, task.id, owner, report.version, '通过', grant))
  }
  assert.equal(p.getGroup(id).tasks[0].status, 'submitted')
  p.acceptTask(id, task.id, owner, report.version, '已核对来源与双语数字', input.grant)
  assert.equal(p.getGroup(id).invitations[0].status, 'ended')
  assert.ok(!p.getGroup(id).members.some(m => m.id === guest.id))
  assert.equal(receive().status, 'accepted')
  assert.ok(!p.getGroup(id).members.some(m => m.id === guest.id))
  assert.throws(() => receive({ ...input, submission: { ...report, result: '被替换' } }), /冲突/)
  assert.throws(() => p.requestRevision(id, task.id, owner, '已验收任务不能重新使用旧授权'))
  p.assertDelivery(id, task.id, owner, report.version)
})

test('P31 只允许当前小群完整委托，不得覆盖同编号本机任务、旧授权或待办', t => {
  const { p, input, receive, id, tick } = partnerFixture(t)
  for (const key of ['invite', 'cooperate', 'memoryHistory', 'materials', 'payment']) {
    const approvals = { ...input.grant.approvals, [key]: false }
    assert.throws(() => receive({ ...input, grant: { ...input.grant, approvals } }), /不完整/)
  }
  assert.throws(() => receive({ ...input, grant: { ...input.grant, conversationId: groupId } }))
  assert.throws(() => receive({ ...input, grant: { ...input.grant, status: 'revoked' } }))
  assert.equal(p.getGroup(id).tasks.length, 0)
  p.addMember(id, owner, writer)
  p.publishPlan(id, owner, { steps: [{ id: 'english', title: input.title, assigneeId: writer.id }] })
  assert.throws(() => receive(), /覆盖/)
  assert.equal(p.getGroup(id).tasks[0].assigneeId, writer.id)
  assert.ok(!p.getGroup(id).members.some(m => m.id === guest.id))
  tick(800_001)
  assert.throws(() => receive(), /过期/)
})

test('P11 退回外部候选后必须新委托，复用同一项工作且保留原证据', t => {
  const { p, id, input, receive } = partnerFixture(t)
  p.publishPlan(id, owner, { steps: [{ id: 'english', title: input.title, materials: [input.grant.materialVersion] }] })
  const task = receive()
  p.requestRevision(id, task.id, owner, '调整术语')
  assert.equal(p.getGroup(id).tasks[0].status, 'waiting')
  assert.ok(!p.getGroup(id).members.some(m => m.id === guest.id))
  assert.throws(() => receive(), /重新授权/)
  const fresh = {
    ...input, grant: { ...input.grant, id: 'grant-2', revision: 5 },
    requestId: 'assignment-2', replyId: 'result-2', submission: { ...report, version: 'v2', result: '新译稿' },
  }
  const revised = receive(fresh)
  assert.equal(revised.id, task.id)
  assert.equal(p.getGroup(id).tasks.length, 1)
  assert.deepEqual(revised.priorSubmissions, [report])
  assert.equal(revised.partnerHistory?.[0].grantId, input.grant.id)
  assert.throws(() => p.acceptTask(id, task.id, owner, 'v2', '通过', input.grant), /不符/)
  p.acceptTask(id, task.id, owner, 'v2', '通过', fresh.grant)
  assert.equal(p.getGroup(id).tasks[0].accepted?.version, 'v2')
})

test('P17/P27 外部候选跨端移交保留来源而无旧权限，接收设备验收仍需活跃委托', t => {
  const { p, room, id, input, receive, initial } = partnerFixture(t)
  receive()
  const snapshot = p.exportGroup(id, owner)
  const store = new SqliteStore()
  t.after(() => store.close())
  const target = new ProjectService(store, { now: () => 110_000, canWork: () => false })
  target.createGroup({ groupId, ownerId: owner, adminId: initial.adminId, name: '年报', goal: '年报' })
  target.createGroup({ groupId: id, parentId: groupId, ownerId: owner,
    adminId: room.adminId, name: '翻译', goal: room.goal })
  target.importGroup(id, owner, snapshot)
  const state = target.getGroup(id)
  assert.equal(state.tasks[0].partner?.replyId, input.replyId)
  assert.deepEqual(state.invitations, [])
  assert.deepEqual(state.members.map(m => m.id), [owner])
  assert.throws(() => target.addMember(id, owner, { id: guest.id, kind: 'agent', name: guest.name }), /身份/)
  assert.throws(() => target.acceptTask(id, 'english', owner, report.version, '通过'), /失效/)
  target.acceptTask(id, 'english', owner, report.version, '通过', input.grant)
  assert.equal(target.getGroup(id).tasks[0].status, 'accepted')
})

test('P11 长期协作同意不延长本任务群成员资格，候选过期不准验收', t => {
  const { p, id, input, receive, tick } = partnerFixture(t)
  const grant = { ...input.grant, duration: 'longTerm' as const }
  const task = receive({ ...input, grant })
  p.acceptTask(id, task.id, owner, report.version, '已复核', grant)
  assert.equal(p.getGroup(id).invitations[0].status, 'ended')
  assert.ok(!p.getGroup(id).members.some(m => m.id === guest.id))
  const second = { ...input.grant, taskId: 'second', id: 'once-2', standingId: grant.id }
  const later = { ...input, grant: second, replyId: 'second-result' }
  assert.throws(() => receive(later), /原委托消息/)
  receive({ ...later, requestId: 'second-request' })
  tick(800_001)
  assert.throws(() => p.acceptTask(id, 'second', owner, report.version, '已复核', second), /过期/)
  assert.throws(() => p.assertDelivery(id, 'second', owner, report.version))
  assert.equal(p.getGroup(id).tasks[1].status, 'submitted')
})

test('P27 同一外部智能体处理两项工作，逐项复核委托与身份，最后一项结束后退群', t => {
  const { p, id, input, receive } = partnerFixture(t)
  receive()
  const second = { ...input.grant, id: 'grant-2', taskId: 'second' }
  const packet = { ...input, grant: second, requestId: 'other-request', replyId: 'other-result' }
  assert.throws(() => receive({ ...packet, grant: { ...second, ownerId: 'other-owner' } }), /身份/)
  assert.equal(p.getGroup(id).tasks.length, 1)
  receive(packet)
  assert.throws(() => p.acceptTask(id, second.taskId, owner, report.version, '复核', input.grant), /不符/)
  p.acceptTask(id, input.grant.taskId, owner, report.version, '第一项已核实', input.grant)
  assert.ok(p.getGroup(id).members.some(m => m.id === guest.id))
  assert.deepEqual(p.getGroup(id).invitations.map(i => i.status), ['ended', 'joined'])
  p.acceptTask(id, second.taskId, owner, report.version, '第二项已核实', second)
  assert.ok(!p.getGroup(id).members.some(m => m.id === guest.id))
  const third = { ...second, id: 'grant-3', taskId: 'third', ownerId: 'other-owner' }
  assert.throws(() => receive({ ...packet, grant: third, requestId: 'third-req', replyId: 'third-res' }), /身份/)
  assert.equal(p.getGroup(id).tasks.length, 2)
  assert.ok(!p.getGroup(id).members.some(m => m.id === guest.id))
})

test('R13 仅群主可撤下无分歧的本机待验收合稿，保留候选和原始依赖', t => {
  const { p, initial, publish, get } = fixture(t)
  publish([
    { id: 'source', title: '底表', assigneeId: writer.id },
    { id: 'draft', title: '合稿', assigneeId: writer.id, dependsOn: ['source'] },
    { id: 'after', title: '排版', assigneeId: peer.id, dependsOn: ['draft'] },
  ])
  p.claimTask(groupId, 'source', writer.id)
  p.submitTask(groupId, 'source', writer.id, report)
  p.acceptTask(groupId, 'source', owner, report.version, '底表正确')
  assert.throws(() => p.retireCandidate(groupId, 'source', owner, report.version), /待验收/)
  p.claimTask(groupId, 'draft', writer.id)
  p.submitTask(groupId, 'draft', writer.id, report)
  assert.throws(() => p.retireCandidate(groupId, 'draft', initial.adminId, report.version), /群主/)
  assert.throws(() => p.retireCandidate(groupId, 'draft', owner, 'changed'), /版本/)
  const dispute = p.openDispute(groupId, 'draft', owner, '复核源表')
  assert.throws(() => p.retireCandidate(groupId, 'draft', owner, report.version), /分歧/)
  p.resolveDispute(groupId, dispute.id, owner, '源表无误', false)
  const task = p.retireCandidate(groupId, 'draft', owner, report.version)
  assert.equal(task.status, 'cancelled')
  assert.deepEqual(task.submission, report)
  assert.deepEqual(task.dependsOn, ['source'])
  assert.equal(get('after').status, 'waiting')
  assert.deepEqual(get('after').dependsOn, ['draft'])
  assert.throws(() => p.acceptTask(groupId, 'draft', owner, report.version, '旧版不能放行'), /待验收/)
  assert.deepEqual(p.exportGroup(groupId, owner).tasks[1].submission, report)
})

test('R13 合稿生成中遇到上游修订，须先暂停，按当次代次撤下，晚到的旧稿不能写回', t => {
  const { p, initial, publish, get } = fixture(t)
  publish([
    { id: 'source', title: '数据源', assigneeId: writer.id },
    { id: 'draft', title: '合稿', assigneeId: writer.id, dependsOn: ['source'] },
  ])
  p.claimTask(groupId, 'source', writer.id)
  p.submitTask(groupId, 'source', writer.id, report)
  p.acceptTask(groupId, 'source', owner, report.version, '通过')
  const run = p.claimTask(groupId, 'draft', writer.id)
  assert.throws(() => p.retirePaused(groupId, 'draft', owner, run.attempt), /暂停/)
  const paused = p.pauseTask(groupId, 'draft', owner)
  assert.throws(() => p.retirePaused(groupId, 'draft', owner, run.attempt), /代次/)
  assert.throws(() => p.retirePaused(groupId, 'draft', initial.adminId, paused.attempt), /群主/)
  const dispute = p.openDispute(groupId, 'source', owner, '数据源需要核实')
  assert.throws(() => p.retirePaused(groupId, 'draft', owner, paused.attempt), /分歧/)
  p.resolveDispute(groupId, dispute.id, owner, '数据源需要另行修订')
  const retired = p.retirePaused(groupId, 'draft', owner, paused.attempt)
  assert.equal(retired.status, 'cancelled')
  assert.deepEqual(retired.dependsOn, ['source'])
  assert.throws(() => p.resumeTask(groupId, 'draft', owner), /未暂停/)
  assert.throws(() => p.submitTask(groupId, 'draft', writer.id, report, run.attempt), /代次/)
  assert.throws(() => p.workPermit(groupId, 'draft', writer.id, retired.attempt))
  assert.equal(get('draft').submission, undefined)
})
