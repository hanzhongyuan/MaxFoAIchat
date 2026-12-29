import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { openApp, type AppOptions } from '../src/host/main.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { HostResponse, Input } from '../src/shared/api.ts'
import type { RecoveryInventory } from '../src/shared/recovery-inventory.ts'
import { fileScope } from '../ui/file-text/index.ts'

const key = () => randomBytes(32).toString('base64')

function fixture(t:TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 90
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, {recursive:true})
  const temporary = mkdtempDisposableSync(join(root, 'local-seat-'))
  const webRoot = realpathSync.native(temporary.path)
  writeFileSync(join(webRoot, 'index.html'), '<title>工作台</title>')
  const options = {home:join(webRoot, 'home'), webRoot, secret:key(), vaultKey:key(), port:0, standalone:true}
  const hosts = new Set<Awaited<ReturnType<typeof openApp>>>()
  t.after(async () => {
    for (const host of hosts) await host.close()
    temporary.remove()
  })
  async function start(overrides:Partial<AppOptions> = {}) {
    const config = {...options, ...overrides}
    const host = await openApp(config)
    hosts.add(host)
    const headers = {'x-maxfo-secret':config.secret}
    const page = await fetch(host.url, {headers})
    assert.equal(page.status, 200)
    await page.text()
    const cookie = page.headers.get('set-cookie')!.split(';')[0]
    const call = async (action='state', input:Input = {}, status=200) => {
      const response = await fetch(host.url+'/api', {
        method:'POST', headers:{...headers, cookie, 'content-type':'application/json'},
        body:JSON.stringify({action,input}),
      })
      const payload = await response.json() as HostResponse & {error?:string}
      assert.equal(response.status, status, payload.error)
      return payload
    }
    return {...host,call}
  }
  return {options, start}
}

test('单机首次打开直接就绪，查询并发只进入一次，关闭重启保留个人身份、设置和群聊', async t => {
  const {options, start} = fixture(t)
  mkdirSync(options.home)
  writeFileSync(join(options.home, 'desktop.vault'), randomBytes(56))
  const login = t.mock.method(SyncClient.prototype, 'login')
  const first = await start({requireModelSetup:true})
  assert.equal((await fetch(first.url)).status, 403)
  const [a,b] = await Promise.all([first.call(),first.call('directory.view',{localOnly:true})])
  assert.equal(login.mock.callCount(), 1)
  assert.equal(a.data.mode, 'embedded')
  assert.equal(a.data.standalone, true)
  assert.equal(b.data.standalone, true)
  assert.equal(a.data.session?.username, '本机用户')
  assert.equal(a.data.session?.locked, false)
  assert.deepEqual(b.data.session, a.data.session)
  assert.deepEqual(a.data.devices, [{id:a.data.session.deviceId, name:'本机', current:true,
    trusted:true, revoked:false, canVerify:false}])
  assert.deepEqual(b.data.devices, a.data.devices)
  assert.equal(a.data.modelSetupRequired, undefined)
  assert.ok(a.data.settings)
  assert.equal(a.result, undefined)
  assert.doesNotMatch(JSON.stringify([a,b]), /"(?:password|recoveryKey|recoveryCode|token|deviceSecret)"\s*:/)
  const group = await first.call('create', {requestId:randomUUID(), kind:'group', title:'资料整理'})
  const conversationId = group.data.activeId
  assert.ok(conversationId)
  await first.call('send', {conversationId, requestId:randomUUID(), text:'待归纳的本地记录'})
  await first.call('settings.save', {settings:{...a.data.settings, retryCount:4}})
  await first.close()
  const again = await start({secret:key()})
  const {data} = await again.call()
  assert.equal(data.standalone, true)
  assert.deepEqual(data.session, a.data.session)
  assert.deepEqual(data.devices, a.data.devices)
  assert.equal(data.settings?.retryCount, 4)
  assert.equal(data.activeId, conversationId)
  assert.equal(data.messages.filter(item => item.text === '待归纳的本地记录').length, 1)
})

test('单机项目文件和恢复清单使用当前本机设备，不产生其他设备的文件授权', async t => {
  const {start} = fixture(t)
  const app = await start()
  const {data} = await app.call('create', {requestId:randomUUID(), kind:'project', title:'项目资料'})
  const {accountId, deviceId} = data.session!
  const project = data.conversations.find(item => item.id === data.activeId)!
  assert.ok(fileScope(data, accountId, project))
  assert.equal(fileScope({...data,devices:[]}, accountId, project), undefined)
  for (const change of [{id:randomUUID()}, {trusted:false}, {revoked:true}, {current:false}]) {
    const devices = data.devices.map(d => ({...d,...change}))
    assert.equal(fileScope({...data,devices}, accountId, project), undefined)
  }
  const scope = {requestId:randomUUID(), conversationId:project.id}
  const options = await app.call('fileText.options',scope)
  assert.deepEqual((options.result as {grants:unknown[]}).grants, [])
  const inventory = (await app.call('restore.inventory',{requestId:randomUUID()})).result as RecoveryInventory
  assert.equal(inventory.accountId, accountId)
  assert.equal(inventory.deviceId, deviceId)
  assert.ok(Array.isArray(inventory.items))
})

