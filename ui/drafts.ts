import { reactive } from 'vue'
import type { AppState, Command, Conversation } from '../src/shared/api.ts'
import { operationId } from './host.ts'

interface Attachment { name: string, base64: string, size: number }
export type ReadingAnchor = NonNullable<Conversation['anchor']>
export interface Draft {
  text: string
  scroll?: number
  anchor?: ReadingAnchor
  replyTo?: string
  /** A group answer must not silently become an ordinary message after a task changes. */
  questionTaskId?: string
  agentId?: string
  /** Auto-assignment provenance is local to this draft and this login. */
  mention?: string
  typedAt?: boolean
  file?: Attachment
  sending: boolean
  /** The host may have saved this exact submission before its response was lost. */
  awaiting?: string
  op: ReturnType<typeof operationId>
}

interface Cache {
  draft: Draft
  viewKey?: string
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
    if (item && item.viewKey !== c.viewKey) {
      window.clearTimeout(item.timer)
      this.cache.delete(c.id)
      item = undefined
    }
    if (!item) {
      const draft = reactive<Draft>({ text: c.draft || '', scroll: c.scroll, anchor:c.anchor, sending: false, op: operationId() })
      item = { draft, viewKey:c.viewKey, persisted: this.fingerprint(draft) }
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
    // A viewport update must not write a possibly delivered draft back to disk.
    if (item.persisted === snapshot || item.draft.awaiting || (item.draft.sending && !beforeSend)) return
    const { text, scroll, anchor } = item.draft
    item.saving = this.command('draft', { conversationId: id, text, scroll, anchor:anchor ?? null,
      ...(item.viewKey && {viewKey:item.viewKey}) })
      .then(() => { item.persisted = snapshot })
      .finally(() => { item.saving = undefined })
    return item.saving
  }
  async flushAll() {
    await Promise.all([...this.cache.keys()].map(id => this.flush(id)))
  }
  reconcile(state: AppState) {
    for (const [id, { draft }] of this.cache) {
      const requestId = draft.awaiting
      if (!requestId || draft.sending) continue
      const stored = state.outbox.some(row => row.conversationId === id && row.id === requestId)
      const delivered = state.messages.some(row => row.conversationId === id && row.mine &&
        row.senderId === state.session?.accountId && row.status === 'sent' && row.clientId === requestId)
      if (stored || delivered) this.sent(id)
    }
  }
  sent(id: string) {
    const item = this.cache.get(id)
    if (!item) return
    const d = item.draft
    d.op.clear()
    d.awaiting = undefined
    d.text = ''
    d.replyTo = d.questionTaskId = d.agentId = d.file = undefined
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
