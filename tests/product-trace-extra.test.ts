import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { CloseItem } from '../src/app/projects/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import { Workspace } from '../src/app/workspace/index.ts'
import { authenticate } from '../src/cloud/auth/index.ts'
import { handleControl } from '../src/cloud/control/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import type { CopyRef, CopyResult } from '../src/harness/copies/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, TakeoverPreview } from '../src/shared/api.ts'

// Every window has its own installation. Only the embedded cloud and synthetic
// model live in this process. The transport records operation ids, never secrets.
function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'maxfo-product-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const connection = { offline: false, loseResponse: '', timeouts: 0, hold: '', disconnected: '', clockOffset: 0 }
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') },
    auth: { now: () => Date.now() + connection.clockOffset } })
  const sessions = new Set<Session>()
  const requests: { device: string, action: string, clientId: unknown }[] = []
  const models: string[] = []
  let delayed: (() => Promise<unknown>) | undefined
  async function arrive() {
    assert.ok(delayed, '应有一条在途消息')
    await delayed()
    connection.hold = ''
    delayed = undefined
  }
  function start(device: string) {
    const config = installation(join(home, device), 'embedded')
    config.modelPort = { fetch: async (_url, init) => {
      const { model } = JSON.parse(String(init?.body))
      models.push(model)
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'Revenue 315.' }, finish_reason: 'stop' }] })
    } }
    const network: Cloud = {
      ...cloud,
      async call(action, input, token) {
        if (connection.offline || device === connection.disconnected) throw new Error('CLOUD_UNAVAILABLE')
        requests.push({ device, action, clientId: input.clientId })
        if (connection.hold && input.clientId === connection.hold) {
          if (action === 'chat.send') {
            delayed = () => cloud.call(action, input, token)
            throw new Error('CLOUD_RESULT_UNKNOWN')
          }
          if (action === 'chat.receipt') throw new Error('CLOUD_TIMEOUT')
        }
        if (action === 'chat.receipt' && input.clientId === connection.loseResponse && connection.timeouts > 0) {
          connection.timeouts--
          throw new Error('CLOUD_TIMEOUT')
        }
        const reply = await cloud.call(action, input, token)
        if (action === 'chat.send' && input.clientId === connection.loseResponse) {
          connection.offline = true
          throw new Error('CLOUD_RESULT_UNKNOWN')
        }
        return reply
      },
    }
    const session = new Session(config, network)
    sessions.add(session)
    return session
  }
  t.after(async () => {
    connection.offline = false
    connection.disconnected = ''
    for (const session of sessions) await session.close()
    db.close()
    temp.remove()
  })
  return { start, models, requests, connection, arrive, cloud, db, home }
}

function call(session: Session, action: string, input: Input = {}) {
  return session.call(action, { requestId: randomUUID(), ...input })
}

