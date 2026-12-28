import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const excerpt = '校对获准摘录。Revenue was 482.'
const answer = '校对完毕，数字 482 与摘录一致。'
const privateNote = '原稿内部备注 91837'

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, reason: string) {
  const deadline = performance.now() + 15_000
  do {
    const value = await read()
    if (ready(value)) return value
    await delay(25)
  } while (performance.now() < deadline)
  assert.fail(reason)
}

// Exercise real host sessions and embedded cloud transactions. Only the model
// transport is synthetic. An injected lost receipt occurs AFTER cloud commit.
async function fixture(t: TestContext, options: { lose?: 'chat.claimPartner' | 'chat.send'; hold?: boolean } = {}) {
  const cache = join(process.cwd(), '.cache')
  mkdirSync(cache, { recursive: true })
  const home = mkdtempDisposableSync(join(cache, 'p31-routing-'))
  const db = new SqliteStore(join(home.path, 'cloud.sqlite'))
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const sessions = new Set<Session>()
  const calls: { device: string; path: string; model: string; body: string; signal: AbortSignal; authenticated: boolean }[] = []
  const unexpected = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
  const actions: string[] = []
  const checks: boolean[] = []
  const release = Promise.withResolvers<void>()
  if (!options.hold) release.resolve()
  let lost = false
  t.after(async () => {
    release.resolve()
    for (const session of sessions) await session.close()
    db.close()
    home.remove()
    assert.equal(lost, !!options.lose)
    assert.equal(unexpected.mock.callCount(), 0)
    assert.ok(!actions.some(a => a.endsWith('control.prepare') || a.endsWith('control.release')))
  })
  async function device(name: string, primary?: { username: string; password: string; recoveryKey: string }) {
    const { username, password } = primary ?? { username: name, password: randomUUID() }
    const endpoint = 'http://127.0.0.1/' + name + '/v1'
    function connect() {
      const config = installation(join(home.path, name), 'embedded')
      config.modelPort = { fetch: async (url, init) => {
        const req = new Request(url, init)
        const body = await req.text()
        calls.push({ device: name, path: new URL(req.url).pathname, model: JSON.parse(body).model, body,
          signal: req.signal, authenticated: req.headers.has('authorization') || req.headers.has('cookie') })
        await release.promise
        const chunk = JSON.stringify({ choices: [{ delta: { content: answer }, finish_reason: 'stop' }] })
        return new Response('data: ' + chunk + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      } }
      const embedded: Cloud = { ...cloud, async call(action, input, token) {
        actions.push(name + '/' + action)
        if (action === 'control.prepare' || action === 'control.release') throw new Error('Unexpected outbound operation')
        const response = await cloud.call(action, input, token)
        if (name === 'reviewer' && action === 'chat.checkPartner') checks.push((response as { valid: boolean }).valid)
        if (!lost && name === 'reviewer' && action === options.lose) {
          lost = true
          throw new Error('CLOUD_RESULT_UNKNOWN')
        }
        return response
      } }
      const session = new Session(config, embedded)
      sessions.add(session)
      return session
    }
    let session = connect()
    const call = async (action: string, input: Input = {}) =>
      (await session.call(action, { requestId: randomUUID(), ...input })).data
    const initial = await session.call(primary ? 'login' : 'register', { username, password })
    const { accountId, deviceId } = initial.data.session!
    const recoveryKey = primary?.recoveryKey ?? (initial.result as { recoveryKey: string }).recoveryKey
    const state = primary ? await call('unlock', { recoveryKey }) : initial.data
    assert.ok(state.devices.some(d => d.id === deviceId && d.current && d.trusted))
    await call('settings.save', { settings: { ...state.settings, model: {
      provider: 'local', endpoint, model: 'proof', roles: ['chat'], effort: 'default',
    } } })
    async function close() {
      if (sessions.delete(session)) await session.close()
    }
    async function restart() {
      await close()
      session = connect()
      const state = await call('login', { username, password })
      assert.equal(state.session?.deviceId, deviceId)
      assert.equal(state.settings?.model.endpoint, endpoint)
      return state
    }
    return { call, close, restart, accountId, deviceId, credentials: { username, password, recoveryKey } }
  }
  const owner = await device('owner')
  const reviewer = await device('reviewer')
  const payerA = await device('payerA')
  const payerB = await device('payerB', payerA.credentials)
  assert.equal(payerA.accountId, payerB.accountId)
  assert.notEqual(payerA.deviceId, payerB.deviceId)
  for (const friend of [reviewer, payerA]) {
    await owner.call('friend.request', { username: friend.credentials.username })
    const request = (await friend.call('state')).requests.find(r => r.from.accountId === owner.accountId)!
    await friend.call('friend.respond', { requestId: request.id, accept: true })
  }
  const created = await reviewer.call('agent.create', { name: '小林', role: '校对', shared: true })
  const agentId = created.agents.find(a => a.name === '小林' && a.ownerId === reviewer.accountId)!.id
  const parentId = (await owner.call('create', { kind: 'project', title: '年报' })).activeId!
  const conversationId = (await owner.call('create', { kind: 'task', parentId, title: '核对摘录' })).activeId!
  const room = { conversationId }
  await owner.call('send', { ...room, text: privateNote })
  const terms = { ...room, agentId, taskId: 'proofread', materialVersion: 'excerpt-v1', modelId: 'proof',
    payerId: payerA.accountId, expiresAt: Date.now() + 3_600_000, duration: 'once' }
  const requested = await owner.call('collaboration.request', terms)
  const id = requested.collaborations.find(row => row.taskId === terms.taskId)!.id
  const grant = (state: AppState) => state.collaborations.find(row => row.id === id)!
  await owner.call('collaboration.authorize', { id, approvals: { invite: true, materials: true, memoryHistory: true } })
  await reviewer.call('collaboration.authorize', { id, approvals: { cooperate: true } })
  await payerA.call('collaboration.authorize', { id, approvals: { payment: true } })
  await owner.call('collaboration.activate', { id })
  for (const payer of [payerA, payerB]) {
    const state = await payer.call('state')
    assert.equal(grant(state).status, 'active')
    assert.equal(grant(state).approvals.payment, true)
    assert.ok(!state.relayEnabled?.includes(id))
    await assert.rejects(payer.call('open', room), /可见范围/)
  }
  await payerA.close()
  const { modelId, materialVersion, payerId } = terms
  const enabled = await payerB.call('collaboration.relay', { id, allow: true, modelId, materialVersion })
  assert.ok(enabled.relayEnabled?.includes(id))
  await assert.rejects(payerB.call('open', room), /可见范围/)
  const dispatch = async () => {
    const sent = await owner.call('send', { ...room, agentId, text: excerpt,
      relayDisclosure: { grantId: id, materialVersion, payerId, modelId, text: excerpt } })
    const messageId = sent.messages.find(m => m.text === excerpt)!.id
    const received = await reviewer.call('open', room)
    assert.equal(received.messages.some(m => m.text === privateNote), false)
    assert.ok(received.messages.some(m => m.id === messageId && m.text === excerpt))
    return messageId
  }
  const claim = (messageId: string) => {
    const rows = db.list<Input>('chat.partners')
    assert.equal(rows.length, 1)
    const row = rows[0]
    assert.equal(row.messageId, messageId)
    assert.equal(row.grantId, id)
    assert.equal(row.accountId, reviewer.accountId)
    assert.equal(row.deviceId, reviewer.deviceId)
    for (const key of ['agentId', 'taskId', 'materialVersion', 'payerId', 'modelId'] as const) {
      assert.equal(row[key], terms[key])
    }
    return row
  }
  const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)!.tasks.find(r => r.id === terms.taskId)
  const read = () => owner.call('open', room)
  const checkInvocation = () => {
    // Only B has opted in for this grant. Inspect the actual port as well as the endpoint.
    assert.equal(calls.length, 1)
    assert.deepEqual(actions.filter(a => a.endsWith('/chat.claimRelay')), ['payerB/chat.claimRelay'])
    const { device, path, model, body } = calls[0]
    t.diagnostic('付款账号有设备 payerA、payerB。本次模拟请求由 ' + device + ' 发往 ' + path)
    assert.equal(device, 'payerB')
    assert.equal(path, '/payerB/v1/chat/completions')
    assert.equal(model, terms.modelId)
    assert.equal(calls[0].authenticated, false)
    assert.ok(body.includes(excerpt))
    assert.ok(!body.includes(privateNote))
  }
  return { owner, payerA, payerB, reviewer, room, id, grant, dispatch, claim, task, read, actions, calls, checks,
    checkInvocation, release: release.resolve }
}

