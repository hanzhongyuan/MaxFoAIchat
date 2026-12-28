import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { Store } from '../../kernel/store/index.ts'
import { checkProgress, checkReceipt, count, hash, manifestHash, open, seal, validate, type FileDescriptor } from './codec.ts'
import { restore, type RestoreEntry } from './restore.ts'

export type { FileDescriptor, AttachmentDescriptor } from './codec.ts'
export type { RestoreEntry, RestoreResult } from './restore.ts'

export interface TransferOptions {
  accountId: string
  call: (action: string, input: Record<string, unknown>) => Promise<unknown>
  chunkSize?: number
  /** Optional account-native wrapping for descriptors kept on this device. */
  localSecrets?: { wrap: (value: string) => string, unwrap: (value: string) => string }
}
export interface Attachment {
  conversationId: string
  name: string
  bytes: Uint8Array
  revision?: number
  version?: string
}
export interface Backup {
  deliveryId: string
  name: string
  bytes: Uint8Array
  version: string
  sha256: string
  selected: boolean
}
interface Stage {
  descriptor: string
  hashes: string[]
  revision?: number
  state: 'staged' | 'uploading' | 'verified' | 'retry' | 'revoked'
}
export interface ReadOptions { messageId?: string, signal?: AbortSignal }
const stages = 'app.transfers.stage'
const frozen = 'app.transfers.frozen'
const cache = 'app.transfers.cache'

export class FileTransfers {
  readonly #store: Store
  readonly #options: TransferOptions
  readonly #uploads = new Map<string, Promise<FileDescriptor>>()

  constructor(store: Store, options: TransferOptions) {
    if (!options.accountId) throw new Error('FILES_FORBIDDEN')
    this.#store = store
    this.#options = { ...options }
  }

