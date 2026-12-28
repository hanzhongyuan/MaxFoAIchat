import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const translated = 'Revenue was 471.'
const excerpt = '只校对本句并保留数字。' + translated
const proofread = '校对完成。Revenue was 471.'
const disclose = { invite: true, memoryHistory: true, materials: true }
const tenMinutes = 600_000

// Each installation has a different model endpoint, even when the model names
// match. The optional socket run uses the unmodified desktop fetch transport.
async function modelServer(t: TestContext) {
  const calls: { path: string; model: string; body: string }[] = []
  const ids = new Set<string>()
  function answer(path: string, headers: Headers, body: string) {
    const request = JSON.parse(body)
    calls.push({ path, model: request.model, body })
    assert.equal(request.stream, true)
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.has('cookie'), false)
    const id = headers.get('x-client-request-id')
    assert.ok(id && !ids.has(id))
    ids.add(id)
    const content = path.startsWith('/translator/') ? translated : proofread
    return 'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n'
  }
  const headers = { 'content-type': 'text/event-stream' }
  if (process.env.MAXFO_P31_LOOPBACK !== '1') {
    const transport: typeof fetch = async (url, init) => {
      const req = new Request(url, init)
      assert.equal(req.method, 'POST')
      return new Response(answer(new URL(req.url).pathname, req.headers, await req.text()), { headers })
    }
    return { calls, base: 'http://127.0.0.1', transport }
  }
  let failure: unknown
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = answer(req.url!, new Headers(req.headers as Record<string, string>), Buffer.concat(chunks).toString())
      res.writeHead(200, headers)
      res.end(body)
    } catch (error) {
      failure ??= error
      res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
    if (failure) throw failure
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return { calls, base: 'http://127.0.0.1:' + address.port, transport: undefined }
}

