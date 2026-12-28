import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const modelId = 'proof-v3'
const materialVersion = 'excerpt-v2'
const text = '只核对 Revenue 73641。'
const answer = '核对结果 73641 一致。'
const privateNote = '内部底稿 92583，不能交给付款设备。'
function disclosed(value: unknown) {
  const encoded = JSON.stringify(value)
  return [text, answer, privateNote].some(s => encoded.includes(s))
}

// Check every cloud write, including transient rows that a later ACK would delete.
class ObservedStore extends SqliteStore {
  readonly leaks = new Set<string>()
  override set<T>(bucket: string, id: string, value: T) {
    if (disclosed([bucket, id, value])) this.leaks.add(bucket)
    super.set(bucket, id, value)
  }
}

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, reason: string) {
  const end = performance.now() + 20_000
  do {
    const value = await read()
    if (ready(value)) return value
    await delay(60)
  } while (performance.now() < end)
  assert.fail(reason)
}

type Fault = 'race' | 'withdraw' | 'disconnect' | 'chat.queueRelay' | 'chat.claimRelay' | 'chat.completeRelay'

async function setup(t: TestContext, fault?: Fault) {
  const home = mkdtempDisposableSync(join(tmpdir(), 'p31-relay-'))
  const db = new ObservedStore(join(home.path, 'cloud.sqlite'))
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const sessions = new Set<Session>()
  const unexpected = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
  const calls: { device: string; url: string; body: string; authenticated: boolean }[] = []
  const actions: string[] = []
  const winners: string[] = []
  const denied: string[] = []
  const leases: { action: string; fence: number; expiresAt: number }[] = []
  const contenders = new Set<string>()
  const barrier = Promise.withResolvers<void>()
  let queued = false, completed = false, lost = false
  t.after(async () => {
    barrier.resolve()
    for (const session of sessions) await session.close()
    db.close()
    home.remove()
    assert.equal(unexpected.mock.callCount(), 0)
    assert.ok(!actions.some(a => a.endsWith('/control.prepare') || a.endsWith('/control.release')))
    assert.deepEqual([...db.leaks], [], '服务请求、响应或存储中出现明文')
  })

  async function device(name: string, primary?: { username: string; password: string; recoveryKey: string }) {
    const { username, password } = primary ?? { username: name, password: randomUUID() }
    function connect() {
      const config = installation(join(home.path, name), 'embedded')
      config.modelPort = { fetch: async (url, init) => {
        const request = new Request(url, init)
        calls.push({ device: name, url: request.url, body: await request.text(),
          authenticated: request.headers.has('authorization') || request.headers.has('cookie') })
        if (fault === 'disconnect') throw new Error('Model transport closed after request')
        return Response.json({ choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] })
      } }
      const embedded: Cloud = { ...cloud, async call(action, input, token) {
        actions.push(name + '/' + action)
        if (action === 'control.prepare' || action === 'control.release') throw new Error('Unexpected outbound operation')
        if (action === 'chat.claimRelay' && fault === 'race') {
          // Both devices must have observed the same unclaimed item before either transaction starts.
          contenders.add(name)
          if (contenders.size === 2) barrier.resolve()
          await barrier.promise
        }
        if (action === 'chat.claimRelay' && fault === 'withdraw') await barrier.promise
        const result = await cloud.call(action, input, token)
        if (name === 'reviewer' && input.agentId && (action === 'control.acquire' || action === 'control.renew')) {
          const { fence, expiresAt } = result as { fence: number; expiresAt: number }
          leases.push({ action, fence, expiresAt })
        }
        if (action.startsWith('chat.') && disclosed([input, result])) db.leaks.add(action)
        if (action === 'chat.queueRelay' && (result as Input).queued === true) queued = true
        if (action === 'chat.claimRelay' && (result as Input).claimed === true) winners.push(name)
        if (action === 'chat.claimRelay' && (result as Input).claimed === false) denied.push(name)
        if (action === 'chat.completeRelay' && (result as Input).completed === true) completed = true
        // The database commit and notification both precede the injected transport failure.
        if (!lost && action === fault && (action === 'chat.queueRelay' ? queued :
          action === 'chat.claimRelay' ? winners.length > 0 : completed)) {
          lost = true
          throw new Error('CLOUD_RESULT_UNKNOWN')
        }
        return result
      } }
      const s = new Session(config, embedded)
      sessions.add(s)
      return s
    }
    let session = connect()
    const call = async (action: string, input: Input = {}) =>
      (await session.call(action, { requestId: randomUUID(), ...input })).data
    const initial = await session.call(primary ? 'login' : 'register', { username, password })
    const { accountId, deviceId } = initial.data.session!
    const recoveryKey = primary?.recoveryKey ?? (initial.result as { recoveryKey: string }).recoveryKey
    const state = primary ? await call('unlock', { recoveryKey }) : initial.data
    assert.ok(state.devices.some(d => d.id === deviceId && d.trusted && d.current))
    const configure = (model: string, path = name) => call('settings.save', { settings: {
      ...state.settings, model: { provider: 'local', endpoint: 'http://127.0.0.1/' + path + '/v1',
        model, roles: ['chat'], effort: 'default' },
    } })
    await configure(modelId)
    async function close() {
      if (sessions.delete(session)) await session.close()
    }
    async function restart() {
      await close()
      session = connect()
      const reopened = await call('login', { username, password })
      assert.equal(reopened.session?.deviceId, deviceId)
      return reopened
    }
    return { call, configure, close, restart, accountId, deviceId, credentials: { username, password, recoveryKey } }
  }

  const owner = await device('owner')
  const reviewer = await device('reviewer')
  const a = await device('payerA')
  const b = await device('payerB', a.credentials)
  assert.equal(a.accountId, b.accountId)
  assert.notEqual(a.deviceId, b.deviceId)
  for (const peer of [reviewer, a]) {
    await owner.call('friend.request', { username: peer.credentials.username })
    const request = (await peer.call('state')).requests.find(r => r.from.accountId === owner.accountId)!
    await peer.call('friend.respond', { requestId: request.id, accept: true })
  }
  const roster = await reviewer.call('agent.create', { name: '小林', role: '校对', shared: true })
  const agentId = roster.agents.find(r => r.name === '小林' && r.ownerId === reviewer.accountId)!.id
  const parentId = (await owner.call('create', { kind: 'project', title: '年报' })).activeId!
  const conversationId = (await owner.call('create', { kind: 'task', title: '校对', parentId })).activeId!
  const room = { conversationId }
  await owner.call('send', { ...room, text: privateNote })
  const taskId = 'proofread', payerId = a.accountId
  const offered = await owner.call('collaboration.request', { ...room, agentId, taskId, modelId, materialVersion,
    payerId, expiresAt: Date.now() + 3_600_000, duration: 'once' })
  const id = offered.collaborations.find(g => g.taskId === taskId)!.id
  await owner.call('collaboration.authorize', { id, approvals: { invite: true, materials: true, memoryHistory: true } })
  await reviewer.call('collaboration.authorize', { id, approvals: { cooperate: true } })
  await a.call('collaboration.authorize', { id, approvals: { payment: true } })
  await owner.call('collaboration.activate', { id })
  const permit = { id, allow: true, modelId, materialVersion }
  const assignment = { ...room, agentId, text, relayDisclosure: { grantId: id, payerId, modelId, materialVersion, text } }
  const enabled = (s: AppState) => !!s.relayEnabled?.includes(id)
  const job = () => db.get<{ messageId: string; status: string; holder?: { deviceId: string }; answer?: unknown }>(
    'chat.relayJobs', id)
  const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)?.tasks.find(r => r.id === taskId)
  const read = () => owner.call('open', room)
  const dispatch = async () => {
    const sent = await owner.call('send', assignment)
    const request = sent.messages.findLast(m => m.text === text)!
    assert.ok(request.id)
    await eventually(() => reviewer.call('open', room), () => queued, '受托端未确认原派工并提交代发单')
    const claims = db.list<Input>('chat.partners')
    assert.equal(claims.length, 1)
    assert.equal(claims[0].messageId, request.id)
    assert.equal(claims[0].deviceId, reviewer.deviceId)
    assert.equal(claims[0].payerId, payerId)
    assert.equal(job()?.messageId, request.id)
    return request.id
  }
  const submitted = async (messageId: string) => {
    const s = await eventually(async () => {
      await Promise.all([a.call('state'), b.call('state'), reviewer.call('state')])
      return read()
    }, state => task(state)?.status === 'submitted', '未收到代发结果')
    assert.equal(task(s)?.text, answer)
    const replies = s.messages.filter(m => m.replyTo === messageId)
    assert.equal(replies.length, 1)
    assert.equal(replies[0].agentId, agentId)
    assert.equal(replies[0].senderId, reviewer.accountId)
    assert.equal(db.list<Input>('chat.partners')[0].replyId, replies[0].id)
    assert.equal(actions.filter(a => a === 'reviewer/chat.claimPartner').length, 1)
    assert.equal(actions.filter(a => a === 'reviewer/chat.send').length, 1)
    assert.equal(completed, true)
    assert.equal(calls.length, 1)
    const call = calls[0]
    assert.deepEqual(winners, [call.device])
    assert.match(call.device, /^payer[AB]$/)
    assert.equal(job()?.status, 'delivered')
    assert.equal(job()?.answer, undefined)
    assert.equal(job()?.holder?.deviceId, call.device === 'payerA' ? a.deviceId : b.deviceId)
    assert.equal(call.authenticated, false)
    const body = JSON.parse(call.body)
    assert.equal(body.model, modelId)
    assert.deepEqual(body.messages.filter((m: Input) => m.role === 'user'), [{ role: 'user', content: text }])
    assert.deepEqual(body.messages.map((m: Input) => m.role), ['system', 'user'])
    assert.ok(!call.body.includes(privateNote))
    assert.ok(!body.tools?.length)
    for (const payer of [a, b]) {
      await assert.rejects(payer.call('open', room), /可见范围/)
      const state = await payer.call('state')
      assert.ok(!state.conversations.some(c => c.id === conversationId))
      assert.equal(disclosed(state), false)
    }
    return call
  }
  const untilLost = () => eventually(() => a.call('state'), () => lost, '未触发提交后丢失回执')
  return { owner, reviewer, a, b, permit, assignment, enabled, job, task, read, dispatch, submitted, untilLost,
    calls, actions, leases, winners, denied, contenders, release: barrier.resolve }
}

