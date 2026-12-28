import assert from 'node:assert/strict'
import {randomBytes, randomUUID} from 'node:crypto'
import {mkdtempDisposableSync, readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test, {type TestContext} from 'node:test'
import {ModelManager} from '../src/harness/model/index.ts'
import {digest, type Installation} from '../src/host/config.ts'
import {UserError} from '../src/host/http.ts'
import {hasModelBinding, modelConnection, saveModelBinding} from '../src/host/model-connection.ts'
import {SqliteStore} from '../src/kernel/store/index.ts'
import type {ModelSettings} from '../src/shared/api.ts'

const api: ModelSettings = {
  provider: 'api', endpoint: 'https://service.example/deployment/v1', model: 'fixture',
  roles: ['chat'], effort: 'default',
}
const codex: ModelSettings = {...api, provider: 'codex', endpoint: 'http://127.0.0.1:0/codex/v1', model: 'codex-default'}
const local: ModelSettings = {...api, provider: 'local', endpoint: 'http://127.0.0.1:11434/v1'}
const ref = (model: ModelSettings) => 'api:' + digest(model.endpoint)
const chat = (model: ModelSettings) => model.endpoint + '/chat/completions'
const request = (key: string) => ({method: 'POST', headers: {authorization: 'Bearer ' + key}})
const account = randomUUID()

function device(): Installation {
  return {mode: 'remote', deviceId: randomUUID(), master: randomBytes(32), home: '/unused'}
}
function fixture(t: TestContext) {
  const store = new SqliteStore()
  t.after(() => store.close())
  return {store, install: device(), key: randomUUID()}
}

test('saved API access survives reopening locally but is bound to this account, device, master and base path', () => {
  using work = mkdtempDisposableSync(join(tmpdir(), 'model-binding-'))
  const path = join(work.path, 'local.sqlite')
  const install = device(), key = randomUUID()
  const original = new SqliteStore(path)
  try {
    assert.equal(hasModelBinding(original, install, account, api), false)
    saveModelBinding(original, install, account, api, key)
    assert.equal(JSON.stringify(original.entries('app.device.model-bindings')).includes(key), false)
  } finally { original.close() }
  assert.equal(readFileSync(path).includes(key), false)
  const opened = new SqliteStore(path)
  try {
    assert.equal(hasModelBinding(opened, install, account, api), true)
    assert.equal(hasModelBinding(opened, install, account, {...api, roles: ['review']}), false)
    const port = modelConnection(opened, install, account, () => api)
    assert.equal(port.credential?.(ref(api)), key)
    assert.equal(port.credential?.('other'), undefined)
    for (const other of [{...install, deviceId: randomUUID()}, {...install, master: randomBytes(32)}]) {
      assert.equal(hasModelBinding(opened, other, account, api), false)
      assert.equal(modelConnection(opened, other, account, () => api).credential?.(ref(api)), undefined)
    }
    assert.equal(hasModelBinding(opened, install, randomUUID(), api), false)
    for (const endpoint of ['https://other.example/deployment/v1', 'https://service.example/other/v1']) {
      const moved = {...api, endpoint}
      assert.equal(hasModelBinding(opened, install, account, moved), false)
      assert.throws(() => saveModelBinding(opened, install, account, moved), UserError)
      assert.equal(modelConnection(opened, install, account, () => moved).credential?.(ref(moved)), undefined)
    }
    assert.equal(port.credential?.(ref(api)), key)
  } finally { opened.close() }
})

test('model settings and credentials can be rolled back together, reused only on the same endpoint and replaced', t => {
  const {store, install, key} = fixture(t)
  const port = modelConnection(store, install, account, () => api)
  assert.throws(() => store.transaction(() => {
    saveModelBinding(store, install, account, api, key)
    store.set('app.settings', 'current', {model: api})
    throw new Error('cancelled')
  }), /cancelled/)
  assert.equal(port.credential?.(ref(api)), undefined)
  assert.equal(store.get('app.settings', 'current'), undefined)
  for (const invalid of ['', ' ', 'x\r\ny', 'x'.repeat(8193)]) {
    assert.throws(() => saveModelBinding(store, install, account, api, invalid), UserError)
  }
  saveModelBinding(store, install, account, api, key)
  saveModelBinding(store, install, account, {...api, model: 'other'})
  assert.equal(port.credential?.(ref(api)), key)
  const replacement = randomUUID()
  saveModelBinding(store, install, account, api, replacement)
  assert.equal(port.credential?.(ref(api)), replacement)
  assert.equal(hasModelBinding(store, install, account, codex), false)
  saveModelBinding(store, install, account, codex)
  assert.equal(hasModelBinding(store, install, account, codex), true)
  assert.equal(hasModelBinding(store, install, randomUUID(), codex), false)
  assert.equal(port.credential?.(ref(api)), undefined)
  assert.throws(() => saveModelBinding(store, install, account, api), UserError)
  saveModelBinding(store, install, account, local)
  assert.equal(hasModelBinding(store, install, account, codex), false)
  assert.equal(hasModelBinding(store, install, account, local), true)
  assert.equal(hasModelBinding(store, install, account, {...local, endpoint: api.endpoint}), false)
  assert.equal(hasModelBinding(store, install, account, {...local, provider: 'demo'}), false)
  assert.deepEqual(store.list('app.device.model-bindings'), [])
})

test('an unreadable local record prompts setup again without disturbing other users on this device', t => {
  const {store, install, key} = fixture(t)
  const other = randomUUID(), otherKey = randomUUID()
  saveModelBinding(store, install, account, api, key)
  const [[id]] = store.entries('app.device.model-bindings')
  saveModelBinding(store, install, other, api, otherKey)
  store.set('app.device.model-bindings', id, 'broken')
  assert.equal(hasModelBinding(store, install, account, api), false)
  assert.throws(() => saveModelBinding(store, install, account, api), UserError)
  saveModelBinding(store, install, account, local)
  assert.equal(modelConnection(store, install, other, () => api).credential?.(ref(api)), otherKey)
})

test('Host and real model gateway pass the key only to the confirmed API and omit it from the journal', async t => {
  const {store, install, key} = fixture(t)
  const posted: string[] = []
  install.modelPort = {
    timeoutMs: 3210, material: () => ({text: 'example', version: 'v1'}),
    async fetch(url, init) {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + key)
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      assert.equal(String(init?.body).includes(key), false)
      posted.push(String(url))
      return Response.json({model: api.model, choices: [{index: 0, finish_reason: 'stop', message: {role: 'assistant', content: 'ok'}}]})
    },
  }
  saveModelBinding(store, install, account, api, key)
  const port = modelConnection(store, install, account, () => api)
  assert.equal(port.timeoutMs, install.modelPort.timeoutMs)
  assert.equal(port.material, install.modelPort.material)
  const manager = new ModelManager(store, {...port, authorize: () => true})
  const answer = await manager.complete({
    actorId: 'chat', workId: 'review', requestId: 'first',
    config: {provider: 'openai-compatible', model: api.model, baseURL: api.endpoint,
      credentialRef: ref(api), allowOmitEffort: true},
    messages: [{role: 'user', content: 'hello'}],
  })
  assert.equal(answer.kind, 'answer')
  assert.deepEqual(posted, [chat(api)])
  assert.equal(JSON.stringify(store.list('harness.model.requests')).includes(key), false)
})

