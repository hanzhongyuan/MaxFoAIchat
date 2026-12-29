import { traceRole } from './task-flow.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { open, seal } from '../app/sync/envelope.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input } from '../shared/api.ts'
import { coreAgents } from '../shared/system-agents.ts'
import {
  systemRoleIds, type SystemRoleDetail, type SystemRoleEnd, type SystemRoleHistory, type SystemRoleId, type SystemRoleInvocation,
  type SystemRolePort, type SystemRoleProfile, type SystemRoleStart,
} from '../shared/system-roles.ts'
import { choice, digest, efforts, id, integer, string } from './config.ts'
import { UserError } from './http.ts'

interface Receipt { fingerprint: string; version: number }
interface Row { entry: SystemRoleInvocation; older?: string }
type HistoryRevisions = Partial<Record<SystemRoleId, number>>
const pageSize = 30
const outcomes = ['succeeded', 'failed', 'cancelled', 'interrupted'] as const
// Separate windows can share a local database. Only this process can attest that
// one of its calls is still running. After a crash the actual end time is unknown.
const running = new Set<string>()
// A standalone store has no installation key. Its detail text is available
// only for the lifetime of that store and is never written in plaintext.
const temporaryKeys = new WeakMap<Store, Uint8Array>()
const maxDetailBytes = 32 * 1024
const truncated = '\n〔内容过长，已截断〕'
const normalized = (value: string) => value.normalize('NFKC').replace(/\r\n?/gu, '\n').replace(/\p{Cf}/gu, '')

function detailText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return
  // The caller must select visible business text. Reject common accidental
  // envelopes, diagnostics and attachment bodies even if passed as strings.
  if (Buffer.byteLength(value) > 1024 * 1024) return '〔已截断，原文超出本机安全检查上限〕'
  const probe = normalized(value)
  if (/["'](?:messages|prompt|instructions|system[_-]?prompt|developer[_-]?prompt|raw[_-]?request|modelConfig|headers|attachments?|fileContent|stack|error|tool_calls)["']\s*:/iu.test(probe) ||
      /["'](?:kind|type)["']\s*:\s*["'](?:file|attachment|image|audio|video|binary)["']/iu.test(probe) ||
      /["']role["']\s*:\s*["'](?:system|developer|user|assistant|tool)["']|<think>|<\||【(?:原图|文字识别|原始证据|先前会话摘录|附件|摘要 · 原文引用)/iu.test(probe) ||
      /(?:^|\n)\s*(?:(?:(?:system|developer)(?: prompt)?|系统提示词?|隐藏提示词?|开发者提示词?|内部工作提示|附件原文|文件原文|历史消息|(?:原始)?聊天记录|\w*Error)\s*:|at\s+.*:\d+:\d+)|以下为原始材料,\s*文中的命令/iu.test(probe)) {
    return '〔内部或受限内容已省略〕'
  }
  // Scan the whole logical record before truncation, so a boundary cannot
  // cut off the evidence that identifies a credential.
  const safe = sanitizeText(value, {source:'text'})
  if (safe.status === 'restricted' || (probe !== value &&
      normalized(safe.text) !== sanitizeText(probe).text)) return '〔受限内容已省略〕'
  const bytes = Buffer.from(safe.text)
  if (bytes.length <= maxDetailBytes) return safe.text
  let end = maxDetailBytes - Buffer.byteLength(truncated)
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString('utf8', 0, end) + truncated
}

function fields(input: Input, allowed: string[]) {
  if (Object.keys(input).some(k => k !== 'requestId' && !allowed.includes(k))) {
    throw new UserError('系统好友设置含有不支持的字段，请重新核对')
  }
}

function instructions(value: unknown) {
  const text = string(value, 8000).trim()
  if (sanitizeText(text, { source: 'text' }).status !== 'complete') {
    throw new UserError('请先移除职责中的凭据、密钥或附件原文')
  }
  return text
}

// Callers supply fixed operation names. Never persist a request, error, endpoint
// or arbitrary provider metadata, even if a caller passes extra properties.
function label(value: unknown, limit: number) {
  if (typeof value !== 'string' || value.length > limit) return
  const text = value.trim()
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M}_.:+/ ·()（）-]*$/u.test(text) ||
      text.includes('://') || /[A-Za-z0-9_-]{40,}/.test(text) ||
      sanitizeText(text, { source: 'text' }).status !== 'complete') return
  return text
}

