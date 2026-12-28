import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { encodeFrame, ProcessBudget, RpcSupervisor } from '../src/kernel/rpc/index.ts'
import { launchTrusted } from '../src/kernel/rpc/launcher.ts'

const windows = { skip: process.platform !== 'win32' && 'Windows job objects only' }
const hash = (source: string) => createHash('sha256').update(source).digest('hex')
const hello = encodeFrame({ jsonrpc: '2.0', method: 'host.hello', id: 'hello',
  params: { challenge: 'fixture', planDigest: hash('plan'), versions: [1] } })
const plugin = readFileSync(new URL('./fixtures/rpc/plugin.mjs', import.meta.url), 'utf8')

function fixture(t: TestContext, source: string) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-job-'))
  t.after(() => dir.remove())
  const entry = join(dir.path, 'plugin.mjs')
  writeFileSync(entry, source, { flag: 'wx' })
  return { entry, digest: hash(source) }
}

// Existence probes are limited to IDs reported by these test fixtures. Only
// ChildProcess handles returned to the test are ever used for termination.
async function gone(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid)
  const until = performance.now() + 1000
  do {
    try { process.kill(pid, 0) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    await delay(10)
  } while (performance.now() < until)
  assert.fail('fixture process still alive after job closure')
}

test('KX04 · loss of the job owner during hello reaps the trusted worker and its temporary copy', windows, async t => {
  const source = `
    import { readFileSync } from 'node:fs'
    import { join } from 'node:path'
    setTimeout(() => process.exit(2), 10000)
    process.stdin.once('data', () => {
      let denial
      try { readFileSync(join(process.cwd(), 'another-file')) }
      catch (error) { denial = error.code }
      console.log(JSON.stringify({
        pid: process.pid, parent: process.ppid, keys: Object.keys(process.env),
        tmp: process.env.TMP, script: process.argv[1], denial,
        self: readFileSync(process.argv[1], 'utf8').length,
        write: process.permission.has('fs.write'), child: process.permission.has('child')
      }))
    })
  `
  const { child, closed } = launchTrusted(fixture(t, source))
  const lines = createInterface({ input: child.stdout })
  child.stderr.resume()
  try {
    const report = once(lines, 'line', { signal: AbortSignal.timeout(8_000) })
    child.stdin.write(hello)
    const info = JSON.parse((await report)[0])
    assert.equal(info.parent, child.pid)
    assert.equal(info.self, source.length)
    assert.equal(info.script, join(info.tmp, 'worker.mjs'))
    assert.equal(info.denial, 'ERR_ACCESS_DENIED')
    assert.equal(info.write, false)
    assert.equal(info.child, false)
    assert.deepEqual(info.keys.map((key: string) => key.toUpperCase()).sort(), ['SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR'])
    assert.equal(child.kill('SIGKILL'), true)
    assert.equal(await closed, true)
    await gone(info.pid)
    assert.equal(existsSync(info.tmp), false)
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  }
})

test('KX04 · closing one partition leaves the other worker, epoch and reservation intact', windows, async t => {
  const { entry, digest } = fixture(t, plugin)
  const pool = new RpcSupervisor({
    allowed: [{ entry, sha256: digest }], authorize: () => true, budget: new ProcessBudget(2)
  })
  const bind = (partitionId: string) => pool.bind({
    profileId: 'test', pluginId: 'same', activationId: 'active', partitionId, planDigest: hash('plan'),
    entry, trust: 'trusted',
    services: ['echo', 'delay', 'info', 'reverse', 'stream', 'crash', 'malformed', 'write'].map(method => ({
      slot: 'text@1', method, version: '1.0.0', effect: method === 'write' ? 'write' : 'read'
    }))
  })
  const one = bind('one')
  const two = bind('two')
  const pid = async (host: typeof one) =>
    (await host.invoke('text@1', 'info', {}, { operationId: 'info' }) as { pid: number }).pid
  try {
    const [first, second] = await Promise.all([pid(one), pid(two)])
    assert.notEqual(first, second)
    const identity = two.identity
    assert.equal(pool.usage.hosts, 2)
    await one.close()
    await gone(first)
    assert.equal(pool.usage.hosts, 1)
    assert.equal(await pid(two), second)
    assert.equal(two.identity, identity)
    await two.close()
    await gone(second)
    assert.equal(pool.usage.hosts, 0)
  } finally { await pool.close() }
})

test('KX04 · a lost supervisor leaves no job owner, worker or detached fixture descendants', windows, async t => {
  const dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), 'maxfo-job-tree-'))
  t.after(async () => {
    // Windows may briefly retain a current-directory handle after process exit.
    const until = performance.now() + 1000
    for (;;) {
      try { return dir.remove() }
      catch (error) {
        if (performance.now() >= until ||
            !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        await delay(20)
      }
    }
  })
  const file = (name: string) => join(dir.path, name)
  const entry = file('independent.mjs')
  writeFileSync(entry, plugin, { flag: 'wx' })
  // Only the test factory can start the multi-process tree. Its root will not
  // reply to hello until the detached child and its leaf are both running.
  const launcher = new URL('./fixtures/rpc/tree-launcher.ts', import.meta.url).href
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { launchTrusted } from ${JSON.stringify(launcher)}
    const { child, closed } = launchTrusted(${JSON.stringify({ entry, digest: hash(plugin) })})
    child.stderr.resume()
    child.stdout.once('data', () => console.log(child.pid))
    child.stdin.write(Buffer.from('${hello.toString('base64')}', 'base64'))
    const limit = setTimeout(() => child.kill(), 10000)
    closed.then(() => clearTimeout(limit))
  `], {
    cwd: dir.path, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    env: { SystemRoot: process.env.SystemRoot, TEMP: dir.path, TMP: dir.path, TMPDIR: dir.path }
  })
  const closed = once(owner, 'close')
  const lines = createInterface({ input: owner.stdout })
  owner.stderr.resume()
  try {
    const manager = Number((await once(lines, 'line', { signal: AbortSignal.timeout(8_000) }))[0])
    const pids = [manager]
    for (const role of ['root', 'child', 'leaf']) {
      const { pid, ppid } = JSON.parse(readFileSync(file(role + '.json'), 'utf8'))
      assert.equal(ppid, pids.at(-1))
      pids.push(pid)
    }
    assert.equal(owner.kill('SIGKILL'), true)
    await closed
    await Promise.all(pids.map(gone))
  } finally {
    lines.close()
    if (owner.exitCode === null && owner.signalCode === null) owner.kill()
    await closed
    // On failure, let the independent fixtures observe the marker and exit.
    writeFileSync(file('observe'), '', { flag: 'wx' })
  }
})