test('P31 · 付款授权不自动启用设备，版本、披露原文和本机模型都须吻合', async t => {
  const f = await setup(t)
  const { owner, reviewer, a, b, permit, assignment, enabled } = f
  for (const device of [owner, reviewer]) await assert.rejects(device.call('collaboration.relay', permit), /付款授权/)
  await assert.rejects(a.call('collaboration.relay', { ...permit, materialVersion: 'expired' }), /资料版本/)
  await assert.rejects(owner.call('send', { ...assignment, text: '已改写的摘录' }), /披露/)
  await b.configure('other-model')
  await assert.rejects(b.call('collaboration.relay', permit), /模型/)
  const request = await f.dispatch()
  for (const device of [a, b]) assert.equal(enabled(await device.restart()), false)
  assert.equal(f.task(await f.read()), undefined)
  assert.equal(f.job()?.status, 'waiting')
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.winners, [])
  assert.ok(enabled(await a.call('collaboration.relay', permit)))
  assert.equal((await f.submitted(request)).url, 'http://127.0.0.1/payerA/v1/chat/completions')
})

test('P31 · 付款端改用同名模型的另一地址，旧批准失效，重新批准后只处理原单', async t => {
  const f = await setup(t)
  const initial = await f.a.call('collaboration.relay', f.permit)
  assert.ok(initial.relayApproved?.includes(f.permit.id))
  assert.ok(f.enabled(initial))
  const changed = await f.a.configure(modelId, 'new-address')
  assert.ok(changed.relayApproved?.includes(f.permit.id))
  assert.equal(f.enabled(changed), false)
  const request = await f.dispatch()
  const restored = await f.a.restart()
  assert.ok(restored.relayApproved?.includes(f.permit.id))
  assert.equal(f.enabled(restored), false)
  assert.equal(f.enabled(await f.b.call('state')), false)
  assert.equal(f.job()?.status, 'waiting')
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.winners, [])
  const removed = await f.a.call('collaboration.relay', { ...f.permit, allow: false })
  assert.equal(removed.relayApproved?.includes(f.permit.id), false)
  assert.equal(f.enabled(removed), false)
  await f.a.call('collaboration.relay', f.permit)
  assert.equal((await f.submitted(request)).url, 'http://127.0.0.1/new-address/v1/chat/completions')
})