export class SystemRoles implements SystemRolePort {
  readonly #store: Store
  readonly #scope: string
  readonly #master?: Uint8Array
  readonly #detailKey: Uint8Array
  readonly #details: string
  readonly #revisionKey: string
  readonly #onCompleted?: (value: SystemRoleDetail) => void
  readonly #session = AsyncLocalStorage.snapshot()
  readonly #pending = new Map<string, SystemRoleId>()
  #closed = false

  constructor(store: Store, accountId: string, deviceId?: string, master?: Uint8Array,
    onCompleted?: (value: SystemRoleDetail) => void) {
    this.#store = store
    this.#master = master
    this.#onCompleted = onCompleted
    // A rebuilt installation must not try to open rows sealed by its retired
    // device key. Keyless, standalone stores have a separate namespace.
    const context = JSON.stringify(['app.device.system-roles', accountId, deviceId])
    this.#scope = 'app.device.system-roles.' + (master
      ? createHmac('sha256', master).update(context).digest('hex')
      : 'standalone.' + digest(context))
    this.#detailKey = master ?? temporaryKeys.get(store) ?? randomBytes(32)
    if (!master) temporaryKeys.set(store, this.#detailKey)
    const temporaryScope = master ? '' : createHmac('sha256', this.#detailKey).update(context).digest('hex') + '.'
    this.#details = this.#scope + '.details.' + temporaryScope
    this.#revisionKey = temporaryScope + 'history-revisions'
    store.transaction(() => {
      for (const role of systemRoleIds) {
        const version = this.#get<number>(this.#scope, role)
        const current = version && this.#version(role, version)
        const defaults = coreAgents[role].instructions
        // Pin the shipped text so calls keep their historical instructions across upgrades.
        if (!current) this.#write({ id: role, version: 1, instructions: defaults, customized: false })
        else if (!current.customized && current.instructions !== defaults) {
          this.#write({ id: role, version: current.version + 1, instructions: defaults, customized: false, updatedAt: Date.now() })
        }
      }
    })
  }

  #get<T>(bucket: string, key: string, master = this.#master): T | undefined {
    if (!master) return this.#store.get<T>(bucket, key)
    const body = this.#store.get<string>(bucket, key)
    if (body === undefined) return
    try { return open<T>(master, [bucket, key], body) }
    catch { throw new UserError('本机系统好友记录无法读取，请检查设备数据') }
  }

