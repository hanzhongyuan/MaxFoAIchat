import { randomUUID } from 'node:crypto'
import type { PlainMessage, SyncClient } from '../../app/sync/index.ts'
import { sanitizeText } from '../../harness/copies/index.ts'
import type { Coverage, KnowledgeManager } from '../../harness/knowledge/index.ts'
import type { Store } from '../../kernel/store/index.ts'
import type { Input } from '../../shared/api.ts'
import { maxBytes, maxRecords, type KnowledgeSyncView } from '../../shared/knowledge-sync.ts'
import { digest, id, integer } from '../config.ts'
import { UserError } from '../http.ts'
import { PrivateCatalog, partSize, protocol, type Change, type Descriptor } from './catalog.ts'

const changed = () => new UserError('资料或同步清单已变化，请刷新后重新确认')
const unavailable = () => new UserError('暂时无法核对资料权限，请联网后重试')
const readonly = () => new UserError('请在首次启用同步的设备上更改分享清单')

function encode(knowledge: KnowledgeManager, row: Coverage) {
  const { title, text, digest: sourceDigest } = knowledge.exportText(row)
  if (sourceDigest !== row.digest) throw changed()
  if (text.length > 1_000_000 || title.length > 256 ||
      [title, text].some(value => sanitizeText(value, { source: 'text' }).status !== 'complete')) {
    throw new UserError('请核对资料标题和正文，移除敏感字段后再同步')
  }
  // Explicit field allowlist. Never serialize a book, path, model job, file
  // handle or a whole KnowledgeTransfer (which can contain hidden sources).
  const json = JSON.stringify({ title, text })
  const bytes = Buffer.from(json)
  const record: Descriptor = { id: row.sourceId, size: bytes.length, hash: digest(json) }
  return { record, bytes, source: row }
}

/** A single authenticated device publishes explicitly selected personal
 * texts. Readers use only the encrypted account archive, without writing
 * into their local KnowledgeManager, invoking a model or opening any file. */
export class KnowledgeSync {
  readonly #client: SyncClient
  readonly #knowledge: KnowledgeManager
  readonly #store: Store
  readonly #account: string
  readonly #device: string
  #catalog = new PrivateCatalog()
  #priorRevision = 0
  #through = 0
  #last?: string
  #checked = false
  #closed = false
  #queue: Promise<void> = Promise.resolve()

  constructor(client: SyncClient, knowledge: KnowledgeManager) {
    this.#client = client
    this.#store = client.store
    this.#account = client.session.accountId
    this.#device = client.session.deviceId
    this.#knowledge = knowledge
  }

  close() {
    this.#closed = true
    this.#checked = false
    this.#catalog = new PrivateCatalog()
  }

  #check() {
    if (this.#closed || this.#client.store !== this.#store ||
        this.#client.session.accountId !== this.#account) throw unavailable()
  }

