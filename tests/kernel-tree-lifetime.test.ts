import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launchTrusted } from '../src/kernel/rpc/launcher.ts'
import { ProcessBudget } from '../src/kernel/rpc/policy.ts'

const windows = { skip: process.platform !== 'win32' && 'Windows process lifetime only' }
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const plugin = readFileSync(new URL('./fixtures/rpc/plugin.mjs', import.meta.url), 'utf8')
const killMs = 500

test('T28/T34 · the production launcher rejects a trusted fixture’s actual spawn request', windows, async () => {
  const entry = fileURLToPath(new URL('./fixtures/rpc/tree.mjs', import.meta.url))
  const { child, closed } = launchTrusted({ entry, digest: digest(readFileSync(entry)) })
  child.stderr.resume()
  const report = text(child.stdout)
  assert.equal(await closed, true)
  assert.equal(child.exitCode, 0)
  assert.deepEqual(JSON.parse(await report), { child: false, denial: 'ERR_ACCESS_DENIED' })
})

// A separate ESM instance lets us supply an already populated process tree to
// the real RpcSupervisor. Leave the production import and built-ins untouched.
async function withTreeLauncher() {
  const subject = new URL('../src/kernel/rpc/supervisor.ts?tree-lifetime', import.meta.url).href
  const launcher = new URL('./fixtures/rpc/tree-launcher.ts', import.meta.url).href
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (context.parentURL === subject && name === './launcher.ts') return next(launcher, context)
      return next(name, context)
    },
  })
  try {
    return await import(subject) as typeof import('../src/kernel/rpc/supervisor.ts')
  } finally { hooks.deregister() }
}

function alive(pid: number) {
  try { return process.kill(pid, 0) } // Existence probe only, never deliver a signal.
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
}

async function waitForExit(pids: number[], timeout: number) {
  const until = performance.now() + timeout
  while (pids.some(alive) && performance.now() < until) await delay(20)
  return pids.filter(alive)
}

for (const [scenario, independent] of [
  ['transport', false], ['contract', false], ['stop', false], ['hungStop', false],
  ['transport', true], ['contract', true], ['stop', true], ['hungStop', true],
] as const) {
  const startup = scenario === 'transport' || scenario === 'contract'
  const id = startup ? 'T28' : 'T34'
  const kind = independent ? 'independent child' : 'ordinary child'
  test(`${id} · Windows supervisor retires a populated fixture tree · ${scenario} · ${kind}`, windows, async t => {
    const { RpcSupervisor } = await withTreeLauncher()
    const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-tree-'))
    const file = (name: string) => join(dir.path, name)
    const entry = file(independent ? 'independent.mjs' : 'plugin.mjs')
    const source = scenario === 'hungStop' ? plugin.replace("const fault = 'none'", "const fault = 'hungStop'") : plugin
    writeFileSync(entry, source, { flag: 'wx' })
    const pool = new RpcSupervisor({
      allowed: [{ entry, sha256: digest(source) }], authorize: () => true, budget: new ProcessBudget(),
      protocols: scenario === 'transport' ? [8] : [1], killMs,
    })
    const roles = ['root', 'child', 'leaf']
    const pids: number[] = []
    t.after(async () => {
      try { await pool.close() }
      finally {
        if (!existsSync(file('observe'))) writeFileSync(file('observe'), '')
        assert.deepEqual(await waitForExit(pids, 12_000), [], 'fixture did not exit by its own deadline')
        dir.remove()
      }
    })
    const host = pool.bind({
      entry, trust: 'trusted', profileId: 'tree', partitionId: 'test', pluginId: 'fixture',
      activationId: scenario, planDigest: digest('tree'),
      services: ['echo', 'delay', 'info', 'reverse', 'stream', 'crash', 'malformed', 'write'].map(method => ({
        slot: 'text@1', method, version: scenario === 'contract' ? '2.0.0' : '1.0.0',
        effect: method === 'write' ? 'write' : 'read',
      })),
    })
    if (startup) {
      await assert.rejects(host.start(), { code: 'INCOMPATIBLE', stage: 'startup' })
      assert.equal(host.status.state, 'QUARANTINED')
      await assert.rejects(host.invoke('text@1', 'echo', 'hidden', { operationId: 'check' }), { code: 'QUARANTINED' })
    } else {
      await host.start()
      assert.equal(await host.invoke('text@1', 'echo', 'ready', { operationId: 'check' }), 'ready')
      assert.equal(pool.usage.hosts, 1)
      await pool.close()
      assert.equal(host.status.state, 'CLOSED')
    }
    assert.equal(host.status.ready, false)
    assert.equal(host.status.accepting, false)
    assert.equal(host.status.live, false)
    assert.equal(pool.usage.hosts, 0)

    const manager = Number(readFileSync(file('manager.pid'), 'utf8'))
    assert.ok(Number.isSafeInteger(manager) && manager > 0 && manager !== process.pid)
    assert.equal(alive(manager), false, 'Windows tree manager survived')
    for (const role of roles) {
      const { pid, ppid } = JSON.parse(readFileSync(file(role + '.json'), 'utf8'))
      assert.equal(ppid, pids.at(-1) ?? manager)
      assert.notEqual(pid, manager)
      assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && !pids.includes(pid))
      pids.push(pid)
    }
    assert.equal(alive(pids[0]), false, 'supervised root survived')
    // Allow the full configured grace period, including deferred handle release on Windows.
    await delay(killMs)
    const remaining = pids.slice(1).filter(alive)
    writeFileSync(file('observe'), '', { flag: 'wx' })
    assert.deepEqual(await waitForExit(pids, 12_000), [])
    await delay(60)
    for (const role of roles) assert.equal(existsSync(file(role + '.expired')), false)
    for (const [index, role] of roles.entries()) {
      const marker = file(role + '.observed')
      assert.equal(existsSync(marker), remaining.includes(pids[index]))
      if (existsSync(marker)) assert.equal(readFileSync(marker, 'utf8'), String(pids[index]))
    }
    t.diagnostic(`root exited, hosts=0, descendants responding after ${killMs} ms=${remaining.length}, after fixture exit=0`)
    assert.deepEqual(remaining, [], 'descendants still running after the shutdown grace period')
  })
}
