import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  readdirSync, realpathSync, writeFileSync, type BigIntStats,
} from 'node:fs'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { ensure, WorkspaceError, type Binding, type FileIdentity } from './types.ts'

export function digest(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function pathKey(path: string) {
  return path.normalize('NFC').toUpperCase()
}

/** Accept the same subset of names on every platform, including when restoring onto Windows. */
export function safePath(input: string): string {
  ensure(typeof input === 'string' && input.length > 0 && input.length <= 4096 && !/[\ud800-\udfff]/u.test(input),
    'path', '请输入有效的相对路径')
  const parts = input.replaceAll('\\', '/').split('/')
  for (const part of parts) {
    ensure(part.length > 0 && part.length <= 255 && !/[ .]$/.test(part) &&
      !/[<>:"|?*\x00-\x1f\x7f]/.test(part) &&
      !/^(?:con(?:in\$|out\$)?|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part) &&
      !/\.lnk$|\.url$|\.scf$|^\.maxfo-/i.test(part),
    'path', '路径包含特殊名称、快捷方式或越界路径')
  }
  return parts.join('/')
}

export function identity(info: BigIntStats): string {
  ensure(info.ino !== 0n, 'identity', '当前介质不支持可靠的对象标识')
  return [info.dev, info.ino, info.birthtimeNs].join('/')
}

function directoryIdentity(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  ensure(info && info.isDirectory() && !info.isSymbolicLink(), 'directory', '目录不可用或属于链接')
  return identity(info)
}

function rootIdentity(path: string): string {
  const drive = parse(path).root
  let current = drive
  for (const part of relative(drive, path).split(sep)) {
    current = join(current, part)
    directoryIdentity(current)
  }
  ensure(relative(path, realpathSync.native(path)) === '', 'directory', '目录重定向，需重新绑定')
  return directoryIdentity(path)
}

export function locateRoot(directory: string): Binding {
  ensure(typeof directory === 'string' && isAbsolute(directory) && !/^[/\\]{2}/.test(directory),
    'directory', '请选择本地的绝对目录')
  // Windows can relocate the package's entire AppData tree via a junction. Pin the
  // physical location once, then walk only that location (never re-follow an alias).
  directoryIdentity(directory)
  const root = resolve(realpathSync.native(directory))
  ensure(root !== parse(root).root && !/^[/\\]{2}/.test(root), 'directory', '请选择专用的本地子目录')
  return { id: randomUUID(), root, identity: rootIdentity(root) }
}

export function verifyRoot(binding: Binding) {
  try {
    if (rootIdentity(binding.root) === binding.identity) return
  } catch { /* Preserve all intents and report a missing drive as a single recoverable state. */ }
  throw new WorkspaceError('root-changed', '原工作区不可用或已更换，请接回原盘或重新绑定')
}

export interface Location {
  full: string
  parent: string
  parentIdentity: string
}

export function assertName(parent: string, part: string) {
  const names = readdirSync(parent).filter(name => pathKey(name) === pathKey(part))
  const exists = !!lstatSync(join(parent, part), { throwIfNoEntry: false })
  // Short names and alternate spellings must never point at a different directory entry.
  ensure(exists ? names.length === 1 && names[0] === part : names.length === 0,
    'alias', '文件存在同名或别名冲突')
  return exists
}

export function locate(binding: Binding, path: string, createParents = false): Location {
  const parts = safePath(path).split('/')
  const file = parts.pop()!
  verifyRoot(binding)
  let parent = binding.root
  for (const part of parts) {
    const exists = assertName(parent, part)
    parent = join(parent, part)
    if (!exists && createParents) mkdirSync(parent, { mode: 0o700 })
    directoryIdentity(parent)
    ensure(relative(parent, realpathSync.native(parent)) === '', 'directory', '禁止目录重定向')
  }
  assertName(parent, file)
  return { full: join(parent, file), parent, parentIdentity: directoryIdentity(parent) }
}

function regular(info: BigIntStats, installed?: string) {
  ensure(info.isFile() && !info.isSymbolicLink() &&
    (installed ? info.nlink === 2n && identity(info) === installed : info.nlink === 1n),
    'link', '文件类型或链接数异常')
}

export interface LocalFile extends FileIdentity {
  content: Buffer
}

export function descriptor(file: LocalFile | null): FileIdentity | null {
  if (!file) return null
  const { object, modified, bytes, version } = file
  return { object, modified, bytes, version }
}

export function sameFile(a: FileIdentity | null, b: FileIdentity | null) {
  return a?.object === b?.object && a?.version === b?.version && a?.modified === b?.modified
}

/** Never follow a link to read a device, pipe or another user's file. */
export function capture(full: string, maxBytes: number): LocalFile | null {
  return readRegular(full, maxBytes)
}

/** Only the installer may verify its own two-name object left by a crash after linkSync.
 * Keep the normal capture/read path strictly single-link, and never expose the paired bytes. */
export function verifyInstalledPair(temp: string, target: string, object: string, version: string, limit: number) {
  const verifyTarget = () => regular(lstatSync(target, { bigint: true }), object)
  verifyTarget()
  const staged = readRegular(temp, limit, object)
  ensure(staged?.version === version, 'pending', '写入后文件已变化，请保留现场')
  verifyTarget()
}

function readRegular(full: string, maxBytes: number, installed?: string): LocalFile | null {
  const pathStat = lstatSync(full, { bigint: true, throwIfNoEntry: false })
  if (!pathStat) return null
  regular(pathStat, installed)
  ensure(relative(full, realpathSync.native(full)) === '', 'path', '文件目标重定向')
  const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const before = fstatSync(fd, { bigint: true })
    regular(before, installed)
    ensure(identity(before) === identity(pathStat), 'changed', '打开的对象已更换')
    ensure(before.size <= BigInt(maxBytes), 'limit', '文件超过读取上限')
    const content = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < content.length) {
      const count = readSync(fd, content, offset, content.length - offset, offset)
      ensure(count, 'changed', '读取时文件已截短')
      offset += count
    }
    const after = fstatSync(fd, { bigint: true })
    const last = lstatSync(full, { bigint: true })
    regular(last, installed)
    ensure(identity(last) === identity(before) && before.size === after.size &&
      before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs,
    'changed', '读取时文件已更换或内容已变化')
    return { content, object: identity(before), bytes: content.length,
      version: digest(content), modified: String(before.mtimeNs) }
  } finally {
    closeSync(fd)
  }
}

/** No overwrite flag exists in this path. Save the opened object id before writing any bytes. */
export function writeNew(full: string, content: Buffer, opened?: (object: string) => void) {
  const fd = openSync(full, 'wx', 0o600)
  try {
    const info = fstatSync(fd, { bigint: true })
    regular(info)
    const object = identity(info)
    opened?.(object)
    writeFileSync(fd, content)
    fsyncSync(fd)
    return object
  } finally {
    closeSync(fd)
  }
}