test('P31 · 未批准披露的原派工保持等待，重发同一句并明确披露后只受理新消息', async t => {
  const f = await setup(t)
  await f.a.call('collaboration.relay', f.permit)
  const { conversationId, agentId } = f.assignment
  const first = await f.owner.call('send', { conversationId, agentId, text })
  const oldId = first.messages.find(m => m.text === text)!.id
  await eventually(() => f.reviewer.call('open', { conversationId }), state =>
    state.records.some(r => r.action === '受托智能体' && r.scopeId === conversationId && r.status.includes('披露')),
  '未提示原派工方补充披露许可')
  assert.equal(f.job(), undefined)
  assert.ok(!f.actions.includes('reviewer/chat.claimPartner'))
  assert.deepEqual(f.calls, [])
  const newId = await f.dispatch()
  assert.notEqual(newId, oldId)
  assert.equal((await f.submitted(newId)).device, 'payerA')
  const final = await f.read()
  assert.deepEqual(final.messages.filter(m => m.text === text).map(m => m.id), [oldId, newId])
  assert.ok(!final.messages.some(m => m.replyTo === oldId))
})

test('P31 · 已批准的 A 离线，B 不能代领，受托设备重开后等到 A 上线再完成原单', async t => {
  const f = await setup(t)
  assert.ok(f.enabled(await f.a.call('collaboration.relay', f.permit)))
  await f.a.close()
  const request = await f.dispatch()
  await f.reviewer.restart()
  assert.equal(f.enabled(await f.b.restart()), false)
  assert.equal(f.task(await f.read()), undefined)
  assert.equal(f.job()?.status, 'waiting')
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.winners, [])
  await f.a.restart()
  assert.equal((await f.submitted(request)).device, 'payerA')
})