test('P31 · 付款 A 批准后离线，B 单独同意代发。受托端提交后回执丢失，重开只核对同一候选', async t => {
  const f = await fixture(t, { lose: 'chat.send' })
  const messageId = await f.dispatch()
  const submitted = await until(f.read, state => f.task(state)?.status === 'submitted', '未收到校对候选')
  const row = f.task(submitted)!
  assert.equal(row.text, answer)
  assert.ok(row.version)
  const replies = submitted.messages.filter(m => m.replyTo === messageId)
  assert.equal(replies.length, 1)
  assert.equal(f.claim(messageId).replyId, replies[0].id)
  await f.reviewer.restart()
  assert.deepEqual((await f.reviewer.call('open', f.room)).outbox, [])
  await f.owner.call('project.accept', { ...f.room, taskId: row.id, version: row.version })
  assert.equal(f.task(await f.read())?.status, 'accepted')
  for (const payer of [f.payerA, f.payerB]) {
    const state = await payer.restart()
    assert.equal(f.grant(state).status, 'finished')
    assert.ok(!state.conversations.some(r => r.id === f.room.conversationId))
  }
  assert.equal(f.actions.filter(a => a === 'reviewer/chat.send').length, 1)
  assert.equal(f.actions.filter(a => a === 'reviewer/chat.claimPartner').length, 1)
  f.checkInvocation()
})