async function account(session: Session, username: string) {
  const credentials = { username, password: randomUUID() }
  const { data, result } = await session.call('register', credentials)
  const settings = data.settings!
  await call(session, 'settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: 'report-test', roles: ['chat'] } } })
  return { credentials, accountId: data.session!.accountId, workspace: settings.workspace,
    recoveryKey: (result as { recoveryKey: string }).recoveryKey }
}

async function until(session: Session, ready: (state: AppState) => boolean, reason: string) {
  const deadline = Date.now() + 15_000
  do {
    const { data } = await session.call('state', {})
    if (ready(data)) return data
    await delay(35)
  } while (Date.now() < deadline)
  assert.fail(reason)
}

async function transfer(owner: Session, peer: Session, conversationId: string) {
  await call(owner, 'open', { conversationId })
  const preview = (await call(peer, 'control.preview', { conversationId })).result as TakeoverPreview
  await call(peer, 'control.takeover', { conversationId, confirmed: true,
    expectedFence: preview.expectedFence, headHash: preview.headHash })
  await call(owner, 'open', { conversationId })
  const { data } = await call(peer, 'open', { conversationId })
  assert.equal(data.projects.find(p => p.conversationId === conversationId)?.control?.canRun, true)
}

test('P02 / P14 · 丢失派工回执后断线，重连只选甲，丙与甲同文仍各有一项工作，乙留在待发箱', async t => {
  const { start, connection, models, requests } = fixture(t)
  const desk = start('owner')
  const { credentials } = await account(desk, '派工人')
  const agentId = (await call(desk, 'agent.create', { name: '小程', role: '撰稿' })).data.agents[0].id
  const conversationId = (await call(desk, 'create', { title: '年报', kind: 'project', agentIds: [agentId] })).data.activeId!
  const assignment = { conversationId, agentId, text: '准备年报第三章' }
  const a = randomUUID(), b = randomUUID(), c = randomUUID()
  connection.loseResponse = c
  connection.timeouts = 1
  await call(desk, 'send', { ...assignment, requestId: c })
  await call(desk, 'send', { ...assignment, requestId: a })
  const { data: offline } = await call(desk, 'send', { ...assignment, requestId: b, text: '第四章暂不发送' })
  assert.equal(offline.online, false)
  assert.deepEqual(Object.fromEntries(offline.outbox.map(m => [m.id, m.status])), { [c]: 'checking', [a]: 'pending', [b]: 'pending' })
  assert.deepEqual(offline.projects[0].tasks, [])
  assert.deepEqual(models, [])
  connection.offline = false
  await call(desk, 'outbox.send', { id: a })
  assert.equal(connection.timeouts, 0)
  const state = await until(desk, s => s.projects[0].tasks.filter(t => t.status === 'submitted').length === 2,
    '应从两条同文原消息各派一次工')
  const originals = state.messages.filter(m => m.mine && m.status === 'sent' && m.text === assignment.text)
  assert.equal(originals.length, 2)
  const works = state.projects[0].tasks
  assert.deepEqual(works.map(t => t.sourceMessageId).sort(), originals.map(m => m.id).sort())
  assert.equal(new Set(works.map(t => t.id)).size, 2)
  await desk.close()
  const reopened = start('owner')
  const { data: restored } = await reopened.call('login', credentials)
  assert.deepEqual(restored.outbox.map(m => m.id), [b])
  assert.deepEqual(restored.projects[0].tasks.map(t => t.id).sort(), works.map(t => t.id).sort())
  const ids = new Set<string>([a, b, c])
  assert.deepEqual(requests.filter(r => r.action === 'chat.send' && ids.has(String(r.clientId)))
    .map(r => r.clientId), [c, a])
  assert.deepEqual(models, ['report-test', 'report-test'])
})

test('P13 / P08 · 私聊暂停和两端项目暂停并存，只撤回一项，备用端接管后原端不重派待发指令', async t => {
  const { start, connection, requests, models } = fixture(t)
  const owner = start('scheduler'), backup = start('backup'), remote = start('remote')
  const { credentials, recoveryKey } = await account(owner, '调度交接')
  const bot = (await call(owner, 'agent.create', { name: '小程', role: '撰稿' })).data
  const agentId = bot.agents[0].id
  const conversationId = (await call(owner, 'create', { kind: 'project', title: '合作报告', agentIds: [agentId] })).data.activeId!
  const room = { conversationId }
  const project = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)!
  const chapter = (s: AppState) => project(s).tasks.find(t => t.id === 'chapter')!
  await call(owner, 'project.plan', { ...room, steps: [
    { id: 'data', title: '核对数据', assigneeId: agentId },
    { id: 'chapter', title: '翻译第三章', assigneeId: agentId, dependsOn: ['data'] },
  ] })
  await until(owner, s => project(s).tasks.some(t => t.id === 'data' && t.status === 'submitted'), '数据待验收')
  const { data: stopped } = await call(owner, 'project.pausePrivate', { ...room, taskId: 'chapter',
    privateConversationId: bot.activeId, agentId })
  assert.equal(chapter(stopped).status, 'paused')
  for (const session of [backup, remote]) {
    await session.call('login', credentials)
    await session.call('unlock', { recoveryKey })
    await call(session, 'open', room)
  }
  const deviceId = (await backup.call('state', {})).data.session!.deviceId
  await call(owner, 'control.backup', { ...room, deviceId })
  await call(owner, 'open', room)
  connection.disconnected = 'scheduler'
  await call(owner, 'open', room)
  const requestId = randomUUID()
  const { data: offline } = await call(owner, 'send', { ...room, requestId, agentId, text: '待确认的第四章' })
  assert.equal(offline.online, false)
  assert.equal(offline.outbox.find(m => m.id === requestId)?.status, 'pending')
  const { data: pending } = await call(backup, 'control.pause', room)
  assert.equal(project(pending).control?.pending, true)
  assert.equal(project(pending).control?.paused, false)
  await call(remote, 'control.pause', room)
  const { data: withdrawn } = await call(remote, 'control.withdraw', room)
  assert.equal(project(withdrawn).control?.pending, true)
  const startAt = requests.length
  connection.clockOffset = 301_000
  const { data: taken } = await call(backup, 'open', room)
  assert.equal(project(taken).control?.holderId, deviceId)
  assert.equal(project(taken).control?.paused, true)
  assert.equal(project(taken).control?.canRun, false)
  assert.equal(chapter(taken).status, 'paused')
  assert.equal(chapter(taken).pauseId, chapter(stopped).pauseId)
  const approval = { ...room, taskId: 'data', version: 'v1' }
  await assert.rejects(call(backup, 'project.accept', approval), /调度|授权/)
  connection.disconnected = ''
  const { data: back } = await call(owner, 'open', room)
  assert.equal(project(back).control?.canRun, false)
  assert.equal(project(back).control?.holderId, deviceId)
  assert.equal(back.outbox.find(m => m.id === requestId)?.status, 'pending')
  await assert.rejects(call(owner, 'project.accept', approval), /调度|授权/)
  const { data: resumed } = await call(backup, 'control.resume', room)
  assert.equal(project(resumed).control?.canRun, true)
  assert.equal(chapter(resumed).status, 'paused')
  await assert.rejects(call(owner, 'project.accept', approval), /调度|授权/)
  const { data: confirmed } = await call(backup, 'project.accept', approval)
  assert.equal(project(confirmed).tasks.find(t => t.id === 'data')?.status, 'accepted')
  assert.equal(chapter(confirmed).status, 'paused')
  assert.deepEqual(requests.slice(startAt).filter(r => r.action === 'control.acquire').map(r => r.device), ['backup'])
  assert.equal(requests.filter(r => r.action === 'control.acceptPause').length, 1)
  assert.ok(!requests.some(r => r.action === 'chat.send' && r.clientId === requestId))
  assert.deepEqual(models, ['report-test'])
})