async function fixture(t: TestContext) {
  const server = await modelServer(t)
  const cache = join(process.cwd(), '.cache')
  mkdirSync(cache, { recursive: true })
  const home = mkdtempDisposableSync(join(cache, 'p31-roundtrip-'))
  const db = new SqliteStore(join(home.path, 'cloud.sqlite'))
  const cloud = createCloud(db, { files: { objectRoot: join(home.path, 'objects') } })
  const sessions = new Set<Session>()
  const operations: { device: string; action: string; input: Input }[] = []
  t.after(async () => {
    for (const session of sessions) await session.close()
    db.close()
    home.remove()
    assert.ok(!operations.some(op => op.action === 'control.prepare' || op.action === 'control.release'))
  })
  async function register(device: string, model: string) {
    const credentials = { username: device, password: randomUUID() }
    const connect = () => {
      const installationConfig = installation(join(home.path, device), 'embedded')
      if (server.transport) installationConfig.modelPort = { fetch: server.transport }
      const network: Cloud = { ...cloud, async call(action, input, token) {
        if (['chat.activate', 'chat.claimPartner', 'chat.partnerReceipt', 'chat.finish',
          'control.prepare', 'control.release'].includes(action)) operations.push({ device, action, input })
        return cloud.call(action, input, token)
      } }
      const session = new Session(installationConfig, network)
      sessions.add(session)
      return session
    }
    let session = connect()
    const call = async (action: string, input: Input = {}) =>
      (await session.call(action, { requestId: randomUUID(), ...input })).data
    const initial = await call('register', credentials)
    const { accountId, deviceId } = initial.session!
    const endpoint = server.base + '/' + device + '/v1'
    await call('settings.save', { settings: { ...initial.settings, model: {
      provider: 'local', endpoint, roles: ['chat'], model: 'fallback', effort: 'default',
      overrides: { chat: { model, effort: 'default' } },
    } } })
    const restart = async () => {
      await session.close()
      sessions.delete(session)
      session = connect()
      const restored = await call('login', credentials)
      assert.equal(restored.session?.accountId, accountId)
      assert.equal(restored.session?.deviceId, deviceId)
      assert.equal(restored.settings?.model.endpoint, endpoint)
      return restored
    }
    const agent = async (name: string, role: string) => {
      const data = await call('agent.create', { name, role, shared: true })
      return data.agents.find(a => a.ownerId === accountId && a.name === name)!.id
    }
    const approve = (id: string, approvals: Record<string, boolean>) =>
      call('collaboration.authorize', { id, approvals })
    return { call, accountId, deviceId, device, restart, agent, approve }
  }
  const owner = await register('owner', 'writer')
  async function friend(device: string, model: string) {
    const person = await register(device, model)
    await owner.call('friend.request', { username: device })
    const request = (await person.call('state')).requests.find(r => r.from.accountId === owner.accountId)!
    await person.call('friend.respond', { requestId: request.id, accept: true })
    return person
  }
  const reviewer = await friend('reviewer', 'proof')
  const agentId = await reviewer.agent('小林', '校对')
  const parentId = (await owner.call('create', { kind: 'project', title: '年报' })).activeId!
  const conversationId = (await owner.call('create', { kind: 'task', title: '英文稿', parentId })).activeId!
  const room = { conversationId }
  const project = (state: AppState) => state.projects.find(p => p.conversationId === conversationId)!
  const task = (state: AppState, id: string) => project(state).tasks.find(row => row.id === id)
  const until = async (ready: (state: AppState) => boolean) => {
    // Date can advance across an invitation deadline. Bound polling by monotonic time.
    const deadline = performance.now() + 15_000
    let state: AppState
    do {
      state = await owner.call('open', room)
      if (ready(state)) return state
      await delay(30)
    } while (performance.now() < deadline)
    assert.fail(JSON.stringify({ invitations: project(state).invitations, notice: state.notice,
      tasks: project(state).tasks.map(row => [row.id, row.status]), calls: server.calls.map(c => c.path) }))
  }
  const terms = { ...room, taskId: 'proofread', materialVersion: 'excerpt-v3', agentId, modelId: 'proof',
    payerId: reviewer.accountId, expiresAt: Date.now() + 3_600_000, duration: 'once' }
  const offer = async (input: typeof terms) => {
    const state = await owner.call('collaboration.request', input)
    return state.collaborations.find(g => g.taskId === input.taskId)!
  }
  const submit = async (guest: typeof reviewer, input: typeof terms, text: string, grantId?: string) => {
    const { agentId, materialVersion, payerId, modelId } = input
    await owner.call('send', { ...room, agentId, text,
      ...(grantId && { relayDisclosure: { grantId, materialVersion, payerId, modelId, text } }) })
    await guest.call('open', room)
    const state = await until(s => task(s, input.taskId)?.status === 'submitted')
    const row = task(state, input.taskId)!
    assert.equal(row.assigneeId, input.agentId)
    assert.ok(row.version)
    return { row, state }
  }
  const accept = (taskId: string, version?: string) => owner.call('project.accept', { ...room, taskId, version })
  return { owner, reviewer, friend, room, project, task, until, terms, offer, submit, accept, db,
    calls: server.calls, operations }
}