test('P31 · 已授权后两台付款设备均离线，受托认领已提交但回执丢失，重开仍待核对', async t => {
  const f = await fixture(t, { lose: 'chat.claimPartner' })
  await f.payerB.close()
  const messageId = await f.dispatch()
  const waiting = (state: AppState) => state.records.some(r => r.action === '受托智能体' &&
    r.scopeId === f.room.conversationId && r.status.includes('待核对'))
  await until(() => f.reviewer.call('state'), waiting, '未显示认领待核对')
  assert.equal(f.claim(messageId).replyId, undefined)
  assert.equal(f.grant(await f.payerB.restart()).status, 'active')
  await f.reviewer.restart()
  assert.ok(waiting(await f.reviewer.call('open', f.room)))
  assert.equal(f.task(await f.read()), undefined)
  assert.equal(f.actions.filter(a => a === 'reviewer/chat.claimPartner').length, 1)
  assert.ok(!f.actions.some(a => a.endsWith('/chat.queueRelay') || a.endsWith('/chat.claimRelay')))
  assert.deepEqual(f.calls, [])
  assert.equal(f.grant(await f.payerB.call('collaboration.revoke', { id: f.id })).status, 'revoked')
})

test('P31 · 付款 A 授权，调用在途时付款 B 撤销，迟到答复不交付，重开不重复调用', async t => {
  const f = await fixture(t, { hold: true })
  const messageId = await f.dispatch()
  await until(async () => f.calls.length, count => count > 0, '模型未收到校对请求')
  assert.deepEqual(f.checks, [true])
  assert.equal(f.claim(messageId).replyId, undefined)
  assert.equal(f.grant(await f.payerB.call('collaboration.revoke', { id: f.id })).status, 'revoked')
  f.release()
  await until(async () => f.checks.length, count => count > 1, '未复核迟到答复')
  assert.deepEqual(f.checks, [true, false])
  await f.reviewer.restart()
  await assert.rejects(f.reviewer.call('open', f.room), /可见范围/)
  assert.equal(f.grant(await f.payerA.restart()).status, 'revoked')
  const final = await f.read()
  assert.equal(f.task(final), undefined)
  assert.ok(!final.messages.some(m => m.replyTo === messageId))
  assert.equal(f.claim(messageId).replyId, undefined)
  assert.ok(!f.actions.includes('reviewer/chat.send'))
  f.checkInvocation()
})