test('P15 · 协作服务断开时回答一次，重连、重复刷新和新设备解锁只补问答历史', async t => {
  const { start, models, requests, connection } = fixture(t)
  const desk = start('personal')
  const { credentials, recoveryKey } = await account(desk, '离线问答')
  const { data: agent } = await call(desk, 'agent.create', { name: '小程', role: '统计' })
  const conversationId = agent.activeId!
  const text = '核对销售额 315'
  const before = requests.length
  connection.offline = true
  const { data: offline } = await call(desk, 'send', { conversationId, text })
  assert.equal(offline.online, false)
  assert.deepEqual(offline.messages.map(m => m.text), [text, 'Revenue 315.'])
  assert.deepEqual(models, ['report-test'])
  assert.equal(requests.length, before)
  connection.offline = false
  const other = start('reader')
  for (let i = 0; i < 2; i++) await call(desk, 'open', { conversationId })
  await other.call('login', credentials)
  await other.call('unlock', { recoveryKey })
  for (const client of [desk, other]) {
    const { data } = await call(client, 'open', { conversationId })
    assert.deepEqual(data.messages.map(m => [m.text, m.status]), [[text, 'sent'], ['Revenue 315.', 'sent']])
    assert.equal(data.messages[1].replyTo, data.messages[0].id)
    assert.equal(data.messages[1].agentId, agent.agents[0].id)
    assert.deepEqual(data.outbox, [])
  }
  const replay = requests.slice(before)
  assert.deepEqual(replay.filter(r => r.action === 'chat.archiveHistory').map(r => r.device), ['personal', 'personal'])
  assert.ok(!replay.some(r => r.action === 'chat.send' || r.action === 'control.acquire'))
  assert.deepEqual(models, ['report-test'])
})

async function friends(t: TestContext) {
  const f = fixture(t)
  const owner = f.start('editor'), partner = f.start('translator')
  const author = await account(owner, '年报群主')
  const guest = await account(partner, '临时翻译')
  await call(owner, 'friend.request', { username: guest.credentials.username })
  const invite = (await partner.call('state', {})).data.requests.find(r => r.from.accountId === author.accountId)!
  await partner.call('friend.respond', { requestId: invite.id, accept: true })
  const writer = (await call(owner, 'agent.create', { name: '小程', role: '撰稿' })).data.agents[0].id
  return { ...f, owner, partner, author, guest, writer }
}

async function collaboration(t: TestContext) {
  const f = await friends(t)
  const { owner, partner, author, guest, writer } = f
  const shared = await call(partner, 'agent.create', { name: '晓衡', role: '翻译', shared: true })
  const agentId = shared.data.agents.find(a => a.ownerId === guest.accountId)!.id
  const parentId = (await call(owner, 'create', { title: '年报', kind: 'project', agentIds: [writer] })).data.activeId!
  const conversationId = (await call(owner, 'create', { title: '英文稿', kind: 'task', parentId, agentIds: [writer] })).data.activeId!
  const terms = { conversationId, agentId, taskId: 'translation', modelId: 'report-test', materialVersion: 'excerpt-v1',
    payerId: author.accountId, duration: 'once', expiresAt: Date.now() + 600_000 }
  const { data } = await call(owner, 'collaboration.request', terms)
  const id = data.collaborations.find(c => c.conversationId === conversationId)!.id
  await call(partner, 'collaboration.authorize', { id, approvals: { cooperate: true } })
  await call(owner, 'collaboration.authorize', { id, approvals: { memoryHistory: true, invite: true, materials: true } })
  async function activate() {
    await call(owner, 'collaboration.authorize', { id, approvals: { payment: true } })
    await call(owner, 'collaboration.activate', { id })
  }
  return { ...f, parentId, conversationId, agentId, id, terms, activate }
}

async function allowRelay(owner: Session, grantId: string,
  terms: { modelId: string; materialVersion: string; payerId: string }, text: string) {
  const { modelId, materialVersion, payerId } = terms
  const enabled = await call(owner, 'collaboration.relay', { id: grantId, allow: true, modelId, materialVersion })
  assert.deepEqual(enabled.data.relayEnabled, [grantId])
  return { grantId, modelId, materialVersion, payerId, text }
}

