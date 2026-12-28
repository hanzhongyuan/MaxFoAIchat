import { createHmac, randomUUID } from 'node:crypto'
import { open, seal } from '../app/sync/envelope.ts'
import { sanitizeText } from '../harness/copies/index.ts'
import type { Store } from '../kernel/store/index.ts'
import type { Input } from '../shared/api.ts'
import { coreAgents } from '../shared/system-agents.ts'
import {
  systemRoleIds, type SystemRoleEnd, type SystemRoleHistory, type SystemRoleId, type SystemRoleInvocation,
  type SystemRolePort, type SystemRoleProfile, type SystemRoleStart,
} from '../shared/system-roles.ts'
import { choice, digest, efforts, id, integer, string } from './config.ts'
import { UserError } from './http.ts'

interface Receipt { fingerprint: string; version: number }
interface Row { entry: SystemRoleInvocation; older?: string }
const pageSize = 30
const outcomes = ['succeeded', 'failed', 'cancelled', 'interrupted'] as const
// Separate windows can share a local database. Only this process can attest that
// one of its calls is still running. After a crash the actual end time is unknown.
const running = new Set<string>()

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
  readonly #pending = new Map<string, SystemRoleId>()
  #closed = false

  constructor(store: Store, accountId: string, deviceId?: string, master?: Uint8Array) {
    this.#store = store
    this.#master = master
    // A rebuilt installation must not try to open rows sealed by its retired
    // device key. Keyless, standalone stores have a separate namespace.
    const context = JSON.stringify(['app.device.system-roles', accountId, deviceId])
    this.#scope = 'app.device.system-roles.' + (master
      ? createHmac('sha256', master).update(context).digest('hex')
      : 'standalone.' + digest(context))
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

  #get<T>(bucket: string, key: string): T | undefined {
    if (!this.#master) return this.#store.get<T>(bucket, key)
    const body = this.#store.get<string>(bucket, key)
    if (body === undefined) return
    try { return open<T>(this.#master, [bucket, key], body) }
    catch { throw new UserError('本机系统好友记录无法读取，请检查设备数据') }
  }

  #set<T>(bucket: string, key: string, value: T) {
    this.#store.set(bucket, key, this.#master ? seal(this.#master, [bucket, key], value) : value)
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
    this.#store.transaction(() => {
      const profile = input.version === undefined ? this.profile(role) : this.#version(role, integer(input.version, 1))
      const entry: SystemRoleInvocation = {
        id: key, role, kind, operation, version: profile.version, startedAt: Date.now(), status: 'running',
        ...(model && { model }), ...(effort && { effort }),
      }
      const older = this.#get<string>(heads, role)
      this.#set<Row>(this.#scope + '.history.' + role, key, { entry, older })
      this.#set(heads, role, key)
    })
    running.add(key)
    this.#pending.set(key, role)
    return status => this.#finish(key, status)
  }

  #finish(key: string, status: Parameters<SystemRoleEnd>[0]) {
    const role = this.#pending.get(key)
    if (!role) return
    const bucket = this.#scope + '.history.' + role
    this.#store.transaction(() => {
      const row = this.#get<Row>(bucket, key)
      if (!row || row.entry.status !== 'running') return
      row.entry.status = choice(status, outcomes)
      row.entry.endedAt = Math.max(row.entry.startedAt, Date.now())
      this.#set(bucket, key, row)
    })
    this.#pending.delete(key)
    running.delete(key)
  }

  #history(role: SystemRoleId, input: Input): SystemRoleHistory {
    fields(input, ['role', 'cursor'])
    const profile = this.profile(role)
    const entries: SystemRoleInvocation[] = []
    // The cursor identifies the next older row. Appending a new call while the
    // user pages backwards cannot shift or duplicate a row on a later page.
    let next = input.cursor === undefined ? this.#get<string>(this.#scope + '.heads', role) : id(input.cursor)
    while (next && entries.length < pageSize) {
      const row = this.#get<Row>(this.#scope + '.history.' + role, next)
      if (!row || row.entry.id !== next || row.entry.role !== role) throw new UserError('调用记录已变化，请重新打开')
      const entry = row.entry
      if (entry.status === 'running' && !running.has(entry.id)) entry.status = 'interrupted'
      entries.push(entry)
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
