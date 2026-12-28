import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { listenMaintenance } from '../src/cloud/maintenance/http.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function start(base: string) {
  const config = { root: join(base, 'data'), backupDir: join(base, 'backups') }
  const server = await listenMaintenance(config, { port: 0 })
  const token = new URL(server.link).hash.slice(1)
  const headers = { Authorization: 'Bearer ' + token }
  const api = (path: string, options: RequestInit = {}) =>
    fetch(server.url + '/api/' + path, { headers, ...options })
  const post = (path: string, data: object) => api(path, {
    method: 'POST', body: JSON.stringify(data), headers: { ...headers, 'Content-Type': 'application/json' },
  })
  async function status() {
    const response = await api('status')
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.ok(!JSON.stringify(data).includes(token))
    return data.job
  }
  async function waitFor(state: string, id?: string, bytes?: number) {
    const end = Date.now() + 20_000
    do {
      const job = await status()
      if (id) assert.equal(job.id, id)
      if (job?.state === state && (bytes === undefined || job.progress?.bytes === bytes)) return job
      if (job && job.state !== 'running') assert.fail(JSON.stringify(job))
      await delay(20)
    } while (Date.now() < end)
    assert.fail('maintenance job timeout')
  }
  async function run(kind: string, data: object, state = 'done') {
    const ack = await post(kind, data)
    assert.equal(ack.status, 202)
    const { job } = await ack.json()
    assert.deepEqual(job, { id: job.id, kind, state: 'running' })
    return waitFor(state, job.id)
  }
  return { ...server, ...config, token, headers, api, post, status, waitFor, run, [Symbol.asyncDispose]: server.close }
}

test('maintenance serves only local assets without disclosing or caching the capability', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-http-'))
  await using app = await start(dir.path)
  assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(app.link, app.url + '/#' + app.token)
  assert.match(app.token, /^[A-Za-z0-9_-]{43}$/)
  for (const path of ['/', '/app.js', '/style.css', '/icon.svg']) {
    const res = await fetch(app.url + path)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.match(res.headers.get('content-security-policy')!, /default-src 'none'/)
    assert.ok(!(await res.text()).includes(app.token))
  }
  for (const path of ['/index.html', '/http.ts', '/app.js?other', '/public/app.js']) {
    assert.equal((await fetch(app.url + path)).status, 404)
  }
})

test('maintenance checks the host, origin, bearer, request format and confirmations before launching work', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-requests-'))
  await using app = await start(dir.path)
  const forbidden = await new Promise<number | undefined>((resolve, reject) => {
    request(app.url, { headers: { Host: 'example.invalid' } }, response => {
      response.resume()
      resolve(response.statusCode)
    }).on('error', reject).end()
  })
  assert.equal(forbidden, 403)
  for (const origin of ['null', 'http://localhost:1', 'https://example.invalid']) {
    const res = await app.api('status', { headers: { ...app.headers, Origin: origin } })
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('access-control-allow-origin'), null)
  }
  assert.equal((await fetch(app.url + '/api/status?token=' + app.token)).status, 401)
  assert.equal((await app.api('status', { headers: { Authorization: 'Bearer ' + randomUUID() } })).status, 401)
  assert.equal((await app.api('status', { headers: { ...app.headers, Origin: app.url } })).status, 200)
  assert.equal((await app.api('backup', { method: 'POST', body: '{}' })).status, 415)
  const malformed = await app.api('backup', { method: 'POST', body: '{"passphrase":"' + randomUUID(),
    headers: { ...app.headers, 'Content-Type': 'application/json' } })
  assert.deepEqual(await malformed.json(), { error: 'INVALID_REQUEST' })
  assert.equal((await app.post('backup', { passphrase: 'x'.repeat(20_000) })).status, 413)
  assert.equal((await app.post('backup', { passphrase: randomUUID(), migrate: 'false' })).status, 400)
  for (const kind of ['restore', 'resume']) {
    const response = await app.post(kind, { confirm: 'true', file: 'test.maxfo', passphrase: randomUUID() })
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'CONFIRM_REQUIRED' })
  }
  assert.equal(await app.status(), null)
})