test('P31 · 两台付款设备都离线，重开受托端仍等待，获准的 B 恢复后沿用原认领只调用一次', async t => {
  const f = await fixture(t)
  await f.payerB.close()
  const messageId = await f.dispatch()
  const waiting = (s: AppState) => s.records.some(r => r.action === '受托智能体' &&
    r.scopeId === f.room.conversationId && r.status.includes('等待') && r.status.includes('付款'))
  await until(() => f.reviewer.call('state'), waiting, '未显示等待付款设备')
  assert.equal(f.claim(messageId).replyId, undefined)
  await f.reviewer.restart()
  assert.ok(waiting(await f.reviewer.call('open', f.room)))
  assert.equal(f.task(await f.read()), undefined)
  assert.ok(!f.actions.includes('reviewer/chat.send'))
  assert.ok(!f.actions.some(a => a.endsWith('/chat.claimRelay')))
  assert.deepEqual(f.calls, [])
  assert.equal(f.grant(await f.payerB.restart()).status, 'active')
  const submitted = await until(f.read, s => f.task(s)?.status === 'submitted', '付款端重开未补交候选')
  assert.equal(f.task(submitted)?.text, answer)
  const replies = submitted.messages.filter(m => m.replyTo === messageId)
  assert.equal(replies.length, 1)
  assert.equal(f.claim(messageId).replyId, replies[0].id)
  assert.equal(f.actions.filter(a => a === 'reviewer/chat.claimPartner').length, 1)
  assert.equal(f.actions.filter(a => a === 'reviewer/chat.send').length, 1)
  f.checkInvocation()
})

test('P31 · 获准的付款设备 B 在生成中关闭，重开后只核对原请求，不重发', async t => {
  const f = await fixture(t, { hold: true })
  const messageId = await f.dispatch()
  await until(async () => f.calls.length, count => count > 0, '未观察到模型请求')
  assert.equal(f.claim(messageId).replyId, undefined)
  const closing = f.payerB.close()
  f.release()
  await closing
  assert.equal(f.calls[0].signal.aborted, true)
  await f.reviewer.restart()
  const resumed = await until(() => f.reviewer.call('open', f.room), state => state.records.some(r =>
    r.action === '受托智能体' && r.scopeId === f.room.conversationId && r.status.includes('待核对') &&
    r.status.includes('未重复调用或交付')), '重开后未显示代发中断待核对')
  assert.equal(f.grant(resumed).status, 'active')
  assert.deepEqual(resumed.outbox, [])
  const status = resumed.records.filter(r => r.action === '受托智能体' && r.scopeId === f.room.conversationId)
  t.diagnostic('受托端重开后的工作记录为 ' + (status.map(r => r.status).join('，') || '空'))
  assert.equal(f.grant(await f.payerB.restart()).status, 'active')
  assert.equal(f.task(await f.read()), undefined)
  assert.equal(f.claim(messageId).replyId, undefined)
  assert.equal(f.actions.filter(a => a === 'reviewer/chat.claimPartner').length, 1)
  assert.ok(!f.actions.includes('reviewer/chat.send'))
  f.checkInvocation()
})
