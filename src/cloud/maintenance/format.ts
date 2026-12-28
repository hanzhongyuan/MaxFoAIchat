import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import { magic, writeAll } from './files.ts'
import { maxRecord } from './types.ts'

// MAXFOBK1 | 16-byte salt | 8-byte nonce prefix. Every record has its own
// authenticated length, kind and position. The final totals record is mandatory.
const headerSize = magic.length + 24
export const info = 1, rows = 2, object = 3, end = 4
const tagSize = 16
const limit = maxRecord + 128 * 1024

export function checkPassphrase(value: string) {
  if (typeof value !== 'string' || value.trim().length < 12 || value.length > 512 || /\p{Cs}/u.test(value)) {
    throw new Error('PASSPHRASE_REQUIRED')
  }
}

async function derive(passphrase: string, header: Buffer) {
  checkPassphrase(passphrase)
  const salt = header.subarray(magic.length, magic.length + 16)
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(passphrase, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 128 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key))
  })
}

function nonce(header: Buffer, index: number) {
  if (index > 0xffffffff) throw new Error('RECORD_TOO_LARGE')
  const iv = Buffer.alloc(12)
  header.copy(iv, 0, header.length - 8)
  iv.writeUInt32BE(index, 8)
  return iv
}

export async function writer(handle: FileHandle, passphrase: string) {
  const header = Buffer.concat([magic, randomBytes(24)])
  await writeAll(handle, header)
  const key = await derive(passphrase, header)
  let sequence = 0, size = header.length
  const hash = createHash('sha256').update(header)
  return {
    get size() { return size },
    async record(kind: number, plain: Buffer) {
      if (!plain.length || plain.length > limit) throw new Error('RECORD_TOO_LARGE')
      const prefix = Buffer.alloc(5)
      prefix.writeUInt8(kind)
      prefix.writeUInt32BE(plain.length, 1)
      const cipher = createCipheriv('aes-256-gcm', key, nonce(header, sequence++), { authTagLength: tagSize })
      cipher.setAAD(Buffer.concat([header, prefix]))
      const data = Buffer.concat([prefix, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
      await writeAll(handle, data)
      hash.update(data)
      size += data.length
    },
    digest: () => hash.digest('hex'),
    dispose: () => { key.fill(0) },
  }
}

export async function* records(handle: FileHandle, size: number, passphrase: string) {
  let position = 0
  const hash = createHash('sha256')
  async function read(length: number) {
    if (length > limit + tagSize || length < 1 || position + length > size) throw new Error('CORRUPT_PACKAGE')
    const bytes = Buffer.allocUnsafe(length)
    for (let offset = 0; offset < length;) {
      const { bytesRead } = await handle.read(bytes, offset, length - offset, position)
      if (!bytesRead) throw new Error('CORRUPT_PACKAGE')
      position += bytesRead
      offset += bytesRead
    }
    hash.update(bytes)
    return bytes
  }
  const header = await read(headerSize)
  if (!header.subarray(0, magic.length).equals(magic)) throw new Error('BAD_PACKAGE')
  const key = await derive(passphrase, header)
  try {
    for (let index = 0; ; index++) {
      const prefix = await read(5)
      const kind = prefix[0]
      const length = prefix.readUInt32BE(1)
      if (length < 1 || (index === 0 && length > 1024 * 1024)) throw new Error('CORRUPT_PACKAGE')
      const bytes = await read(length + tagSize)
      const decipher = createDecipheriv('aes-256-gcm', key, nonce(header, index), { authTagLength: tagSize })
      decipher.setAAD(Buffer.concat([header, prefix]))
      decipher.setAuthTag(bytes.subarray(length))
      let data: Buffer
      try {
        data = Buffer.concat([decipher.update(bytes.subarray(0, length)), decipher.final()])
      } catch {
        throw new Error(index ? 'CORRUPT_PACKAGE' : 'WRONG_PASSPHRASE')
      }
      if (kind === end && (position !== size || (await handle.stat()).size !== size)) throw new Error('CORRUPT_PACKAGE')
      yield { kind, data, position, sha256: kind === end ? hash.digest('hex') : undefined }
      if (kind === end) return
    }
  } finally { key.fill(0) }
}
