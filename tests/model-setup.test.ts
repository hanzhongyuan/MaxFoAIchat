import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, ModelSettings } from '../src/shared/api.ts'

const api: ModelSettings = {
  provider: 'api', model: 'editor', endpoint: 'https://models.invalid/tenant-one/v1', effort: 'medium', roles: ['chat'],
}
const other = { ...api, endpoint: 'https://models.invalid/tenant-two/v1' }
const demo = { ...api, provider: 'demo', endpoint: 'http://127.0.0.1:11434/v1' }
const user = () => ({ username: 'user-' + randomUUID(), password: randomUUID() })

function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'model-setup-'))
  const db = new SqliteStore()
  const service = createCloud(db)
  const sessions: Session[] = []
  const keys = [randomUUID(), randomUUID()]
  const cloudCalls: string[] = []
  const requests: { url: string, keyIndex: number, model: string, question: string, reply: string }[] = []
  const vault = randomBytes(32).toString('base64')
  const leaked = (data: unknown) => keys.some(key => JSON.stringify(data)?.includes(key))
  let sentToCloud = false, unexpectedFetch = false
  const cloud: Cloud = {
    ...service,
    async call(action, input, token) {
      cloudCalls.push(action)
      if (leaked(input)) sentToCloud = true
      return service.call(action, input, token)
    },
  }
  t.mock.method(globalThis, 'fetch', async () => {
    unexpectedFetch = true
    throw new Error('This test only uses the injected model transport')
  })
  const fakeFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    const keyIndex = keys.findIndex(key => headers.get('authorization') === 'Bearer ' + key)
    const body = JSON.parse(String(init?.body))
    const reply = '接口已答复 ' + randomUUID()
    assert.equal(init?.method, 'POST')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal(leaked([String(input), body]), false)
    requests.push({ url: String(input), keyIndex, model: body.model, question: body.messages.at(-1).content, reply })
    return Response.json({ choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] })
  }
  t.after(async () => {
    for (const session of sessions) await session.close()
    db.close()
    try {
      assert.equal(unexpectedFetch, false)
      assert.equal(sentToCloud, false)
      // A key may be used by the configured model transport, but must not be
      // persisted as plaintext in account settings, the audit trail or SQLite.
      for (const file of readdirSync(dir.path, { recursive: true, withFileTypes: true })) {
        if (!file.isFile()) continue
        const bytes = readFileSync(join(file.parentPath, file.name))
        assert.equal(keys.some(key => bytes.includes(key)), false)
      }
    } finally { dir.remove() }
  })

  function desktop(device = 'first') {
    const install = installation(join(realpathSync.native(dir.path), device), 'remote', vault)
    const session = new Session({ ...install, requireModelSetup: true, modelPort: { fetch: fakeFetch } }, cloud)
    sessions.push(session)
    return async (action: string, input: Input = {}) => {
      const response = await session.call(action, input)
      assert.equal(leaked(response), false, 'Host response exposed model credentials')
      return response
    }
  }
  return { desktop, requests, cloudCalls, keys }
}

test('云端注册与重新登录均须先完成模型配置，不能通过普通设置、会话操作或演示模型跳过', async t => {
  const { desktop, requests, cloudCalls, keys } = fixture(t)
  const call = desktop()
  const credentials = user()
  const first = await call('register', credentials)
  assert.ok((first.result as { recoveryKey: string }).recoveryKey)
  assert.equal(first.data.modelSetupRequired, true)
  assert.equal(first.data.session?.locked, false)
  assert.deepEqual(first.data.conversations, [])
  await assert.rejects(call('settings.save', { settings: { ...first.data.settings, model: api } }), /请先保存模型配置/)
  await assert.rejects(call('agent.create', { name: '校对', role: '编辑', requestId: randomUUID() }), /请先保存模型配置/)
  await assert.rejects(call('send', { text: '未配置', requestId: randomUUID() }), /请先保存模型配置/)
  await assert.rejects(call('model.configure', { model: demo }), /请选择/)
  await assert.rejects(call('model.configure', { model: api }), /密钥/)
  await assert.rejects(call('model.configure', { model: { ...api, model: '  ' }, apiKey: keys[0] }), /必填/)
  await assert.rejects(call('model.configure', { model: { ...api, roles: ['memory'] }, apiKey: keys[0] }), /日常对话/)
  assert.equal((await call('state')).data.modelSetupRequired, true)
  assert.ok(!cloudCalls.some(name => name.startsWith('chat.')))
  assert.equal((await call('logout')).data.session, undefined)
  await assert.rejects(call('model.configure', { model: api, apiKey: keys[0] }), /请先登录/)
  const login = await call('login', credentials)
  assert.equal(login.data.modelSetupRequired, true)
  const configured = await call('model.configure', { model: api, apiKey: keys[0] })
  assert.ok(!configured.data.modelSetupRequired)
  assert.equal(configured.data.settings?.model.provider, 'api')
  await assert.rejects(call('settings.save', { settings: { ...configured.data.settings, model: demo } }), /日常对话/)
  assert.equal(requests.length, 0)
})

