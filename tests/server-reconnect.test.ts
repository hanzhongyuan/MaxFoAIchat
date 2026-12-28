import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { createCloudClient } from '../src/cloud/server/client.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

function fixture(t: TestContext, mode: 'remote' | 'embedded' = 'remote', requireModelSetup = false) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'reconnect-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const calls: string[] = []
  const watches: { changed: () => void, expired?: () => void, disconnected?: () => void, stopped: boolean }[] = []
  const faults = new Map<string, string>()
  const waits = new Map<string, () => Promise<void>>()
  const releases: (() => void)[] = []
  function pause(action: string) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    waits.set(action, () => {
      waits.delete(action)
      entered.resolve()
      return release.promise
    })
    releases.push(release.resolve)
    return { entered: entered.promise, release: release.resolve }
  }
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    async call(action, input, token) {
      calls.push(action)
      const fault = faults.get(action)
      const wait = waits.get(action)
      if (wait) await wait()
      if (fault) throw new Error(fault)
      return cloud.call(action, input, token)
    },
    watch(_token, changed, expired, disconnected) {
      const watch = { changed, expired, disconnected, stopped: false }
      watches.push(watch)
      return () => { watch.stopped = true }
    },
  }
  const install = installation(realpathSync.native(dir.path), mode, randomBytes(32).toString('base64'))
  const host = new Session({ ...install, requireModelSetup }, mode === 'remote' ? remote : cloud)
  t.after(async () => {
    for (const release of releases) release()
    await host.close()
    db.close()
    dir.remove()
  })
  const user = { username: 'anna', password: randomUUID() }
  const count = (action: string) => calls.filter(name => name === action).length
  const reconnect = () => host.call('server.reconnect', {})
  const local = async () => (await host.call('directory.view', { localOnly: true })).data
  return { host, cloud, watches, faults, count, user, pause, reconnect, local }
}

test('HTTP 正常时保留实时断线提示，手动重连跳过退避，旧监听不能清除提示或使账号失效', async t => {
  const { host, cloud, user, watches, count, reconnect, local } = fixture(t)
  await host.call('register', user)
  watches[0].disconnected?.()
  const before = (await host.call('state', {})).data
  assert.equal(before.online, true)
  assert.equal(before.realtimeDisconnected, true)
  assert.equal((await local()).realtimeDisconnected, true)
  const peer = await cloud.call('auth.register', {
    username: 'bob', password: randomUUID(), deviceId: randomUUID(),
  }) as { token: string }
  await cloud.call('chat.request', { username: user.username }, peer.token)
  const checks = count('auth.me')
  const retry = reconnect()
  assert.equal(retry, reconnect())
  // Count the foreground probe before the ordinary catch-up revalidates
  // the identity for its own directory read.
  assert.equal(count('auth.me'), checks + 1)
  assert.equal(watches[0].stopped, true)
  assert.equal(watches.length, 2)
  const { data, result } = await retry
  assert.equal(result, true)
  assert.equal(data.realtimeDisconnected, true)
  watches[0].changed()
  watches[0].expired?.()
  assert.equal((await local()).realtimeDisconnected, true)
  watches[1].changed()
  assert.equal((await local()).realtimeDisconnected, undefined)
  watches[0].disconnected?.()
  const synced = (await host.call('state', {})).data
  assert.equal(synced.realtimeDisconnected, undefined)
  assert.deepEqual(synced.requests.map(row => row.from.username), ['bob'])
  assert.equal(count('auth.register'), 1)
  assert.equal(count('auth.login'), 0)
  assert.equal(count('chat.request'), 0)
})

