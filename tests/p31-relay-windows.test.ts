import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import type { RelayWire } from '../src/cloud/chat/relay-contract.ts'
import { validateSettings } from '../src/host/config.ts'
import { PayerRelays } from '../src/host/relay.ts'
import { Rooms } from '../src/host/rooms.ts'
import type { Input } from '../src/shared/api.ts'
import { answer, excerpt, fixture } from './p31-relay-fixture.ts'

async function setup(t: TestContext, loseRevoke?: 'before' | 'after') {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
  const { requester, reviewer, payer, room, grant, data } = await fixture(t)
  const { id, modelId, materialVersion, agentId } = grant
  const requests: Request[] = []
  const options: ConstructorParameters<typeof PayerRelays>[2] = {
    settings: () => validateSettings({ workspace: tmpdir(), notifications: false, retryCount: 3, retentionDays: 7,
      skillDepth: 1, model: { provider: 'local', endpoint: 'http://127.0.0.1/payer/v1', model: modelId,
        roles: ['chat'], effort: 'low', overrides: {} } }),
    modelPort: { fetch: async (url, init) => {
      requests.push(new Request(url, init))
      return Response.json({ model: modelId, choices: [{ message: { content: answer }, finish_reason: 'stop' }] })
    } },
  }
  // Two host instances share a payment device and store, but each keeps its own room snapshot.
  const key = randomBytes(32)
  const settingsRooms = new Rooms(payer, await payer.refresh(), key)
  const settings = new PayerRelays(payer, settingsRooms, options)
  const permission = { id, modelId, materialVersion }
  const allow = (allow: boolean) => settings.allow({ ...permission, allow })
  await allow(true)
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
  const result = () => reviewer.call<{ status: string; answer?: RelayWire }>('chat.relayResult', claim)
  settingsRooms.update(await payer.refresh())
  const workerRooms = new Rooms(payer, settingsRooms.state, key)
  const worker = new PayerRelays(payer, workerRooms, options)
  t.after(() => {
    worker.close()
    settings.close()
    assert.equal(network.mock.callCount(), 0)
  })
  async function syncReady() {
    workerRooms.update(await payer.refresh())
    assert.ok(workerRooms.state.relayDevices?.some(row => row.grantId === id && row.ready))
  }
  await syncReady()
  assert.deepEqual(worker.enabled(), [id])

  const actions: string[] = []
  const call = payer.call
  let hold: { action: string; wait: (receipt: unknown) => Promise<void> } | undefined
  t.mock.method(payer, 'call', async <T = unknown>(action: string, input: Input = {}) => {
    actions.push(action)
    const revoke = action === 'chat.allowRelay' && input.allow === false
    if (revoke && loseRevoke === 'before') throw new Error('CLOUD_RESULT_UNKNOWN')
    const receipt = await call<T>(action, input)
    if (revoke && loseRevoke === 'after') throw new Error('CLOUD_RESULT_UNKNOWN')
    if (hold?.action === action) await hold.wait(receipt)
    return receipt
  })
  async function delayed(action: 'chat.checkRelay' | 'chat.allowRelay', change: () => Promise<void>) {
    const reached = Promise.withResolvers<unknown>()
    const release = Promise.withResolvers<void>()
    hold = { action, wait: async receipt => {
      hold = undefined
      reached.resolve(receipt)
      await release.promise
    } }
    const checking = action === 'chat.checkRelay'
    const running = checking ? worker.refresh() : assert.rejects(worker.allow({ ...permission, allow: true }), /授权|确认/)
    try {
      const receipt = await Promise.race([reached.promise, running.then(() => assert.fail('未到达 ' + action))])
      assert.deepEqual(receipt, checking ? { valid: true } : { enabled: true })
      await change()
    } finally {
      release.resolve()
      await running
    }
  }
  const count = (action: string) => actions.filter(a => a === action).length
  return { worker, settings, id, allow, result, reviewer, delayed, requests, count, syncReady }
}

for (const loss of [undefined, 'before', 'after'] as const) {
  const scenario = !loss ? '撤销成功' : loss === 'before' ? '撤销未送达' : '撤销回执丢失'
  test('P31 · 同机另一窗口' + scenario + '后再批准，旧核验回执不能触发模型', async t => {
    const f = await setup(t, loss)
    await f.delayed('chat.checkRelay', async () => {
      assert.deepEqual(await f.result(), { status: 'running' })
      if (loss) await assert.rejects(f.allow(false), /CLOUD_RESULT_UNKNOWN/)
      else await f.allow(false)
      assert.deepEqual(f.worker.enabled(), [])
      await f.allow(true)
      assert.deepEqual(f.worker.enabled(), [f.id])
    })
    await f.worker.refresh()
    assert.equal(f.requests.length, 0)
    assert.equal(f.count('chat.completeRelay'), 0)
    assert.equal(f.count('chat.claimRelay'), 1)
    assert.deepEqual(await f.result(), { status: loss === 'before' ? 'unknown' : 'invalid' })
  })
}

test('P31 · 撤销未送达，较早的批准回执和云端仍可领取的快照均不能解除本机停用', async t => {
  const f = await setup(t, 'before')
  await f.delayed('chat.allowRelay', async () => {
    await assert.rejects(f.allow(false), /CLOUD_RESULT_UNKNOWN/)
  })
  await f.syncReady()
  assert.deepEqual(f.worker.enabled(), [])
  await f.worker.refresh()
  assert.equal(f.count('chat.claimRelay'), 0)
  assert.equal(f.requests.length, 0)
  assert.deepEqual(await f.result(), { status: 'waiting' })
})

test('P31 · 同机旧批准回执晚于另一窗口撤销，未领取任务只在再次明确批准后执行一次', async t => {
  const f = await setup(t)
  await f.delayed('chat.allowRelay', async () => {
    await f.allow(false)
    assert.deepEqual(f.settings.enabled(), [])
  })
  assert.deepEqual(f.worker.enabled(), [])
  await f.worker.refresh()
  assert.equal(f.count('chat.claimRelay'), 0)
  assert.equal(f.requests.length, 0)
  assert.deepEqual(await f.result(), { status: 'waiting' })
  await f.allow(true)
  await Promise.all([f.worker.refresh(), f.settings.refresh()])
  assert.equal(f.count('chat.claimRelay'), 1)
  assert.equal(f.requests.length, 1)
  assert.equal(f.count('chat.completeRelay'), 1)
  const body = await f.requests[0].json()
  assert.deepEqual(body.messages.filter((m: Input) => m.role === 'user'), [{ role: 'user', content: excerpt }])
  const receipt = await f.result()
  assert.equal(receipt.status, 'ready')
  assert.equal(await f.reviewer.openRelay(receipt.answer!, 'answer'), answer)
})
