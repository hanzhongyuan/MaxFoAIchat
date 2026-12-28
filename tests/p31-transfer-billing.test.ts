import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  ProjectService, RemoteWorkspace, type Collaboration, type Member,
  type RemoteRequest, type WorkspaceCapability,
} from '../src/app/projects/index.ts'
import { Workspace } from '../src/app/workspace/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import type { OutboundView } from '../src/host/outbound.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

async function call(session: Session, action: string, input: Input = {}) {
  return (await session.call(action, { requestId: randomUUID(), ...input })).data
}

async function until(session: Session, condition: (state: AppState) => boolean) {
  const end = Date.now() + 15_000
  do {
    const state = await call(session, 'state')
    if (condition(state)) return state
    await delay(30)
  } while (Date.now() < end)
  assert.fail('未等到受托候选或其验收记录')
}

function fixture(t: TestContext) {
  const home = mkdtempDisposableSync(join(tmpdir(), 'maxfo-p31-'))
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const sessions = new Set<Session>()
  const calls: { device: string; model: string; body: string }[] = []
  const requests: { device: string; action: string }[] = []
  t.after(async () => {
    for (const session of sessions) await session.close()
    db.close()
    home.remove()
  })
  function start(device: string) {
    const config = installation(join(home.path, device), 'embedded')
    // The model adapter has no network fallback, including on a reopened device.
    config.modelPort = { fetch: async (_url, init) => {
      const body = String(init?.body)
      calls.push({ device, model: JSON.parse(body).model, body })
      const content = device === '派工人' ? 'Revenue 315.' : '校对通过，金额为 315。'
      return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
    } }
    const network: Cloud = { ...cloud, async call(action, data, token) {
      if (['chat.send', 'chat.claimPartner', 'chat.checkPartner', 'control.prepare', 'control.release'].includes(action)) {
        requests.push({ device, action })
      }
      return cloud.call(action, data, token)
    } }
    const session = new Session(config, network)
    sessions.add(session)
    return session
  }
  async function register(username: string, model: string) {
    const session = start(username)
    const credentials = { username, password: randomUUID() }
    const data = await call(session, 'register', credentials)
    const settings = data.settings!
    await call(session, 'settings.save', { settings: { ...settings,
      model: { ...settings.model, provider: 'local', model, roles: ['chat'] } } })
    return { session, credentials, id: data.session!.accountId }
  }
  return { start, register, db, calls, requests }
}

