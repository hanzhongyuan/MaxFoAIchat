import { createHash } from 'node:crypto'
import { closeSync, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync,
  rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { RpcError } from './policy.ts'
import type { RpcBinding, RpcSupervisorOptions } from './policy.ts'
import { spawnNodeWorker } from './worker-job.ts'

export const SHA256 = /^[a-fA-F0-9]{64}$/

function resolved(entry: string): string {
  try {
    if (isAbsolute(entry)) return realpathSync.native(entry)
  } catch {
    // Paths and native errors must not escape the trusted launcher.
  }
  throw new RpcError('UNTRUSTED_PACKAGE')
}

export class ApprovedEntries {
  #entries = new Map<string, string>()
  constructor(allowed: RpcSupervisorOptions['allowed']) {
    for (const { entry, sha256 } of allowed) {
      const path = resolved(entry)
      if (!SHA256.test(sha256) || this.#entries.has(path)) throw new RpcError('INVALID_MANIFEST')
      this.#entries.set(path, sha256.toLowerCase())
    }
  }

  pin(binding: RpcBinding): { entry: string, digest: string } {
    // Job lifetime control and Node permissions do not provide AppContainer
    // isolation. A manifest cannot enable untrusted workers.
    if (binding.trust !== 'trusted') throw new RpcError('SANDBOX_UNAVAILABLE')
    const entry = resolved(binding.entry)
    const digest = this.#entries.get(entry)
    if (!digest) throw new RpcError('UNTRUSTED_PACKAGE')
    return { entry, digest }
  }
}

function loadApproved(entry: string, digest: string): Buffer {
  try {
    const fd = openSync(entry, 'r')
    try {
      const info = fstatSync(fd)
      if (info.isFile() && info.size > 0 && info.size <= 16 * 1024 * 1024) {
        const bytes = readFileSync(fd)
        if (createHash('sha256').update(bytes).digest('hex') === digest) return bytes
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    // Deny on any inability to re-verify at launch.
  }
  throw new RpcError('UNTRUSTED_PACKAGE', 'startup')
}

/**
 * Cooperative, trusted, self-contained ESM workers only. The installed bytes are
 * re-verified and copied, so swapping the original after validation cannot change
 * what this process starts. No NODE_OPTIONS, inherited PATH, shell or extra fds.
 */
export function launchTrusted(pinned: { entry: string, digest: string }) {
  if (process.versions.electron || !process.allowedNodeEnvironmentFlags.has('--permission')) {
    throw new RpcError('SANDBOX_UNAVAILABLE', 'startup')
  }
  const bytes = loadApproved(pinned.entry, pinned.digest)
  const cwd = mkdtempSync(join(tmpdir(), 'maxfo-rpc-'))
  const script = join(cwd, 'worker.mjs')
  const cleanup = () => {
    // Never recurse into a directory after it has been visible to another process.
    let clean = true
    try { unlinkSync(script) } catch { clean = false }
    try { rmdirSync(cwd) } catch { clean = false }
    return clean
  }
  try {
    writeFileSync(script, bytes, { flag: 'wx', mode: 0o600 })
    // Windows packaged applications can redirect %TEMP% via a reparse point.
    // Never widen file access to the parent directory just to resolve the main module.
    const child = spawnNodeWorker(['--permission', '--preserve-symlinks-main',
      '--allow-fs-read=' + script, script], cwd)
    const closed = new Promise<boolean>(resolve => child.once('close', () => resolve(cleanup())))
    return { child, closed }
  } catch (error) {
    cleanup()
    if (error instanceof RpcError) throw error
    throw new RpcError('UNAVAILABLE', 'startup')
  }
}
