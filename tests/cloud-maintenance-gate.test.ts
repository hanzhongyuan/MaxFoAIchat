import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempDisposableSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from 'pg'
import { createCloudClient } from '../src/cloud/server/client.ts'
import { guardCloud, isPaused, readAdminIds, runExclusive, runShared } from '../src/cloud/server/maintenance.ts'
import { ChangeFeed, type Cloud } from '../src/cloud/server/protocol.ts'

function home() { return mkdtempDisposableSync(join(tmpdir(), 'cloud-maintenance-')) }

function processAt(root: string, args = ['src/cloud/main.ts'], database?: string) {
  const child = spawn(process.execPath, args, {
    cwd: new URL('../', import.meta.url), windowsHide: true, timeout: 30_000, killSignal: 'SIGKILL',
    env: {
      MAXFO_CLOUD_DATA: root, MAXFO_CLOUD_PORT: '0',
      ...(database ? { MAXFO_CLOUD_DB: 'postgres', MAXFO_DATABASE_URL: database, MAXFO_CLOUD_WORKERS: '1' }
        : { MAXFO_CLOUD_DB: 'sqlite' }),
    },
  })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let errors = ''
  child.stderr.on('data', data => { errors += data })
  return {
    async line() {
      const next = await lines.next()
      assert.ok(!next.done, errors || 'child exited before reporting ready')
      return next.value
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    },
  }
}

function service(): Cloud {
  return {
    subscribe: new ChangeFeed().subscribe,
    call: async () => 'ok',
    authenticate: async () => ({ accountId: 'a', username: 'a', deviceId: 'd', expiresAt: 1 }),
  }
}

test('maintenance drains every in-flight call and session check while refusing new ones', async () => {
  using dir = home()
  const root = dir.path
  const call = Promise.withResolvers<void>()
  const session = Promise.withResolvers<void>()
  const backend = service()
  const guard = guardCloud(root, {
    ...backend,
    call: async () => { await call.promise; throw new Error('AUTH_REJECTED') },
    authenticate: async token => { await session.promise; return backend.authenticate(token) },
  })
  const oldCall = assert.rejects(guard.cloud.call('auth.me', {}), /AUTH_REJECTED/)
  const oldSession = guard.cloud.authenticate('token')
  const peer = guardCloud(root, service())
  let entered = false
  const operation = runExclusive(root, async gate => {
    entered = true
    assert.equal(gate.paused, false)
    await assert.rejects(peer.cloud.call('auth.me', {}), /CLOUD_UNAVAILABLE/)
    gate.setPaused(true)
    return 'done'
  })
  assert.equal(isPaused(root), true)
  await assert.rejects(guard.cloud.authenticate('token'), /CLOUD_UNAVAILABLE/)
  await assert.rejects(peer.cloud.call('auth.me', {}), /CLOUD_UNAVAILABLE/)
  guard.close()
  call.resolve()
  await oldCall
  await delay(60)
  assert.equal(entered, false)
  session.resolve()
  await oldSession
  assert.equal(await operation, 'done')
  assert.equal(isPaused(root), true)
  await assert.rejects(runExclusive(root, async gate => {
    assert.equal(gate.paused, true)
    gate.setPaused(false)
    throw new Error('restore failed')
  }), /restore failed/)
  assert.equal(isPaused(root), true)
  await runExclusive(root, async gate => gate.setPaused(false))
  assert.equal(await peer.cloud.call('auth.me', {}), 'ok')
  await assert.rejects(guard.cloud.authenticate('token'), /CLOUD_UNAVAILABLE/)
  peer.close()
})

test('online snapshots overlap calls, drain before migration and cannot enter while paused', async () => {
  using dir = home()
  const root = dir.path
  const guard = guardCloud(root, service())
  const stop = Promise.withResolvers<void>()
  let finished = false
  const snapshot = runShared(root, async () => {
    await stop.promise
    finished = true
    return 'snapshot'
  })
  assert.equal(await guard.cloud.call('test.call', {}), 'ok')
  const migrate = runExclusive(root, async gate => {
    assert.ok(finished)
    gate.setPaused(true)
  })
  const refuse = () => assert.rejects(runShared(root, async () => assert.fail('unexpected snapshot')), /CLOUD_BUSY/)
  await refuse()
  stop.resolve()
  assert.equal(await snapshot, 'snapshot')
  await migrate
  await refuse()
  await runExclusive(root, async gate => gate.setPaused(false))
  await assert.rejects(runShared(root, async () => { throw new Error('DISK_FULL') }), /DISK_FULL/)
  await runExclusive(root, async () => undefined)
  guard.close()
})

