import { reactive } from 'vue'
import type { Command, Conversation } from '../src/shared/api.ts'
import { operationId } from './host.ts'

interface Attachment { name: string, base64: string, size: number }
export type ReadingAnchor = NonNullable<Conversation['anchor']>
export interface Draft {
  text: string
  scroll?: number
  anchor?: ReadingAnchor
  replyTo?: string
  agentId?: string
  /** Auto-assignment provenance is local to this draft and this login. */
  mention?: string
  typedAt?: boolean
  file?: Attachment
  sending: boolean
  op: ReturnType<typeof operationId>
}

interface Cache {
  draft: Draft
  persisted: string
  timer?: number
  saving?: Promise<void>
}

/** The host persists text and the per-device viewport. Attachments never leave this session before send. */
export class Drafts {
  private readonly command: Command
  private cache = new Map<string, Cache>()
  private disposed = false
  constructor(command: Command) { this.command = command }
  get(c: Conversation): Draft {
    let item = this.cache.get(c.id)
    if (!item) {
      const draft = reactive<Draft>({ text: c.draft || '', scroll: c.scroll, anchor:c.anchor, sending: false, op: operationId() })
      item = { draft, persisted: this.fingerprint(draft) }
      this.cache.set(c.id, item)
    }
    return item.draft
  }
  private fingerprint(d: Draft) { return JSON.stringify([d.text, d.scroll, d.anchor]) }
  schedule(id: string) {
    const item = this.cache.get(id)
    if (!item || this.disposed) return
    window.clearTimeout(item.timer)
    item.timer = window.setTimeout(() => { void this.flush(id).catch(() => {}) }, 420)
  }
  async flush(id: string, beforeSend = false): Promise<void> {
    const item = this.cache.get(id)
    if (!item || this.disposed) return
    window.clearTimeout(item.timer)
    if (item.saving) {
      await item.saving
      return this.flush(id,beforeSend)
    }
    const snapshot = this.fingerprint(item.draft)
    if (item.persisted === snapshot || (item.draft.sending && !beforeSend)) return
    const { text, scroll, anchor } = item.draft
    item.saving = this.command('draft', { conversationId: id, text, scroll, anchor:anchor ?? null })
      .then(() => { item.persisted = snapshot })
      .finally(() => { item.saving = undefined })
    return item.saving
  }
  async flushAll() {
    await Promise.all([...this.cache.keys()].map(id => this.flush(id)))
  }
  sent(id: string) {
    const item = this.cache.get(id)
    if (!item) return
    const d = item.draft
    d.op.clear()
    d.text = ''
    d.replyTo = d.agentId = d.file = undefined
    d.mention = d.typedAt = undefined
    item.persisted = this.fingerprint(d)
  }
  prune(ids: Set<string>) {
    for (const [id, item] of this.cache) if (!ids.has(id)) {
      window.clearTimeout(item.timer)
      this.cache.delete(id)
    }
  }
  close() {
    this.disposed = true
    this.prune(new Set())
  }
}
