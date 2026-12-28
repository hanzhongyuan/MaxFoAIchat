import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

// Run with the packaged Node and launcher. Neither the check nor its fixture is
// shipped. Strip developer settings and avoid the user's profile and toolchain.
export function verifyWorker(root, profile) {
  const result = spawnSync(join(root, 'runtime', 'node.exe'), [import.meta.filename], {
    cwd: root, windowsHide: true, timeout: 20_000, encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, Path: join(process.env.SystemRoot, 'System32'),
      TMP: profile, TEMP: profile, TMPDIR: profile },
  })
  if (result.error) throw result.error
  assert.ok(result.status === 0 && result.stdout === 'ok', '包内工作进程启动或回收失败 ' + result.stderr)
}

async function probeWorker() {
  const root = process.cwd()
  assert.equal(process.execPath, join(root, 'runtime', 'node.exe'))
  const { launchTrusted } = await import(pathToFileURL(join(root, 'src', 'kernel', 'rpc', 'launcher.ts')))
  const dir = mkdtempDisposableSync(join(tmpdir(), 'MaxFo 工作进程-'))
  try {
    const entry = join(dir.path, 'probe.mjs')
    const source = [
      'import { text } from "node:stream/consumers"',
      'const reply = await text(process.stdin)',
      'process.stdout.write(JSON.stringify([process.ppid, process.execPath, process.permission.has("child"), reply]))',
    ].join('\n')
    writeFileSync(entry, source, { flag: 'wx' })
    const digest = createHash('sha256').update(source).digest('hex')
    const { child, closed } = launchTrusted({ entry, digest })
    child.stderr.resume()
    const output = text(child.stdout)
    child.stdin.end('probe')
    assert.equal(await closed, true)
    assert.equal(child.exitCode, 0)
    assert.equal(child.spawnfile, join(root, 'runtime', 'MaxFoWorker.exe'))
    assert.deepEqual(JSON.parse(await output), [child.pid, process.execPath, false, 'probe'])
  } finally {
    dir.remove()
  }
}

if (import.meta.main) {
  probeWorker().then(() => process.stdout.write('ok')).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