test('another process excludes operations, times out contenders and releases on crash', async () => {
  using dir = home()
  const root = dir.path
  const finish = Promise.withResolvers<void>()
  const guard = guardCloud(root, {
    ...service(),
    async call(action) {
      if (action === 'test.slow') {
        await finish.promise
        writeFileSync(join(root, 'finished'), '')
      }
      return 'ok'
    },
  })
  const pending = guard.cloud.call('test.slow', {})
  {
    await using writer = processAt(root, ['--input-type=module', '--eval', `
      import { existsSync } from 'node:fs'
      import { join } from 'node:path'
      import { runExclusive } from './src/cloud/server/maintenance.ts'
      await runExclusive(process.env.MAXFO_CLOUD_DATA, async gate => {
        gate.setPaused(true)
        console.log(existsSync(join(process.env.MAXFO_CLOUD_DATA, 'finished')) ? 'locked' : 'too early')
        await new Promise(() => setInterval(() => {}, 1000))
      })
    `])
    const deadline = performance.now() + 5_000
    while (!isPaused(root) && performance.now() < deadline) await delay(10)
    await assert.rejects(guard.cloud.call('test.call', {}), /CLOUD_UNAVAILABLE/)
    finish.resolve()
    await pending
    assert.equal(await writer.line(), 'locked')
    assert.equal(isPaused(root), true)
    await assert.rejects(guard.cloud.call('test.call', {}), /CLOUD_UNAVAILABLE/)
    await assert.rejects(guard.cloud.authenticate('token'), /CLOUD_UNAVAILABLE/)
    await assert.rejects(runExclusive(root, async () => assert.fail('entered during maintenance')), /CLOUD_BUSY/)
  }
  assert.equal(isPaused(root), false)
  assert.equal(await guard.cloud.call('test.call', {}), 'ok')
  await runExclusive(root, async gate => assert.equal(gate.paused, false))
  guard.close()
})

async function unavailable(url: string) {
  const health = await fetch(url + '/healthz')
  assert.equal(health.status, 503)
  assert.deepEqual(await health.json(), { error: 'CLOUD_UNAVAILABLE' })
  const request = await fetch(url + '/api/cloud', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'auth.me', input: {} }),
  })
  assert.equal(request.status, 503)
  assert.deepEqual(await request.json(), { error: 'CLOUD_UNAVAILABLE' })
}

async function checkAdminReload(root: string, url: string) {
  const admins = join(root, 'administrators.json')
  const client = createCloudClient(url)
  const account = await client.call('auth.register', {
    username: 'gate', password: 'Fixture!9-cloudA', deviceId: 'fixture',
  }) as { accountId: string, token: string }
  const admin = async () => (await client.call('auth.me', {}, account.token) as { admin: boolean }).admin
  assert.equal(await admin(), false)
  await runExclusive(root, async () => writeFileSync(admins, JSON.stringify([account.accountId])))
  assert.equal(await admin(), true)
  await runExclusive(root, async () => writeFileSync(admins, '[]'))
  assert.equal(await admin(), false)
  return account.token
}

test('cloud CLI respects interrupted restores before opening the store, reloads admins and restarts paused', async () => {
  using dir = home()
  const root = dir.path
  const marker = join(root, 'restore.pending')
  mkdirSync(marker)
  let token: string
  {
    await using server = processAt(root)
    const url = (await server.line()).split(' ')[2]
    await unavailable(url)
    await assert.rejects(runShared(root, async () => assert.fail('pending restore')), /CLOUD_BUSY/)
    assert.equal(existsSync(join(root, 'cloud.sqlite')), false)
    await runExclusive(root, async gate => {
      assert.equal(gate.paused, false)
      rmdirSync(marker)
      await unavailable(url)
    })
    assert.equal((await fetch(url + '/healthz')).status, 200)
    token = await checkAdminReload(root, url)
    await runExclusive(root, async gate => gate.setPaused(true))
    await unavailable(url)
  }
  {
    await using restarted = processAt(root)
    const url = (await restarted.line()).split(' ')[2]
    await unavailable(url)
    await runExclusive(root, async gate => {
      assert.equal(gate.paused, true)
      gate.setPaused(false)
    })
    assert.equal((await createCloudClient(url).authenticate(token)).username, 'gate')
  }
})

const database = process.env.MAXFO_TEST_DATABASE_URL
test('PostgreSQL CLI applies administrator changes on an existing worker without restart', {
  skip: !database && 'requires an isolated MAXFO_TEST_DATABASE_URL',
}, async () => {
  using dir = home()
  const url = new URL(database!)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    !url.searchParams.has('host') && !url.searchParams.has('options'))
  const schema = 'gate_' + randomBytes(12).toString('hex')
  const connection = new Client({ connectionString: database })
  await connection.connect()
  try {
    await connection.query('CREATE SCHEMA ' + schema)
    try {
      url.searchParams.set('options', '-c search_path=' + schema)
      await using server = processAt(dir.path, ['src/cloud/main.ts'], url.href)
      const address = (await server.line()).split(' ')[2]
      await checkAdminReload(dir.path, address)
      await runExclusive(dir.path, async () => unavailable(address))
    } finally { await connection.query('DROP SCHEMA ' + schema + ' CASCADE') }
  } finally { await connection.end() }
})

test('gate refuses WAL and malformed local administrator configuration fails closed', async () => {
  using dir = home()
  const root = dir.path
  const admins = join(root, 'administrators.json')
  assert.deepEqual(readAdminIds(root, undefined), [])
  writeFileSync(admins, '["restored"]')
  assert.deepEqual(readAdminIds(root, ''), ['restored'])
  writeFileSync(admins, '["restored",1]')
  assert.throws(() => readAdminIds(root, undefined), /CLOUD_INVALID_CONFIG/)
  assert.deepEqual(readAdminIds(root, ' system, second , '), ['system', 'second'])
  const db = new DatabaseSync(join(root, 'maintenance.sqlite'))
  try { db.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=1') } finally { db.close() }
  assert.equal(isPaused(root), true)
  const guard = guardCloud(root, service())
  await assert.rejects(guard.cloud.call('test.call', {}), /CLOUD_UNAVAILABLE/)
  await assert.rejects(runExclusive(root, async () => assert.fail()), /CLOUD_INVALID_CONFIG/)
  guard.close()
})