test('同设备重登沿用当前账号的模型，其他账号和新设备需单独设置，对话使用各自密钥', async t => {
  const { desktop, requests, keys } = fixture(t)
  const call = desktop()
  const credentials = user()
  const { result } = await call('register', credentials)
  await call('model.configure', { model: api, apiKey: keys[0] })
  const logout = await call('logout')
  assert.equal(logout.data.settings, undefined)
  assert.equal(logout.data.session, undefined)

  async function chat(client: ReturnType<typeof desktop>, model: ModelSettings, keyIndex: number) {
    const before = requests.length
    const { data } = await client('agent.create', { name: '校对', role: '编辑', requestId: randomUUID() })
    const question = '请核对这段测试文字'
    await client('send', { conversationId: data.activeId, requestId: randomUUID(), text: question })
    const deadline = Date.now() + 10_000
    do {
      const state = (await client('state')).data
      const request = requests[before]
      if (request && state.messages.some(m => m.agentId && m.text === request.reply)) {
        assert.equal(requests.length, before + 1)
        assert.equal(request.keyIndex, keyIndex)
        assert.equal(request.url, model.endpoint + '/chat/completions')
        assert.equal(request.model, model.model)
        assert.ok(request.question.includes(question))
        return
      }
      if (state.notice) assert.fail(state.notice)
      await wait(25)
    } while (Date.now() < deadline)
    assert.fail('没有收到测试模型的回复')
  }

  const reopened = desktop()
  const loggedIn = await reopened('login', credentials)
  assert.ok(!loggedIn.data.modelSetupRequired)
  assert.equal(loggedIn.data.settings?.model.endpoint, api.endpoint)
  await chat(reopened, api, 0)
  await reopened('logout')

  const second = await reopened('register', user())
  assert.equal(second.data.modelSetupRequired, true)
  assert.notEqual(second.data.settings?.model.endpoint, api.endpoint)
  await assert.rejects(reopened('model.configure', { model: api }), /密钥/)
  await reopened('model.configure', { model: api, apiKey: keys[1] })
  await chat(reopened, api, 1)
  await reopened('logout')
  assert.ok(!(await reopened('login', credentials)).data.modelSetupRequired)
  await chat(reopened, api, 0)
  await reopened('model.configure', { model: other, apiKey: keys[1] })
  await chat(reopened, other, 1)
  await reopened('logout')

  const laptop = desktop('second')
  assert.equal((await laptop('login', credentials)).data.session?.locked, true)
  const unlocked = await laptop('unlock', { recoveryKey: (result as { recoveryKey: string }).recoveryKey })
  assert.equal(unlocked.data.modelSetupRequired, true)
  await assert.rejects(laptop('model.configure', { model: api }), /密钥/)
})

test('模型服务的地址和路径参与本机绑定，地址变化须重新填写密钥，失败仍保留原配置', async t => {
  const { desktop, requests, keys } = fixture(t)
  const call = desktop()
  await call('register', user())
  const { data } = await call('model.configure', { model: api, apiKey: keys[0] })
  await call('model.configure', { model: { ...api, model: 'revised-editor' } })
  await assert.rejects(call('settings.save', { settings: { ...data.settings, model: other } }), /模型服务/)
  await assert.rejects(call('model.configure', { model: other }), /密钥/)
  await assert.rejects(call('model.configure', { model: { ...api, endpoint: 'https://other.invalid/v1' } }), /密钥/)
  assert.equal((await call('state')).data.settings?.model.model, 'revised-editor')
  const switched = await call('model.configure', { model: other, apiKey: keys[1] })
  assert.equal(switched.data.settings?.model.endpoint, other.endpoint)
  await assert.rejects(call('model.configure', { model: api }), /密钥/)
  assert.equal(requests.length, 0)
})