test('旧目录读取挂起时手动重连先返回，旧轮询迟报网络失败也不会覆盖已恢复的连接', async t => {
  const { host, user, watches, faults, pause, reconnect, local } = fixture(t)
  await host.call('register', user)
  const old = pause('chat.state')
  faults.set('chat.state', 'CLOUD_UNAVAILABLE')
  watches[0].changed()
  const poll = host.call('state', {})
  await old.entered
  faults.clear()
  const retry = reconnect()
  assert.equal(watches.length, 2)
  const pending = Symbol('blocked')
  const quick = await Promise.race([retry, turn(pending)])
  assert.notEqual(quick, pending)
  assert.equal((await retry).result, true)
  old.release()
  await poll
  assert.equal((await local()).online, true)
})

test('HTTP 仍断线时返回失败，可以马上再次重连，已确认的操作不会重发', async t => {
  const { host, user, faults, watches, count, reconnect } = fixture(t)
  await host.call('register', user)
  await host.call('recovery.create', {})
  faults.set('auth.me', 'CLOUD_TIMEOUT')
  const failed = await reconnect()
  assert.equal(failed.result, false)
  assert.equal(failed.data.online, false)
  assert.equal(failed.data.session?.username, user.username)
  faults.clear()
  const ok = await reconnect()
  assert.equal(ok.result, true)
  assert.equal(ok.data.online, true)
  assert.equal(count('auth.issueRecoveryCode'), 1)
  assert.equal(count('auth.register'), 1)
  assert.equal(watches.length, 3)
})

for (const [action, failure] of [['register', 'auth.me'], ['login', 'chat.state']]) {
  test(action + ' 已被接受，首次 ' + failure + ' 断线，手动补同步不受五秒退避影响', async t => {
    const { host, user, faults, count, watches, reconnect } = fixture(t)
    if (action === 'login') {
      await host.call('register', user)
      await host.call('logout', {})
    }
    const before = watches.length
    faults.set(failure, 'CLOUD_UNAVAILABLE')
    const { data } = await host.call(action, user)
    assert.ok(data.session)
    assert.equal(data.online, false)
    assert.equal((await reconnect()).result, false)
    assert.equal(watches.length, before)
    faults.clear()
    const retry = reconnect()
    assert.equal(retry, reconnect())
    const recovered = await retry
    assert.equal(recovered.result, true)
    assert.equal(recovered.data.online, true)
    assert.ok(recovered.data.session)
    assert.equal(recovered.data.session.accountId, data.session.accountId)
    assert.equal('token' in recovered.data.session, false)
    assert.equal(watches.length, before + 1)
    assert.equal(count('auth.register'), 1)
    assert.equal(count('auth.login'), action === 'login' ? 1 : 0)
  })
}

test('首次补同步已经由轮询启动，手动重连共享同一次初始化和监听', async t => {
  const { host, user, watches, faults, count, pause, reconnect } = fixture(t)
  faults.set('auth.me', 'CLOUD_UNAVAILABLE')
  await host.call('register', user)
  faults.clear()
  const checks = count('auth.me')
  const busy = pause('auth.me')
  t.mock.timers.tick(5_000)
  const poll = host.call('state', {})
  await busy.entered
  const manual = reconnect()
  assert.equal(count('auth.me'), checks + 1)
  busy.release()
  assert.equal((await manual).result, true)
  assert.equal((await poll).data.online, true)
  assert.equal(watches.length, 1)
})

for (const cold of [false, true]) {
  test((cold ? '首次同步' : '已启动账号') + '重连期间退出，旧请求和订阅不能影响下一账号', async t => {
    const { host, user, pause, watches, faults, reconnect, local } = fixture(t)
    if (cold) faults.set('auth.me', 'CLOUD_TIMEOUT')
    await host.call('register', user)
    faults.clear()
    const busy = pause('auth.me')
    const stale = assert.rejects(reconnect())
    await busy.entered
    const quit = host.call('logout', {})
    await assert.rejects(reconnect(), /请登录/)
    assert.ok(watches.every(w => w.stopped))
    busy.release()
    await stale
    assert.equal((await quit).data.session, undefined)
    if (cold) assert.equal(watches.length, 0)
    const previous = [...watches]
    const other = await host.call('register', { username: 'bob', password: randomUUID() })
    for (const w of previous) {
      w.disconnected?.()
      w.expired?.()
      w.changed()
    }
    assert.equal((await local()).session?.accountId, other.data.session?.accountId)
    assert.equal((await local()).realtimeDisconnected, undefined)
    watches.at(-1)?.expired?.()
    await assert.rejects(reconnect(), /请登录/)
    assert.equal((await host.call('state', {})).data.session, undefined)
  })
}

