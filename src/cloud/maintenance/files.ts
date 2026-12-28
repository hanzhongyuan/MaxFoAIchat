import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, unlink, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { noop, type Config, type Report } from './types.ts'

export const magic = Buffer.from('MAXFOBK1')
const valid = (name: string) => typeof name === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,125}\.maxfo$/.test(name) && !name.includes('..') &&
  !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\./i.test(name)

export async function directory(path: string) {
  if (!path) throw new Error('INVALID_DIRECTORY')
  await mkdir(path, { mode: 0o700, recursive: true })
  if (!(await lstat(path)).isDirectory()) throw new Error('INVALID_DIRECTORY')
  return realpath(path)
}
export async function destinations(config: Config) {
  const inside = (a: string, b: string) => {
    const rel = relative(a, b)
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
  }
  const separate = (a: string, b: string) => {
    if (!a || !b || inside(a, b) || inside(b, a)) throw new Error('INVALID_DIRECTORY')
  }
  // Reject reserved names such as restore.pending before making any directory.
  separate(config.root, config.backupDir)
  const root = await directory(config.root)
  const backups = await directory(config.backupDir)
  separate(root, backups)
  return { root, backups }
}
export async function syncDirectory(path: string) {
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

export async function writeAll(handle: FileHandle, bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.byteLength;) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset)
    if (bytesWritten <= 0) throw new Error('DISK_FULL')
    offset += bytesWritten
  }
}

export async function openDownload(config: Config, file: string) {
  if (!valid(file)) throw new Error('INVALID_NAME')
  const { backups } = await destinations(config)
  const path = join(backups, file)
  const info = await lstat(path).catch(() => undefined)
  if (!info?.isFile() || info.nlink !== 1 || await realpath(path) !== path) throw new Error('NO_BACKUP')
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const now = await handle.stat()
    if (!now.isFile() || info.dev !== now.dev || info.ino !== now.ino || now.nlink !== 1 || now.size !== info.size) {
      throw new Error('NO_BACKUP')
    }
    const probe = Buffer.alloc(magic.length)
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0)
    if (bytesRead !== probe.length || !probe.equals(magic)) throw new Error('BAD_PACKAGE')
    return { handle, size: now.size }
  } catch (err) {
    await handle.close()
    throw err
  }
}

export async function listFiles(backups: string) {
  const entries = await readdir(backups, { withFileTypes: true })
  const rows: { file: string, size: number, modifiedAt: string }[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !valid(entry.name)) continue
    const info = await lstat(join(backups, entry.name)).catch(() => undefined)
    if (info?.isFile() && info.nlink === 1) {
      rows.push({ file: entry.name, size: info.size, modifiedAt: info.mtime.toISOString() })
    }
  }
  return rows.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
}

/** Only complete files become visible. Names and directories always come from this process. */
export async function newPackage<T>(backups: string, label: 'backup' | 'move' | 'import',
  make: (handle: FileHandle, file: string) => Promise<T>) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const file = 'maxfo-' + label + '-' + stamp + 'Z-' + randomBytes(8).toString('hex') + '.maxfo'
  const path = join(backups, file)
  const part = path + '.part'
  const handle = await open(part, 'wx+', 0o600)
  try {
    const value = await make(handle, file)
    await handle.sync()
    await handle.close()
    await rename(part, path)
    await syncDirectory(backups)
    return value
  } catch (err) {
    await handle.close().catch(() => {})
    await unlink(part).catch(() => {})
    throw err
  }
}

export async function saveUpload(config: Config, bytes: AsyncIterable<Uint8Array>, report: Report = noop) {
  const { backups } = await destinations(config)
  return newPackage(backups, 'import', async (handle, file) => {
    let size = 0
    for await (const part of bytes) {
      if (size < magic.length) {
        const length = Math.min(part.byteLength, magic.length - size)
        if (!magic.subarray(size, size + length).equals(part.subarray(0, length))) throw new Error('BAD_PACKAGE')
      }
      await writeAll(handle, part)
      size += part.byteLength
      report({ phase: 'uploading', rows: 0, blocks: 0, bytes: size })
    }
    if (!size) throw new Error('EMPTY_UPLOAD')
    if (size < 128) throw new Error('BAD_PACKAGE')
    return { file, size }
  })
}
