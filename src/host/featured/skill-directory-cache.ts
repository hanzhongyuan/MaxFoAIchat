import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { PublicSkill } from '../../shared/featured.ts'

// One public directory per repository, scoped to this desktop service. Store
// neither queries nor user selections, document bodies, URLs or HTTP headers.
const maxBytes = 256 * 1024

export async function loadDirectory(root: string, key: string, now: number): Promise<unknown> {
  const path = join(root, key + '.json')
  try {
    if (!(await lstat(root)).isDirectory()) return
    const info = await lstat(path)
    if (!info.isFile() || info.size > maxBytes) return
    const handle = await open(path, 'r')
    try {
      const bytes = Buffer.alloc(info.size + 1)
      const { bytesRead } = await handle.read(bytes)
      if (bytesRead !== info.size) return
      const saved = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)))
      if (saved?.format !== 1 || saved.source !== key || !Number.isSafeInteger(saved.at) ||
          saved.at < 0 || saved.at > now || !Array.isArray(saved.entries) || saved.entries.length > 1000) return
      return saved.entries.map((row: { name: unknown, sha: unknown }) => ({ type: 'dir', name: row.name, sha: row.sha }))
    } finally { await handle.close() }
  } catch { /* A missing or unreadable cache is equivalent to a first launch. */ }
}

export async function saveDirectory(root: string, key: string, at: number, items: PublicSkill[], signal?: AbortSignal) {
  const temp = join(root, randomUUID() + '.tmp')
  try {
    if (signal?.aborted) return
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (!(await lstat(root)).isDirectory() || signal?.aborted) return
    const entries = items.map(item => ({ name: item.name, sha: item.version }))
    const handle = await open(temp, 'wx', 0o600)
    try {
      try { await handle.writeFile(JSON.stringify({ format: 1, source: key, at, entries })) }
      finally { await handle.close() }
      signal?.throwIfAborted()
      await rename(temp, join(root, key + '.json'))
    } catch { await unlink(temp).catch(() => {}) }
  } catch { /* A read-only desktop still has online search and the in-memory cache. */ }
}
