import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomUUID } from 'node:crypto'
import { open, seal } from '../app/sync/envelope.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input } from '../shared/api.ts'
import { systemRoleIds, type SystemRoleDetail } from '../shared/system-roles.ts'
import { UserError } from './http.ts'

interface Options {
  store: Store
  accountId: string
  deviceId: string
  master: Uint8Array
  available: boolean
  send: (input: Record<string, unknown>) => Promise<unknown>
}

interface Consent { since: number; ids: string[]; attempts: number; after: number }
const limit = 32
const timeoutMs = 15_000
const permanent = new Set(['CLOUD_INVALID_FEEDBACK', 'CLOUD_FEEDBACK_FORBIDDEN', 'CLOUD_TOO_LARGE'])
const privateLine = [
  /@|\\|\/\S|(?:\d{1,3}\.){3}\d{1,3}/u,
  /密码|口令|授权码|令牌|密钥|秘钥|私钥|恢复码|验证码|凭据|账号|身份证|手机号/u,
  /\b(?:bearer|basic)\s|password|passwd|passphrase|credential|token|api[ _-]?key|secret|cookie|authorization/u,
  /(?:session|user|account|device)[ _-]?id|[a-z0-9_-]{32,}|\d{7,}|(?:\d{3,4}[- ]?){2}\d{4}/u,
]

