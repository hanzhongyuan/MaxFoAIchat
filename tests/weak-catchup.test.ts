import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session, publicError } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'weak-desk-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const calls: string[] = []
  const watches: { changed: () => void, expired?: () => void, stopped: boolean }[] = []
  const faults = new Map<string, string>()
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    async call(action, input, token) {
      calls.push(action)
      const fault = faults.get(action)
      if (fault) throw new Error(fault)
      return cloud.call(action, input, token)
    },
    watch(_token, changed, expired) {
      const watch = { changed, expired, stopped: false }
      watches.push(watch)
      return () => { watch.stopped = true }
    },
  }
  const host = new Session(installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64')), remote)
  t.after(async () => {
    await host.close()
    db.close()
    dir.remove()
  })
  const user = { username: 'anna', password: randomUUID() }
  const count = (action: string) => calls.filter(name => name === action).length
  return { host, cloud, watches, faults, count, user }
}

for (const operation of ['auth.me', 'chat.state']) {
  test('确认注册后首次读取 ' + operation + ' 断线，保留恢复材料，只补同步，不重发注册', async t => {
    const { host, user, faults, watches, count } = fixture(t)
    faults.set(operation, 'CLOUD_RESULT_UNKNOWN')
    const { data, result } = await host.call('register', user)
    assert.equal(data.session?.username, user.username)
    assert.equal(data.online, false)
    assert.ok((result as { recoveryKey: string }).recoveryKey)
    assert.ok((result as { code: string }).code)
    assert.equal(watches.length, 0)
    await assert.rejects(host.call('friend.request', { username: 'bob' }), /等待连接恢复/)
    assert.equal(count('chat.request'), 0)
    faults.clear()
    assert.equal((await host.call('state', {})).data.online, false)
    t.mock.timers.tick(5_000)
    const synced = (await host.call('state', {})).data
    assert.equal(synced.online, true)
    assert.equal(synced.session?.accountId, data.session?.accountId)
    assert.equal(watches.length, 1)
    assert.equal(count('auth.register'), 1)
    assert.equal(count('auth.logout'), 0)
  })
}

test('新设备登录已生效，获取历史核验信息断线仍保留锁定状态，退出后停止补查', async t => {
  const { host, user, cloud, faults, count, watches } = fixture(t)
  const original = new SyncClient({
    call: cloud.call, deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(),
  })
  try { await original.register(user.username, user.password) } finally { original.expire() }
  faults.set('auth.history', 'CLOUD_UNAVAILABLE')
  const { data } = await host.call('login', user)
  assert.equal(data.session?.locked, true)
  assert.equal(data.online, false)
  assert.equal(watches.length, 0)
  faults.clear()
  t.mock.timers.tick(5_000)
  const { data: verified } = await host.call('state', {})
  assert.equal(verified.online, true)
  assert.equal(verified.session?.locked, true)
  assert.equal(count('auth.login'), 1)
  assert.equal(count('auth.history'), 2)
  faults.set('auth.history', 'CLOUD_TIMEOUT')
  t.mock.timers.tick(5_000)
  assert.equal((await host.call('state', {})).data.online, false)
  await host.call('logout', {})
  t.mock.timers.tick(10_000)
  assert.equal((await host.call('state', {})).data.session, undefined)
  assert.equal(count('auth.history'), 3)
})

test('设备列表更新失败不吞掉已成功的操作，撤销设备仍然结束本次会话', async t => {
  const { host, faults, user, watches, count } = fixture(t)
  await host.call('register', user)
  faults.set('auth.devices', 'CLOUD_BUSY')
  t.mock.timers.tick(10_001)
  const issued = await host.call('recovery.create', {})
  assert.ok((issued.result as { code: string }).code)
  assert.deepEqual(issued.data.devices, [])
  assert.match(issued.data.notice ?? '', /设备列表/)
  assert.match(publicError(new Error('CLOUD_BUSY')).message, /正忙/)
  faults.clear()
  t.mock.timers.tick(5_000)
  assert.ok((await host.call('state', {})).data.devices.some(device => device.current))
  assert.equal(count('auth.issueRecoveryCode'), 1)
  faults.set('auth.devices', 'AUTH_DEVICE_REVOKED')
  t.mock.timers.tick(10_001)
  await assert.rejects(host.call('state', {}), /已被撤销/)
  assert.equal(watches[0].stopped, true)
  assert.equal((await host.call('state', {})).data.session, undefined)
})

test('仅一次变更唤醒后断网，恢复时无额外通知也由原有轮询补齐好友申请', async t => {
  const { host, cloud, watches, faults, count, user } = fixture(t)
  await host.call('register', user)
  const peer = await cloud.call('auth.register', {
    username: 'bob', password: randomUUID(), deviceId: randomUUID(),
  }) as { token: string }
  await cloud.call('chat.request', { username: user.username }, peer.token)
  faults.set('chat.state', 'CLOUD_UNAVAILABLE')
  watches[0].changed()
  const lost = (await host.call('state', {})).data
  assert.equal(lost.online, false)
  assert.equal(lost.requests.length, 0)
  const before = count('chat.state')
  faults.clear()
  t.mock.timers.tick(5_001)
  await turn()
  assert.equal(count('chat.state'), before + 1)
  const recovered = (await host.call('state', {})).data
  assert.equal(recovered.online, true)
  assert.deepEqual(recovered.requests.map(r => r.from.username), ['bob'])
  assert.equal(count('chat.state'), before + 1)
})

test('重叠的状态轮询共享一次结果，跨命令或切换到新账号后忽略旧监听', async t => {
  const { host, watches, user, count } = fixture(t)
  await host.call('register', user)
  const first = host.call('state', {})
  assert.equal(first, host.call('state', {}))
  const quit = host.call('logout', {})
  const signedOut = host.call('state', {})
  assert.notEqual(first, signedOut)
  await Promise.all([assert.rejects(first, /会话已结束/), quit])
  assert.equal((await signedOut).data.session, undefined)
  assert.equal(watches[0].stopped, true)
  const other = await host.call('register', { username: 'bob', password: randomUUID() })
  const before = count('chat.state')
  watches[0].changed()
  watches[0].expired?.()
  assert.equal((await host.call('state', {})).data.session?.accountId, other.data.session?.accountId)
  assert.equal(count('chat.state'), before)
  watches[1].expired?.()
  assert.equal(watches[1].stopped, true)
  t.mock.timers.tick(20_000)
  await turn()
  assert.equal(count('chat.state'), before)
  assert.equal((await host.call('state', {})).data.session, undefined)
})
