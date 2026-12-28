import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { objects, type CloudFile } from '../files/bindings.ts'
import { hash, length } from '../files/blobs.ts'

const locations = 'cloud.files.locations'
const received = 'cloud.files.received'
const ciphertext = 'cloud.files.ciphertext'
const maxChunk = 512 * 1024
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

type Block = { name: string, bytes: number, sha256: string }

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('OBJECT_INTEGRITY')
}

function parse(text: string): unknown {
  try { return JSON.parse(text) }
  catch { throw new Error('OBJECT_INTEGRITY') }
}

function manifest(id: string, value: unknown) {
  const file = value as CloudFile
  check(file && file.id === id && (file.kind === 'attachment' || file.kind === 'backup') &&
    (file.storage === 'disk' || file.storage === 'db') &&
    Number.isSafeInteger(file.size) && file.size >= 0 &&
    Number.isSafeInteger(file.chunkSize) && file.chunkSize >= 1024 && file.chunkSize <= maxChunk &&
    Array.isArray(file.hashes) && file.hashes.length <= 4096 &&
    file.hashes.length === Math.max(1, Math.ceil(file.size / file.chunkSize)) && file.hashes.every(digest))
  for (const time of [file.completedAt, file.revokedAt]) {
    check(time === undefined || (Number.isSafeInteger(time) && time >= 0))
  }
  return file
}

/** Rows may arrive in any order. Keep only the length and digest of inline data. */
export class ObjectIndex {
  readonly #files = new Map<string, CloudFile>()
  readonly #locations = new Map<string, string>()
  readonly #received = new Set<string>()
  readonly #inline = new Map<string, Omit<Block, 'name'>>()

  add(row: readonly [string, string, string]): void {
    const bucket = parse(row[0])
    if (bucket !== objects && bucket !== locations && bucket !== received && bucket !== ciphertext) return
    const id = parse(row[1])
    check(typeof id === 'string' && id && JSON.stringify(bucket) === row[0] && JSON.stringify(id) === row[1])
    const value = parse(row[2])
    switch (bucket) {
      case objects:
        check(!this.#files.has(id))
        this.#files.set(id, manifest(id, value))
        break
      case received:
        check(value === true && !this.#received.has(id))
        this.#received.add(id)
        break
      case locations:
        check(digest(id) && digest(value) && !this.#locations.has(id))
        this.#locations.set(id, value)
        break
      case ciphertext: {
        check(digest(id) && !this.#inline.has(id) && typeof value === 'string' &&
          value.length <= 4 * Math.ceil((maxChunk + 28) / 3))
        const data = Buffer.from(value, 'base64')
        check(data.toString('base64') === value)
        this.#inline.set(id, {bytes: data.length, sha256: hash(data)})
      }
    }
  }

  *blocks(): IterableIterator<Block> {
    let receipts = 0, mapped = 0, embedded = 0
    const names = new Set<string>()
    for (const file of this.#files.values()) {
      for (const [index, sha256] of file.hashes.entries()) {
        const acknowledged = this.#received.has(file.id + ':' + index)
        if (acknowledged) receipts++
        else check(file.completedAt === undefined)
        // Match the private locator in files/blobs.ts, also the legacy disk filename.
        const key = hash(Buffer.from(JSON.stringify([file.id, index, sha256])))
        const bytes = length(file, index)
        if (file.storage === 'db') {
          const block = this.#inline.get(key)
          if (block) {
            embedded++
            check(block.bytes === bytes && block.sha256 === sha256)
          } else check(!acknowledged)
          continue
        }
        const location = this.#locations.get(key)
        if (location) mapped++
        else if (!acknowledged) continue
        const name = (location ?? key) + '.chunk'
        check(!names.has(name))
        names.add(name)
        yield {name, bytes, sha256}
      }
    }
    // A receipt or storage record without a matching manifest is not recoverable.
    check(receipts === this.#received.size && mapped === this.#locations.size && embedded === this.#inline.size)
  }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

/** Read only the indexed, single-link file. Bound reads even if its size changes. */
export async function readObject(folder: string, block: Block): Promise<Buffer> {
  try {
    const {name, bytes, sha256} = block
    check(folder && typeof name === 'string' && /^[a-f0-9]{64}\.chunk$/.test(name) &&
      Number.isSafeInteger(bytes) && bytes >= 28 && bytes <= maxChunk + 28 && digest(sha256))
    const selected = resolve(folder)
    const directory = await lstat(selected, {bigint: true})
    check(directory.isDirectory())
    // A system directory above the service root may itself be redirected.
    const root = await realpath(selected)
    const path = join(root, name)
    const file = await lstat(path, {bigint: true})
    check(file.isFile() && file.nlink === 1n && file.size === BigInt(bytes) && await realpath(path) === path)
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const opened = await handle.stat({bigint: true})
      check(opened.isFile() && opened.nlink === 1n && opened.size === file.size && sameFile(file, opened) &&
        sameFile(directory, await lstat(root, {bigint: true})))
      const data = Buffer.alloc(bytes)
      for (let offset = 0; offset < bytes;) {
        const {bytesRead} = await handle.read(data, offset, bytes - offset, offset)
        check(bytesRead)
        offset += bytesRead
      }
      const after = await lstat(path, {bigint: true})
      check(sameFile(file, after) && after.isFile() && after.nlink === 1n && after.size === file.size &&
        opened.mtimeNs === after.mtimeNs && opened.ctimeNs === after.ctimeNs &&
        sameFile(directory, await lstat(selected, {bigint: true})) && hash(data) === sha256)
      return data
    } finally { await handle.close() }
  } catch { throw new Error('OBJECT_INTEGRITY') }
}
