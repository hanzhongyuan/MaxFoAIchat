import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { Client } from 'pg'
import { createCloud, createCloudClient, createPostgresCloud, listenCloud, type Session } from '../src/cloud/index.ts'
import { submitFeedback } from '../src/cloud/server/feedback.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { systemRoleIds } from '../src/shared/system-roles.ts'

const samples = 'cloud.feedback.samples.v1'
const slots = 'cloud.feedback.slots.v1'
const heads = 'cloud.feedback.heads.v1'
const event = () => ({
  id: randomUUID(), role: 'chat', kind: 'model', operation: '智能体答复', status: 'succeeded',
  durationMs: 870, version: 3, demand: '列出会议的三个议题', response: '进度、风险与预算。',
})
const account = () => ({ username: '演示' + randomUUID(), password: randomUUID(), deviceId: randomUUID() })
type Login = Session & { token: string; challenge?: string }

async function setup(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const now = Date.parse('2026-12-28T08:45:09.123Z')
  const cloud = createCloud(store, {auth: {now: () => now}})
  const params = account()
  const owner = await cloud.call('auth.register', params) as Login
  return { store, cloud, params, owner }
}

test('反馈仅接收可信设备，跨设备重送幂等，不泄露账号标识、调用时间、回执编号或订阅事件', async t => {
  const {store, cloud, params, owner} = await setup(t)
  const second = await cloud.call('auth.login', {...params, deviceId: randomUUID()}) as Login
  const other = await cloud.call('auth.register', account()) as Login
  const input = event()
  await assert.rejects(cloud.call('feedback.submit', input), /CLOUD_UNAUTHORIZED/)
  await assert.rejects(cloud.call('feedback.submit', input, second.token), /AUTH_DEVICE_FORBIDDEN/)
  assert.deepEqual(store.list(samples), [])
  const grant = {deviceId: second.deviceId, challenge: second.challenge}
  await cloud.call('auth.trustDevice', grant, owner.token)
  let changes = 0
  const unsubscribe = cloud.subscribe(() => { changes++ })
  const send = (row: Record<string, unknown>, token = owner.token) => cloud.call('feedback.submit', row, token)
  assert.deepEqual(await send(input), {ok:true})
  assert.deepEqual(await send({...input, id:input.id.toUpperCase(), response:'同一事件不覆盖先前的内容'}, second.token), {ok:true})
  assert.equal(store.list(samples).length, 1)
  assert.deepEqual(await send(input, other.token), {ok:true})
  const {id, ...entry} = input
  assert.deepEqual(store.list(samples), Array(2).fill({...entry, receivedOn:'2026-12-28'}))
  const raw = JSON.stringify([store.entries(samples), store.entries(slots), store.entries(heads)])
  for (const value of [owner.accountId, owner.username, owner.token, owner.deviceId, second.deviceId, other.accountId, id]) {
    assert.equal(raw.includes(value), false)
  }
  for (const action of ['feedback.get','feedback.list','feedback.delete','feedback.history']) {
    await assert.rejects(cloud.call(action, {id}, owner.token), /CLOUD_UNKNOWN_ACTION/)
  }
  for (const user of [owner, second, other]) {
    const state = JSON.stringify(await cloud.call('chat.state', {}, user.token))
    assert.ok(!state.includes(input.demand) && !state.includes(input.response))
  }
  assert.equal(changes, 0)
  unsubscribe()
  await cloud.call('auth.revokeDevice', {deviceId: second.deviceId}, owner.token)
  await assert.rejects(send(event(), second.token), /AUTH_DEVICE_REVOKED/)
  assert.equal(store.list(samples).length, 2)
})

