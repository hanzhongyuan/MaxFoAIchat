import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { relayModel, generateRelay } from '../src/host/relay-model.ts'
import { modelFor } from '../src/host/prompts.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'

const prompt = '只核对这句文字。Revenue was 723.'
const answer = '已核对，数字为 723。'
const completion = (content = answer, finish_reason = 'stop', model = 'proof') =>
  Response.json({ model, choices: [{ message: { content }, finish_reason }] })

function fixture(t: TestContext, fetch: typeof globalThis.fetch = async () => completion()) {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
  const store = new SqliteStore()
  t.after(() => {
    store.close()
    assert.equal(network.mock.callCount(), 0)
  })
  const settings: Settings = {
    workspace: '付款人私有目录', notifications: false, retryCount: 5, skillDepth: 1, retentionDays: 7,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'other', roles: ['chat'],
      effort: 'default', overrides: { chat: { model: 'proof', effort: 'low' } } },
  }
  const calls: Request[] = []
  const controller = new AbortController()
  const options: Parameters<typeof generateRelay>[0] = {
    store, prompt, signal: controller.signal, modelId: 'proof', requestId: 'relay-test',
    settings: () => settings, revision: modelFor(settings, 'chat').revision!, authorized: () => true,
    modelPort: { fetch: async (url, init) => {
      calls.push(new Request(url, init))
      return fetch(url, init)
    } },
  }
  return { options, calls, settings, controller }
}

test('P31 付款端使用本机对话岗位，只有获准摘录和固定指令，留存记录无明文', async t => {
  const { options, calls, settings } = fixture(t)
  const writes = t.mock.method(options.store, 'set')
  assert.equal(await generateRelay(options), answer)
  assert.equal(calls.length, 1)
  const [req] = calls
  assert.equal(req.url, settings.model.endpoint + '/chat/completions')
  assert.equal(req.method, 'POST')
  assert.equal(req.redirect, 'error')
  assert.equal(req.credentials, 'omit')
  assert.deepEqual([...req.headers.keys()].sort(), ['content-type', 'x-client-request-id'])
  const body = await req.json()
  assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'reasoning_effort', 'stream'])
  assert.equal(body.model, 'proof')
  assert.equal(body.reasoning_effort, 'low')
  assert.deepEqual(body.messages.map((m: { role: string }) => m.role), ['system', 'user'])
  assert.deepEqual(body.messages[1], { role: 'user', content: prompt })
  assert.ok(!JSON.stringify(body).includes(settings.workspace))
  assert.equal(writes.mock.callCount(), 1)
  const [, key, marker] = writes.mock.calls[0].arguments
  assert.match(key, /^[a-f0-9]{64}$/)
  assert.equal(marker, true)
})

test('P31 不匹配的模型、角色、地址、版本、未授权与不宜转交的文字都不调用', async t => {
  const { options, calls, settings } = fixture(t)
  const local = settings.model.endpoint
  for (const endpoint of ['https://example.invalid/v1', 'http://u:p@localhost/v1', local + '?key=abc', local + '#x']) {
    assert.throws(() => relayModel({ ...settings, model: { ...settings.model, endpoint } }, options.modelId))
  }
  assert.throws(() => relayModel({ ...settings, model: { ...settings.model, roles: [] } }, options.modelId))
  assert.throws(() => relayModel(settings, settings.model.model))
  await assert.rejects(generateRelay({ ...options, authorized: () => false }))
  for (const text of ['', '密码: 仅供检测', 'data:application/octet-stream;base64,AAAA']) {
    await assert.rejects(generateRelay({ ...options, prompt: text }))
  }
  let job!: Promise<string>
  options.store.transaction(() => { job = generateRelay(options) })
  await assert.rejects(job)
  settings.model.endpoint = 'http://localhost:11434/other'
  await assert.rejects(generateRelay(options))
  assert.equal(calls.length, 0)
})

test('P31 代发在途、丢回执、实盘重开后相同工作号不再调用', async t => {
  const barrier = Promise.withResolvers<Response>()
  const { options, calls } = fixture(t, () => barrier.promise)
  const home = mkdtempDisposableSync(join(tmpdir(), 'maxfo-relay-'))
  const file = join(home.path, 'payer.sqlite')
  let disk = new SqliteStore(file)
  t.after(() => { disk.close(); home.remove() })
  const first = generateRelay({ ...options, store: disk })
  await assert.rejects(generateRelay({ ...options, store: disk, prompt: '更换内容' }))
  assert.equal(calls.length, 1)
  barrier.reject(new Error('模拟服务错误的私密正文'))
  await assert.rejects(first, /待核对，未重复调用模型/)
  disk.close()
  disk = new SqliteStore(file)
  await assert.rejects(generateRelay({ ...options, store: disk }))
  assert.equal(calls.length, 1)
})

test('P31 中断、截断、工具、敏感输出、模型变化均不续写、不重试、不转交', async t => {
  const cases = [
    Response.json({}, { status: 429 }), completion(answer, 'length'), completion(answer, 'tool_calls'),
    completion('授权码: 仅供检测'), completion(answer, 'stop', 'other'),
    Response.json({ choices: [{ message: { content: answer } }] }),
  ]
  const { options, calls } = fixture(t, async () => cases[calls.length - 1])
  for (const [i] of cases.entries()) {
    const request = { ...options, requestId: 'case-' + i }
    await assert.rejects(generateRelay(request))
    await assert.rejects(generateRelay(request))
    assert.equal(calls.length, i + 1)
  }
})

test('P31 撤权、设置变化或关机时丢弃迟到答复，关闭信号直达传输', async t => {
  let barrier = Promise.withResolvers<Response>()
  const { options, calls, settings, controller } = fixture(t, () => barrier.promise)
  let valid = true
  for (const reason of ['revoked', 'changed', 'closed']) {
    valid = true
    settings.model.overrides!.chat.effort = 'low'
    barrier = Promise.withResolvers<Response>()
    const job = generateRelay({ ...options, requestId: reason, authorized: () => valid })
    if (reason === 'revoked') valid = false
    if (reason === 'changed') settings.model.overrides!.chat.effort = 'high'
    if (reason === 'closed') {
      controller.abort()
      assert.equal(calls.at(-1)?.signal.aborted, true)
    }
    barrier.resolve(completion())
    await assert.rejects(job)
  }
  assert.equal(calls.length, 3)
})

test('P31 本机演示标明模拟，单次完成且不触达模型端口', async t => {
  const { options, calls, settings } = fixture(t)
  settings.model.provider = 'demo'
  options.revision = relayModel(settings, 'proof').revision
  assert.match(await generateRelay(options), /本地演示/)
  await assert.rejects(generateRelay(options))
  assert.equal(calls.length, 0)
})