test('P31 · 原派工方发布校对推荐，重开后仍等付款，校对人自付并按原申请完成验收', async t => {
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const { owner, reviewer, friend, room, project, task, until, terms, offer, submit, accept,
    calls, operations, db } = await fixture(t)
  const translator = await friend('translator', 'translate')
  const translation = { ...terms, taskId: 'translate', agentId: await translator.agent('晓衡', '翻译'),
    modelId: 'translate', materialVersion: 'source-v1', payerId: translator.accountId }
  const first = await offer(translation)
  await owner.approve(first.id, disclose)
  await translator.approve(first.id, { cooperate: true, payment: true })
  await owner.call('collaboration.activate', { id: first.id })
  const original = await submit(translator, translation, '翻译收入 471。原稿私注 7362 不得转交。')
  assert.equal(original.row.text, translated)
  await assert.rejects(translator.call('collaboration.request', terms), /不允许/)
  await assert.rejects(translator.call('send', { ...room, agentId: terms.agentId, text: excerpt }), /不在当前群|不能转派/)
  const suggestion = '建议小林校对译文，请群主核对付款和材料。'
  await translator.call('send', { ...room, text: suggestion })
  const seen = (await owner.call('open', room)).messages.find(m => m.text === suggestion)!
  assert.equal(seen.agentId, translation.agentId)
  assert.equal(seen.assigneeId, undefined)
  await accept(translation.taskId, original.row.version)

  const grant = await offer(terms)
  await reviewer.approve(grant.id, { cooperate: true })
  await owner.approve(grant.id, disclose)
  const invite = (state: AppState) => project(state).invitations?.find(i => i.id === grant.id)
  const reference = { ...room, id: grant.id }
  const published = await owner.call('invitation.recommend', { ...reference, autoInvite: true, confirmed: true })
  assert.equal(invite(published)?.dueAt, start + tenMinutes)
  t.mock.timers.setTime(start + tenMinutes + 1)
  await owner.restart()
  const waiting = await until(s => invite(s)?.reason === '等待授权：付款')
  assert.equal(waiting.collaborations.find(g => g.id === grant.id)?.approvals.payment, false)
  assert.equal(waiting.messages.filter(m => m.text.includes('缺人推荐')).length, 1)
  assert.equal(task(waiting, terms.taskId), undefined)
  assert.ok(!operations.some(op => op.action === 'chat.activate' && op.input.id === grant.id))
  await assert.rejects(owner.call('send', { ...room, agentId: terms.agentId, text: excerpt }), /不在当前群/)
  await assert.rejects(reviewer.call('open', room), /可见范围/)
  assert.deepEqual(calls.map(c => c.model), ['translate'])

  await reviewer.approve(grant.id, { payment: true })
  const joined = await until(s => invite(s)?.status === 'joined' &&
    s.collaborations.some(g => g.id === grant.id && g.status === 'active'))
  const automatic = operations.filter(op => op.action === 'chat.activate' && op.input.id === grant.id)
  assert.equal(automatic.length, 1)
  assert.equal(automatic[0].input.recommendationId, joined.messages.find(m => m.text.includes('缺人推荐'))?.id)
  assert.deepEqual((await reviewer.call('open', room)).messages, [])
  assert.equal(calls.length, 1)
  const { row, state } = await submit(reviewer, terms, excerpt)
  assert.equal(row.text, proofread)
  const message = state.messages.find(m => m.text === excerpt)!
  const reply = state.messages.find(m => m.replyTo === message.id && m.agentId === terms.agentId)!
  assert.equal(reply.text, row.text)
  const claim = db.list<Input>('chat.partners').filter(c => c.grantId === grant.id)
  assert.equal(claim.length, 1)
  assert.equal(claim[0].messageId, message.id)
  assert.equal(claim[0].replyId, reply.id)
  assert.equal(claim[0].deviceId, reviewer.deviceId)
  for (const field of ['taskId', 'agentId', 'payerId', 'modelId', 'materialVersion'] as const) {
    assert.equal(claim[0][field], terms[field])
  }
  assert.ok(operations.some(op => op.action === 'chat.partnerReceipt' && op.device === 'owner' &&
    op.input.grantId === grant.id && op.input.messageId === message.id && op.input.replyId === reply.id))
  assert.ok(calls[1].body.includes(excerpt))
  assert.doesNotMatch(calls[1].body, /原稿私注|7362|建议小林|缺人推荐/)
  await reviewer.restart()
  await reviewer.call('open', room)
  await accept(row.id, row.version)
  const final = await owner.restart()
  const accepted = task(final, terms.taskId)!
  assert.equal(accepted.status, 'accepted')
  assert.equal(accepted.version, row.version)
  assert.equal(accepted.text, proofread)
  assert.equal(final.collaborations.find(g => g.id === grant.id)?.status, 'finished')
  const paid = await reviewer.call('state')
  assert.equal(paid.collaborations.find(g => g.id === grant.id)?.status, 'finished')
  assert.ok(!paid.conversations.some(r => r.id === room.conversationId))
  assert.deepEqual(calls.map(c => [c.path, c.model]), [
    ['/translator/v1/chat/completions', 'translate'], ['/reviewer/v1/chat/completions', 'proof'],
  ])
})