test('P11 · 单独缺历史披露或资料授权均不入群、不传料，授权撤销后不能重放入群', async t => {
  const { owner, partner, terms, id, requests, models } = await collaboration(t)
  await call(owner, 'collaboration.revoke', { id })
  const before = requests.length
  for (const missing of ['memoryHistory', 'materials']) {
    const taskId = 'missing-' + missing
    const { data } = await call(owner, 'collaboration.request', { ...terms, taskId })
    const pending = data.collaborations.find(c => c.taskId === taskId)!
    const ref = { id: pending.id }
    await call(partner, 'collaboration.authorize', { ...ref, approvals: { cooperate: true } })
    const approvals = Object.fromEntries(['invite', 'memoryHistory', 'materials', 'payment']
      .filter(key => key !== missing).map(key => [key, true]))
    const updated = await call(owner, 'collaboration.authorize', { ...ref, approvals })
    const approved = updated.data.collaborations.find(c => c.id === ref.id)!.approvals
    assert.deepEqual(Object.keys(approved).filter(key => !approved[key as keyof typeof approved]), [missing])
    await assert.rejects(call(owner, 'collaboration.activate', ref), /授权尚未齐备/)
    await assert.rejects(call(owner, 'send', { conversationId: terms.conversationId, agentId: terms.agentId,
      text: '未获准的摘录' }), /不在当前群/)
    await call(owner, 'collaboration.revoke', ref)
    await assert.rejects(call(owner, 'collaboration.activate', ref), /已过期或被替换/)
    assert.ok(!(await partner.call('state', {})).data.conversations.some(r => r.id === terms.conversationId))
  }
  assert.ok(!requests.slice(before).some(r => r.action === 'chat.send' || r.action === 'chat.claimPartner'))
  assert.deepEqual(models, [])
})

test('P16 / P28 · 新设备部分已读同步到原设备，阅读位置与草稿独立，原端的待验收项保留', async t => {
  const { owner, partner, author, guest, writer, start } = await friends(t)
  const { data: project } = await call(owner, 'create', { kind: 'project', title: '双端阅读',
    memberIds: [guest.accountId], agentIds: [writer] })
  const conversationId = project.activeId!
  const room = (s: AppState) => s.conversations.find(c => c.id === conversationId)!
  const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)!.tasks[0]
  await call(owner, 'send', { conversationId, agentId: writer, text: '拟一份待确认的报告' })
  const submitted = await until(owner, s => task(s)?.status === 'submitted', '未产生待验收项')
  const todo = submitted.todos.find(row => row.taskId === task(submitted).id)
  assert.ok(todo)
  await call(partner, 'open', { conversationId })
  for (const text of ['第一页', '第二页']) await call(partner, 'send', { conversationId, text })
  const first = { conversationId, text: '工作站草稿', scroll: 100, anchor: { seq: 1, offset: 2 } }
  await call(owner, 'draft', first)
  const other = start('reading')
  await other.call('login', author.credentials)
  await other.call('unlock', { recoveryKey: author.recoveryKey })
  const { data: opened } = await call(other, 'open', { conversationId })
  assert.equal(room(opened).draft, '')
  const seq = opened.messages.find(m => m.text === '第一页')!.seq
  assert.ok(seq > first.anchor.seq)
  const second = { conversationId, text: '新机草稿', scroll: 250, anchor: { seq, offset: -5 } }
  await call(other, 'draft', second)
  const { data: read } = await call(other, 'read', { conversationId, seq })
  const { data: synced } = await call(owner, 'open', { conversationId })
  for (const [state, saved] of [[synced, first], [read, second]] as const) {
    assert.equal(room(state).unread, 1)
    assert.equal(room(state).draft, saved.text)
    assert.equal(room(state).scroll, saved.scroll)
    assert.deepEqual(room(state).anchor, saved.anchor)
  }
  assert.equal(task(synced).status, 'submitted')
  assert.deepEqual(synced.todos.find(row => row.id === todo.id), todo)
})