test('operator migrates an account via native and bearer download, binary upload, verify and restore', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-roundtrip-'))
  await using src = await start(join(dir.path, 'source'))
  await using dest = await start(join(dir.path, 'destination'))
  mkdirSync(src.root, { recursive: true })
  const db = new SqliteStore(join(src.root, 'cloud.sqlite'))
  let account: { accountId: string, token: string }
  try {
    account = await createCloud(db).call('auth.register', {
      username: '迁移验收', password: randomUUID(), deviceId: randomUUID(),
    }) as typeof account
  } finally { db.close() }
  const passphrase = randomUUID()
  const backup = await src.run('backup', { passphrase, migrate: true })
  assert.equal(backup.result.accounts, 1)
  assert.ok(!JSON.stringify(backup).includes(passphrase))
  const { file, size } = backup.result
  const download = await src.api('download?file=' + file)
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('content-length'), String(size))
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="' + file + '"')
  const bytes = await download.arrayBuffer()
  assert.deepEqual(Buffer.from(bytes), readFileSync(join(src.backupDir, file)))
  const form = (body: URLSearchParams, origin?: string) => fetch(src.url + '/api/download', {
    method: 'POST', headers: origin ? { Origin: origin } : {}, body,
  })
  const fields = new URLSearchParams({ file, token: src.token })
  assert.equal((await form(fields)).status, 403)
  assert.equal((await form(fields, 'http://example.invalid')).status, 403)
  assert.equal((await form(new URLSearchParams({ file, token: dest.token }), src.url)).status, 401)
  const native = await form(fields, src.url)
  assert.equal(native.status, 200)
  assert.deepEqual(await native.arrayBuffer(), bytes)
  fields.append('file', file)
  assert.equal((await form(fields, src.url)).status, 400)
  fields.append('extra', 'a'.repeat(2048))
  assert.equal((await form(fields, src.url)).status, 413)
  const invalid = await src.api('download?file=..%2Fdata%2Fcloud.sqlite')
  assert.deepEqual(await invalid.json(), { error: 'INVALID_NAME' })
  const uploaded = await dest.api('upload', { method: 'POST', body: bytes })
  assert.equal(uploaded.status, 200)
  const { file: imported } = await uploaded.json()
  assert.notEqual(imported, file)
  const failed = await dest.run('verify', { file: imported, passphrase: randomUUID() }, 'failed')
  assert.equal(failed.error, 'WRONG_PASSPHRASE')
  const checked = await dest.run('verify', { file: imported, passphrase })
  assert.equal(checked.result.sha256, backup.result.sha256)
  const selection = { file: imported, passphrase, confirm: true }
  assert.equal((await dest.post('restore', { ...selection, expectedSha256: 'short' })).status, 400)
  const changed = await dest.run('restore', { ...selection, expectedSha256: '0'.repeat(64) }, 'failed')
  assert.equal(changed.error, 'PACKAGE_CHANGED')
  await dest.run('restore', { ...selection, expectedSha256: checked.result.sha256 })
  const restored = new SqliteStore(join(dest.root, 'cloud.sqlite'))
  try { assert.equal((await createCloud(restored).authenticate(account.token)).accountId, account.accountId) }
  finally { restored.close() }
  await src.run('resume', { confirm: true })
})

test('a partial upload excludes all actions and disconnect releases the job and staged file', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-upload-'))
  await using app = await start(dir.path)
  const upload = request(app.url + '/api/upload', { method: 'POST', headers: app.headers })
  upload.on('error', () => {})
  try {
    upload.write('MAXFOBK1')
    const job = await app.waitFor('running', undefined, 8)
    assert.equal(job.kind, 'upload')
    for (const action of ['backup', 'restore', 'verify', 'resume', 'upload']) {
      const denied = await app.post(action, {})
      assert.equal(denied.status, 409)
      assert.deepEqual(await denied.json(), { error: 'BACKUP_BUSY' })
    }
    upload.destroy()
    const aborted = await app.waitFor('failed', job.id)
    assert.equal(aborted.error, 'OPERATION_FAILED')
    assert.deepEqual(readdirSync(app.backupDir), [])
    const bad = await app.api('upload', { method: 'POST', body: 'not a package' })
    assert.equal(bad.status, 400)
    assert.deepEqual(await bad.json(), { error: 'BAD_PACKAGE' })
  } finally { upload.destroy() }
})

test('shutdown prevents a pending JSON body from starting a new action', { timeout: 10_000 }, async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-drain-'))
  await using app = await start(dir.path)
  const action = request(app.url + '/api/resume', { method: 'POST', headers: {
    ...app.headers, 'Content-Type': 'application/json', Expect: '100-continue',
  } })
  try {
    action.flushHeaders()
    await once(action, 'continue')
    const response = once(action, 'response')
    const stopped = app.close()
    action.end('{"confirm":true}')
    const [denied] = await response
    assert.equal(denied.statusCode, 503)
    denied.resume()
    await stopped
    assert.deepEqual(readdirSync(dir.path), [])
  } finally { action.destroy() }
})

test('shutdown waits for an accepted backup after the HTTP acknowledgement', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'maintenance-close-'))
  await using app = await start(dir.path)
  mkdirSync(app.root, { recursive: true })
  const db = new SqliteStore(join(app.root, 'cloud.sqlite'))
  try { db.set('fixture', 'row', { content: 'temporary' }) } finally { db.close() }
  const ack = await app.post('backup', { passphrase: randomUUID(), migrate: false })
  assert.equal(ack.status, 202)
  assert.equal((await ack.json()).job.state, 'running')
  await Promise.all([app.close(), app.close()])
  assert.deepEqual(readdirSync(app.backupDir).map(name => name.endsWith('.maxfo')), [true])
  await assert.rejects(app.api('status'))
})