test('P31 · 付款设备离线六分钟，在线受托设备续原租约，代次和认领不变', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const f = await setup(t)
  await f.a.call('collaboration.relay', f.permit)
  await f.a.close()
  const request = await f.dispatch()
  const original = f.leases[0]
  assert.equal(original.action, 'control.acquire')
  assert.ok(original.fence > 0 && original.expiresAt > now)
  for (let step = 1; step <= 3; step++) {
    now += 120_000
    await f.read()
    await eventually(() => f.reviewer.call('open', { conversationId: f.assignment.conversationId }),
      () => f.leases.length > step, '受托端未续原租约')
    assert.equal(f.leases[step].action, 'control.renew')
    assert.equal(f.leases[step].fence, original.fence)
    assert.ok(f.leases[step].expiresAt > f.leases[step - 1].expiresAt)
    assert.equal(f.job()?.status, 'waiting')
    assert.deepEqual(f.calls, [])
  }
  assert.ok(now > original.expiresAt)
  await f.a.restart()
  assert.equal((await f.submitted(request)).device, 'payerA')
  assert.equal(f.leases.filter(row => row.action === 'control.acquire').length, 1)
  assert.ok(f.leases.every(row => row.fence === original.fence))
})

test('P31 · 双付款设备同时认领，只有事务胜出的一端获准调用一次', async t => {
  const f = await setup(t, 'race')
  for (const payer of [f.a, f.b]) assert.ok(f.enabled(await payer.call('collaboration.relay', f.permit)))
  const request = await f.dispatch()
  const call = await f.submitted(request)
  assert.deepEqual(f.contenders, new Set(['payerA', 'payerB']))
  assert.deepEqual(f.denied, [call.device === 'payerA' ? 'payerB' : 'payerA'])
  assert.equal(call.url, 'http://127.0.0.1/' + call.device + '/v1/chat/completions')
})