test('未登录和历史锁定时均不启动重连', async t => {
  const { host, cloud, user, watches, count, reconnect } = fixture(t)
  await assert.rejects(reconnect(), /请登录/)
  const original = new SyncClient({
    call: cloud.call, deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(),
  })
  try { await original.register(user.username, user.password) } finally { original.expire() }
  const { data } = await host.call('login', user)
  assert.equal(data.session?.locked, true)
  const checks = count('auth.me')
  await assert.rejects(reconnect(), /解锁/)
  assert.equal(count('auth.me'), checks)
  assert.equal(watches.length, 0)
})

test('嵌入式账号不能启动远程重连', async t => {
  const { host, user, reconnect } = fixture(t, 'embedded')
  await host.call('register', user)
  await assert.rejects(reconnect(), /远程账号/)
})

test('首次账号检查恢复时仍遵守模型配置要求，不提前打开工作台', async t => {
  const { host, user, faults, watches, count, reconnect } = fixture(t, 'remote', true)
  faults.set('auth.me', 'CLOUD_UNAVAILABLE')
  const { data } = await host.call('register', user)
  assert.equal(data.initializing, true)
  faults.clear()
  const response = await reconnect()
  assert.equal(response.result, true)
  assert.equal(response.data.modelSetupRequired, true)
  await assert.rejects(reconnect())
  assert.equal(watches.length, 0)
  assert.equal(count('auth.register'), 1)
  assert.equal(count('chat.state'), 0)
})

test('手动核验发现设备撤销时同步停止监听，不能继续重连', async t => {
  const { host, user, faults, watches, count, reconnect } = fixture(t)
  await host.call('register', user)
  faults.set('auth.me', 'AUTH_DEVICE_REVOKED')
  await assert.rejects(reconnect(), /撤销/)
  assert.ok(watches.every(w => w.stopped))
  await assert.rejects(reconnect(), /请登录/)
  assert.equal((await host.call('state', {})).data.session, undefined)
  assert.equal(count('auth.login'), 0)
})

test('实时监听仅在异常断线时发送提示，撤权和主动停止不进入重试', { timeout: 10_000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/api/events' })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const client = createCloudClient('http://127.0.0.1:' + address.port, { reconnectMaxMs: 50 })
  const events: string[] = []
  const expired = Promise.withResolvers<void>()
  let connects = 0
  server.on('connection', socket => {
    socket.on('error', () => socket.terminate())
    socket.once('message', () => {
      ++connects
      socket.send('{"type":"ready"}')
    })
  })
  const stop = client.watch('reader', () => {
    events.push('ready')
    for (const peer of server.clients) {
      if (connects === 1) peer.terminate()
      else peer.close(1008)
    }
  }, () => {
    events.push('expired')
    expired.resolve()
  }, () => {
    events.push('disconnected')
    throw new Error('listener failure')
  })
  t.after(async () => {
    stop()
    for (const peer of server.clients) peer.terminate()
    const closed = once(server, 'close')
    server.close()
    await closed
  })
  await expired.promise
  const ready = Promise.withResolvers<void>()
  const cancel = client.watch('reader', ready.resolve, () => events.push('expired'), () => events.push('disconnected'))
  await ready.promise
  const closed = Promise.all([...server.clients].map(socket => once(socket, 'close')))
  cancel()
  await closed
  await turn()
  assert.equal(connects, 3)
  assert.deepEqual(events, ['ready', 'disconnected', 'ready', 'expired'])
})