  #serial<T>(run: () => Promise<T>) {
    const job = this.#queue.then(() => { this.#check(); return run() })
    this.#queue = job.then(() => {}, () => {})
    return job
  }

  #sources() {
    return new Map(this.#knowledge.sources(this.#account)
      .filter(row => row.sourceRev === '1' && /^[0-9a-f-]{36}$/.test(row.sourceId))
      .map(row => [row.sourceId, row]))
  }

  view(online = true): KnowledgeSyncView {
    this.#check()
    const { writer, selected, visible, revision, pending } = this.#catalog
    const role = !writer ? 'off' : writer === this.#device ? 'writer' : 'reader'
    const checked = online && this.#checked
    const sources = role === 'writer' && selected.size ? this.#sources() : undefined
    const sharedIds = role === 'writer' ? [...selected.keys()] : []
    return {
      role, revision, sharedIds,
      received: checked && role === 'reader' ? [...visible].map(([id, row]) => ({ id, title: row.title })) : [],
      pending: pending || (!checked && !!writer) || this.#withdrawals().length > 0 || sharedIds.some(id => !sources?.has(id)),
    }
  }

  #accept(row: PlainMessage) {
    if (row.seq !== this.#through + 1 || row.mode !== 'history' || row.senderId !== this.#account ||
        row.status !== 'sent') throw unavailable()
    const before = this.#catalog.revision
    this.#catalog.accept(row, this.#account)
    if (this.#catalog.revision !== before) this.#priorRevision = before
    this.#through = row.seq
    this.#last = row.id
  }

  async #load(incoming?: readonly PlainMessage[]) {
    this.#checked = false
    const rows = incoming && incoming.length >= this.#through ? incoming : await this.#client.syncPrivate()
    this.#check()
    if (this.#through && rows[this.#through - 1]?.id !== this.#last) throw unavailable()
    while (this.#through < rows.length) this.#accept(rows[this.#through])
    this.#checked = true
  }

  async #post(change: Change) {
    this.#check()
    const message = await this.#client.savePrivate(randomUUID(), '个人知识清单', {
      type: protocol, scopeId: this.#account, ...change,
    })
    this.#check()
    if (message.status !== 'sent') {
      this.#checked = false
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    if (message.senderDeviceId !== this.#device) {
      this.#checked = false
      throw new UserError('尚未核对同步设备或发送回执，请联网刷新后重新确认')
    }
    if (message.seq === this.#through + 1) this.#accept(message)
    else await this.#load()
    if (this.#catalog.writer !== this.#device) throw readonly()
    return message.seq
  }

  async #withdraw(id: string, confirmingSelection = false) {
    const row = this.#catalog.selected.get(id)
    if (!row) return
    const before = this.#catalog.revision
    const seq = await this.#post({ action: 'revoke', id, grant: row.grant })
    // Withdrawal follows the grant even when a newer batch has begun. Never
    // continue an older window's positive reauthorization across that race.
    if (this.#catalog.selected.get(id)?.grant === row.grant ||
        (confirmingSelection && (this.#catalog.revision !== seq || this.#priorRevision !== before))) throw changed()
  }

  #withdrawalKey() {
    return JSON.stringify([this.#account, this.#device])
  }

  #withdrawals() {
    return this.#store.get<{ id: string, grant: number }[]>('knowledge-sync-withdrawals', this.#withdrawalKey()) ?? []
  }

  async #withdrawAll(confirmed?: { id: string, grant: number }[]) {
    const items = confirmed ?? this.#withdrawals()
    if (!items.length) return
    this.#check()
    if (this.#catalog.writer !== this.#device) throw readonly()
    const bucket = 'knowledge-sync-withdrawals'
    const storageKey = this.#withdrawalKey()
    if (confirmed) this.#store.transaction(() => {
      if (this.#withdrawals().length) throw changed()
      this.#store.set(bucket, storageKey, items)
    })
    for (const { id: key, grant } of items) {
      const matches = (item: { id: string, grant: number }) => item.id === key && item.grant === grant
      if (!this.#withdrawals().some(matches)) {
        if (confirmed) throw changed()
        continue
      }
      if (this.#catalog.selected.get(key)?.grant === grant) {
        if (confirmed) await this.#withdraw(key, true)
        else await this.#withdraw(key)
      } else if (confirmed) throw changed()
      this.#check()
      this.#store.transaction(() => {
        const current = this.#withdrawals()
        const remaining = current.filter(item => !matches(item))
        if (remaining.length === current.length) return
        if (remaining.length) this.#store.set(bucket, storageKey, remaining)
        else this.#store.delete(bucket, storageKey)
      })
    }
  }

  #deleted(sourceId: string) {
    return this.#knowledge.isRemoved({ scopeId: this.#account, sourceId, sourceRev: '1' })
  }

  /** Missing local records alone never authorize a withdrawal. */
  refresh(incoming?: readonly PlainMessage[]) {
    return this.#serial(async () => {
      await this.#load(incoming)
      if (this.#catalog.writer !== this.#device) return
      await this.#withdrawAll()
      for (const id of this.#catalog.selected.keys()) if (this.#deleted(id)) await this.#withdraw(id)
    })
  }

  removed(id: string) {
    return this.#serial(async () => {
      if (this.#catalog.writer === this.#device && this.#catalog.selected.has(id) &&
          this.#deleted(id)) await this.#withdraw(id)
    })
  }

  command(action: string, input: Input) {
    return this.#serial(async () => {
      await this.#load()
      if (action === 'knowledge.sync.read') {
        const row = this.#catalog.visible.get(id(input.id))
        if (this.#catalog.writer === this.#device || !row) throw new UserError('资料已撤回或尚未送达')
        return { title: row.title, text: row.text }
      }
      if (action !== 'knowledge.sync.publish') throw new UserError('不支持此项操作')
      await this.#publish(input)
    })
  }

  async #publish(input: Input) {
    const catalog = this.#catalog
    if (catalog.writer && catalog.writer !== this.#device) throw readonly()
    if (input.confirm !== true) throw new UserError('请明确确认将所选标题和正文同步到本账号其他设备')
    if (integer(input.revision) !== catalog.revision) throw changed()
    if (!Array.isArray(input.ids) || input.ids.length > maxRecords || (!catalog.writer && !input.ids.length)) {
      throw new UserError('首次同步请至少选择一份资料，每次最多选择 256 份')
    }
    const ids = new Set(input.ids.map(id))
    if (ids.size !== input.ids.length) throw changed()
    await this.#withdrawAll()
    this.#check()
    if (integer(input.revision) !== catalog.revision) throw changed()
    const local = this.#sources()
    for (const key of catalog.selected.keys()) if (!local.has(key)) {
      throw new UserError('本机部分已分享资料暂时缺失，请核对恢复后再更改清单')
    }
    let size = 0
    const books = [...ids].map(key => {
      const source = local.get(key)
      if (!source) throw changed()
      const book = encode(this.#knowledge, source)
      size += book.bytes.length
      if (size > maxBytes) throw new UserError('同步清单编码后超过 8 MiB，请减少所选资料')
      const former = catalog.selected.get(key)
      if (former && former.hash !== book.record.hash) throw changed()
      return book
    })
    // No title or text leaves the device until the account archive resolves
    // simultaneous claims in a single order and confirms the winning device.
    if (!catalog.writer) {
      const claim = await this.#post({ action: 'claim' })
      if (catalog.revision !== claim) throw changed()
    }
    const withdrawals = [...catalog.selected]
      .filter(([key]) => !ids.has(key))
      .map(([id, row]) => ({ id, grant: row.grant }))
    await this.#withdrawAll(withdrawals)
    if (!books.length || (!catalog.pending && books.every(book => catalog.visible.has(book.record.id)))) {
      if (catalog.selected.size !== books.length) throw changed()
      return
    }
    const batch = await this.#post({ action: 'begin', base: catalog.revision, records: books.map(b => b.record) })
    if (catalog.revision !== batch) throw changed()
    for (let at = 0; at < books.length;) {
      if (catalog.revision !== batch) throw changed()
      if (catalog.visible.has(books[at].record.id)) {
        const retained: string[] = []
        while (at < books.length && catalog.visible.has(books[at].record.id)) retained.push(books[at++].record.id)
        await this.#post({ action: 'keep', batch, ids: retained })
        continue
      }
      const { record, bytes, source } = books[at++]
      for (let offset = 0; offset < bytes.length; offset += partSize) {
        if (catalog.revision !== batch || this.#knowledge.exportText(source).digest !== source.digest) throw changed()
        await this.#post({
          action: 'part', batch, id: record.id, index: offset / partSize,
          bytes: bytes.subarray(offset, offset + partSize).toString('base64'),
        })
      }
    }
    if (catalog.pending || catalog.revision !== batch) throw changed()
  }
}
