import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { DomainHead, DomainManifest, DomainStore } from './domain.ts'

export interface ArchiveRef {
  id: string
  digest: string
}

const maxFile = 4 * 1024 * 1024 + 1024

function directory(root: string, id: string, create: boolean): string {
  if (!root || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid archive location')
  const base = resolve(root)
  const path = join(base, id)
  if (create) mkdirSync(base, { recursive: true, mode: 0o700 })
  if (!lstatSync(base).isDirectory()) throw new Error('Invalid archive root')
  if (create) mkdirSync(path, { mode: 0o700 })
  if (!lstatSync(path).isDirectory()) throw new Error('Invalid archive directory')
  return path
}

function aad(id: string, name: string): Buffer {
  return Buffer.from(JSON.stringify(['maxfo.domain.archive', 1, id, name]))
}

// The caller supplies the dedicated archive key from the credential broker.
// Each part is bound to both its archive and its position. The manifest is last.
function write(path: string, id: string, name: string, key: Uint8Array, data: unknown) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad(id, name))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()])
  const frame = Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
  if (frame.length > maxFile) throw new Error('Archive part too large')
  writeFileSync(join(path, name), frame, { mode: 0o600, flag: 'wx', flush: true })
}

function read<T>(path: string, id: string, name: string, key: Uint8Array): T {
  const file = join(path, name)
  const info = lstatSync(file)
  if (!info.isFile() || info.nlink !== 1 || info.size < 29 || info.size > maxFile) {
    throw new Error('Invalid archive part')
  }
  const fd = openSync(file, 'r')
  const frame = Buffer.alloc(info.size)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      throw new Error('Archive part replaced')
    }
    let cursor = 0
    while (cursor < frame.length) {
      const count = readSync(fd, frame, cursor, frame.length - cursor, cursor)
      if (!count) throw new Error('Truncated archive part')
      cursor += count
    }
  } finally {
    closeSync(fd)
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, frame.subarray(0, 12))
    decipher.setAAD(aad(id, name))
    decipher.setAuthTag(frame.subarray(12, 28))
    const plain = Buffer.concat([decipher.update(frame.subarray(28)), decipher.final()])
    return JSON.parse(plain.toString('utf8')) as T
  } catch {
    throw new Error('Archive authentication failed')
  }
}

/** Snapshot a local domain without holding a SQL transaction across file I/O. */
export function writeArchive(source: DomainStore, root: string, key: Uint8Array,
  base?: DomainHead, rowsPerChunk = 128): ArchiveRef {
  if (source.inTransaction || key.byteLength !== 32) throw new Error('Invalid archive context')
  const id = randomUUID()
  const path = directory(root, id, true)
  const stream = source.snapshotStream(base, rowsPerChunk)
  let index = 0
  try {
    for (;;) {
      const part = stream.next()
      if (part.done) {
        write(path, id, 'manifest', key, part.value.manifest)
        return { id, digest: part.value.digest }
      }
      write(path, id, String(index++), key, part.value)
    }
  } catch (error) {
    // Release the pin on a short write, a full disk, or removed media.
    stream.throw(error)
    throw error
  }
}

/**
 * On failure the active pointer does not move. The host checks dependencies and
 * current authority before a separate publish(ref.digest, check) operation.
 */
export function stageArchive(target: DomainStore, root: string, ref: ArchiveRef, key: Uint8Array): void {
  if (target.inTransaction || key.byteLength !== 32) throw new Error('Invalid archive context')
  if (target.publication(ref.digest)) return
  const path = directory(root, ref.id, false)
  const manifest = read<DomainManifest>(path, ref.id, 'manifest', key)
  target.beginImport(manifest, ref.digest)
  for (let i = 0; i < manifest.chunks.length; i++) {
    target.stageChunk(ref.digest, i, read(path, ref.id, String(i), key))
  }
}