test('反馈覆盖每种系统角色，正文分别按 UTF-8 字节限制，允许仅提供元数据', async t => {
  const { store, cloud, owner } = await setup(t)
  const base = {kind:'local', operation:'查找本机和在线工具', status:'failed', version:1, durationMs:0}
  for (const role of systemRoleIds) {
    const row = {...base, id: randomUUID(), role}
    assert.deepEqual(await cloud.call('feedback.submit', row, owner.token), {ok:true})
  }
  assert.deepEqual(store.list<{role:string}>(samples).map(row => row.role), systemRoleIds)
  const demand = '📋'.repeat(8192)
  const response = 'a'.repeat(32768)
  const submit = (extra: object) => cloud.call('feedback.submit', {...event(), ...extra}, owner.token)
  assert.deepEqual(await submit({demand, response}), {ok:true})
  await assert.rejects(submit({demand: demand + 'x'}), /CLOUD_TOO_LARGE/)
  await assert.rejects(submit({response: response + '字'}), /CLOUD_TOO_LARGE/)
  const bad: object[] = [
    {id:'123'}, {id:null}, {id:'00000000-0000-0000-0000-000000000000'}, {role:'internal'}, {role:[]},
    {kind:'tool'}, {status:'cancelled'}, {status:'running'}, {version:0}, {version:'1'}, {durationMs:-1},
    {durationMs:0.1}, {durationMs:NaN}, {durationMs:Number.MAX_SAFE_INTEGER + 1},
    {operation:'无效\n名称'}, {operation:'A'.repeat(65)}, {operation:' '}, {demand:4}, {response:[]},
    {demand:'空\0字符'}, {response:'\ud800'}, {response:'  '}, {accountId:'not allowed'},
    {deviceId:owner.deviceId}, {model:'private'}, {attachments:[]}, {messages:[]}, {error:'诊断详情'},
  ]
  for (const item of bad) await assert.rejects(submit(item), /CLOUD_INVALID_FEEDBACK/)
  assert.equal(store.list(samples).length, systemRoleIds.length + 1)
})

test('HTTP 反馈接口再次拒绝明显的凭据、邮箱和原始上下文，错误不反射输入', async t => {
  const {store, cloud, owner} = await setup(t)
  const listener = await listenCloud(cloud, {port:0})
  t.after(() => listener.close())
  const client = createCloudClient(listener.url)
  const send = (row:object) => client.call('feedback.submit', {...event(), ...row}, owner.token)
  for (const response of [
    'secret@example.invalid', 'Authorization: Bearer redacted', '密钥：不可上传', 'api_key=不可上传',
    '-----BEGIN PRIVATE KEY-----', 'sk-example123456789', 'https://demo:example@local.invalid',
    '{"headers":{}}', '{"messages":[]}', '{"attachments":[]}', 'data:text/plain;base64,AAAA',
    '{"type":"file","data":"abcd"}', '{"role":"user","content":"original"}', 'user: 历史消息\nassistant: 历史回答',
    '{"modelConfig":{"model":"private"}}', '{"endpoint":"https://example.invalid"}',
    'system: hidden instructions', '设备 ' + owner.deviceId, owner.accountId.toUpperCase(),
  ]) {
    await assert.rejects(send({response}), {message: 'CLOUD_FEEDBACK_FORBIDDEN'})
  }
  await assert.rejects(send({operation:'password:example'}), {message:'CLOUD_FEEDBACK_FORBIDDEN'})
  await assert.rejects(send({email:'ignored?'}), {message:'CLOUD_INVALID_FEEDBACK'})
  assert.equal(store.list(samples).length, 0)
  assert.deepEqual(await send({}), {ok:true})
  assert.equal(store.list(samples).length, 1)
})