test('P17 / P11 · 受托端从旧备份恢复，失效的协作不再执行，重新加入只看到新材料', async t => {
  const { owner, partner, guest, agentId, conversationId, terms, id, activate, home, start, models, requests } = await collaboration(t)
  await activate()
  const room = { conversationId }
  const oldText = '撤回前的机密数字 466'
  const attachment = { name: '原版本.txt', base64: Buffer.from(oldText).toString('base64') }
  await call(owner, 'send', { ...room, text: oldText, attachment })
  const { data: before } = await call(partner, 'open', room)
  const file = { ...room, id: before.messages.find(m => m.text === oldText)!.attachment!.id }
  assert.deepEqual((await call(partner, 'attachment.download', file)).result, attachment)
  await partner.close()
  // Copy only this test's closed, synthetic installation, including its account SQLite file.
  cpSync(join(home, 'translator'), join(home, 'recovered'), { recursive: true })
  const original = { ...room, agentId, requestId: randomUUID(), text: '只供原授权的一次翻译' }
  await owner.call('send', original)
  await call(owner, 'collaboration.revoke', { id })
  const startAt = requests.length
  const restored = start('recovered')
  const { data } = await restored.call('login', guest.credentials)
  assert.equal(data.session?.deviceId, before.session?.deviceId)
  assert.equal(data.collaborations.find(c => c.id === id)?.status, 'revoked')
  assert.ok(!data.conversations.some(r => r.id === conversationId))
  await assert.rejects(call(restored, 'open', room), /可见范围/)
  await assert.rejects(call(owner, 'collaboration.activate', { id }), /已过期或被替换/)
  const revised = { ...terms, taskId: 'replacement', materialVersion: 'excerpt-v2' }
  const offered = await call(owner, 'collaboration.request', revised)
  const next = { id: offered.data.collaborations.find(c => c.taskId === revised.taskId)!.id }
  assert.notEqual(next.id, id)
  await call(restored, 'collaboration.authorize', { ...next, approvals: { cooperate: true } })
  await call(owner, 'collaboration.authorize', { ...next, approvals: {
    invite: true, memoryHistory: true, materials: true, payment: true,
  } })
  await call(owner, 'collaboration.activate', next)
  await assert.rejects(owner.call('send', original), /内容不同|授权范围已改变/)
  const { data: rejoined } = await call(restored, 'open', room)
  assert.deepEqual(rejoined.messages, [])
  assert.ok(!JSON.stringify(rejoined).includes(oldText))
  await assert.rejects(call(restored, 'attachment.download', file), /附件已不可用/)
  assert.equal(requests.filter(r => r.action === 'chat.send' && r.clientId === original.requestId).length, 1)
  assert.ok(!requests.slice(startAt).some(r => r.action === 'chat.claimPartner'))
  assert.deepEqual(models, [])
  const fresh = '翻译本次摘录 315'
  const relayDisclosure = await allowRelay(owner, next.id, revised, fresh)
  await call(owner, 'send', { ...room, agentId, text: fresh, relayDisclosure })
  await call(restored, 'open', room)
  const updated = await until(restored, s => s.messages.some(m => m.text === 'Revenue 315.'), '新授权未生效')
  assert.deepEqual(updated.messages.map(m => m.text), [fresh, 'Revenue 315.'])
  assert.equal(updated.messages[1].replyTo, updated.messages[0].id)
  assert.deepEqual(models, ['report-test'])
})

test('P11 / P19 / P31 · 缺付款不传料，单次协作结束后由群主纠错，旧验收、备份和受托资格均不沿用', async t => {
  const { owner, partner, author, guest, models, requests, id, agentId, terms, conversationId, parentId, activate } = await collaboration(t)
  const assignment = { conversationId, agentId, text: '将摘录“收入 315”译成英文' }
  const before = requests.length
  await assert.rejects(call(owner, 'collaboration.activate', { id }), /授权尚未齐备/)
  await assert.rejects(call(owner, 'send', assignment), /不在当前群/)
  assert.equal((await partner.call('state', {})).data.conversations.some(r => r.id === conversationId), false)
  assert.ok(!requests.slice(before).some(r => r.action === 'chat.send' || r.action === 'chat.claimPartner'))
  assert.deepEqual(models, [])
  await activate()
  await call(owner, 'collaboration.activate', { id })
  const joined = (await call(partner, 'open', { conversationId })).data
  assert.equal(joined.conversations.some(r => r.id === parentId), false)
  assert.equal(joined.conversations.find(r => r.id === conversationId)!.memberIds.filter(x => x === guest.accountId).length, 1)
  await assert.rejects(call(partner, 'send', { ...assignment, text: '转交他人' }), /不能转派/)
  const relayDisclosure = await allowRelay(owner, id, terms, assignment.text)
  await call(owner, 'send', { ...assignment, relayDisclosure })
  await call(partner, 'open', { conversationId })
  const project = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)!
  const ready = await until(owner, s => project(s).tasks[0]?.status === 'submitted', '未收到外部译文')
  const [first] = project(ready).tasks
  assert.equal(first.assigneeId, agentId)
  assert.equal(first.text, 'Revenue 315.')
  const original = { conversationId, taskId: first.id, version: first.version }
  const approval = { ...original, requestId: randomUUID() }
  await owner.call('project.accept', approval)
  await until(partner, s => !s.conversations.some(r => r.id === conversationId), '单次协作验收后未退群')
  await assert.rejects(call(partner, 'open', { conversationId }))
  await call(owner, 'project.deliver', { ...original, filename: 'v1.md', backup: true })
  const corrected = 'Revenue 316.'
  const revised = await call(owner, 'project.revise', { ...original, text: corrected, corrected: true })
  const next = project(revised.data).tasks.find(task => task.id !== first.id)!
  assert.equal(next.assigneeId, author.accountId)
  assert.equal(next.version, 'v2')
  assert.equal(next.status, 'submitted')
  const target = { conversationId, taskId: next.id, version: next.version }
  await assert.rejects(owner.call('project.accept', { ...target, requestId: approval.requestId }), /同一请求/)
  await assert.rejects(call(owner, 'project.deliver', { ...target, filename: 'v2.md' }), /尚未验收/)
  await call(owner, 'project.accept', target)
  const { data: published } = await call(owner, 'project.deliver', { ...target, filename: 'v2.md' })
  assert.deepEqual(project(published).tasks.find(x => x.id === next.id)!.history,
    [{ version: 'v1', path: 'v1.md' }, { version: 'v2', path: 'v2.md' }])
  assert.equal(published.collaborations.find(c => c.id === id)?.status, 'finished')
  assert.equal(readFileSync(join(author.workspace, 'v1.md'), 'utf8'), first.text)
  assert.equal(readFileSync(join(author.workspace, 'v2.md'), 'utf8'), corrected)
  const copies = (await call(owner, 'backup.list')).result as { name: string }[]
  assert.deepEqual(copies.map(file => file.name), ['v1.md'])
  assert.deepEqual(models, ['report-test'])
})

