import assert from 'node:assert/strict'
import { mkdtempDisposableSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { hash, taskKey, type AutomationOptions, type Detail } from '../src/app/automation/contracts.ts'
import { deliver, deliveryFingerprint } from '../src/app/automation/delivery.ts'
import { deliveryGrant, preauthorizeDelivery, revokeDelivery } from '../src/app/automation/delivery-grant.ts'
import { managerAcceptance } from '../src/app/automation/governance.ts'
import { details, docs, exportPacket, importPacket, receipts } from '../src/app/automation/transfer.ts'
import { ProjectService, type PartnerGrant } from '../src/app/projects/index.ts'
import { digest, Workspace } from '../src/app/workspace/index.ts'
import { TaskScheduler } from '../src/harness/tasks/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const owner = 'chen', id = 'monthly', role = 'manager-role', writer = 'writer', taskId = 'draft'
const version = 'v1', evidence = '已按本月范围逐项核对销售合计'
const doc = { text: '本月销售合计 120 万元', version, runId: 'generation', at: 1, digest: digest('本月销售合计 120 万元') }
const submission = { result: 'document', version, evidence: hash([doc.runId, doc.digest, writer]) }

function fixture(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const projects = new ProjectService(store)
  projects.createGroup({groupId:id, ownerId:owner, adminId:role, name:'月报', goal:'汇总销售数据',
    members:[{id:writer, kind:'agent', name:'撰稿'}]})
  const scheduler = new TaskScheduler(store, { scopeId:id, authorize: request =>
    request.actorId === owner || request.actorId === writer && ['claim','admit','submit','readInput'].includes(request.action) ||
    managerAcceptance(projects.getGroup(id), request) })
  return { id, owner, projects, scheduler, store, frozen:false }
}

function submit(t: TestContext) {
  const f = fixture(t)
  const { projects, scheduler, store } = f
  const steps = [{id:taskId, title:'汇总销售额', assigneeId:writer},
    {id:'translate', title:'翻译月报', assigneeId:writer, dependsOn:[taskId]}]
  projects.publishPlan(id, owner, {id:'plan', steps})
  scheduler.dispatch({sourceId:owner, requestId:'plan', roundId:id, tasks:steps.map(step => ({
    id:step.id, requirement:step.title, assignee:writer, acceptance:true,
    dependencies:step.dependsOn?.map(taskId => ({taskId, needsResult:true})),
  }))})
  projects.claimTask(id, taskId, writer)
  const ticket = scheduler.claim(taskId, writer, doc.runId)
  store.set(docs, submission.result, doc)
  scheduler.submit(ticket, {ref:submission.result, version})
  projects.submitTask(id, taskId, writer, submission)
  return f
}

function accept({ projects, scheduler, store }: ReturnType<typeof fixture>) {
  return store.transaction(() => {
    const accepted = projects.acceptReviewedTask(id, taskId, role, version, evidence)
    scheduler.accept(taskId, role, version, evidence)
    return accepted
  })
}

test('固定管理岗位只可同步同一份验收，项目和调度器同时放行前置成果', t => {
  const f = submit(t)
  const { projects, scheduler, store } = f
  for (const actor of [owner, writer, 'manager-card', 'another-manager']) {
    assert.throws(() => projects.acceptReviewedTask(id, taskId, actor, version, evidence), /管理员/)
  }
  assert.throws(() => scheduler.accept(taskId, role, version, evidence), /authorization/)
  assert.throws(() => store.transaction(() => {
    projects.acceptReviewedTask(id, taskId, role, version, evidence)
    scheduler.accept(taskId, role, version, '与项目记录不同的意见')
  }), /authorization/)
  assert.deepEqual(projects.getGroup(id).tasks.map(task => task.status), ['submitted', 'waiting'])
  assert.equal(scheduler.get('translate', owner).status, 'BLOCKED')
  const original = fixture(t)
  importPacket(original, exportPacket(f))
  const prior = exportPacket(original)
  accept(f)
  accept(f)
  assert.throws(() => projects.acceptReviewedTask(id, taskId, role, version, '另一份验收意见'), /依据/)
  const group = projects.getGroup(id)
  assert.deepEqual(group.tasks[0].accepted, { reviewerId:role, version, evidence })
  assert.deepEqual(group.events.filter(e => e.kind === 'accepted').map(e => e.actorId), [role])
  assert.deepEqual(scheduler.get(taskId, owner).accepted, { actorId:role, version, evidence })
  assert.equal(group.tasks[1].status, 'assigned')
  assert.equal(scheduler.get('translate', owner).status, 'CONFIRMED')
  assert.ok(scheduler.usable(taskId, owner, 'delivery'))
  assert.throws(() => scheduler.requestChanges(taskId, role, version, evidence), /authorization/)
  assert.throws(() => projects.recordDelivery(id, taskId, role, version, 'forged'), /群主/)
  assert.throws(() => scheduler.accept(taskId, 'manager-card', version, evidence), /authorization/)
  importPacket(original, exportPacket(f), prior.digest)
  assert.equal(original.projects.getGroup(id).tasks[0].accepted!.reviewerId, role)
  assert.equal(original.scheduler.get('translate', owner).status, 'CONFIRMED')
})

test('群管理员验收与本机目录授权分别存证，交接校验实际验收人、意见和交付方', t => {
  const f = submit(t)
  const task = accept(f)
  const temp = mkdtempDisposableSync(join(tmpdir(), 'maxfo-manager-'))
  t.after(() => temp.remove())
  const workspace = realpathSync.native(temp.path)
  const options: AutomationOptions = { accountId:owner, workspace, generate:async () => '', post:async () => {} }
  const ws = new Workspace(f.store, { ownerId:owner, projectId:id })
  const input = { conversationId:id, taskId, version, requestId:'publish' }
  const enable = (requestId: string) => {
    preauthorizeDelivery(f.store, options, id, { conversationId:id, workspace, directory:'.', type:'md',
      operation:'create', confirmed:true, requestId })
    return deliveryGrant(f.store, options, id)!.id
  }
  const detail: Detail = { history:[] }
  const save = (value: Detail) => f.store.set(details, taskKey(id, taskId), value)
  const publish = (grantId: string, current = task, candidate = doc) =>
    deliver(f.store, options, id, current, candidate, detail, input, save, grantId)
  const old = enable('allow')
  revokeDelivery(f.store, options, id, {conversationId:id, requestId:'stop', deliveryGrantId:old})
  const fresh = enable('allow-again')
  assert.throws(() => publish(old), /授权/)
  assert.throws(() => publish(fresh, {...task, accepted:{version, reviewerId:'other', evidence}}), /验收/)
  assert.throws(() => publish(fresh, task, {...doc, text:'另一份', digest:digest('另一份')}), /验收/)
  assert.deepEqual(ws.candidates(), [])
  assert.deepEqual(readdirSync(workspace), [])
  const delivery = publish(fresh)
  assert.deepEqual([delivery.acceptedBy, delivery.evidence, delivery.approvedBy, delivery.grantId], [role, evidence, owner, fresh])
  assert.equal(ws.candidate(delivery.candidateId).approval, undefined)
  assert.equal(readFileSync(join(workspace, delivery.path), 'utf8'), doc.text)
  f.projects.recordDelivery(id, taskId, owner, version, delivery.id)
  save({history:[{version, path:delivery.path, receipt:delivery.id}]})
  f.store.set(receipts, taskKey(id, input.requestId), { fingerprint:deliveryFingerprint(input, fresh),
    reply:{taskId, version, deliveryId:delivery.id, path:delivery.path} })
  const packet = exportPacket(f)
  const target = fixture(t)
  for (const field of ['event','reviewer','evidence','delivery']) {
    const {digest: _digest, ...changed} = structuredClone(packet)
    const facts = changed.project.events
    if (field === 'event') facts.find(e => e.kind === 'accepted')!.actorId = owner
    if (field === 'reviewer') changed.project.tasks[0].accepted!.reviewerId = 'other'
    if (field === 'evidence') changed.project.tasks[0].accepted!.evidence = '其他意见'
    if (field === 'delivery') facts.find(e => e.kind === 'delivered')!.actorId = role
    assert.throws(() => importPacket(target, {...changed, digest:hash(changed)}), /验收|交付/)
  }
  importPacket(target, packet)
  assert.equal(target.projects.getGroup(id).tasks[0].accepted!.reviewerId, role)
  assert.equal(target.scheduler.get(taskId, owner).accepted!.actorId, role)
  assert.equal(target.projects.getGroup(id).tasks[0].deliveryReceipt, delivery.id)
  assert.equal(deliveryGrant(target.store, options, id), undefined)
})

test('外部成果由本小群管理岗位复验原委托，普通入口权限和实时授权条件保持不变', t => {
  const { projects, store } = fixture(t)
  const sub = 'team', admin = 'team-manager'
  projects.createGroup({groupId:sub, ownerId:owner, parentId:id, adminId:admin, name:'译审', goal:'翻译月报'})
  const grant: PartnerGrant = {
    id:'grant', conversationId:sub, taskId, agentId:'guest', ownerId:'partner', requesterId:owner,
    modelId:'translator', materialVersion:'source-1', payerId:owner, duration:'once', status:'active',
    revision:1, createdAt:1, expiresAt:Date.now() + 60000,
    approvals:{invite:true, cooperate:true, memoryHistory:true, materials:true, payment:true},
  }
  projects.receivePartnerResult(sub, owner, {grant, requestId:'source', replyId:'reply',
    agentName:'译员', title:'译为英文', submission})
  const scheduler = new TaskScheduler(store, { scopeId:sub, authorize: request =>
    request.actorId === owner || managerAcceptance(projects.getGroup(sub), request) })
  scheduler.dispatch({sourceId:owner, requestId:'record', roundId:sub,
    tasks:[{id:taskId, requirement:'译为英文', assignee:owner, acceptance:true}]})
  scheduler.submit(scheduler.claim(taskId, owner, doc.runId), {ref:submission.result, version})
  assert.throws(() => projects.acceptTask(sub, taskId, admin, version, evidence, grant), /群主/)
  assert.throws(() => projects.acceptReviewedTask(sub, taskId, role, version, evidence, grant), /管理员/)
  for (const invalid of [undefined, {...grant, expiresAt:1}, {...grant, requesterId:admin},
    {...grant, status:'revoked' as const}, {...grant, materialVersion:'source-2'},
    {...grant, approvals:{...grant.approvals, payment:false}}]) {
    assert.throws(() => projects.acceptReviewedTask(sub, taskId, admin, version, evidence, invalid))
  }
  assert.equal(projects.getGroup(sub).tasks[0].status, 'submitted')
  const task = projects.acceptReviewedTask(sub, taskId, admin, version, evidence, grant)
  scheduler.accept(taskId, admin, version, evidence)
  assert.equal(scheduler.get(taskId, owner).accepted!.actorId, admin)
  assert.equal(task.accepted!.reviewerId, admin)
  assert.equal(projects.getGroup(sub).invitations[0].status, 'ended')
  assert.throws(() => projects.acceptReviewedTask(sub, taskId, admin, version, evidence), /失效/)
})
