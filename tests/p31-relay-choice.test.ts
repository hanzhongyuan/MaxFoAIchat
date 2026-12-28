import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import type { RelayWire } from '../src/cloud/chat/relay-contract.ts'
import { validateSettings } from '../src/host/config.ts'
import { PayerRelays } from '../src/host/relay.ts'
import { Rooms } from '../src/host/rooms.ts'
import type { Input, ModelSettings } from '../src/shared/api.ts'
import { answer, excerpt, fixture } from './p31-relay-fixture.ts'

type Pause = 'chat.claimRelay' | 'chat.checkRelay' | 'model'

async function setup(t: TestContext, pause?: Pause) {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
  const { requester, payer, reviewer, room, grant, data, db } = await fixture(t)
  const { id, modelId, materialVersion, agentId } = grant
  const rooms = new Rooms(payer, await payer.refresh(), randomBytes(32))
  const sync = async () => rooms.update(await payer.refresh())
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  async function hold(point: string) {
    if (point !== pause) return
    reached.resolve()
    await release.promise
  }
  const actions: string[] = []
  const call = payer.call
  t.mock.method(payer, 'call', async <T = unknown>(action: string, input: Input = {}) => {
    const result = await call<T>(action, input)
    actions.push(action)
    // Pause only the receipt, after the real embedded service has committed.
    await hold(action)
    return result
  })
  const requests: Request[] = []
  function settings(model: string | undefined, effort: ModelSettings['effort'] = 'low') {
    // The default still matches the agreement when the chat role is disabled or overridden.
    return validateSettings({ workspace: tmpdir(), notifications: false, retryCount: 3, retentionDays: 7, skillDepth: 1,
      model: { provider: 'local', endpoint: 'http://127.0.0.1/payer/v1', model: modelId, effort: 'low',
        roles: model ? ['chat'] : ['planning'], overrides: model ? { chat: { model, effort } } : {} } })
  }
  let current = settings(modelId)
  const relays = new PayerRelays(payer, rooms, {
    settings: () => current,
    modelPort: { fetch: async (url, init) => {
      requests.push(new Request(url, init))
      await hold('model')
      return Response.json({ model: modelId, choices: [{ message: { content: answer }, finish_reason: 'stop' }] })
    } },
  })
  t.after(() => {
    release.resolve()
    relays.close()
    assert.equal(network.mock.callCount(), 0)
  })
  async function approve(allow = true) {
    await relays.allow({ id, modelId, materialVersion, allow })
    await sync()
  }
  await approve()
  assert.deepEqual(relays.enabled(), [id])
  const sent = await requester.send(room.id, excerpt, { expectedRevision: room.revision, data })
  const member = (await reviewer.refresh()).conversations.find(r => r.id === room.id)!
  await reviewer.sync(room.id)
  const { fence } = await reviewer.call<{ fence: number }>('control.acquire', {
    requestId: randomUUID(), agentId, expectedFence: 0, confirmed: true,
  })
  const claim = { ...data.delegation, agentId, fence, messageId: sent.id, membershipId: member.membershipId,
    conversationId: room.id, revision: room.revision }
  assert.deepEqual(await reviewer.call('chat.claimPartner', claim), { claimed: true })
  assert.deepEqual(await reviewer.call('chat.queueRelay', claim), { queued: true })
  await sync()
  assert.ok(rooms.state.relayDevices?.some(row => row.grantId === id && row.ready))
  const result = () => reviewer.call<{ status: string; answer?: RelayWire }>('chat.relayResult', claim)
  const choose = (...args: Parameters<typeof settings>) => { current = settings(...args) }
  async function during(change: () => void | Promise<void>) {
    const running = relays.refresh()
    try {
      await Promise.race([reached.promise, running.then(() => assert.fail('未到达 ' + pause))])
      await change()
    } finally {
      release.resolve()
      await running
    }
  }
  return { approve, choose, during, relays, requests, actions, result, reviewer, modelId, sync,
    claimCount: () => actions.filter(action => action === 'chat.claimRelay').length,
    original: () => db.list<Input>('chat.partners').map(row => [row.messageId, row.replyId]),
    messageId: sent.id }
}

test('P31 · 批准后停用对话岗位、另选模型或改强度，原单只在重新批准匹配配置后放行', async t => {
  const f = await setup(t)
  for (const model of [undefined, 'manual-choice', f.modelId]) {
    f.choose(model, model === f.modelId ? 'high' : 'low')
    assert.deepEqual(f.relays.enabled(), [])
    if (model !== f.modelId) await assert.rejects(f.approve(), /模型/)
    await f.relays.refresh()
    assert.deepEqual(await f.result(), { status: 'waiting' })
    assert.equal(f.claimCount(), 0)
    assert.equal(f.requests.length, 0)
  }
  await f.approve()
  await f.relays.refresh()
  await f.sync()
  await f.relays.refresh()
  assert.equal(f.claimCount(), 1)
  assert.equal(f.requests.length, 1)
  const body = await f.requests[0].json()
  assert.equal(body.model, f.modelId)
  assert.equal(body.reasoning_effort, 'high')
  assert.deepEqual(body.messages.filter((m: Input) => m.role === 'user'), [{ role: 'user', content: excerpt }])
  const receipt = await f.result()
  assert.equal(receipt.status, 'ready')
  assert.equal(await f.reviewer.openRelay(receipt.answer!, 'answer'), answer)
  assert.deepEqual(f.original(), [[f.messageId, undefined]])
})

for (const phase of ['chat.claimRelay', 'model'] as const) {
  test('P31 · 手选其他模型后旧' + (phase === 'model' ? '答复' : '认领回执') + '迟到，切回原模型也不补发', async t => {
    const f = await setup(t, phase)
    await f.during(async () => {
      assert.deepEqual(await f.result(), { status: 'running' })
      f.choose('manual-choice')
      assert.deepEqual(f.relays.enabled(), [])
    })
    assert.deepEqual(await f.result(), { status: 'unknown' })
    f.choose(f.modelId)
    await f.approve()
    await f.relays.refresh()
    assert.equal(f.claimCount(), 1)
    assert.equal(f.requests.length, phase === 'model' ? 1 : 0)
    assert.ok(!f.actions.includes('chat.completeRelay'))
    assert.deepEqual(await f.result(), { status: 'unknown' })
    assert.deepEqual(f.original(), [[f.messageId, undefined]])
  })
}

test('P31 · 旧资格核验回执迟到，本机取消后重新批准同一模型不再放行旧单', async t => {
  const f = await setup(t, 'chat.checkRelay')
  await f.during(async () => {
    assert.deepEqual(await f.result(), { status: 'running' })
    await f.approve(false)
    await f.approve()
    assert.deepEqual(await f.result(), { status: 'invalid' })
  })
  assert.deepEqual(await f.result(), { status: 'invalid' })
  assert.equal(f.claimCount(), 1)
  assert.deepEqual(f.original(), [[f.messageId, undefined]])
  assert.equal(f.requests.length, 0, '付款端用旧核验回执触发了模型请求')
  assert.ok(!f.actions.includes('chat.completeRelay'))
})
