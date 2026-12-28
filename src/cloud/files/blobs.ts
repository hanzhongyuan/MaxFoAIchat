import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Store } from '../../kernel/store/index.ts'
import type { CloudFile } from './bindings.ts'

const bucket = 'cloud.files.ciphertext'
const locations = 'cloud.files.locations'
export function hash(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}
// Never deduplicate by content between authorization scopes. A checksum alone
// cannot be used to attach an existing block to a different object.
function locator(file: CloudFile, index: number) {
  return createHash('sha256').update(JSON.stringify([file.id, index, file.hashes[index]])).digest('hex')
}

export function length(file: CloudFile, index: number) {
  return 12 + Math.min(file.size - index * file.chunkSize, file.chunkSize) + 16
}

function diskPath(root: string | undefined, key: string, create = false) {
  if (!root) throw new Error('FILES_STORAGE_UNAVAILABLE')
  const dir = resolve(root)
  if (create) mkdirSync(dir, {recursive: true, mode: 0o700})
  if (!lstatSync(dir, {throwIfNoEntry: false})?.isDirectory()) throw new Error('FILES_STORAGE_UNAVAILABLE')
  return join(dir, key + '.chunk')
}

function diskRead(path: string, bytes: number): Buffer | undefined {
  const stat = lstatSync(path, {throwIfNoEntry: false})
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes) throw new Error('FILES_INTEGRITY')
  return readFileSync(path)
}

export function readChunk(store: Store, file: CloudFile, index: number, root?: string) {
  const id = locator(file, index)
  const expected = length(file, index)
  let block: Buffer | undefined
  if (file.storage === 'disk') {
    // Original versions used the deterministic locator as the filename.
    const name = store.get<string>(locations, id) ?? id
    if (!/^[a-f0-9]{64}$/.test(name)) throw new Error('FILES_INTEGRITY')
    block = diskRead(diskPath(root, name), expected)
  } else {
    const value = store.get<string>(bucket, id)
    if (value !== undefined) block = Buffer.from(value, 'base64')
  }
  if (block && (block.length !== expected || hash(block) !== file.hashes[index])) {
    throw new Error('FILES_INTEGRITY')
  }
  return block
}

export function writeChunk(store: Store, file: CloudFile, index: number, data: unknown, root?: string) {
  const expected = length(file, index)
  if (typeof data !== 'string' || data.length !== 4 * Math.ceil(expected / 3)) {
    throw new Error('FILES_INVALID_CHUNK')
  }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length !== expected || bytes.toString('base64') !== data || hash(bytes) !== file.hashes[index]) {
    throw new Error('FILES_INTEGRITY')
  }
  const id = locator(file, index)
  if (file.storage === 'db') {
    store.set(bucket, id, data)
    return
  }
  // Publish only via the transaction's metadata, not a filesystem rename
  // or hard link. Failed writes are unreachable. A retry after a committed
  // receipt first verifies the existing immutable block and does no write.
  const name = randomBytes(32).toString('hex')
  const path = diskPath(root, name, true)
  if (readChunk(store, file, index, root)) return
  writeFileSync(path, bytes, {flag: 'wx', mode: 0o600, flush: true})
  const committed = diskRead(path, expected)
  if (!committed || hash(committed) !== file.hashes[index]) throw new Error('FILES_INTEGRITY')
  store.set(locations, id, name)
}