test('P31 · 原派工人、翻译、校对和付款人分属四个账号，沿用协作意愿须另验付款', async t => {
  const { register, start, db, calls, requests } = fixture(t)
  const author = await register('派工人', 'translate-local')
  const translator = await register('陈悦', 'translate-local')
  const reviewer = await register('校对人', 'proof-local')
  const sponsor = await register('付款人', 'proof-local')
  const owner = author.session, chen = translator.session, payer = sponsor.session
  for (const peer of [translator, reviewer, sponsor]) {
    await call(owner, 'friend.request', { username: peer.credentials.username })
    const invitation = (await call(peer.session, 'state')).requests.find(r => r.from.accountId === author.id)!
    await call(peer.session, 'friend.respond', { requestId: invitation.id, accept: true })
  }
  async function agent(person: typeof author, name: string, role: string) {
    const data = await call(person.session, 'agent.create', { name, role, shared: true })
    return data.agents.find(a => a.ownerId === person.id && a.name === name)!.id
  }
  const writer = await agent(author, '小程', '撰稿')
  const translate = await agent(translator, '晓衡', '翻译')
  const proof = await agent(reviewer, '小林', '校对')
  const parentId = (await call(owner, 'create', { title: '年报', kind: 'project', agentIds: [writer] })).activeId!
  const conversationId = (await call(owner, 'create', {
    title: '英文稿', kind: 'task', parentId, agentIds: [writer],
  })).activeId!
  const room = { conversationId }
  const expiresAt = Date.now() + 600_000
  const materials = { invite: true, memoryHistory: true, materials: true }
  const approve = (who: Session, id: string, approvals: Record<string, boolean>) =>
    call(who, 'collaboration.authorize', { id, approvals })
  const authorizeRelay = async (who: Session, grantId: string,
    { modelId, materialVersion, payerId }: { modelId: string; materialVersion: string; payerId: string }, text: string) => {
    await call(who, 'collaboration.relay', { id: grantId, allow: true, modelId, materialVersion })
    return { grantId, materialVersion, payerId, modelId, text }
  }
  const translation = { ...room, taskId: 'translate', agentId: translate, materialVersion: 'cn-v1',
    payerId: author.id, modelId: 'translate-local', expiresAt }
  const offered = await call(owner, 'collaboration.request', translation)
  const first = offered.collaborations.find(c => c.taskId === translation.taskId)!
  await approve(chen, first.id, { cooperate: true })
  await approve(owner, first.id, { ...materials, payment: true })
  await call(owner, 'collaboration.activate', { id: first.id })
  const privateText = '翻译专用注释：内部栏目 9387，不写入英文稿。翻译收入 315。'
  await call(owner, 'send', { ...room, agentId: translate, text: privateText,
    relayDisclosure: await authorizeRelay(owner, first.id, translation, privateText) })
  await call(chen, 'open', room)
  const submitted = (s: AppState, actor: string) => s.projects.find(p => p.conversationId === conversationId)
    ?.tasks.find(task => task.assigneeId === actor && task.status === 'submitted')
  const translated = submitted(await until(owner, s => !!submitted(s, translate)), translate)!
  assert.equal(translated.text, 'Revenue 315.')

  const terms = { ...room, agentId: proof, modelId: 'proof-local', materialVersion: 'en-v1',
    payerId: sponsor.id, taskId: 'proof', duration: 'once', expiresAt }
  await assert.rejects(call(chen, 'collaboration.request', terms), /不允许/)
  const recommendation = '建议请小林校对，请原派工人先核对协作和付款。'
  await call(chen, 'send', { ...room, text: recommendation })
  const seen = (await call(owner, 'open', room)).messages.find(m => m.text === recommendation)!
  assert.equal(seen.agentId, translate)
  assert.equal(seen.assigneeId, undefined)
  assert.deepEqual((await call(reviewer.session, 'state')).collaborations, [])

  // Establish an earlier, explicitly approved standing consent. No material is sent for it.
  const prior = await call(owner, 'collaboration.request', { ...terms, taskId: 'earlier', duration: 'longTerm' })
  const standing = prior.collaborations.find(c => c.taskId === 'earlier')!
  await approve(reviewer.session, standing.id, { cooperate: true })
  await approve(owner, standing.id, materials)
  await approve(payer, standing.id, { payment: true })
  await call(owner, 'collaboration.activate', { id: standing.id })
  const before = requests.length
  await assert.rejects(call(chen, 'send', { ...room, agentId: proof, text: privateText }), /不能转派/)
  assert.deepEqual((await call(reviewer.session, 'open', room)).messages, [])
  assert.deepEqual(requests.slice(before), [])
  await call(owner, 'collaboration.finish', { id: standing.id })
  await call(owner, 'project.accept', { ...room, taskId: translated.id, version: translated.version })

  const baseline = requests.length
  await assert.rejects(call(owner, 'collaboration.request', { ...terms, payerId: '' }), /必填/)
  const changed = { ...terms, requestId: randomUUID(), taskId: 'changed-payer', payerId: author.id }
  const different = (await call(owner, 'collaboration.request', changed))
    .collaborations.find(g => g.taskId === changed.taskId)!
  assert.equal(different.standingId, undefined)
  assert.equal(different.approvals.cooperate, false)
  assert.equal(different.approvals.payment, false)
  await assert.rejects(call(owner, 'collaboration.request', { ...changed, payerId: sponsor.id }), /CHAT_REQUEST_CONFLICT/)
  await call(owner, 'collaboration.revoke', { id: different.id })
  async function prepare(taskId: string) {
    const state = await call(owner, 'collaboration.request', { ...terms, taskId })
    const grant = state.collaborations.find(c => c.taskId === taskId)!
    assert.equal(grant.standingId, standing.id)
    assert.equal(grant.payerId, sponsor.id)
    assert.deepEqual(grant.approvals, { invite: false, cooperate: true, memoryHistory: false, materials: false, payment: false })
    await approve(owner, grant.id, materials)
    return { id: grant.id }
  }
  const pending = await prepare('declined')
  for (const who of [owner, reviewer.session]) {
    await assert.rejects(approve(who, pending.id, { payment: true }), /不允许/)
  }
  await assert.rejects(call(owner, 'collaboration.activate', pending), /尚未齐备/)
  const excerpt = '仅校对这句：Revenue 315.'
  const assignment = { ...room, agentId: proof, text: excerpt }
  await assert.rejects(call(owner, 'send', assignment), /不在当前群/)
  await assert.rejects(call(reviewer.session, 'open', room), /可见范围/)
  const declined = await approve(payer, pending.id, { payment: false })
  assert.equal(declined.collaborations.find(c => c.id === pending.id)?.status, 'revoked')
  await assert.rejects(approve(payer, pending.id, { payment: true }), /过期或被替换/)
  await assert.rejects(call(owner, 'collaboration.activate', pending), /过期或被替换/)
  assert.deepEqual(requests.slice(baseline), [])
  assert.deepEqual(calls.map(c => c.device), ['派工人'])

  // Revoke after dispatch but before the receiver starts. Its disk and account survive a real restart.
  const withdrawn = await prepare('withdrawn')
  await reviewer.session.close()
  await approve(payer, withdrawn.id, { payment: true })
  await call(owner, 'collaboration.activate', withdrawn)
  const withdrawnText = '撤销前摘录 6142'
  await call(owner, 'send', { ...assignment, text: withdrawnText,
    relayDisclosure: await authorizeRelay(payer, withdrawn.id, terms, withdrawnText) })
  await call(payer, 'collaboration.revoke', withdrawn)
  reviewer.session = start(reviewer.credentials.username)
  const restored = await call(reviewer.session, 'login', reviewer.credentials)
  assert.equal(restored.collaborations.find(c => c.id === withdrawn.id)?.status, 'revoked')
  assert.ok(!restored.conversations.some(c => c.id === conversationId))
  assert.deepEqual(requests.slice(baseline), [{ device: '派工人', action: 'chat.send' }])
  assert.equal(calls.length, 1)

  const ready = await prepare(terms.taskId)
  await approve(payer, ready.id, { payment: true })
  await call(owner, 'collaboration.activate', ready)
  await assert.rejects(call(payer, 'open', room), /可见范围/)
  await assert.rejects(call(chen, 'open', room), /可见范围/)
  await assert.rejects(call(owner, 'send', { ...assignment,
    attachment: { name: '原稿.txt', base64: Buffer.from(privateText).toString('base64') } }), /移除附件/)
  await call(owner, 'send', { ...assignment, relayDisclosure: await authorizeRelay(payer, ready.id, terms, excerpt) })
  await call(reviewer.session, 'open', room)
  const result = await until(owner, s => !!submitted(s, proof))
  const checked = submitted(result, proof)!
  const inbox = await call(reviewer.session, 'open', room)
  const manager = inbox.conversations.find(c => c.id === conversationId)!.managerId
  const received = inbox.messages.filter(m => m.agentId !== manager)
  assert.ok(inbox.messages.filter(m => m.agentId === manager)
    .every(m => m.text === '已收到外部协作候选，请在任务中核对并验收。'))
  assert.deepEqual(received.map(m => m.text), [excerpt, '校对通过，金额为 315。'])
  assert.equal(received[0].senderId, author.id)
  assert.equal(received[1].replyTo, received[0].id)
  assert.equal(checked.text, received[1].text)
  const claims = db.list<Input>('chat.partners').filter(c => c.agentId === proof)
  assert.equal(claims.length, 1)
  const [claim] = claims
  assert.equal(claim.grantId, ready.id)
  assert.equal(claim.payerId, sponsor.id)
  assert.equal(claim.modelId, terms.modelId)
  assert.equal(claim.materialVersion, terms.materialVersion)
  assert.equal(claim.messageId, received[0].id)
  assert.equal(claim.replyId, received[1].id)
  assert.deepEqual(calls.map(c => [c.device, c.model]), [['派工人', 'translate-local'], ['付款人', 'proof-local']])
  assert.ok(calls[0].body.includes(privateText))
  assert.ok(calls[1].body.includes(excerpt))
  assert.doesNotMatch(calls[1].body, /9387|6142|翻译专用注释|建议请小林/)
  await call(owner, 'project.accept', { ...room, taskId: checked.id, version: checked.version })
  await assert.rejects(call(reviewer.session, 'open', room), /可见范围/)
  assert.equal((await call(payer, 'state')).collaborations.find(c => c.id === ready.id)?.status, 'finished')
  for (const session of [owner, chen, reviewer.session, payer]) {
    const { data, result } = await session.call('outbound.list', {})
    assert.deepEqual((result as OutboundView).items, [])
    assert.deepEqual(data.outbox, [])
  }
  assert.ok(!requests.some(r => r.action === 'control.prepare' || r.action === 'control.release'))
})