test('P20 · 归档不停工，结项清单并列协作、周期和未决消息，迟到回执只汇报一次', async t => {
  const { owner, partner, writer, parentId, conversationId, activate, id, connection, arrive, requests, models } = await collaboration(t)
  const root = { conversationId: parentId }
  await activate()
  const checklist = async () => (await call(owner, 'project.checklist', root)).result as CloseItem[]
  const previous = await checklist()
  await call(owner, 'schedule.create', { conversationId, title: '每周复核', assigneeId: writer,
    cadence: 'weekly', firstAt: Date.now() + 86_400_000, timeZone: 'Asia/Shanghai' })
  const messageId = randomUUID()
  connection.hold = messageId
  await call(owner, 'send', { ...root, agentId: writer, text: '复核第三章', requestId: messageId })
  const { data: archived } = await call(owner, 'archive', { ...root, archived: true })
  assert.ok(archived.conversations.find(r => r.id === parentId)?.archived)
  assert.equal(archived.outbox.find(m => m.id === messageId)?.status, 'checking')
  assert.equal(archived.projects.find(p => p.conversationId === conversationId)?.schedules?.[0].status, 'active')
  await assert.rejects(call(owner, 'project.close', { ...root, checklist: previous }), /清单/)
  const items = await checklist()
  assert.ok(items.some(row => row.groupId === parentId && row.kind === 'external' &&
    row.id === 'message:' + messageId && row.action === 'reconcile'))
  assert.ok(items.some(row => row.groupId === conversationId && row.kind === 'periodic' && row.action === 'stop'))
  assert.ok(items.some(row => row.groupId === conversationId && row.kind === 'grant' && row.id === id && row.action === 'revoke'))
  await assert.rejects(call(owner, 'project.close', { ...root, checklist: items.filter(row => row.id !== id) }), /清单/)
  assert.equal((await partner.call('state', {})).data.collaborations.find(c => c.id === id)?.status, 'active')
  const close = { ...root, checklist: items, requestId: randomUUID() }
  const { data, result } = await owner.call('project.close', close)
  assert.deepEqual((await owner.call('project.close', close)).result, result)
  assert.equal(data.projects.find(p => p.conversationId === conversationId)?.schedules?.[0].status, 'stopped')
  const guest = (await partner.call('state', {})).data
  assert.equal(guest.collaborations.find(c => c.id === id)?.status, 'revoked')
  assert.ok(!guest.conversations.some(r => r.id === conversationId))
  await assert.rejects(call(partner, 'open', { conversationId }), /可见范围/)
  await arrive()
  for (let i = 0; i < 2; i++) {
    const { data: refreshed } = await call(owner, 'open', root)
    const project = refreshed.projects.find(p => p.conversationId === parentId)!
    assert.equal(project.status, 'closed')
    assert.deepEqual(project.tasks, [])
    assert.equal(project.events.filter(e => e.text.includes('收到原群消息')).length, 1)
    assert.deepEqual(refreshed.outbox, [])
    assert.equal(refreshed.projects.find(p => p.conversationId === conversationId)?.schedules?.[0].status, 'stopped')
  }
  assert.equal(requests.filter(r => r.action === 'chat.send' && r.clientId === messageId).length, 1)
  assert.deepEqual(models, [])
})