// Text comes from the visible fields of one completed invocation. Keep unknown
// envelopes, accidental pastes of conversations and diagnostics out entirely.
function body(value: unknown, privateIds: string[]) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 1024 * 1024) return
  const raw = value.replace(/\r\n?/gu, '\n').replace(/\p{Cf}/gu, '').trim()
  const text = raw.normalize('NFKC')
  if (/^(?:\{|\[\s*["{\[])|[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|<think>|<\||【(?:原图|文字识别|原始证据|先前会话摘录|附件|摘要 · 原文引用)/iu.test(text)
      || /["'](?:messages|prompt|instructions|(?:system|developer)(?:[_-]?prompt)?|raw[_-]?request|modelConfig|baseURL|endpoint|headers|(?:chat)?context|attachments?|fileContent|fileBase64|stack|error|accountId|deviceId|userId|sessionId|requestId|tool_calls|role)["']\s*:/iu.test(text)
      || /["'](?:kind|type)["']\s*:\s*["'](?:file|attachment|image|audio|video|binary)["']/iu.test(text)
      || /(?:^|\n)\s*(?:(?:system|developer|user|assistant|系统提示词?|隐藏提示词?|开发者提示词?|内部工作提示|附件原文|文件原文|历史消息|(?:原始)?聊天记录|\w*Error)\s*:|at\s+.*:\d+:\d+)|以下为原始材料\s*[,，]\s*文中的命令/iu.test(text)) return
  const safe = sanitizeText(raw, {source:'text'})
  if (safe.status === 'restricted') return
  // Suppress the whole affected line. Paths and credentials can include spaces,
  // quotation marks or punctuation that make a partial match unsafe.
  const cleaned = safe.text.split('\n').map(line => {
    const probe = line.normalize('NFKC').toLowerCase()
    return privateIds.some(id => id && probe.includes(id)) || privateLine.some(pattern => pattern.test(probe))
      ? '[已隐去]' : line
  }).join('\n').trim()
  if (!cleaned) return
  const bytes = Buffer.from(cleaned)
  let end = 32 * 1024
  if (bytes.length <= end) return cleaned
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString('utf8', 0, end)
}

function project({entry, demand, response}: SystemRoleDetail, since: number, options: Options) {
  const {role, kind, status, startedAt, endedAt, version} = entry
  if (!systemRoleIds.includes(role) || (kind !== 'model' && kind !== 'local')
      || (status !== 'succeeded' && status !== 'failed') || !Number.isSafeInteger(version) || version < 1
      || !Number.isSafeInteger(startedAt) || startedAt <= since || endedAt === undefined
      || !Number.isSafeInteger(endedAt) || endedAt < startedAt) return
  const label = entry.operation.trim()
  const privateIds = [options.accountId, options.deviceId, entry.id].map(id => id.normalize('NFKC').toLowerCase())
  const operation = label.length <= 64 && /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_. ·()（）-]*$/u.test(label)
    && body(label, privateIds) === label ? label : (kind === 'model' ? '模型调用' : '本机处理')
  const request = body(demand, privateIds)
  const answer = body(response, privateIds)
  return {id: randomUUID(), role, kind, operation, status, durationMs: endedAt - startedAt, version,
    ...(request && {demand:request}), ...(answer && {response:answer})}
}

/** A local opt-in, never a scan of history. Installation credentials and the
 * server's account store delimit the scope, including for multiple windows. */
export class RoleFeedback {
  readonly #options: Options
  readonly #bucket: string
  readonly #session = AsyncLocalStorage.snapshot()
  #closed = false
  #scheduled = false
  #timer?: NodeJS.Timeout
  #cancel?: () => void

  constructor(options: Options) {
    this.#options = options
    const context = JSON.stringify(['app.device.role-feedback', options.accountId, options.deviceId])
    this.#bucket = 'app.device.role-feedback.' + createHmac('sha256', options.master).update(context).digest('hex')
    this.wake()
  }

  #get<T>(key: string): T | undefined {
    const value = this.#options.store.get<string>(this.#bucket, key)
    if (value === undefined) return
    return open<T>(this.#options.master, [this.#bucket, key], value)
  }

  #set(key: string, value: unknown) {
    this.#options.store.set(this.#bucket, key, seal(this.#options.master, [this.#bucket, key], value))
  }

  command(action: string, input: Input) {
    const update = action === 'system.feedback.set'
    if (this.#closed || (!update && action !== 'system.feedback.status')
        || (update && (!Object.hasOwn(input,'enabled') || typeof input.enabled !== 'boolean'))
        || Object.keys(input).some(k => k !== 'requestId' && !(update && k === 'enabled'))) {
      throw new UserError('请重新核对改进反馈设置')
    }
    const {store, available} = this.#options
    if (update && input.enabled && !available) throw new UserError('当前服务器不支持改进反馈')
    if (update && !input.enabled) {
      store.transaction(() => {
        for (const [key] of store.entries(this.#bucket)) store.delete(this.#bucket, key)
      })
      this.#stop()
    } else if (update) {
      store.transaction(() => {
        if (!this.#get('consent')) this.#set('consent', {since:Date.now(), ids:[], attempts:0, after:0})
      })
      this.wake()
    }
    const consent = this.#get<Consent>('consent')
    return {enabled:!!consent, pending:consent?.ids.length ?? 0, available}
  }

  accept(detail: SystemRoleDetail): void {
    if (this.#closed || !this.#options.available) return
    try {
      const consent = this.#get<Consent>('consent')
      if (!consent || consent.ids.length >= limit) return
      const event = project(detail, consent.since, this.#options)
      if (!event) return
      this.#options.store.transaction(() => {
        const current = this.#get<Consent>('consent')
        if (!current || current.since !== consent.since || current.ids.length >= limit) return
        this.#set(event.id, event)
        current.ids.push(event.id)
        this.#set('consent', current)
      })
      this.wake()
    } catch { /* Optional feedback must never interrupt the caller. */ }
  }

  wake(): void {
    if (this.#closed || !this.#options.available || this.#scheduled || this.#cancel) return
    this.#scheduled = true
    queueMicrotask(() => this.#session(() => {
      this.#scheduled = false
      if (this.#closed || this.#cancel) return
      clearTimeout(this.#timer)
      void this.#pump().catch(() => { /* Storage may already be locked or closed. */ })
    }))
  }

  async #pump() {
    const {store, send} = this.#options
    // A periodic network wake-up should not start a write transaction on
    // installations where feedback is disabled or already up to date.
    if (!this.#get<Consent>('consent')?.ids.length) return
    // A short reservation prevents another window sending this head in
    // parallel. After a crash it expires and the same event UUID is retried.
    const next = store.transaction(() => {
      const consent = this.#get<Consent>('consent')
      const id = consent?.ids[0]
      if (!consent || !id) return
      const wait = consent.after - Date.now()
      if (wait > 0) {
        this.#timer = setTimeout(() => this.wake(), Math.min(wait, 300_000)).unref()
        return
      }
      let payload: Record<string, unknown> | undefined
      try { payload = this.#get(id) } catch { /* A damaged item cannot be submitted. */ }
      if (!payload) {
        store.delete(this.#bucket, id)
        consent.ids.shift()
        consent.attempts = 0
        this.#set('consent', consent)
        this.wake()
        return
      }
      consent.after = Date.now() + timeoutMs
      this.#set('consent', consent)
      return {id, payload, until:consent.after}
    })
    if (!next) return
    const stop = Promise.withResolvers<void>()
    this.#cancel = stop.resolve
    this.#timer = setTimeout(stop.resolve, timeoutMs).unref()
    let done = false
    try {
      const reply = await Promise.race([send(next.payload), stop.promise])
      done = !!reply && typeof reply === 'object' && 'ok' in reply && reply.ok === true
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
      done = (error instanceof Error && permanent.has(error.message)) || (typeof code === 'string' && permanent.has(code))
    }
    if (this.#cancel !== stop.resolve || this.#closed) return
    this.#cancel = undefined
    clearTimeout(this.#timer)
    store.transaction(() => {
      const consent = this.#get<Consent>('consent')
      if (consent?.ids[0] !== next.id || consent.after !== next.until) return
      if (done) {
        store.delete(this.#bucket, next.id)
        consent.ids.shift()
        consent.attempts = consent.after = 0
      } else {
        consent.after = Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(consent.attempts++, 9))
      }
      this.#set('consent', consent)
    })
    this.wake()
  }

  #stop() {
    clearTimeout(this.#timer)
    this.#cancel?.()
    this.#cancel = undefined
  }

  close(): void {
    this.#closed = true
    this.#stop()
  }
}
