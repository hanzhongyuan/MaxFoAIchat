import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import test from 'node:test'
import { buildWorker, buildWorkerProbe } from './build.mjs'

const windows = { skip: process.platform !== 'win32' && 'Windows job objects only' }

function workspace(t) {
  const dir = mkdtempDisposableSync(join(realpathSync.native(tmpdir()), 'maxfo-worker 夹具-'))
  t.after(() => dir.remove())
  return { cwd: dir.path, windowsHide: true, shell: false, env: { SystemRoot: process.env.SystemRoot } }
}

test('KX04 · interrupt the owner at CreateProcess return before any handshake', windows, async t => {
  const options = workspace(t)
  const probe = buildWorkerProbe(options.cwd)
  const fixture = 'setTimeout(() => { console.log("expired"); process.exit(91) }, 8000)'
  const child = spawn(probe, ['1', process.execPath, '-e', fixture], options)
  const closed = once(child, 'close')
  const stdout = buffer(child.stdout)
  try {
    const [event] = await once(child.stderr, 'data', { signal: AbortSignal.timeout(6000) })
    assert.equal(event.toString(), 'created-in-job\n')
    // The newly created Node process also owns both pipe ends. A leaked
    // process would keep them open until its 8-second safety timeout.
    const deadline = AbortSignal.timeout(4000)
    const eof = once(child, 'close', { signal: deadline })
    assert.equal(child.kill('SIGKILL'), true)
    await eof
    assert.equal((await stdout).length, 0)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
  }
})

test('KX04 · forward raw stdio, exact argv and the Node exit code without helper output', windows, t => {
  const options = workspace(t)
  const input = Buffer.alloc(256 * 1024)
  for (let i = 0; i < input.length; ++i) input[i] = i % 256
  const args = ['', '中文 目录\\', 'a\t"b"c', '\\'.repeat(5) + '"', '\\'.repeat(6), '%TEMP%', '&|!']
  const fixture = `
    import { buffer } from 'node:stream/consumers'
    setTimeout(() => process.exit(92), 8000).unref()
    const bytes = await buffer(process.stdin)
    process.stdout.write(bytes)
    process.stderr.write(JSON.stringify(process.argv.slice(1)))
    process.exitCode = 37
  `
  const result = spawnSync(buildWorker(), ['1', process.execPath, '--input-type=module', '-e', fixture, ...args],
    { ...options, input, timeout: 10000 })
  assert.ifError(result.error)
  assert.equal(result.status, 37)
  assert.deepEqual(result.stdout, input)
  assert.deepEqual(JSON.parse(result.stderr.toString()), args)
})

test('KX04 · reject invalid reservations, a different runtime or missing pipes before launch', windows, t => {
  const options = workspace(t)
  const helper = buildWorker()
  const node = process.execPath
  for (const [limit, path, stdio] of [
    ['0', node], ['9', node], ['01', node], ['1', 'node.exe'], ['1', join(options.cwd, 'node.exe')],
    ['1', node, ['ignore', 'pipe', 'pipe']],
  ]) {
    const result = spawnSync(helper, [limit, path, '--version'], { ...options, stdio, timeout: 5000 })
    assert.ifError(result.error)
    assert.equal(result.status, 125)
    assert.equal(result.stdout.length + result.stderr.length, 0)
  }
})

test('KX04 · build the shipping helper in a deeply nested desktop staging directory', windows, t => {
  const options = workspace(t)
  const target = join(options.cwd, 'runtime'.padEnd(Math.max(7, 220 - options.cwd.length), 'x'))
  mkdirSync(target)
  const helper = buildWorker(target)
  assert.deepEqual(readdirSync(target).sort(), ['MaxFoWorker.exe', 'MaxFoWorker.sha256'])
  const hash = createHash('sha256').update(readFileSync(helper)).digest('hex')
  assert.equal(readFileSync(join(target, 'MaxFoWorker.sha256'), 'ascii'), hash + '\n')
  const result = spawnSync(helper, ['1', process.execPath, '--version'], { ...options, timeout: 5000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0)
  assert.equal(result.stdout.toString().trim(), process.version)
  assert.equal(result.stderr.length, 0)
})
