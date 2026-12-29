import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import os from 'node:os'
import { isAbsolute, join, parse, sep } from 'node:path'

const maxBytes = 4 * 1024 * 1024
const maxModels = 128

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && b.isFile() && b.nlink === 1n
}

async function visibleModels(): Promise<string[]> {
  // local-codex.ts passes HOME/USERPROFILE to the CLI and omits CODEX_HOME.
  const home = os.homedir()
  if (!isAbsolute(home) || /^[/\\]{2}/.test(home)) return []
  const dir = join(home, '.codex')
  let parent = parse(dir).root
  for (const name of dir.slice(parent.length).split(sep)) {
    parent = join(parent, name)
    if (!(await lstat(parent)).isDirectory()) return []
  }
  const path = join(dir, 'models_cache.json')
  const file = await lstat(path, {bigint:true})
  if (!file.isFile() || file.nlink !== 1n || file.size <= 0n || file.size > maxBytes) return []
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    // On Windows O_NOFOLLOW may be unavailable. Check the open handle before reading.
    if (!sameFile(file, await handle.stat({bigint:true}))) return []
    const bytes = Buffer.alloc(Number(file.size))
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== bytes.length || !sameFile(file, await lstat(path, {bigint:true}))) return []
    const cache = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(cache?.models)) return []
    const ids = new Set<string>()
    for (const model of cache.models) {
      const slug = model?.slug
      if (model?.visibility !== 'list' || typeof slug !== 'string' || slug === 'codex-default' ||
          !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(slug)) continue
      ids.add(slug)
      if (ids.size === maxModels) break
    }
    return [...ids]
  } finally { await handle.close() }
}

/** Optional suggestions only. No CLI invocation, network request or user-supplied path. */
export async function codexModelList(): Promise<{models:string[]}> {
  try { return {models:await visibleModels()} }
  catch { return {models:[]} }
}