test('P31 · 本机取消早于认领提交，明确拒绝后可重新批准仍未放行的原单', async t => {
  const f = await setup(t, 'withdraw')
  await f.a.call('collaboration.relay', f.permit)
  const request = await f.dispatch()
  await eventually(() => f.a.call('state'), () => f.actions.includes('payerA/chat.claimRelay'), '未进入认领')
  assert.equal(f.enabled(await f.a.call('collaboration.relay', { ...f.permit, allow: false })), false)
  f.release()
  await eventually(() => f.a.call('state'), () => f.denied.length > 0, '已取消的设备未被拒绝')
  assert.equal(f.job()?.status, 'waiting')
  assert.equal(f.job()?.holder, undefined)
  assert.deepEqual(f.calls, [])
  assert.ok(f.enabled(await f.a.call('collaboration.relay', f.permit)))
  assert.equal((await f.submitted(request)).device, 'payerA')
  assert.deepEqual(f.denied, ['payerA'])
})

test('P31 · 受托设备丢失已入队回执，重开只读原单不重复入队', async t => {
  const f = await setup(t, 'chat.queueRelay')
  const request = await f.dispatch()
  await f.untilLost()
  await f.reviewer.restart()
  await f.a.call('collaboration.relay', f.permit)
  assert.equal((await f.submitted(request)).device, 'payerA')
  assert.equal(f.actions.filter(a => a === 'reviewer/chat.queueRelay').length, 1)
})

test('P31 · 付款认领已提交但回执丢失，重开和另一台设备均不能再次放行', async t => {
  const f = await setup(t, 'chat.claimRelay')
  await f.a.call('collaboration.relay', f.permit)
  assert.ok(f.enabled(await f.b.call('collaboration.relay', f.permit)))
  await f.b.close()
  await f.dispatch()
  await f.untilLost()
  await f.a.restart()
  await f.reviewer.restart()
  assert.ok(f.enabled(await f.b.restart()))
  assert.equal(f.job()?.status, 'unknown')
  assert.equal(f.job()?.holder?.deviceId, f.a.deviceId)
  assert.equal(f.actions.filter(a => a.endsWith('/chat.claimRelay')).length, 1)
  assert.deepEqual(f.winners, ['payerA'])
  assert.deepEqual(f.calls, [])
  assert.equal(f.task(await f.read()), undefined)
  assert.ok(!f.actions.includes('reviewer/chat.send'))
  assert.equal(f.actions.filter(a => a === 'reviewer/chat.claimPartner').length, 1)
})

test('P31 · 付款回信已提交但回执丢失，重开只核对同一份候选', async t => {
  const f = await setup(t, 'chat.completeRelay')
  await f.a.call('collaboration.relay', f.permit)
  const request = await f.dispatch()
  await f.untilLost()
  await f.a.restart()
  await f.reviewer.restart()
  assert.equal((await f.submitted(request)).device, 'payerA')
  assert.equal(f.actions.filter(a => a === 'payerA/chat.completeRelay').length, 1)
})

test('P31 · 代发模型已读请求后断流，付款设备和受托设备重开都不补发', async t => {
  const f = await setup(t, 'disconnect')
  await f.a.call('collaboration.relay', f.permit)
  const request = await f.dispatch()
  await eventually(() => f.a.call('state'), () => f.job()?.status === 'unknown', '断流后未保留未知结果')
  await f.a.restart()
  await f.reviewer.restart()
  await f.b.call('collaboration.relay', f.permit)
  await f.b.restart()
  assert.equal(f.job()?.messageId, request)
  assert.equal(f.job()?.status, 'unknown')
  assert.deepEqual(f.winners, ['payerA'])
  assert.deepEqual(f.calls.map(c => c.device), ['payerA'])
  assert.equal(f.task(await f.read()), undefined)
  assert.ok(!f.actions.some(a => a.endsWith('/chat.completeRelay') || a === 'reviewer/chat.send'))
})
