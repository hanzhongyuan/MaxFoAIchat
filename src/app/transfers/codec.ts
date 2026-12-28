import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/** Secret. Send only through the authenticated encrypted envelope. Do not
 * expose the key in the browser's message model, a log, or upload metadata. */
export interface FileDescriptor {
  id: string
  ownerId: string
  kind: 'attachment' | 'backup'
  conversationId?: string
  deliveryId?: string
  version: string
  name: string
  size: number
  chunkSize: number
  key: string
  sha256: string
  manifestHash: string
}
export type AttachmentDescriptor = FileDescriptor
export const maxChunks = 4096
export const hash = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')
export const manifestHash = (hashes: string[]) => hash(JSON.stringify(hashes))
export const count = (d: FileDescriptor) => Math.max(1, Math.ceil(d.size / d.chunkSize))
const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const identifier = (s: unknown) => typeof s === 'string' && s.length >= 1 && s.length <= 256

export function validate(d: FileDescriptor) {
  if (!d || !identifier(d.id) || !identifier(d.ownerId) || !identifier(d.version) ||
      !identifier(d.name) || !digest(d.sha256) || !digest(d.manifestHash) ||
      !Number.isSafeInteger(d.size) || d.size < 0 ||
      !Number.isSafeInteger(d.chunkSize) || d.chunkSize < 1024 || d.chunkSize > 512 * 1024 ||
      count(d) > maxChunks || typeof d.key !== 'string' || Buffer.from(d.key, 'base64').length !== 32 ||
      Buffer.from(d.key, 'base64').toString('base64') !== d.key ||
      (d.kind === 'attachment' ? !identifier(d.conversationId) || d.deliveryId !== undefined :
       d.kind !== 'backup' || !identifier(d.deliveryId) || d.conversationId !== undefined)) {
    throw new Error('FILES_INVALID_DESCRIPTOR')
  }
}

// Authenticate the source, purpose, version, logical path, position and
// expected file content with every block. Use a fresh independent per-file
// key and a random nonce for each block. Retries resend the frozen bytes.
function aad(d: FileDescriptor, index: number) {
  return Buffer.from(JSON.stringify([
    'maxfo-file-v1', d.id, d.ownerId, d.kind, d.conversationId, d.deliveryId,
    d.version, d.name, d.size, d.chunkSize, d.sha256, index,
  ]))
}

export function seal(d: FileDescriptor, index: number, plain: Buffer) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(d.key, 'base64'), iv)
  cipher.setAAD(aad(d, index))
  return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
}

export function open(d: FileDescriptor, index: number, bytes: Buffer, expectedHash: string) {
  if (hash(bytes) !== expectedHash ||
      bytes.length !== 28 + Math.min(d.chunkSize, d.size - d.chunkSize * index)) {
    throw new Error('FILES_INTEGRITY')
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(d.key, 'base64'), bytes.subarray(0, 12))
    decipher.setAAD(aad(d, index))
    decipher.setAuthTag(bytes.subarray(-16))
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()])
  } catch {
    throw new Error('FILES_INTEGRITY')
  }
}

export function checkReceipt(
  value: unknown, d: FileDescriptor, complete = true, messageId?: string,
) {
  const row = value as {
    id: string, size: number, chunkSize: number, hashes: string[], completedAt?: number,
    kind: string, conversationId?: string, revision?: number, messageId?: string, missing?: number[],
  }
  if (!row || row.id !== d.id || row.size !== d.size || row.kind !== d.kind ||
      row.conversationId !== d.conversationId || row.chunkSize !== d.chunkSize ||
      (messageId !== undefined && row.messageId !== messageId) ||
      !Array.isArray(row.hashes) || row.hashes.length !== count(d) ||
      !row.hashes.every(digest) || manifestHash(row.hashes) !== d.manifestHash ||
      ((complete || row.completedAt !== undefined) &&
        !(typeof row.completedAt === 'number' && Number.isSafeInteger(row.completedAt) && row.completedAt >= 0))) {
    throw new Error('FILES_RECEIPT_MISMATCH')
  }
  return row
}

export function checkProgress(value: unknown, d: FileDescriptor, revision?: number) {
  const receipt = checkReceipt(value, d, false)
  const {missing} = receipt
  if ((revision !== undefined && receipt.revision !== revision) ||
      !Array.isArray(missing) || missing.length > count(d) || new Set(missing).size !== missing.length ||
      missing.some(i => !Number.isSafeInteger(i) || i < 0 || i >= count(d)) ||
      (receipt.completedAt !== undefined && missing.length)) throw new Error('FILES_RECEIPT_MISMATCH')
  return {...receipt, missing}
}