  #key(id: string) {
    return JSON.stringify([this.#options.accountId, id])
  }

  #stage(input: Attachment | Backup): FileDescriptor {
    const bytes = Buffer.from(input.bytes)
    const sha256 = hash(bytes)
    const isBackup = 'deliveryId' in input
    if (isBackup && (input.selected !== true || input.sha256 !== sha256 || !input.version)) {
      throw new Error('FILES_BACKUP_NOT_APPROVED')
    }
    const id = randomUUID()
    const d: FileDescriptor = {
      id, ownerId: this.#options.accountId, name: input.name, version: input.version ?? id,
      ...(isBackup ? { kind: 'backup', deliveryId: input.deliveryId } :
        { kind: 'attachment', conversationId: input.conversationId }),
      key: randomBytes(32).toString('base64'), size: bytes.length,
      chunkSize: this.#options.chunkSize ?? 192 * 1024, sha256, manifestHash: '0'.repeat(64),
    }
    validate(d)
    return this.#store.transaction(() => {
      const hashes: string[] = []
      for (let i = 0; i < count(d); i++) {
        const start = i * d.chunkSize
        const encrypted = seal(d, i, bytes.subarray(start, start + d.chunkSize))
        hashes.push(hash(encrypted))
        this.#store.set(frozen, this.#key(id) + ':' + i, encrypted.toString('base64'))
      }
      d.manifestHash = manifestHash(hashes)
      const json = JSON.stringify(d)
      const wrapped = this.#options.localSecrets ? this.#options.localSecrets.wrap(json) : json
      if (typeof wrapped !== 'string' || !wrapped) throw new Error('FILES_STORAGE_UNAVAILABLE')
      const object: Stage = {
        descriptor: wrapped, hashes,
        revision: !isBackup ? input.revision : undefined, state: 'staged',
      }
      this.#store.set(stages, this.#key(id), object)
      return d
    })
  }

  stageAttachment(input: Attachment) {
    return this.#stage(input)
  }

  /** For an explicitly selected local file only. No automatic path fallback
   * after this call. The UI previews the same frozen object it will send. */
  stageAttachmentPath(path: string, scope: Omit<Attachment, 'bytes' | 'name'>) {
    if (!isAbsolute(path) || !lstatSync(path).isFile()) throw new Error('FILES_INVALID_SOURCE')
    const fd = openSync(path, 'r')
    try {
      const before = fstatSync(fd, {bigint: true})
      if (!before.isFile() || before.size > 256n * 1024n ** 2n) throw new Error('FILES_INVALID_SOURCE')
      const bytes = readFileSync(fd)
      for (const info of [fstatSync(fd, {bigint: true}), lstatSync(path, {bigint: true})]) {
        if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev ||
            info.size !== BigInt(bytes.length) || info.size !== before.size ||
            info.ctimeNs !== before.ctimeNs || info.mtimeNs !== before.mtimeNs) {
          throw new Error('FILES_VERSION_CONFLICT')
        }
      }
      return this.stageAttachment({ ...scope, name: basename(path), bytes })
    } finally {
      closeSync(fd)
    }
  }

  stageBackup(input: Backup) {
    return this.#stage(input)
  }

  #readStage(id: string) {
    const stage = this.#store.get<Stage>(stages, this.#key(id))
    if (!stage) throw new Error('FILES_SOURCE_MISSING')
    if (stage.state === 'revoked') throw new Error('FILES_REVOKED')
    const d: FileDescriptor = JSON.parse(this.#options.localSecrets
      ? this.#options.localSecrets.unwrap(stage.descriptor) : stage.descriptor)
    validate(d)
    if (id !== d.id || d.ownerId !== this.#options.accountId ||
        stage.hashes.length !== count(d) || manifestHash(stage.hashes) !== d.manifestHash) {
      throw new Error('FILES_INTEGRITY')
    }
    return { stage, d }
  }

  #state(id: string, state: Stage['state']) {
    this.#store.transaction(() => {
      const record = this.#store.get<Stage>(stages, this.#key(id))
      if (!record || record.state === 'revoked') return
      if (record.state === 'verified' && state !== 'revoked') return
      this.#store.set(stages, this.#key(id), { ...record, state })
    })
  }

  status(id: string) {
    return this.#store.get<Stage>(stages, this.#key(id))?.state
  }

  /** Trusted host only. The descriptor belongs inside an encrypted envelope. */
  descriptor(id: string) {
    return this.#readStage(id).d
  }

  /** Only an unsent local attachment may be dropped here. This never revokes
   * independently published cloud objects or removes formal backups. */
  discardStage(id: string) {
    return this.#store.transaction(() => {
      const key = this.#key(id)
      if (!this.#store.get(stages, key)) return false
      const {d} = this.#readStage(id)
      if (d.kind !== 'attachment' || this.#uploads.has(id)) throw new Error('FILES_IN_USE')
      for (let i = 0; i < count(d); i++) this.#store.delete(frozen, key + ':' + i)
      return this.#store.delete(stages, key)
    })
  }

  #localPart(d: FileDescriptor, hashes: string[], index: number) {
    const data = this.#store.get<string>(frozen, this.#key(d.id) + ':' + index)
    if (!data) throw new Error('FILES_SOURCE_MISSING')
    const plain = open(d, index, Buffer.from(data, 'base64'), hashes[index])
    return { data, plain }
  }

  preview(id: string) {
    const { d, stage } = this.#readStage(id)
    const bytes = Buffer.concat(stage.hashes.map((_, i) => this.#localPart(d, stage.hashes, i).plain))
    if (hash(bytes) !== d.sha256) throw new Error('FILES_INTEGRITY')
    return bytes
  }

  /** A reconnect alone must not trigger this operation. Explicit user
   * selection or the recorded delivery approval is required. */
  async upload(id: string, options: { confirmed: boolean, signal?: AbortSignal }) {
    if (options.confirmed !== true) throw new Error('FILES_CONFIRM_REQUIRED')
    options.signal?.throwIfAborted()
    const existing = this.#uploads.get(id)
    if (existing) return existing
    const operation = this.#upload(id, options)
    this.#uploads.set(id, operation)
    try {
      return await operation
    } finally {
      this.#uploads.delete(id)
    }
  }

  async #upload(id: string, options: { signal?: AbortSignal }) {
    const { d, stage } = this.#readStage(id)
    const { call } = this.#options
    // A write can commit while its response is lost. Only read back evidence
    // for this approved upload. Transport retries, if any, belong to the reader.
    const reconcile = async (error: unknown, index?: number) => {
      if (!(error instanceof Error) || error.message !== 'CLOUD_RESULT_UNKNOWN') throw error
      options.signal?.throwIfAborted()
      const result = await call('files.status', {id, revision: stage.revision, index})
      options.signal?.throwIfAborted()
      return result
    }
    const progress = (value: unknown) => checkProgress(value, d, stage.revision)
    options.signal?.throwIfAborted()
    this.#state(id, 'uploading')
    try {
      let receipt = progress(await call('files.begin', {
        id, kind: d.kind, conversationId: d.conversationId, revision: stage.revision,
        size: d.size, chunkSize: d.chunkSize, hashes: stage.hashes,
      }).catch(reconcile))
      const initial = receipt.missing
      let remaining = new Set(initial)
      for (const index of initial) {
        if (!remaining.delete(index)) continue
        options.signal?.throwIfAborted()
        const { data } = this.#localPart(d, stage.hashes, index)
        let ack: unknown
        try { ack = await call('files.put', { id, index, data }) }
        catch (error) {
          ack = await reconcile(error, index)
          if (ack && typeof ack === 'object' && 'received' in ack) {
            if (ack.received !== true) throw error
          } else {
            // Older servers ignore index and return the entire manifest.
            // A completed upload also returns a fully verified receipt.
            receipt = progress(ack)
            if (receipt.missing.some(i => !remaining.has(i))) throw error
            remaining = new Set(receipt.missing)
            continue
          }
        }
        const block = ack as { id: string, index: number, hash: string }
        if (!block || block.id !== id || block.index !== index || block.hash !== stage.hashes[index]) {
          throw new Error('FILES_RECEIPT_MISMATCH')
        }
      }
      options.signal?.throwIfAborted()
      if (receipt.completedAt === undefined) {
        const final = await call('files.complete', { id }).then(progress, async error => {
          const latest = progress(await reconcile(error))
          if (latest.completedAt === undefined) throw error
          return latest
        })
        if (final.completedAt === undefined) throw new Error('FILES_RECEIPT_MISMATCH')
      }
      if (this.status(id) === 'revoked') throw new Error('FILES_REVOKED')
      this.#state(id, 'verified')
      return d
    } catch (error) {
      this.#state(id, 'retry')
      throw error
    }
  }

  async revoke(id: string) {
    const receipt = await this.#options.call('files.revoke', {id}) as {id: string, revokedAt: number}
    if (receipt?.id !== id || !Number.isSafeInteger(receipt.revokedAt)) throw new Error('FILES_RECEIPT_MISMATCH')
    this.#state(id, 'revoked')
  }

  #reader(descriptor: FileDescriptor, { messageId, signal }: ReadOptions) {
    const d = structuredClone(descriptor)
    validate(d)
    if (d.kind === 'backup' ? d.ownerId !== this.#options.accountId || messageId !== undefined : !messageId) {
      throw new Error('FILES_FORBIDDEN')
    }
    const {call} = this.#options
    const inspect = async () => {
      signal?.throwIfAborted()
      return checkReceipt(await call('files.inspect', { id: d.id, messageId }), d, true, messageId)
    }
    return { d, inspect, prefix: this.#key(d.id) + ':' + d.manifestHash + ':' }
  }

  /** An authorized manifest alone is not proof of local bytes. Check only the existing encrypted
   * cache, one block at a time. Do not fetch, repair, or materialize a file while listing it. */
  async inspect(descriptor: FileDescriptor, options: ReadOptions = {}): Promise<'verified' | 'downloadable'> {
    const { d, inspect, prefix } = this.#reader(descriptor, options)
    const { hashes } = await inspect()
    const digest = createHash('sha256')
    let length = 0
    for (let i = 0; i < hashes.length; i++) {
      const data = this.#store.get<string>(cache, prefix + i)
      if (!data) return 'downloadable'
      const block = Buffer.from(data, 'base64')
      if (hash(block) !== hashes[i]) return 'downloadable'
      const bytes = open(d, i, block, hashes[i])
      digest.update(bytes)
      length += bytes.length
    }
    if (length !== d.size || digest.digest('hex') !== d.sha256) throw new Error('FILES_INTEGRITY')
    return 'verified'
  }

  async download(descriptor: FileDescriptor, options: ReadOptions = {}): Promise<Buffer> {
    const { messageId, signal } = options
    const { call } = this.#options
    const { d, inspect, prefix } = this.#reader(descriptor, { messageId, signal })
    const { hashes } = await inspect()
    const parts: Buffer[] = []
    for (let i = 0; i < hashes.length; i++) {
      signal?.throwIfAborted()
      const key = prefix + i
      let data = this.#store.get<string>(cache, key)
      if (!data || hash(Buffer.from(data, 'base64')) !== hashes[i]) {
        const reply = await call('files.get', { id: d.id, messageId, index: i }) as
          { id: string, data: string, index: number }
        if (reply?.id !== d.id || reply.index !== i || typeof reply.data !== 'string') {
          throw new Error('FILES_RECEIPT_MISMATCH')
        }
        data = reply.data
        parts.push(open(d, i, Buffer.from(data, 'base64'), hashes[i]))
        this.#store.set(cache, key, data)
      } else parts.push(open(d, i, Buffer.from(data, 'base64'), hashes[i]))
    }
    const bytes = Buffer.concat(parts)
    if (bytes.length !== d.size || hash(bytes) !== d.sha256) throw new Error('FILES_INTEGRITY')
    // Even a fully cached read must consult current authority. This last
    // check also catches revocation while an interrupted download resumed.
    await inspect()
    signal?.throwIfAborted()
    return bytes
  }

  restoreMany(directory: string, entries: readonly RestoreEntry[], beforeWrite?: (entry: RestoreEntry) => void) {
    return restore(this.#store, this.#options.accountId, directory, entries,
      (entry) => this.download(entry.descriptor, {messageId: entry.messageId}), beforeWrite)
  }
}
