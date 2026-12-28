import type { PlainMessage } from '../../app/sync/index.ts'
import { maxBytes, maxRecords } from '../../shared/knowledge-sync.ts'
import { digest } from '../config.ts'

export const protocol = 'maxfo.knowledge.v1'
export const partSize = 64 * 1024

export interface Descriptor { id: string, size: number, hash: string }
export type Change =
  | { action: 'claim' }
  | { action: 'revoke', id: string, grant: number }
  | { action: 'begin', base: number, records: Descriptor[] }
  | { action: 'keep', batch: number, ids: string[] }
  | { action: 'part', batch: number, id: string, index: number, bytes: string }

type Document = { title: string, text: string }
interface Grant extends Descriptor { grant: number }
interface Stage {
  batch: number
  ready: Map<string, Document>
  chunks: Map<string, Map<number, Buffer>>
}

function valid(records: Descriptor[]) {
  if (!Array.isArray(records) || !records.length || records.length > maxRecords) return false
  const ids = new Set<string>()
  let total = 0
  for (const row of records) {
    if (typeof row?.id !== 'string' || !/^[0-9a-f-]{36}$/.test(row.id) || ids.has(row.id) ||
      typeof row.hash !== 'string' || !/^[a-f0-9]{64}$/.test(row.hash) ||
      !Number.isSafeInteger(row.size) || row.size < 1 || (total += row.size) > maxBytes) return false
    ids.add(row.id)
  }
  return true
}

function decode(data: Buffer, expected: Descriptor): Document | undefined {
  const json = data.toString('utf8')
  if (data.length !== expected.size || !Buffer.from(json).equals(data) || digest(json) !== expected.hash) return
  try {
    const { title, text } = JSON.parse(json)
    if (typeof title === 'string' && title.length <= 256 && title.trim() && !title.includes('\0') &&
        typeof text === 'string' && text.length <= 1_000_000 && text.trim() && !text.includes('\0') &&
        JSON.stringify({ title, text }) === json) return { title, text }
  } catch { /* An incomplete or damaged batch never replaces a published list. */ }
}

/** Fold verified private history in server sequence order. The encrypted
 * SyncClient transcript is the durable log, including revocations. A new
 * session rebuilds this in-memory view before it can return any document. */
export class PrivateCatalog {
  writer?: string
  revision = 0
  selected = new Map<string, Grant>()
  visible = new Map<string, Document>()
  #stage?: Stage

  get pending() { return !!this.#stage }

  accept(message: PlainMessage, account: string) {
    const { seq, senderDeviceId, data } = message
    const event = data as (Change & { type: string, scopeId: string }) | undefined
    if (!senderDeviceId || message.status !== 'sent' || message.mode !== 'history' ||
        message.senderId !== account || message.agentId || message.replyTo || message.attachmentIds?.length ||
        event?.type !== protocol || event.scopeId !== account) return
    if (!this.writer && event.action === 'claim') {
      this.writer = senderDeviceId
      this.revision = seq
      return
    }
    if (senderDeviceId !== this.writer) return
    if (event.action === 'revoke') {
      // The grant is the sequence that first admitted this particular copy.
      // Late withdrawals cannot remove a later, explicitly approved re-share.
      const row = this.selected.get(event.id)
      if (!row || row.grant !== event.grant) return
      this.selected.delete(row.id)
      this.visible.delete(row.id)
      this.#stage?.ready.delete(row.id)
      this.#stage?.chunks.delete(row.id)
      this.revision = seq
      this.#commit()
    } else if (event.action === 'begin' && event.base === this.revision && valid(event.records)) {
      const next = new Map<string, Grant>()
      for (const { id, size, hash } of event.records) {
        const prior = this.selected.get(id)
        if (prior && (prior.size !== size || prior.hash !== hash)) return
        next.set(id, { id, size, hash, grant: prior?.grant ?? seq })
      }
      // Only an independent revoke can remove a grant. Never infer one from
      // absent pages or from an incomplete replacement manifest.
      for (const id of this.selected.keys()) if (!next.has(id)) return
      this.selected = next
      this.revision = seq
      this.#stage = { batch: seq, ready: new Map(), chunks: new Map() }
    } else if (event.action === 'keep') {
      // A page of already authorized records needs references only. A replay
      // cannot restore a withdrawn copy or mix references into a later batch.
      const stage = this.#stage
      if (!stage || stage.batch !== event.batch || !Array.isArray(event.ids) || event.ids.length > maxRecords) return
      for (const key of event.ids) {
        const prior = this.visible.get(key)
        if (prior && this.selected.has(key)) stage.ready.set(key, prior)
      }
      this.#commit()
    } else if (event.action === 'part') {
      const stage = this.#stage
      const row = this.selected.get(event.id)
      if (!stage || stage.batch !== event.batch || !row || stage.ready.has(row.id)) return
      const count = Math.ceil(row.size / partSize)
      const { index, bytes } = event
      if (!Number.isSafeInteger(index) || index < 0 || index >= count || typeof bytes !== 'string' ||
          bytes.length !== 4 * Math.ceil(Math.min(partSize, row.size - index * partSize) / 3)) return
      const raw = Buffer.from(bytes, 'base64')
      if (raw.length !== Math.min(partSize, row.size - index * partSize) || raw.toString('base64') !== bytes) return
      const chunks = stage.chunks.get(row.id) ?? new Map<number, Buffer>()
      if (chunks.has(index)) return
      chunks.set(index, raw)
      stage.chunks.set(row.id, chunks)
      if (chunks.size < count) return
      const book = decode(Buffer.concat(Array.from({ length: count }, (_, i) => chunks.get(i)!)), row)
      if (!book) return
      stage.ready.set(row.id, book)
      stage.chunks.delete(row.id)
      this.#commit()
    }
  }

  #commit() {
    if (this.#stage && this.#stage.ready.size === this.selected.size) {
      this.visible = this.#stage.ready
      this.#stage = undefined
    }
  }
}
