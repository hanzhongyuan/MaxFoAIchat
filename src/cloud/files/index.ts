import type { Store } from '../../kernel/store/index.ts'
import type { Session } from '../auth/index.ts'
import { chatMembership } from '../chat/rooms.ts'
import { canReadMessage } from '../chat/messages.ts'
import { objects, type CloudFile } from './bindings.ts'
import { readChunk, writeChunk } from './blobs.ts'

export { bindAttachments } from './bindings.ts'
export interface FileOptions {
  /** Dedicated service-owned path, never a path from the request. */
  objectRoot?: string
  maxObjectBytes?: number
}

type Input = Record<string, unknown>
const received = 'cloud.files.received'
const invalid = (): never => { throw new Error('FILES_INVALID') }
const denied = (): never => { throw new Error('FILES_FORBIDDEN') }
const chunkId = (file: CloudFile, index: number) => file.id + ':' + index

function manifest(input: Input, id: string, owner: string, options: FileOptions, now: number): CloudFile {
  const { kind, size, chunkSize, hashes, conversationId } = input
  if (kind !== 'attachment' && kind !== 'backup') return invalid()
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 ||
      size > (options.maxObjectBytes ?? 256 * 1024 ** 2)) return invalid()
  if (typeof chunkSize !== 'number' || !Number.isSafeInteger(chunkSize) ||
      chunkSize < 1024 || chunkSize > 512 * 1024) return invalid()
  if (!Array.isArray(hashes) || hashes.length !== Math.max(1, Math.ceil(size / chunkSize)) ||
      hashes.length > 4096) return invalid()
  for (const hash of hashes) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return invalid()
  }
  const file: CloudFile = {
    id, owner, kind, size, chunkSize, hashes, storage: options.objectRoot ? 'disk' : 'db',
    createdAt: now,
  }
  if (kind === 'attachment') {
    if (typeof conversationId !== 'string' || !conversationId || conversationId.length > 256) return invalid()
    file.conversationId = conversationId
  } else if (conversationId !== undefined) return invalid()
  return file
}

function sameVersion(old: CloudFile, next: CloudFile) {
  return old.kind === next.kind && old.size === next.size && old.conversationId === next.conversationId &&
    old.chunkSize === next.chunkSize && old.hashes.length === next.hashes.length &&
    old.hashes.every((hash, i) => hash === next.hashes[i])
}

function mayRead(store: Store, file: CloudFile, accountId: string, input: Input, now: number) {
  if (file.revokedAt !== undefined || file.completedAt === undefined) return denied()
  if (file.kind === 'backup') {
    if (file.owner !== accountId || input.messageId !== undefined) return denied()
  } else if (!file.conversationId || !file.messageId || file.messageId !== input.messageId ||
             !canReadMessage(store, file.conversationId, accountId, file.messageId, now)) {
    return denied()
  }
}

function partIndex(file: CloudFile, index: unknown): number {
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 ||
      index >= file.hashes.length) return invalid()
  return index
}

function receipt(file: CloudFile) {
  const { id, kind, size, hashes, chunkSize, revision, completedAt, messageId, conversationId } = file
  return { id, kind, size, hashes, chunkSize, revision, completedAt, messageId, conversationId }
}

/** Each request is authorized afresh. The cloud never accepts a path,
 * plaintext manifest, decryption key, or user-supplied identity. */
export function handleFiles(
  store: Store, action: string, input: Input, session: Session, options: FileOptions = {},
  clock: () => number = Date.now,
): unknown {
  const {accountId} = session
  if (!accountId || !session.deviceId || session.trusted !== true) return denied()
  const id = input.id
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) {
    return invalid()
  }
  if (['key', 'path', 'name', 'plaintext', 'sha256', 'bytes', 'owner'].some(k => k in input)) return invalid()
  return store.transaction(() => {
    const now = clock()
    const saved = store.get<CloudFile>(objects, id)
    const identity = session.identityVersion ?? 1
    if (saved?.owner === accountId && saved.ownerIdentity !== identity) return denied()
    if (action === 'files.inspect' || action === 'files.get') {
      if (!saved) return denied()
      mayRead(store, saved, accountId, input, now)
      if (action === 'files.inspect') return receipt(saved)
      const index = partIndex(saved, input.index)
      const bytes = readChunk(store, saved, index, options.objectRoot)
      if (!bytes) throw new Error('FILES_MISSING_CHUNK')
      return { id, index, data: bytes.toString('base64') }
    }
    if (saved && saved.owner !== accountId) return denied()
    if (action === 'files.revoke') {
      if (!saved) return denied()
      saved.revokedAt ??= now
      store.set(objects, id, saved)
      return { id, revokedAt: saved.revokedAt }
    }
    if (saved?.revokedAt !== undefined) return denied()
    const next = action === 'files.begin' ? manifest(input, id, accountId, options, now) : undefined
    if (saved && next && !sameVersion(saved, next)) throw new Error('FILES_VERSION_CONFLICT')
    const file = saved ?? next
    if (!file) return denied()
    if (file.kind === 'attachment') {
      const member = chatMembership(store, file.conversationId!, accountId, now)
      if (!member) return denied()
      if (!saved) file.revision = member.revision
      if (!file.messageId && (file.revision !== member.revision ||
          (input.revision !== undefined && input.revision !== member.revision))) {
        throw new Error('FILES_AUDIENCE_STALE')
      }
      if (file.messageId) mayRead(store, file, accountId, {messageId: file.messageId}, now)
    }
    if (!saved) {
      file.ownerIdentity = identity
      store.set(objects, id, file)
      return { ...receipt(file), missing: file.hashes.map((_, i) => i) }
    }
    switch (action) {
      case 'files.put': {
        if (file.completedAt !== undefined) throw new Error('FILES_IMMUTABLE')
        const index = partIndex(file, input.index)
        writeChunk(store, file, index, input.data, options.objectRoot)
        store.set(received, chunkId(file, index), true)
        return { id, index, hash: file.hashes[index] }
      }
      case 'files.begin':
      case 'files.status':
      case 'files.complete': {
        // A missing put response only needs proof of the one durable block.
        // Keep the full scan for resume, completion and any completed object.
        if (action === 'files.status' && input.index !== undefined) {
          const index = partIndex(file, input.index)
          if (file.completedAt === undefined) {
            const present = !!store.get<boolean>(received, chunkId(file, index)) &&
              !!readChunk(store, file, index, options.objectRoot)
            return { id, index, hash: file.hashes[index], received: present }
          }
        }
        const missing: number[] = []
        for (let i = 0; i < file.hashes.length; i++) {
          if (!store.get<boolean>(received, chunkId(file, i)) ||
              !readChunk(store, file, i, options.objectRoot)) missing.push(i)
        }
        if (missing.length && (file.completedAt !== undefined || action === 'files.complete')) {
          throw new Error('FILES_MISSING_CHUNK')
        }
        if (action === 'files.complete' && file.completedAt === undefined) {
          file.completedAt = now
          store.set(objects, id, file)
        }
        return { ...receipt(file), missing }
      }
      default: throw new Error('FILES_UNKNOWN_ACTION')
    }
  })
}