test('P18 / P34 · 工作目录被同名空目录替换时暂停，恢复后新机分开取回正式备份和聊天附件', async t => {
  const { start, requests } = fixture(t)
  const desk = start('author')
  const { workspace, credentials, recoveryKey } = await account(desk, '文件恢复')
  const formula = '项目,计划,实际,差额\n甲,300,315,=C2-B2'
  writeFileSync(join(workspace, '原表.csv'), formula)
  const agentId = (await call(desk, 'agent.create', { name: '小程', role: '编写' })).data.agents[0].id
  const conversationId = (await call(desk, 'create', { kind: 'project', title: '归档测试', agentIds: [agentId] })).data.activeId!
  const steps = ['draft', 'summary'].map(id => ({ id, title: id, assigneeId: agentId }))
  await call(desk, 'project.plan', { conversationId, steps })
  await until(desk, s => s.projects[0].tasks.filter(t => t.status === 'submitted').length === 2, '未收到两项候选')
  const draft = { conversationId, taskId: 'draft', version: 'v1' }
  await call(desk, 'project.accept', draft)
  await call(desk, 'project.deliver', { ...draft, filename: '未备份的草稿.md' })
  const text = '中文稿：收入 315，较计划增加 15。'
  const filename = '中文稿.md'
  const summary = { conversationId, taskId: 'summary' }
  await call(desk, 'project.revise', { ...summary, version: 'v1', text })
  const scope = { ...summary, actorId: agentId }
  const header = (await call(desk, 'temporary.capture', { ...scope, path: '原表.csv',
    from: 1, to: 1, confirmed: true })).result as CopyRef
  await call(desk, 'project.accept', { ...summary, version: 'v2' })
  const deliver = { ...summary, requestId: randomUUID(), version: 'v2', filename, backup: true }
  const original = workspace + '-removed'
  renameSync(workspace, original)
  mkdirSync(workspace)
  const before = requests.length
  await assert.rejects(desk.call('project.deliver', deliver), /介质|工作区|目录/)
  assert.deepEqual(readdirSync(workspace), [])
  assert.equal(readFileSync(join(original, '原表.csv'), 'utf8'), formula)
  assert.ok(!requests.slice(before).some(r => r.action.startsWith('files.')))
  renameSync(workspace, workspace + '-empty')
  renameSync(original, workspace)
  const { result } = await desk.call('project.deliver', deliver)
  assert.equal((result as { backup: string }).backup, 'verified')
  assert.deepEqual((await desk.call('project.deliver', deliver)).result, result)
  const bytes = readFileSync(join(workspace, filename))
  assert.equal(bytes.toString(), text)
  const attachment = { name: '英文稿.txt', base64: Buffer.from('Revenue 315, increase 15.').toString('base64') }
  const { data: sent } = await call(desk, 'send', { conversationId, text: '英文稿仅随消息发送', attachment })
  const file = sent.messages.find(m => m.attachment?.name === attachment.name)!.attachment!
  const peer = start('restored')
  await peer.call('login', credentials)
  await peer.call('unlock', { recoveryKey })
  const { data } = await call(peer, 'open', { conversationId })
  const copies = (await call(peer, 'backup.list')).result as { id: string, name: string, version: string, size: number }[]
  assert.equal(copies.length, 1)
  assert.equal(copies[0].name, filename)
  assert.equal(copies[0].size, bytes.length)
  assert.equal(copies[0].version, createHash('sha256').update(bytes).digest('hex'))
  assert.deepEqual((await call(peer, 'backup.download', { id: copies[0].id })).result, { name: filename, base64: bytes.toString('base64') })
  assert.deepEqual((await call(peer, 'attachment.download', { conversationId, id: file.id })).result, attachment)
  await assert.rejects(call(peer, 'backup.download', { id: file.id }))
  await assert.rejects(call(peer, 'attachment.download', { conversationId, id: copies[0].id }))
  assert.deepEqual(data.messages.flatMap(m => m.attachment ? [m.attachment.name] : []), [attachment.name])
  assert.ok(!JSON.stringify(data).includes('=C2-B2'))
  await transfer(desk, peer, conversationId)
  const ref = { ...scope, id: header.id, version: header.version }
  const partial = (await call(peer, 'temporary.read', ref)).result as CopyResult
  assert.equal(partial.text, '项目,计划,实际,差额')
  const whole = (await call(peer, 'temporary.read', { ...ref, needOriginal: true })).result as CopyResult
  assert.equal(whole.status, 'needs-original')
  assert.equal(whole.text, undefined)
  const range = (await call(peer, 'temporary.coverage', { ...scope, sourceId: header.sourceId,
    version: header.version, from: 1, to: 2 })).result as { complete: boolean, missing: unknown[] }
  assert.equal(range.complete, false)
  assert.deepEqual(range.missing, [{ unit: 'line', from: 2, to: 2 }])
  assert.deepEqual(readdirSync(data.settings!.workspace), [])
})

