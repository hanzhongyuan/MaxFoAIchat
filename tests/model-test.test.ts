import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { codexEndpoint, installation, type Installation } from '../src/host/config.ts'
import { createCodexAdapter } from '../src/host/local-codex.ts'
import type { ReconnectObserver } from '../src/host/model-progress.ts'
import { probeModel } from '../src/host/model-test.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, ModelSettings } from '../src/shared/api.ts'

const primary: ModelSettings = {
  provider: 'api', model: 'writer', effort: 'medium', endpoint: 'https://model.invalid/v1', roles: ['chat'],
}
const standby = {provider: primary.provider, model: primary.model, endpoint: primary.endpoint, name: '备用', effort: 'low'}
const keys = [randomUUID(), randomUUID(), randomUUID()]
const privateResponse = 'private-' + randomUUID()
const reply = (content = privateResponse, model = primary.model, finish = 'stop') =>
  Response.json({model, choices: [{message: {role: 'assistant', content}, finish_reason: finish}]})
const streamReply = (model: string, finalModel = model) => new Response([
  'data: ' + JSON.stringify({model, choices: [{delta: {role: 'assistant', content: 'O'}}]}),
  'data: ' + JSON.stringify({model: finalModel, choices: [{delta: {content: 'K'}, finish_reason: 'stop'}]}),
  'data: [DONE]', '',
].join('\n\n'), {headers: {'content-type': 'text/event-stream'}})
const result = (data: AppState, id: string) => data.modelCatalog?.tests?.find(item => item.profileId === id)
const authorization = (init?: RequestInit) => new Headers(init?.headers).get('authorization')
const keyIndex = (init?: RequestInit) => keys.findIndex(key => authorization(init) === 'Bearer ' + key)

async function desktop(t: TestContext, transport: NonNullable<Installation['modelPort']>['fetch'], timeoutMs?: number) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, {recursive: true})
  const folder = mkdtempDisposableSync(join(root, 'model-test-'))
  const db = new SqliteStore()
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止访问外部网络') })
  const session = new Session({...installation(realpathSync.native(folder.path), 'embedded'),
    modelPort: {fetch: transport, timeoutMs}}, createCloud(db))
  t.after(async () => {
    await session.close()
    db.close()
    folder.remove()
    assert.equal(network.mock.callCount(), 0)
  })
  const user = {username: 'test-' + randomUUID(), password: randomUUID()}
  async function call(action: string, input: Input = {}) {
    const response = await session.call(action, input)
    const data = JSON.stringify(response)
    assert.equal([...keys, privateResponse].some(secret => data.includes(secret)), false, '不向窗口返回密钥或服务原文')
    return response.data
  }
  const start = (data: AppState, profileId: string) => call('model.test', {profileId, revision: data.modelCatalog!.revision})
  async function wait(profileId: string) {
    const end = Date.now() + 5_000
    do {
      const state = result(await call('state'), profileId)
      assert.ok(state)
      if (state.status !== 'running') {
        assert.ok(Number.isSafeInteger(state.elapsedMs) && state.elapsedMs! >= 0)
        return state
      }
      await delay(5)
    } while (Date.now() < end)
    assert.fail('模型测试未按期返回')
  }
  const configure = () => call('model.configure', {model: primary, apiKey: keys[0]})
  await assert.rejects(call('model.test', {profileId: 'demo', revision: 'old'}), /请先登录/)
  const initial = await call('register', user)
  return {initial, call, start, wait, configure, user}
}