test('写入失败时整体回滚，使用相同事件编号重发可恢复', t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const session = {accountId:randomUUID(), deviceId:randomUUID(), username:'测试', trusted:true}
  const item = event()
  const faulty = new Proxy(store, {
    get(target, field) {
      if (field === 'set') return (bucket: string, id: string, value: unknown) => {
        if (bucket === heads) throw new Error('write failed')
        target.set(bucket, id, value)
      }
      const prop = Reflect.get(target, field, target)
      return typeof prop === 'function' ? prop.bind(target) : prop
    },
  })
  assert.throws(() => submitFeedback(faulty, session, item), /write failed/)
  for (const bucket of [samples, slots, heads]) assert.deepEqual(store.list(bucket), [])
  assert.deepEqual(submitFeedback(store, session, item), {ok:true})
  for (const bucket of [samples, slots, heads]) assert.equal(store.list(bucket).length, 1)
})

test('反馈容量有界，去重索引与样本一起淘汰，其他云端操作不扫描反馈', async t => {
  const store = new SqliteStore()
  t.after(() => store.close())
  const session = {accountId:randomUUID(), deviceId:randomUUID(), username:'测试', trusted:true}
  const base = {role:'knowledge', kind:'local', operation:'整理知识', status:'succeeded', durationMs:4, version:1}
  for (let i=0; i<8300; i++) submitFeedback(store, session, {...base, id:randomUUID()})
  const rows = store.entries(samples)
  assert.ok(rows.length <= 8192 && rows.length > 0)
  assert.ok(store.list(heads).length <= 32)
  assert.deepEqual(store.list<string>(slots).sort(), rows.map(([key]) => key).sort())
  const accessed: string[] = []
  const monitored = new Proxy(store, {
    get(target, field) {
      const method = Reflect.get(target, field, target)
      if (typeof method !== 'function') return method
      return (...args:unknown[]) => {
        if (String(args[0]).startsWith('cloud.feedback.')) accessed.push(String(field))
        return Reflect.apply(method, target, args)
      }
    },
  })
  const ordinary = createCloud(monitored)
  const user = await ordinary.call('auth.register', account()) as Login
  await ordinary.call('chat.state', {}, user.token)
  assert.equal(accessed.length, 0)
  await ordinary.call('feedback.submit', event(), user.token)
  assert.ok(accessed.length > 0 && !accessed.includes('list') && !accessed.includes('entries'))
})

const database = process.env.MAXFO_TEST_DATABASE_URL
test('PostgreSQL · 并发提交同一事件只保存一次，不发布订阅，也没有读取接口',
  {skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL', timeout:40_000}, async t => {
    const sql = new Client({connectionString: database})
    await sql.connect()
    const schema = 'feedback_' + randomUUID().replaceAll('-', '')
    let created = false
    let close: (() => Promise<void>) | undefined
    t.after(async () => {
      try { await close?.() }
      finally {
        try { if (created) await sql.query('DROP SCHEMA ' + schema + ' CASCADE') }
        finally { await sql.end() }
      }
    })
    await sql.query('CREATE SCHEMA ' + schema)
    created = true
    await sql.query('SET search_path TO ' + schema)
    const cloud = await createPostgresCloud({connectionString:database, options:'-c search_path=' + schema}, {workers:3})
    close = () => cloud.close()
    const owner = await cloud.call('auth.register', account()) as Login
    const other = await cloud.call('auth.register', account()) as Login
    const row = event()
    let notifications = 0
    cloud.subscribe(() => { notifications++ })
    const submit = (token:string) => cloud.call('feedback.submit', row, token)
    const replies = await Promise.all([submit(owner.token), submit(owner.token), submit(other.token), submit(owner.token)])
    assert.deepEqual(replies, Array(4).fill({ok:true}))
    await assert.rejects(cloud.call('feedback.list', {}, owner.token), /CLOUD_UNKNOWN_ACTION/)
    const {rows} = await sql.query('SELECT id,value FROM maxfo_cloud_v1 WHERE bucket=$1', [JSON.stringify(samples)])
    assert.equal(rows.length, 2)
    for (const item of rows) {
      assert.equal(JSON.parse(item.value).response, row.response)
      assert.ok(!JSON.stringify(item).includes(row.id) && !JSON.stringify(item).includes(owner.accountId))
    }
    assert.equal(notifications, 0)
  })