test('P37 · 仅撤销原设备，原端、受托端和独立只读端均不能替换已验收文件，读授权仍有效', async t => {
  const { cloud, db, home } = fixture(t)
  const devices = ['owner', 'writer', 'tool', 'reader'].map(deviceId => new SyncClient({
    deviceId, masterKey: randomBytes(32), openStore: () => new SqliteStore(), call: cloud.call,
  }))
  t.after(() => { for (const client of devices) client.expire() })
  const [owner, writer, tool, reader] = devices
  const password = randomUUID()
  const { accountId: ownerId, recoveryKey } = await owner.register('文件授权', password)
  for (const client of [writer, tool, reader]) {
    await client.login('文件授权', password)
    await client.unlockHistory(recoveryKey!)
  }
  const { id: projectId } = await owner.call<{ id: string }>('chat.create', { kind: 'project', title: '正式文件' })
  await owner.call('control.acquire', { projectId, confirmed: true, requestId: randomUUID(), expectedFence: 0 })
  const path = 'report.md'
  const folder = join(home, 'official')
  mkdirSync(folder)
  const workspace = new Workspace(owner.store, { ownerId, projectId })
  workspace.bind(folder, ownerId)
  const propose = (taskId: string, content: string) => {
    const candidate = workspace.propose({ path, taskId, authorId: ownerId, content })
    workspace.accept(candidate.id, ownerId, '核对通过')
    workspace.approve(candidate.id, ownerId)
    return candidate.id
  }
  const original = workspace.commit(propose('first', '正式版 315'), ownerId)
  const candidate = propose('next', '新版本 316')
  const scope = { projectId, objectId: path, purpose: 'submit' }
  const grant = { ...scope, expectedRevision: 1, expiresAt: Date.now() + 120_000 }
  await owner.call('control.grant', { ...grant, requestId: 'direct', deviceId: writer.session.deviceId,
    rights: ['write'], delegate: true })
  await writer.call('control.grant', { ...grant, requestId: 'delegated', deviceId: tool.session.deviceId,
    parentId: 'direct', rights: ['write'] })
  await owner.call('control.grant', { ...grant, requestId: 'read-only', deviceId: reader.session.deviceId, rights: ['read'] })
  for (const [client, grantId] of [[writer, 'direct'], [tool, 'delegated']] as const) {
    const result = await client.call<{ allowed: boolean }>('control.checkGrant', { ...scope, grantId, action: 'write' })
    assert.equal(result.allowed, true)
  }
  // Test adapter for the workspace's synchronous policy hook. Revalidate the
  // live device and the entire grant chain, never a cached approval.
  function access(client: SyncClient, grantId: string) {
    const token = client.session.token
    return new Workspace(owner.store, { ownerId, projectId, authorize(request) {
      if (request.path !== path || !['read', 'commit'].includes(request.action)) return false
      const action = request.action === 'read' ? 'read' : 'write'
      const check = handleControl(db, 'control.checkGrant', { ...scope, grantId, action },
        authenticate(db, token)) as { allowed: boolean }
      return check.allowed
    } })
  }
  const old = access(writer, 'direct'), delegated = access(tool, 'delegated'), independent = access(reader, 'read-only')
  const baseline = independent.snapshot(path)
  assert.equal(baseline.version, original.version)
  assert.equal(baseline.content.toString(), '正式版 315')
  await owner.call('auth.revokeDevice', { deviceId: writer.session.deviceId })
  assert.throws(() => old.commit(candidate, ownerId), /AUTH_DEVICE_REVOKED|AUTH_SESSION_INVALID/)
  for (const client of [delegated, independent]) {
    assert.throws(() => client.commit(candidate, ownerId), /CONTROL_GRANT_REVOKED/)
  }
  assert.deepEqual(independent.snapshot(path), baseline)
  assert.deepEqual(readFileSync(join(folder, path)), baseline.content)
  assert.deepEqual(workspace.deliveries().map(d => d.id), [original.id])
  assert.deepEqual(workspace.pending(), [])
})

test('P39 · 任务交接前后，摘录只保留普通校验字段，跨行凭据仅留缺口，检索和日志均无模拟口令', async t => {
  const { start } = fixture(t)
  const owner = start('source')
  const { credentials, recoveryKey, workspace } = await account(owner, '交接核查')
  const agentId = (await call(owner, 'agent.create', { name: '小程', role: '校对' })).data.agents[0].id
  const { data: created } = await call(owner, 'create', { title: '留存范围', kind: 'project', agentIds: [agentId] })
  const conversationId = created.activeId!
  await call(owner, 'send', { conversationId, agentId, text: '准备复核清单' })
  const ready = await until(owner, s => s.projects[0].tasks[0]?.status === 'submitted', '复核任务尚未提交')
  const scope = { conversationId, actorId: agentId, taskId: ready.projects[0].tasks[0].id }
  const checksum = '5cb00e90'.repeat(8)
  const secret = 'fictional-value-for-local-check'
  const take = async (path: string, text: string, from: number, to: number) => {
    writeFileSync(join(workspace, path), text)
    return (await call(owner, 'temporary.capture', { ...scope, path, from, to, confirmed: true })).result as CopyRef
  }
  const mixed = await take('校验.txt', ['password=' + secret, 'checksum=' + checksum, 'password=' + checksum].join('\n'), 1, 3)
  const restricted = await take('跨行.txt', 'token=\n' + secret, 2, 2)
  async function verify(client: Session) {
    const read = async (copy: CopyRef) =>
      (await call(client, 'temporary.read', { ...scope, id: copy.id, version: copy.version })).result as CopyResult
    const safe = await read(mixed)
    assert.equal(safe.coverage, 'partial')
    assert.equal(safe.text, 'password=[已隐去]\nchecksum=' + checksum + '\npassword=[已隐去]')
    const hidden = await read(restricted)
    assert.equal(hidden.status, 'restricted')
    assert.equal(hidden.text, undefined)
    assert.ok(hidden.gaps?.length)
    const page = async (query: string) =>
      ((await call(client, 'temporary.page', { ...scope, query })).result as { items: CopyRef[] }).items
    assert.deepEqual(await page(secret), [])
    assert.deepEqual((await page(checksum)).map(c => c.id), [mixed.id])
    const { data, result } = await call(client, 'records.export', { query: '' })
    assert.ok(!JSON.stringify([safe, hidden, data, result]).includes(secret))
  }
  await verify(owner)
  const peer = start('successor')
  await peer.call('login', credentials)
  await peer.call('unlock', { recoveryKey })
  await transfer(owner, peer, conversationId)
  await verify(peer)
  await assert.rejects(call(owner, 'temporary.read', { ...scope, id: mixed.id, version: mixed.version }))
})