test('逐个测试已保存连接，旧版和同址未分配的 API 独立使用各自密钥和默认强度，慢请求不阻塞窗口', async t => {
  const pending = Promise.withResolvers<Response>()
  const requests: {url: string; key: number; init?: RequestInit}[] = []
  const {initial, call, configure, start, wait} = await desktop(t, async (url, init) => {
    const key = keyIndex(init)
    requests.push({url: String(url), key, init})
    return key === 1 && requests.length === 2 ? pending.promise : reply()
  })
  const demo = result(await start(initial, 'demo'), 'demo')!
  assert.equal(demo.status, 'demo')
  assert.match(demo.message, /演示.*无需联网/)
  assert.equal(requests.length, 0)
  const legacy = await configure()
  const primaryId = legacy.modelCatalog!.assignments.chat!.profileId
  await start(legacy, primaryId)
  assert.equal((await wait(primaryId)).status, 'success')
  const added = await call('model.save', {revision: legacy.modelCatalog!.revision, profile: standby, apiKey: keys[1]})
  const {revision, profiles, assignments} = added.modelCatalog!
  const id = profiles.find(p => p.name === standby.name)!.id
  assert.equal(Object.values(assignments).some(item => item.profileId === id), false)
  await assert.rejects(start(legacy, id), /刷新/)
  await assert.rejects(start(added, 'missing'), /刷新/)
  for (const extra of [{apiKey: keys[0]}, {endpoint: primary.endpoint}, {prompt: 'custom'}, {effort: 'high'}]) {
    await assert.rejects(call('model.test', {profileId: id, revision, ...extra}), /已保存/)
  }
  const running = await start(added, id)
  assert.equal(result(running, id)?.status, 'running')
  assert.equal(result(await start(added, id), id)?.status, 'running')
  assert.equal(requests.length, 2)
  await start(added, primaryId)
  assert.equal((await wait(primaryId)).status, 'success')
  assert.equal(result(await call('state'), id)?.status, 'running')
  pending.resolve(reply())
  assert.equal((await wait(id)).status, 'success')
  const tested = await call('state')
  assert.deepEqual(tested.settings, added.settings)
  assert.deepEqual(tested.modelCatalog!.assignments, assignments)
  assert.deepEqual(tested.modelCatalog!.profiles, profiles)
  assert.equal(tested.modelCatalog!.revision, revision)
  assert.deepEqual(tested.messages, added.messages)
  const assigned = await call('model.assign', {revision, assignments: {chat: {profileId: id, effort: 'high'}}})
  await start(assigned, id)
  assert.equal((await wait(id)).status, 'success')
  assert.deepEqual(requests.map(r => r.key), [0, 1, 0, 1])
  for (const {url, key, init} of requests) {
    assert.equal(url, primary.endpoint + '/chat/completions')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    assert.deepEqual(JSON.parse(String(init?.body)), {model: primary.model, stream: true,
      reasoning_effort: key ? standby.effort : primary.effort, messages: [{role: 'user', content: '请只回复 OK。'}]})
  }
})

test('模型服务拒绝、断网、无效输出、截断或同一流混入多个模型都不算成功，不自动重试、续写或暴露原文', async t => {
  let send: () => Response
  let sent = 0
  const {configure, start, wait} = await desktop(t, async () => { sent++; return send() })
  const saved = await configure()
  const id = saved.modelCatalog!.assignments.chat!.profileId
  const error = (status: number, code?: string) => () =>
    Response.json({error: {code, message: privateResponse + keys[0]}}, {status})
  const cases: [() => Response, RegExp][] = [
    [error(401), /密钥/], [error(403), /权限/], [error(404, 'model_not_found'), /未找到该模型/],
    [error(422, 'unsupported_reasoning_effort'), /推理强度/], [error(429), /额度/], [error(503), /503/],
    [() => { throw new Error(privateResponse + keys[0]) }, /网络/],
    [() => reply('   '), /有效回复/], [() => reply(keys[0]), /有效回复/],
    [() => new Response(privateResponse, {status: 200}), /有效回复/],
    [() => reply('partial', primary.model, 'length'), /截断/],
    [() => streamReply('writer-v1', 'writer-v2'), /有效回复/],
    [() => reply('OK', primary.model, 'tool_calls'), /有效回复/],
  ]
  for (const [index, [mock, message]] of cases.entries()) {
    send = mock
    await start(saved, id)
    const state = await wait(id)
    assert.equal(state.status, 'failed')
    assert.match(state.message, message)
    assert.equal(sent, index + 1)
  }
})

