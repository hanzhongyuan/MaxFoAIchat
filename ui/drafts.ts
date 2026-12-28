import { reactive } from 'vue'
import type { AppState, Command, Conversation, Input, Message } from '../src/shared/api.ts'
import { HostError, operationId, type Notice } from './host.ts'

interface Attachment { name: string, base64: string, size: number }
export type Queued = AppState['outbox'][number]
// A roster update can invalidate an offline message before the next delivery
// attempt records a pause reason. Never advertise automatic delivery in between.
export function queueIssue(item: Queued) {
  return item.syncIssue || (item.status==='pending' && item.audienceChanged ? '收件范围已改变，请重新编写' : undefined)
}
export function awaitingSync(item: Queued) {
  return item.status==='pending' && !!item.autoSync && !queueIssue(item)
}
export function queueNotice(item: Queued, notify: Notice) {
  const issue=queueIssue(item)
  if (item.status==='checking') notify('正在核对发送结果，请勿重复发送')
  else if (issue) notify('请到待发箱核对。'+issue)
  else if (awaitingSync(item)) notify('待同步，可在待发箱查看进度')
  else notify('已放入待发箱，请核对后手动发送')
}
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
  /** Exists only between Enter and the desktop's local acknowledgement. */
  echoes: Message[]
}

interface Cache {
  draft: Draft
  viewKey?: string
  persisted: string
  timer?: number
  saving?: Promise<void>
  last?: string
  failed: Map<string,()=>void>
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
      const draft = reactive<Draft>({ text: c.draft || '', scroll: c.scroll, anchor:c.anchor, sending: false, op: operationId(), echoes:[] })
      item = { draft, viewKey:c.viewKey, persisted: this.fingerprint(draft), failed:new Map() }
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
    const saving = this.command('draft', { conversationId: id, text, scroll, anchor:anchor ?? null,
      ...(item.viewKey && {viewKey:item.viewKey}) })
      .then(() => { item.persisted = snapshot })
      .finally(() => { if (item.saving===saving) item.saving = undefined })
    item.saving = saving
    return saving
  }
  /** Serialize only local writes within a room. Never await the network or
   * a previously running autosave before echoing and freeing the editor. */
  submit(chat: Conversation, input: Input, echo: Message, notify: Notice, restoreSelection: () => void, state: () => AppState) {
    const id=chat.id, key=echo.id
    const item=this.cache.get(id)
    if (!item || item.viewKey!==chat.viewKey || this.disposed) return
    const draft=item.draft
    const {text,agentId,mention,typedAt,replyTo,questionTaskId,file,op}=draft
    const captured={text,agentId,mention,typedAt,replyTo,questionTaskId,file,op}
    const active=()=>!this.disposed && this.cache.get(id)===item
    window.clearTimeout(item.timer)
    item.last=key
    draft.echoes.push(echo)
    this.clearInput(draft)
    const previous=item.saving
    const stage=async()=>{
      if(previous)await previous.catch(()=>{})
      if(!active())return
      try {
        await this.command('send',input)
        if(!active())return
        // The host atomically removed the previous text, retaining its viewport.
        const [,scroll,anchor]=JSON.parse(item.persisted)
        item.persisted=JSON.stringify(['',scroll,anchor])
        // Local acceptance can arrive after a delivery or cancellation. Base the
        // notice on the current outbox, never on the original connectivity flag.
        if(input.queueOnly || input.syncOnConnect) {
          const row=state().outbox.find(m=>m.conversationId===id && m.id===key)
          if(row)queueNotice(row,notify)
        }
      } catch(error) {
        const row=draft.echoes.find(m=>m.id===key)
        if(!active()||!row)return
        const uncertain=error instanceof HostError
        row.status=uncertain?'checking':'failed'
        const restore=()=>{
          if(!active())return
          if(draft.text||draft.file||draft.agentId||draft.replyTo||draft.awaiting){
            notify('请先处理输入框里的草稿','error')
            return
          }
          draft.echoes=draft.echoes.filter(m=>m.id!==key)
          item.failed.delete(key)
          Object.assign(draft,captured)
          restoreSelection()
          if(uncertain)draft.awaiting=key
          else this.schedule(id)
        }
        item.failed.set(key,restore)
        if(item.last===key&&!draft.text&&!draft.file&&!draft.agentId&&!draft.replyTo)restore()
      }
    }
    const accepted=stage().finally(()=>{if(item.saving===accepted)item.saving=undefined})
    item.saving=accepted
  }
  recover(id: string, key: string) {
    this.cache.get(id)?.failed.get(key)?.()
  }
  async flushAll() {
    await Promise.all([...this.cache.keys()].map(id => this.flush(id)))
  }
  reconcile(state: AppState) {
    for (const [id, item] of this.cache) {
      const { draft }=item
      const room=state.conversations.find(c=>c.id===id)
      if(!room||room.viewKey!==item.viewKey){
        window.clearTimeout(item.timer)
        this.cache.delete(id)
        continue
      }
      if(draft.echoes.length) {
        const seen=new Set(state.messages.filter(m=>m.conversationId===id&&
          m.senderId===state.session?.accountId).map(m=>m.clientId??m.id))
        // A local acceptance can arrive after the user has opened another
        // room. Its projected history need not expose saved private or bot ids.
        if(state.activeId!==id)for(const key of state.sendingIds??[])seen.add(key)
        for(const m of state.outbox)if(m.conversationId===id)seen.add(m.id)
        if(draft.echoes.some(m=>seen.has(m.id))){
          draft.echoes=draft.echoes.filter(m=>!seen.has(m.id))
          for(const key of item.failed.keys())if(seen.has(key))item.failed.delete(key)
        }
      }
      const requestId = draft.awaiting
      if (!requestId || draft.sending) continue
      const stored = state.outbox.some(row => row.conversationId === id && row.id === requestId)
      const delivered = state.messages.some(row => row.conversationId === id &&
        row.senderId === state.session?.accountId && (row.clientId === requestId || (row.status==='syncing' && row.id===requestId)))
      if (stored || delivered) this.sent(id)
    }
  }
  sent(id: string) {
    const item = this.cache.get(id)
    if (!item) return
    this.clearInput(item.draft)
    item.persisted = this.fingerprint(item.draft)
  }
  private clearInput(d:Draft) {
    d.op = operationId()
    d.awaiting = undefined
    d.text = ''
    d.replyTo = d.questionTaskId = d.agentId = d.file = undefined
    d.mention = d.typedAt = undefined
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
