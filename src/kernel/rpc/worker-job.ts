import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { RpcError } from './policy.ts'

const root = resolve(import.meta.dirname, '../../..')
const runtime = join(root, 'runtime')

function helperDirectory(): string {
  // The shipped host runs on runtime/node.exe. A missing or damaged install
  // must never fall back to a developer executable or a compiler.
  if (!relative(process.execPath, join(runtime, 'node.exe')) ||
      lstatSync(runtime, { throwIfNoEntry: false })) return runtime
  // The source checkout also supports invoking node --test directly. The
  // builder is local, cached, and excluded from the desktop image.
  const { buildWorker } = createRequire(import.meta.url)('../../../ops/worker/build.mjs')
  return dirname(buildWorker())
}

function jobExecutable(): string {
  try {
    const dir = helperDirectory()
    const helper = join(dir, 'MaxFoWorker.exe')
    const stamp = join(dir, 'MaxFoWorker.sha256')
    const binary = lstatSync(helper)
    const metadata = lstatSync(stamp)
    if (lstatSync(dir).isDirectory() && binary.isFile() && binary.nlink === 1 &&
        binary.size > 0 && binary.size <= 1024 * 1024 && metadata.isFile() &&
        metadata.nlink === 1 && metadata.size === 65 &&
        !/^[\\/]{2}/.test(helper) && !relative(helper, realpathSync.native(helper)) &&
        readFileSync(stamp, 'utf8') === createHash('sha256').update(readFileSync(helper)).digest('hex') + '\n') {
      return helper
    }
  } catch { /* No raw exceptions or fallback to a worker outside the job. */ }
  throw new RpcError('SANDBOX_UNAVAILABLE', 'startup')
}

/** Internal transport. Only the trusted launcher chooses the Node arguments. */
export function spawnNodeWorker(args: string[], cwd: string, limit = 1): ChildProcessWithoutNullStreams {
  const env: NodeJS.ProcessEnv = { TMP: cwd, TEMP: cwd, TMPDIR: cwd }
  const windows = process.platform === 'win32'
  if (windows && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
  // On Windows the returned child is the sole job owner. Its pipes connect
  // directly to Node, and killing it closes the job even if Node is blocked.
  return spawn(windows ? jobExecutable() : process.execPath,
    windows ? [String(limit), process.execPath, ...args] : args, {
      env, cwd, windowsHide: true, shell: false, detached: false, stdio: ['pipe', 'pipe', 'pipe']
    })
}