test('单机拒绝账号切换、凭据导出、邮箱和恢复操作，拒绝后仍可工作', async t => {
  const {start} = fixture(t)
  const app = await start()
  const before = (await app.call()).data
  for (const action of ['register','login','email.login','logout','unlock','changePassword','history.export',
    'history.rotate','recovery.create','recovery.approve','device.trust','identity.rebuild','email.bind',
    'email.reset','server.reconnect']) {
    assert.match((await app.call(action, {interactive:true, confirmed:true}, 400)).error!, /单机版/)
  }
  const after = (await app.call('agent.create', {interactive:true, requestId:randomUUID(), name:'小满',role:'通用助手'})).data
  assert.equal(after.standalone, true)
  assert.deepEqual(after.session, before.session)
  assert.equal(after.agents.find(agent => agent.name === '小满')?.ownerId, before.session?.accountId)
})

test('单机入口拒绝外部连接或缺失的桌面握手和设备密钥，不写入目录', async t => {
  const {options} = fixture(t)
  const db = new SqliteStore()
  t.after(() => db.close())
  for (const change of [{cloudUrl:'https://invalid.example'}, {connection:createCloud(db)}, {secret:undefined},
    {secret:'short'}, {vaultKey:undefined}, {vaultKey:'invalid'}]) {
    await assert.rejects(openApp({...options, ...change}), /单机版/)
    assert.equal(existsSync(options.home), false)
  }
})

test('原账号入口仍需登录，单机模式拒绝接管同名账号，旧资料保持可用', async t => {
  const {start,options} = fixture(t)
  const legacy = await start({standalone:false})
  const initial = (await legacy.call()).data
  assert.equal(initial.session, undefined)
  assert.equal(initial.standalone, undefined)
  const input = {username:'本机用户', password:randomUUID()}
  const old = await legacy.call('register', input)
  await legacy.close()
  const before = readdirSync(options.home)
  await assert.rejects(openApp(options), /原有资料已保留/)
  assert.deepEqual(readdirSync(options.home), before)
  const again = await start({standalone:false})
  assert.equal((await again.call('login', input)).data.session?.accountId, old.data.session?.accountId)
})

test('首次注册回执后中断，重启只使用完整工作台，后续丢失密钥或文件也不重置', async t => {
  const {start,options} = fixture(t)
  const register = SyncClient.prototype.register
  const interrupted = t.mock.method(SyncClient.prototype, 'register', async function(this:SyncClient, name:string, password:string) {
    await register.call(this, name, password)
    throw new Error('INTERRUPTED')
  })
  await assert.rejects(openApp(options), /INTERRUPTED/)
  interrupted.mock.restore()
  const personal = join(options.home, 'personal')
  assert.equal(existsSync(personal), false)
  const app = await start()
  const original = (await app.call()).data.session
  await app.close()
  const identity = join(personal, 'identity.sealed')
  const sealed = readFileSync(identity)
  for (const home of [personal,options.home]) {
    await assert.rejects(openApp({...options, home, standalone:false}), /单机版专用目录/)
  }
  await assert.rejects(openApp({...options, vaultKey:key()}), /原有资料已保留/)
  assert.deepEqual(readFileSync(identity), sealed)
  writeFileSync(identity, 'incomplete')
  await assert.rejects(openApp(options), /原有资料已保留/)
  assert.equal(readFileSync(identity, 'utf8'), 'incomplete')
  writeFileSync(identity, sealed)
  const restored = await start()
  assert.deepEqual((await restored.call()).data.session, original)
})

test('本机身份已发布，首次读取中断，下一次刷新只打开原身份，不重新注册', async t => {
  const {start} = fixture(t)
  const register = t.mock.method(SyncClient.prototype, 'register')
  const app = await start()
  const first = register.mock.calls[0].result!
  const {accountId} = await first
  const refresh = t.mock.method(SyncClient.prototype, 'refresh', async () => {throw new Error('INTERRUPTED')})
  assert.match((await app.call('state', {}, 400)).error!, /原有资料已保留/)
  refresh.mock.restore()
  const restored = (await app.call()).data
  assert.equal(restored.session?.accountId, accountId)
  assert.equal(restored.standalone, true)
  assert.equal(register.mock.callCount(), 1)
})