test('P31 · 模型同名时仅付款人批准的设备代发，受托人认领并提交候选', async t => {
  const { owner, reviewer, friend, room, terms, offer, submit, accept, calls, db } = await fixture(t)
  const payer = await friend('payer', terms.modelId)
  const sponsored = { ...terms, payerId: payer.accountId }
  const grant = await offer(sponsored)
  await owner.approve(grant.id, disclose)
  await reviewer.approve(grant.id, { cooperate: true })
  await payer.approve(grant.id, { payment: true })
  await owner.call('collaboration.activate', { id: grant.id })
  await payer.call('collaboration.relay', { id: grant.id, allow: true,
    modelId: grant.modelId, materialVersion: grant.materialVersion })
  await assert.rejects(payer.call('open', room), /可见范围/)
  const { row } = await submit(reviewer, sponsored, excerpt, grant.id)
  assert.equal(row.text, proofread)
  const [claim] = db.list<Input>('chat.partners')
  assert.equal(claim.payerId, payer.accountId)
  assert.equal(claim.deviceId, reviewer.deviceId)
  assert.equal(claim.grantId, grant.id)
  await accept(row.id, row.version)
  const final = await payer.restart()
  assert.equal(final.collaborations.find(g => g.id === grant.id)?.status, 'finished')
  assert.ok(!final.conversations.some(r => r.id === room.conversationId))
  assert.deepEqual(calls.map(c => [c.path, c.model]), [['/payer/v1/chat/completions', 'proof']])
  assert.ok(calls[0].body.includes(excerpt))
})

test('P31 · 仅付款端具备约定模型，已同意本机代发但未获摘录披露许可时等待，原申请可撤销', async t => {
  const { owner, reviewer, friend, room, terms, offer, task, calls, operations } = await fixture(t)
  const payer = await friend('payer', 'sponsored')
  const grant = await offer({ ...terms, payerId: payer.accountId, modelId: 'sponsored' })
  await owner.approve(grant.id, disclose)
  await reviewer.approve(grant.id, { cooperate: true })
  await payer.approve(grant.id, { payment: true })
  await owner.call('collaboration.activate', { id: grant.id })
  await payer.call('collaboration.relay', { id: grant.id, allow: true,
    modelId: grant.modelId, materialVersion: grant.materialVersion })
  await owner.call('send', { ...room, agentId: terms.agentId, text: excerpt })
  const deadline = performance.now() + 10_000
  let state = await reviewer.call('open', room)
  const waiting = (s: AppState) => s.records.some(r => r.action === '受托智能体' && r.scopeId === room.conversationId &&
    r.status.includes('披露'))
  while (!waiting(state) && performance.now() < deadline) {
    await delay(30)
    state = await reviewer.call('state')
  }
  assert.ok(waiting(state))
  assert.equal(state.messages.filter(m => m.text === excerpt).length, 1)
  const active = await payer.call('state')
  assert.equal(active.collaborations.find(g => g.id === grant.id)?.status, 'active')
  await payer.call('collaboration.revoke', { id: grant.id })
  await assert.rejects(reviewer.call('open', room), /可见范围/)
  const final = await owner.call('open', room)
  assert.equal(final.collaborations.find(g => g.id === grant.id)?.status, 'revoked')
  assert.equal(task(final, terms.taskId), undefined)
  assert.ok(!operations.some(op => op.action === 'chat.claimPartner'))
  assert.deepEqual(calls, [])
})

test('P31 · 仅付款端具备约定模型时，获准摘录只发往付款端指定的岗位模型', async t => {
  const { owner, reviewer, friend, room, terms, offer, submit, accept, calls, operations } = await fixture(t)
  const payer = await friend('payer', 'sponsored')
  const sponsored = { ...terms, payerId: payer.accountId, modelId: 'sponsored' }
  const grant = await offer(sponsored)
  await owner.approve(grant.id, disclose)
  await reviewer.approve(grant.id, { cooperate: true })
  await payer.approve(grant.id, { payment: true })
  await owner.call('collaboration.activate', { id: grant.id })
  await payer.call('collaboration.relay', { id: grant.id, allow: true,
    modelId: grant.modelId, materialVersion: grant.materialVersion })
  await assert.rejects(payer.call('open', room), /可见范围/)
  const { row } = await submit(reviewer, sponsored, excerpt, grant.id)
  assert.equal(row.text, proofread)
  await accept(row.id, row.version)
  assert.deepEqual(operations.filter(op => op.action === 'chat.claimPartner').map(op => op.device), ['reviewer'])
  assert.deepEqual(calls.map(c => [c.path, c.model]), [['/payer/v1/chat/completions', 'sponsored']])
  assert.ok(calls[0].body.includes(excerpt))
})