test('同址模型各自展示重连次数，过滤诊断，恢复、成功和失败时清除重连状态', async t => {
  const observers: ReconnectObserver[] = []
  const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()]
  const {configure, start, wait, call} = await desktop(t, async (_, init, reconnect) => {
    const index = keyIndex(init)
    observers[index] = reconnect!
    return pending[index].promise
  })
  const saved = await configure()
  const added = await call('model.save', {profile: standby, revision: saved.modelCatalog!.revision, apiKey: keys[1]})
  const first = added.modelCatalog!.assignments.chat!.profileId
  const second = added.modelCatalog!.profiles.find(item => item.name === standby.name)!.id
  const waiting = result(await start(added, first), first)
  await start(added, second)
  const diagnostic = {attempt: 1, total: 4, raw: privateResponse + keys[0]}
  observers[0](diagnostic)
  observers[1]({attempt: 5, total: 4})
  diagnostic.attempt = 2
  const snapshot = await call('state')
  assert.deepEqual(result(snapshot, first), {
    profileId: first, status: 'running', message: '正在重新连接模型… 1/4', reconnecting: {attempt: 1, total: 4},
  })
  assert.deepEqual(result(snapshot, second), {
    profileId: second, status: 'running', message: '正在重新连接模型…', reconnecting: {},
  })
  observers[0]()
  observers[1]({attempt: 2, total: 4})
  const recovered = await call('state')
  assert.deepEqual(result(recovered, first), waiting)
  assert.equal(result(recovered, second)?.message, '正在重新连接模型… 2/4')
  observers[0]({})
  pending[0].resolve(reply())
  pending[1].resolve(Response.json({error: privateResponse}, {status: 401}))
  const success = await wait(first), failure = await wait(second)
  assert.equal(success.status, 'success')
  assert.equal(failure.status, 'failed')
  assert.equal(success.reconnecting, undefined)
  assert.equal(failure.reconnecting, undefined)
  observers[0]({attempt: 3, total: 4})
  observers[1]()
  const done = await call('state')
  assert.deepEqual(result(done, first), success)
  assert.deepEqual(result(done, second), failure)
})

test('超时后终止请求，迟到的重连通知和结果不覆盖下一次手动测试', async t => {
  const late = Promise.withResolvers<Response>()
  const requests: RequestInit[] = []
  const observers: ReconnectObserver[] = []
  const {configure, start, wait, call} = await desktop(t, async (_, init, reconnect) => {
    requests.push(init!)
    observers.push(reconnect!)
    reconnect?.({attempt: 1, total: 4})
    return requests.length === 1 ? late.promise : reply()
  }, 150)
  const saved = await configure()
  const id = saved.modelCatalog!.assignments.chat!.profileId
  await start(saved, id)
  const timedOut = await wait(id)
  assert.equal(timedOut.status, 'failed')
  assert.equal(timedOut.reconnecting, undefined)
  assert.match(timedOut.message, /超时/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].signal?.aborted, true)
  observers[0]({attempt: 2, total: 4})
  assert.deepEqual(result(await call('state'), id), timedOut)
  await start(saved, id)
  const success = await wait(id)
  assert.equal(success.status, 'success')
  observers[0]()
  late.resolve(Response.json({error: privateResponse}, {status: 401}))
  await delay(10)
  assert.deepEqual(result(await call('state'), id), success)
  assert.equal(requests.length, 2)
})

test('改密钥、换模型或退出时停止旧请求并移除过期状态，重新登录不恢复结果', async t => {
  const requests: RequestInit[] = []
  const observers: ReconnectObserver[] = []
  const {initial, start, wait, call, user} = await desktop(t, async (_, init, reconnect) => {
    requests.push(init!)
    observers.push(reconnect!)
    reconnect?.({attempt: 1, total: 4})
    if (requests.length === 2) return reply()
    return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error(privateResponse))))
  })
  const saved = await call('model.save', {profile: standby, revision: initial.modelCatalog!.revision, apiKey: keys[0]})
  const profile = saved.modelCatalog!.profiles.find(p => p.name === standby.name)!
  await start(saved, profile.id)
  const rotated = await call('model.save', {profile, revision: saved.modelCatalog!.revision, apiKey: keys[1]})
  assert.equal(result(rotated, profile.id), undefined)
  assert.equal(requests[0].signal?.aborted, true)
  await start(rotated, profile.id)
  assert.equal((await wait(profile.id)).status, 'success')
  const changed = await call('model.save', {revision: rotated.modelCatalog!.revision,
    profile: {...rotated.modelCatalog!.profiles.find(p => p.id === profile.id), model: 'new-writer'}})
  assert.equal(result(changed, profile.id), undefined)
  await start(changed, profile.id)
  observers[0]({attempt: 3, total: 4})
  observers[1]()
  assert.equal(result(await call('state'), profile.id)?.message, '正在重新连接模型… 1/4')
  assert.equal(JSON.parse(String(requests[2].body)).model, 'new-writer')
  assert.deepEqual(requests.map(keyIndex), [0, 1, 1])
  await call('logout')
  assert.equal(requests[2].signal?.aborted, true)
  observers[2]({attempt: 2, total: 4})
  const loggedIn = await call('login', user)
  assert.ok(loggedIn.modelCatalog)
  assert.equal(loggedIn.modelCatalog.tests, undefined)
})

