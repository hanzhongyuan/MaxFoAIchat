import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { spawnNodeWorker } from '../src/kernel/rpc/worker-job.ts'

// Include the native creation-time probe in the standard tests/*.test.ts run.
createRequire(import.meta.url)('../ops/worker/worker.test.mjs')

const windows = { skip: process.platform !== 'win32' && 'Windows job objects only' }
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')

test('KX04 · the default Windows job permits only its root, independently of Node permissions', windows, async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-job 进程上限-'))
  t.after(() => dir.remove())
  const script = join(dir.path, 'root.mjs')
  writeFileSync(script, `
    import { spawnSync } from 'node:child_process'
    const result = spawnSync(process.execPath, ['--version'], { windowsHide: true, timeout: 3000 })
    console.log(JSON.stringify({ status: result.status, output: result.stdout?.length ?? 0 }))
  `, { flag: 'wx' })
  // This test-only script deliberately has no Node permission flags. No API
  // or binding allows production plugin code to choose these arguments.
  const run = async (limit?: number) => {
    const child = spawnNodeWorker([script], dir.path, limit)
    child.stderr.resume()
    const output = text(child.stdout)
    assert.equal((await once(child, 'close'))[0], 0)
    return JSON.parse(await output)
  }
  const result = await run()
  assert.notEqual(result.status, 0)
  assert.equal(result.output, 0)
  const control = await run(2)
  assert.equal(control.status, 0)
  assert.ok(control.output > 0)
})

test('KX04 · a missing or mismatched packaged job helper prevents startup without a fallback', windows, async t => {
  // Stage a private copy of just the launcher modules. Do not touch installed
  // runtime files or the developer cache shared by other test processes.
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-job 安装副本-'))
  t.after(() => dir.remove())
  const root = realpathSync.native(dir.path)
  const rpc = join(root, 'src', 'kernel', 'rpc')
  const runtime = join(root, 'runtime')
  mkdirSync(rpc, { recursive: true })
  mkdirSync(runtime)
  writeFileSync(join(root, 'package.json'), '{"type":"module"}')
  for (const file of ['policy.ts', 'launcher.ts', 'worker-job.ts']) {
    copyFileSync(new URL('../src/kernel/rpc/' + file, import.meta.url), join(rpc, file))
  }
  const { launchTrusted } = await import(pathToFileURL(join(rpc, 'launcher.ts')).href) as
    typeof import('../src/kernel/rpc/launcher.ts')
  const entry = join(root, 'fixture.mjs')
  const source = 'console.log("ready")'
  writeFileSync(entry, source)
  const launch = () => launchTrusted({ entry, digest: hash(source) })
  const refused = { code: 'SANDBOX_UNAVAILABLE', stage: 'startup' }
  assert.throws(launch, refused)

  const helper = join(runtime, 'MaxFoWorker.exe')
  const stamp = join(runtime, 'MaxFoWorker.sha256')
  const probe = spawnNodeWorker(['--version'], root)
  probe.stderr.resume()
  probe.stdout.resume()
  assert.equal((await once(probe, 'close'))[0], 0)
  copyFileSync(probe.spawnfile, helper)
  assert.throws(launch, refused)
  writeFileSync(stamp, hash('other binary') + '\n')
  assert.throws(launch, refused)
  writeFileSync(stamp, hash(readFileSync(helper)) + '\n')
  const { child, closed } = launch()
  const output = text(child.stdout)
  child.stderr.resume()
  assert.equal(await closed, true)
  assert.equal(child.spawnfile, helper)
  assert.equal(child.exitCode, 0)
  assert.equal((await output).trim(), 'ready')
})
