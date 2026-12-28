import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempDisposableSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from 'pg'
import { createCloudClient, createPostgresCloud, listenCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const database = process.env.MAXFO_TEST_DATABASE_URL
const text = '只核对这句：Revenue was 482.'
const answer = '校对完成，数字 482 一致。'
const privateNote = '内部底稿 63591，不能代发。'
const modelId = 'proof-v3'

async function until(read: () => Promise<AppState>, ready: (state: AppState) => boolean, reason: string) {
  const deadline = performance.now() + 30_000
  do {
    const state = await read()
    if (ready(state)) return state
    await delay(100)
  } while (performance.now() < deadline)
  assert.fail(reason)
}

test('PostgreSQL HTTP/WS P31 · 仅获准付款设备代发一次，受托端回复原派工并按版本验收', {
  skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, async t => {
  const db = new URL(database!)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) &&
    !db.searchParams.has('host') && !db.searchParams.has('options'), '需要本机隔离测试库')
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  const home = cleanup.use(mkdtempDisposableSync(join(tmpdir(), 'p31-relay-pg-')))
  const schema = 'p31_' + randomBytes(12).toString('hex')
  const sql = new Client({ connectionString: database })
  await sql.connect()
  cleanup.defer(() => sql.end())
  await sql.query('CREATE SCHEMA ' + schema)
  cleanup.defer(async () => { await sql.query('DROP SCHEMA ' + schema + ' CASCADE') })
  const cloud = await createPostgresCloud({ connectionString: database, options: '-c search_path=' + schema },
    { workers: 3, files: { objectRoot: join(home.path, 'objects') } })
  cleanup.defer(() => cloud.close())
  const listener = await listenCloud(cloud, { host: '127.0.0.1', port: 0 })
  cleanup.defer(() => listener.close())

  // Keep the normal desktop HTTP transport. Only the model's response is synthetic.
  const calls: { path: string; body: string; authenticated: boolean }[] = []
  const model = cleanup.use(createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      calls.push({ path: req.method + ' ' + req.url, body: Buffer.concat(chunks).toString(),
        authenticated: !!(req.headers.authorization || req.headers.cookie) })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] }))
    })
  }))
  model.listen(0, '127.0.0.1')
  await once(model, 'listening')
  const address = model.address()
  assert.ok(address && typeof address !== 'string')
  const base = 'http://127.0.0.1:' + address.port

  async function device(name: string) {
    const config = installation(join(home.path, name), 'remote', randomBytes(32).toString('base64'))
    const session = new Session(config, createCloudClient(listener.url))
    cleanup.defer(() => session.close())
    const call = async (action: string, input: Input = {}) => {
      try { return (await session.call(action, { requestId: randomUUID(), ...input })).data }
      catch (cause) { throw new Error(name + '/' + action, { cause }) }
    }
    const username = name + '-' + randomUUID()
    const initial = await call('register', { username, password: randomUUID() })
    const { accountId, deviceId } = initial.session!
    await call('settings.save', { settings: { ...initial.settings, model: {
      provider: 'local', endpoint: base + '/' + name + '/v1', model: modelId, roles: ['chat'], effort: 'default',
    } } })
    return { call, username, accountId, deviceId }
  }
  const owner = await device('owner')
  const reviewer = await device('reviewer')
  const payer = await device('payer')
  for (const peer of [reviewer, payer]) {
    await owner.call('friend.request', { username: peer.username })
    const request = (s: AppState) => s.requests.find(r => r.from.accountId === owner.accountId)
    const seen = await until(() => peer.call('state'), s => !!request(s), '未收到好友请求')
    await peer.call('friend.respond', { requestId: request(seen)!.id, accept: true })
  }
  const roster = await reviewer.call('agent.create', { name: '小林', role: '校对', shared: true })
  const agentId = roster.agents.find(a => a.name === '小林' && a.ownerId === reviewer.accountId)!.id
  const parentId = (await owner.call('create', { kind: 'project', title: '年报' })).activeId!
  const conversationId = (await owner.call('create', { kind: 'task', title: '核对摘录', parentId })).activeId!
  const room = { conversationId }
  await owner.call('send', { ...room, text: privateNote })
  const taskId = 'proofread', payerId = payer.accountId, materialVersion = 'excerpt-v1'
  const offered = await owner.call('collaboration.request', { ...room, agentId, taskId, modelId, materialVersion,
    payerId, expiresAt: Date.now() + 3_600_000, duration: 'once' })
  const id = offered.collaborations.find(g => g.taskId === taskId)!.id
  await owner.call('collaboration.authorize', { id, approvals: { invite: true, materials: true, memoryHistory: true } })
  await reviewer.call('collaboration.authorize', { id, approvals: { cooperate: true } })
  await payer.call('collaboration.authorize', { id, approvals: { payment: true } })
  await owner.call('collaboration.activate', { id })
  const enabled = await payer.call('collaboration.relay', { id, allow: true, modelId, materialVersion })
  assert.ok(enabled.relayEnabled?.includes(id))
  assert.ok(!enabled.conversations.some(c => c.id === conversationId))
  // Focus each room once. Repeated open commands force a second history sync
  // while WS notifications and the partner's outgoing reply advance its cursor.
  const joined = await reviewer.call('open', room)
  assert.equal(joined.activeId, conversationId)
  assert.ok(!joined.messages.some(m => m.text === privateNote))
  const sent = await owner.call('send', { ...room, agentId, text,
    relayDisclosure: { grantId: id, payerId, modelId, materialVersion, text } })
  assert.equal(sent.activeId, conversationId)
  const messageId = sent.messages.find(m => m.text === text)!.id
  await until(() => reviewer.call('state'), s => s.messages.some(m => m.id === messageId && m.text === text),
    '受托端未同步原派工')
  const task = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)?.tasks.find(r => r.id === taskId)
  const submitted = await until(() => owner.call('state'), s => task(s)?.status === 'submitted', '未收到校对候选')
  const replies = submitted.messages.filter(m => m.replyTo === messageId)
  assert.deepEqual(replies.map(m => [m.senderId, m.agentId, m.text]), [[reviewer.accountId, agentId, answer]])
  const candidate = task(submitted)!
  assert.equal(candidate.text, answer)
  assert.ok(candidate.version)

  // Read the committed delivery receipt independently of the three sessions.
  const { rows } = await sql.query('SELECT value FROM ' + schema + '.maxfo_cloud_v1 WHERE bucket=$1 AND id=$2',
    [JSON.stringify('chat.relayJobs'), JSON.stringify(id)])
  assert.equal(rows.length, 1)
  const job = JSON.parse(rows[0].value)
  assert.equal(job.status, 'delivered')
  assert.equal(job.messageId, messageId)
  assert.equal(job.holder.deviceId, payer.deviceId)
  assert.equal(job.answer, undefined)
  const accepted = await owner.call('project.accept', { ...room, taskId, version: candidate.version })
  assert.equal(task(accepted)?.status, 'accepted')
  assert.equal(task(accepted)?.version, candidate.version)
  const closed = await until(() => payer.call('state'), s =>
    s.collaborations.some(g => g.id === id && g.status === 'finished'), '付款端未收到单次授权结束回执')
  assert.ok(!closed.conversations.some(c => c.id === conversationId))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, 'POST /payer/v1/chat/completions')
  assert.equal(calls[0].authenticated, false)
  const body = JSON.parse(calls[0].body)
  assert.equal(body.model, modelId)
  assert.deepEqual(body.messages.filter((m: Input) => m.role === 'user'), [{ role: 'user', content: text }])
  assert.ok(!calls[0].body.includes(privateNote))
  assert.ok(!body.tools?.length)
})
