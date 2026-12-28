import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const role = process.argv[2]
const independent = process.argv[3] === 'independent.mjs'
if (!role) {
  // Unmodified production launcher. Even if the permission changes, this probe
  // can only print the current Node version to an ignored stream and exit.
  let denial = null
  try { spawn(process.execPath, ['--version'], { stdio: 'ignore', windowsHide: true }) }
  catch (error) { denial = error.code }
  process.stdout.write(JSON.stringify({ child: process.permission.has('child'), denial }))
} else {
  if (!['root', 'child', 'leaf'].includes(role)) throw new Error('unknown fixture role')
  // Independent bound for each fixture, including when the test runner stops.
  setTimeout(() => {
    writeFileSync(role + '.expired', '')
    process.exit(1)
  }, 10_000).unref()
  writeFileSync(role + '.json', JSON.stringify({ pid: process.pid, ppid: process.ppid }), { flag: 'wx' })
  if (role !== 'leaf') {
    const next = role === 'root' ? 'child' : 'leaf'
    spawn(process.execPath, [process.argv[1], next], {
      stdio: 'ignore', windowsHide: true, detached: role === 'root' && independent,
    }).unref()
  }
  if (role === 'root') {
    // Do not reply to host.hello before both generations actually exist.
    while (!existsSync('leaf.json')) await delay(10)
    await import(pathToFileURL(join(process.cwd(), independent ? 'independent.mjs' : 'plugin.mjs')).href)
  } else {
    // No inherited RPC pipes. A response to this post-close marker proves the
    // descendant was still executing. Completion releases the event loop.
    while (!existsSync('observe')) await delay(20)
    writeFileSync(role + '.observed', String(process.pid), { flag: 'wx' })
  }
}