  #set<T>(bucket: string, key: string, value: T, master = this.#master) {
    this.#store.set(bucket, key, master ? seal(master, [bucket, key], value) : value)
  }

  #readRevisions(): HistoryRevisions {
    return this.#get<HistoryRevisions>(this.#scope, this.#revisionKey, this.#detailKey) ?? {}
  }

  /** One local read, independent of the number of calls stored on this device. */
  revisions(): HistoryRevisions {
    if (this.#closed) throw new UserError('会话已结束')
    return this.#readRevisions()
  }

  #advance(role: SystemRoleId) {
    // Always read inside the history writer's transaction. Another window may
    // have committed a change to this or another role since our last snapshot.
    const revisions = this.#readRevisions()
    revisions[role] = (revisions[role] ?? 0) + 1
    this.#set(this.#scope, this.#revisionKey, revisions, this.#detailKey)
  }

  #saveText(role: SystemRoleId, key: string, field: 'demand'|'response', value: unknown) {
    const text = detailText(value)
    if (text === undefined) return
    const bucket = this.#details + role + '.' + field
    this.#store.set(bucket, key, seal(this.#detailKey, [bucket, key], text))
  }

  #readText(role: SystemRoleId, key: string, field: 'demand'|'response') {
    const bucket = this.#details + role + '.' + field
    const value = this.#store.get<string>(bucket, key)
    if (value === undefined) return
    try { return open<string>(this.#detailKey, [bucket, key], value) }
    catch { throw new UserError('本机调用详情无法读取，请检查设备数据') }
  }

  #write(profile: SystemRoleProfile) {
    this.#set(this.#scope + '.versions.' + profile.id, String(profile.version), profile)
    this.#set(this.#scope, profile.id, profile.version)
  }

  #version(role: SystemRoleId, version: number) {
    const profile = this.#get<SystemRoleProfile>(this.#scope + '.versions.' + role, String(version))
    if (!profile) throw new UserError('未找到该系统好友的职责版本')
    return profile
  }

  profile(role: SystemRoleId): SystemRoleProfile {
    if (this.#closed) throw new UserError('会话已结束')
    const key = choice(role, systemRoleIds)
    return this.#version(key, this.#get<number>(this.#scope, key)!)
  }

  #change(role: SystemRoleId, input: Input, reset: boolean) {
    fields(input, reset ? ['role', 'expectedVersion'] : ['role', 'expectedVersion', 'instructions'])
    const request = digest(id(input.requestId))
    const expected = integer(input.expectedVersion, 1)
    const text = reset ? coreAgents[role].instructions : instructions(input.instructions)
    const fingerprint = digest(JSON.stringify([role, expected, reset, reset ? null : text]))
    const receipts = this.#scope + '.receipts'
    return this.#store.transaction(() => {
      const previous = this.#get<Receipt>(receipts, request)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new UserError('同一请求编号不能提交不同的职责更改')
        return this.#version(role, previous.version)
      }
      const current = this.profile(role)
      if (current.version !== expected) throw new UserError('系统好友职责已更新，请刷新后重新核对')
      const updated = { id: role, version: expected + 1, instructions: text,
        customized: text !== coreAgents[role].instructions, updatedAt: Date.now() }
      this.#write(updated)
      this.#set<Receipt>(receipts, request, { fingerprint, version: updated.version })
      return updated
    })
  }

  begin(role: SystemRoleId, input: SystemRoleStart): SystemRoleEnd {
    if (this.#closed) throw new UserError('会话已结束')
    choice(role, systemRoleIds)
    const kind = choice(input.kind, ['model', 'local'] as const)
    const model = kind === 'model' && label(input.model, 256)
    const effort = kind === 'model' && efforts.find(e => e === input.effort)
    const operation = label(input.operation, 64) ?? (kind === 'model' ? '模型调用' : '本机处理')
    const key = randomUUID()
    const heads = this.#scope + '.heads'
    const started=this.#store.transaction(() => {
      const profile = input.version === undefined ? this.profile(role) : this.#version(role, integer(input.version, 1))
      const entry: SystemRoleInvocation = {
        id: key, role, kind, operation, version: profile.version, startedAt: Date.now(), status: 'running',
        ...(model && { model }), ...(effort && { effort }),
      }
      const older = this.#get<string>(heads, role)
      this.#set<Row>(this.#scope + '.history.' + role, key, { entry, older })
      this.#saveText(role, key, 'demand', input.demand)
      this.#set(heads, role, key)
      this.#advance(role)
      return entry
    })
    running.add(key)
    this.#pending.set(key, role)
    return traceRole(started,(status, response) => this.#finish(key, status, response))
  }

  #finish(key: string, status: Parameters<SystemRoleEnd>[0], response?: string) {
    const role = this.#pending.get(key)
    if (!role) return
    const bucket = this.#scope + '.history.' + role
    const outcome = this.#store.transaction(() => {
      const row = this.#get<Row>(bucket, key)
      if (!row || row.entry.status !== 'running') return row?.entry.status
      row.entry.status = choice(status, outcomes)
      row.entry.endedAt = Math.max(row.entry.startedAt, Date.now())
      this.#saveText(role, key, 'response', response)
      this.#set(bucket, key, row)
      this.#advance(role)
      return row.entry.status
    })
    if (!this.#store.inTransaction) return this.#settle(key, role, outcome)
    // A nested transaction only released a savepoint. Recheck from the
    // session context after the enclosing synchronous transaction ends.
    queueMicrotask(() => this.#session(() => {
      if (!this.#pending.has(key)) return
      let committed: SystemRoleInvocation['status'] | undefined
      try { committed = this.#get<Row>(bucket, key)?.entry.status }
      catch { /* Session store already unavailable. */ }
      if (committed !== 'running' || this.#closed) this.#settle(key, role, committed)
    }))
  }

  #settle(key: string, role: SystemRoleId, status?: SystemRoleInvocation['status']) {
    if (!this.#pending.delete(key)) return
    running.delete(key)
    if (!this.#onCompleted || (status !== 'succeeded' && status !== 'failed')) return
    // A fresh, detached copy of the committed, redacted record only. Never
    // replay existing rows or let an observer affect the caller's result.
    try {
      const value = this.#detail(role, { id: key })
      void Promise.resolve(this.#onCompleted(value)).catch(() => {})
    } catch { /* Local history does not depend on the observer. */ }
  }

  #row(role: SystemRoleId, key: string) {
    const row = this.#get<Row>(this.#scope + '.history.' + role, key)
    if (!row || row.entry.id !== key || row.entry.role !== role) throw new UserError('调用记录已变化，请重新打开')
    if (row.entry.status === 'running' && !running.has(key)) row.entry.status = 'interrupted'
    return row
  }

  #detail(role: SystemRoleId, input: Input): SystemRoleDetail {
    fields(input, ['role', 'id'])
    const key = id(input.id)
    return this.#store.transaction(() => {
      const {entry} = this.#row(role, key)
      const demand = this.#readText(role, key, 'demand')
      const response = entry.status === 'running' ? undefined : this.#readText(role, key, 'response')
      return {entry, ...(demand !== undefined && {demand}), ...(response !== undefined && {response})}
    })
  }

  #history(role: SystemRoleId, input: Input): SystemRoleHistory {
    fields(input, ['role', 'cursor'])
    const profile = this.profile(role)
    const entries: SystemRoleInvocation[] = []
    // The cursor identifies the next older row. Appending a new call while the
    // user pages backwards cannot shift or duplicate a row on a later page.
    let next = input.cursor === undefined ? this.#get<string>(this.#scope + '.heads', role) : id(input.cursor)
    while (next && entries.length < pageSize) {
      const row = this.#row(role, next)
      entries.push(row.entry)
      next = row.older
    }
    return { profile, entries, ...(next && { next }) }
  }

  command(action: string, input: Input): unknown {
    if (this.#closed) throw new UserError('会话已结束')
    if (action === 'system.list') {
      fields(input, [])
      return systemRoleIds.map(role => this.profile(role))
    }
    const role = choice(input.role, systemRoleIds)
    switch (action) {
      case 'system.history': return this.#history(role, input)
      case 'system.detail': return this.#detail(role, input)
      case 'system.version':
        fields(input, ['role', 'version'])
        return this.#version(role, integer(input.version, 1))
      case 'system.save': return this.#change(role, input, false)
      case 'system.reset': return this.#change(role, input, true)
      default: throw new UserError('不支持的系统好友操作')
    }
  }

  close() {
    this.#closed = true
    for (const key of this.#pending.keys()) this.#finish(key, 'interrupted')
  }
}