test('未分配的本地模型可以返回别名对应的具体版本，单次流式推理不发送密钥或默认强度参数', async t => {
  const requests: Request[] = []
  const endpoint = 'http://127.0.0.1:11434/v1'
  const {initial, start, wait, call} = await desktop(t, async (url, init) => {
    requests.push(new Request(url, init))
    return requests.length === 1 ? streamReply('local-v2') : Response.json({error: privateResponse}, {status: 401})
  })
  const saved = await call('model.save', {revision: initial.modelCatalog!.revision,
    profile: {name: '未分配', provider: 'local', endpoint, model: 'local', effort: 'default'}})
  const id = saved.modelCatalog!.profiles.find(item => item.provider === 'local')!.id
  await start(saved, id)
  assert.equal((await wait(id)).status, 'success')
  assert.equal(requests.length, 1)
  const [request] = requests
  assert.equal(request.url, endpoint + '/chat/completions')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.has('authorization'), false)
  assert.deepEqual(await request.json(), {model: 'local', stream: true, messages: [{role: 'user', content: '请只回复 OK。'}]})
  await start(saved, id)
  const refused = await wait(id)
  assert.equal(refused.status, 'failed')
  assert.match(refused.message, /本机服务拒绝访问/)
  assert.equal(requests.length, 2)
})

test('本机 Codex 复用同一推理和流式解析路径，模拟执行只收到固定提示与已选模型及强度', async t => {
  const timers = t.mock.method(AbortSignal, 'timeout')
  const progress: unknown[] = []
  const calls: {args: string[], input: string}[] = []
  const adapter = createCodexAdapter(async (args, ctx) => {
    calls.push({args, input: ctx.input})
    ctx.receive('{"type":"thread.started"}')
    ctx.receive('{"type":"turn.started"}')
    ctx.receive('{"type":"error","message":"Reconnecting... 1/4"}')
    ctx.receive('{"type":"item.completed","item":{"type":"agent_message","text":"OK"}}')
    ctx.receive('{"type":"turn.completed"}')
    return true
  })
  const outcome = await probeModel({
    workspace: privateResponse, notifications: false, retryCount: 15, skillDepth: 8, retentionDays: 7,
    model: {provider: 'codex', model: 'mock-model', endpoint: codexEndpoint, effort: 'medium', roles: ['chat']},
  }, {fetch: async (url, init, reconnect) => {
    assert.equal(String(url), codexEndpoint + '/chat/completions')
    assert.equal(authorization(init), null)
    return adapter.complete(init!, reconnect)
  }}, new AbortController().signal, value => progress.push(value))
  assert.equal(outcome.status, 'success')
  assert.deepEqual(progress, [{attempt: 1, total: 4}, undefined])
  const budget = timers.mock.calls[0].arguments[0]
  assert.ok(budget > 175_000 && budget <= 180_000)
  assert.equal(calls.length, 1)
  const [{args, input}] = calls
  assert.equal(args[args.indexOf('--model') + 1], 'mock-model')
  assert.equal(args[args.indexOf('--effort') + 1], 'medium')
  assert.equal(args[args.indexOf('--web-search') + 1], 'disabled')
  assert.match(input, /请只回复 OK/)
  assert.equal(input.includes(privateResponse), false)
})