test('P31 / Q-16 · 工作区实盘重启后按原操作号等候，复核付款人与已启用版本再返回统计', async t => {
  const home = mkdtempDisposableSync(join(tmpdir(), 'maxfo-p31-work-'))
  const root = join(home.path, 'workspace')
  const path = join(home.path, 'work.sqlite')
  const ownerId = 'author', parentId = 'annual', groupId = 'english'
  const translator: Member = { id: 'translate', name: '晓衡', kind: 'agent', ownerId: 'chen' }
  const reviewer: Member = { id: 'proof', name: '小林', kind: 'agent', ownerId: 'lin' }
  const shared = { invite: true, collaborate: true, history: [] }
  const approval: Collaboration = { ...shared, materials: ['proof-v1'] }
  const payment = { payerId: 'sponsor', modelId: 'proof-local' }
  let store = new SqliteStore(path)
  t.after(() => { store.close(); home.remove() })
  const open = () => new ProjectService(store, {
    authorize: (_group, invitation, task) => {
      if (invitation.candidate.id === translator.id && task.id === 'translation') {
        return { ...shared, materials: ['source-v1'], payment: { payerId: ownerId, modelId: 'translate-local' } }
      }
      if (invitation.candidate.id === reviewer.id && task.id === 'proofreading') return approval
    },
  })
  let projects = open()
  function restart() {
    store.close()
    store = new SqliteStore(path)
    projects = open()
  }
  projects.createGroup({ groupId: parentId, ownerId, name: '年报', goal: '年度报告' })
  projects.createGroup({ groupId, ownerId, parentId, name: '英文稿', goal: '英文年报' })
  projects.publishPlan(groupId, ownerId, { steps: [
    { id: 'translation', title: '翻译', materials: ['source-v1'] },
    { id: 'proofreading', title: '校对', materials: ['proof-v1'] },
  ] })
  const offer = { id: 'proof-offer', taskId: 'proofreading', candidate: reviewer, modelId: payment.modelId }
  projects.proposeInvitation(groupId, ownerId, {
    id: 'translate-offer', taskId: 'translation', candidate: translator, modelId: 'translate-local',
  })
  projects.invitationPublished(groupId, 'translate-offer')
  projects.decideInvitation(groupId, 'translate-offer', ownerId, 'approve')
  const original = projects.claimTask(groupId, 'translation', translator.id)
  projects.recommendHelper(groupId, original.id, translator.id, original.attempt, reviewer)
  assert.throws(() => projects.proposeInvitation(groupId, translator.id, offer), /原派工方/)
  projects.proposeInvitation(groupId, ownerId, offer)
  projects.invitationPublished(groupId, offer.id)
  const pending = projects.decideInvitation(groupId, offer.id, ownerId, 'approve')
  assert.deepEqual(pending.missing, ['付款与模型'])
  assert.equal(pending.payerId, undefined)
  restart()
  const waiting = projects.getGroup(groupId)
  assert.ok(waiting.events.some(e => e.kind === 'helper-suggested' && e.actorId === translator.id &&
    e.taskId === original.id && e.ref === reviewer.id))
  assert.ok(!waiting.members.some(m => m.id === reviewer.id))
  assert.throws(() => projects.claimTask(groupId, offer.taskId, reviewer.id))
  approval.payment = payment
  projects.review(groupId)
  const task = projects.claimTask(groupId, offer.taskId, reviewer.id)
  const permit = () => projects.workPermit(groupId, task.id, reviewer.id, task.attempt)
  assert.equal(task.dispatcherId, ownerId)
  assert.deepEqual(permit().materials, ['proof-v1'])
  assert.deepEqual(permit().payment, payment)

  mkdirSync(root)
  writeFileSync(join(root, 'notes.txt'), '内部列 5793\n\n已核对')
  const workspace = () => new Workspace(store, { ownerId, projectId: parentId })
  workspace().bind(root, ownerId)
  const version = workspace().snapshot('notes.txt').version
  let online = false, enabled = 'v1', runs = 0
  const request: RemoteRequest = {
    id: 'check-1', groupId, taskId: task.id, actorId: reviewer.id, attempt: task.attempt,
    capability: 'proof.stats', version: 'v2', inputs: ['proof-v1'], fields: ['missing'],
  }
  const capability: WorkspaceCapability = {
    name: request.capability, version: request.version, fields: request.fields,
    allows: req => req.inputs.length === 1 && req.inputs[0] === 'proof-v1' &&
      workspace().snapshot('notes.txt').version === version,
    run() {
      runs++
      const content = workspace().snapshot('notes.txt').content.toString()
      return { missing: content.split('\n').filter(line => !line.trim()).length, internal: content }
    },
  }
  const remote = () => new RemoteWorkspace(store, projects, {
    online: () => online, lookup: () => ({ ...capability, version: enabled }),
  })
  await assert.rejects(remote().request({ ...request, script: '不得传入脚本' } as RemoteRequest), /固定字段/)
  await assert.rejects(remote().request({ ...request, inputs: ['source-v1'] }), /资料超出/)
  assert.deepEqual(await remote().request(request), { id: request.id, status: 'waiting' })
  restart()
  await assert.rejects(remote().request({ ...request, version: 'v1' }), /操作号绑定/)
  online = true
  assert.equal((await remote().request(request)).status, 'enable-or-reassign')
  restart()
  enabled = 'v2'
  approval.payment = { ...payment, payerId: ownerId }
  await assert.rejects(remote().request(request), /付款/)
  assert.equal(runs, 0)
  approval.payment = payment
  const result = await remote().request(request)
  assert.deepEqual(result, { id: request.id, status: 'completed', output: { missing: 1 } })
  restart()
  assert.deepEqual(await remote().request(request), result)
  assert.equal(runs, 1)
  enabled = 'v1'
  await assert.rejects(remote().request(request), /能力已停用/)
  assert.equal(runs, 1)
})