test('incorrect routes, stale headers and provider changes cannot dispatch a pending model call', async t => {
  const {store, install, key} = fixture(t)
  const network: string[] = []
  install.modelPort = {fetch: async (url, init) => {
    network.push(String(url))
    assert.equal(init?.redirect, 'error')
    return Response.json({})
  }}
  let current = api
  const port = modelConnection(store, install, account, () => current)
  saveModelBinding(store, install, account, api, key)
  for (const address of [chat(local), chat(codex), api.endpoint + '/models', chat(api) + '?x=1',
    'http://service.example/deployment/v1/chat/completions', 'https://service.example/v1/chat/completions']) {
    await assert.rejects(port.fetch(address, request(key)), UserError)
  }
  await assert.rejects(port.fetch(chat(api), {method: 'POST'}), UserError)
  await assert.rejects(port.fetch(chat(api), request(key + '\ninvalid')),
    error => error instanceof UserError && !error.message.includes(key))
  await assert.rejects(port.fetch(chat(api), {...request(key), signal: AbortSignal.abort()}), {name: 'AbortError'})
  saveModelBinding(store, install, account, api, randomUUID())
  await assert.rejects(port.fetch(chat(api), request(key)), UserError)
  current = codex
  await assert.rejects(port.fetch(chat(codex), {method: 'POST'}), UserError)
  saveModelBinding(store, install, account, codex)
  await assert.rejects(port.fetch(chat(codex), request(key)), UserError)
  await assert.rejects(port.fetch(codex.endpoint + '/models', {method: 'GET'}), UserError)
  await assert.rejects(port.fetch(chat(api), request(key)), UserError)
  // An empty body is rejected by the in-memory adapter before any CLI invocation.
  const response = await port.fetch(chat(codex), {method: 'POST'})
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), {error: {code: 'invalid_codex_request'}})
  current = {...local, endpoint: codex.endpoint}
  assert.equal(hasModelBinding(store, install, account, current), false)
  await assert.rejects(port.fetch(chat(codex), {method: 'POST'}), UserError)
  assert.deepEqual(network, [])
  current = local
  saveModelBinding(store, install, account, local)
  await assert.rejects(port.fetch(chat(local), request(key)), UserError)
  await port.fetch(chat(local), {method: 'POST'})
  await port.fetch(local.endpoint + '/models', {method: 'GET'})
  assert.deepEqual(network, [chat(local), local.endpoint + '/models'])
})
