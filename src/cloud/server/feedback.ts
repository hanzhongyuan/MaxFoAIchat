import { createHash } from 'node:crypto'
import type { Store } from '../../kernel/store/index.ts'
import type { Session } from '../auth/index.ts'
import type { Input } from './protocol.ts'

const fields = new Set(['id', 'role', 'kind', 'operation', 'status', 'durationMs', 'version', 'demand', 'response'])
const roles = new Set(['manager', 'chat', 'planning', 'memory', 'knowledge', 'compression', 'review', 'experience', 'tools'])
const eventId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const maxBytes = 32 * 1024

function invalid(): never {
  throw new Error('CLOUD_INVALID_FEEDBACK')
}

// The host redacts its selected business text before sending it. Reject obvious
// credentials, identity data and raw envelopes again at the write boundary.
// Nothing matched here is returned in an error or copied to a rejection log.
const restricted = [
  /(?:[\p{L}\p{N}._%+-]@[\p{L}\p{N}.-]{1,255}\.[\p{L}]{2,}|:\/\/[^\s/:@]{1,128}:[^\s@]{1,256}@)/iu,
  /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----|\b(?:bearer|basic)\s+[a-z\d._~+/-]{6,}/iu,
  /\b(?:sk-(?:proj-|ant-)?[\w-]{8,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{6,}\.[\w-]{4,}\.[\w-]{4,})/u,
  /(?:authorization|cookie|password|passwd|passphrase|api[ _-]?key|secret|token|private[ _-]?key|session[ _-]?id|account[ _-]?id|device[ _-]?id|user[ _-]?id|密码|口令|密钥|秘钥|授权码|验证码|令牌|私钥|恢复码)["']?\s*[:=：]/iu,
  /["'](?:messages|headers|attachments?|fileContent|fileBase64|modelConfig|baseURL|endpoint|instructions|prompt|system[_-]?prompt|developer[_-]?prompt|raw[_-]?request|chatContext|tool_calls|role)["']\s*:/iu,
  /["'](?:type|kind)["']\s*:\s*["'](?:attachment|image|file|audio|video|binary)["']/iu,
  /(?:^|[\r\n])[ \t]*(?:system|developer|user|assistant|系统提示词|隐藏提示词|聊天记录|附件原文)[ \t]*[:：]/iu,
  /data:[\w.+/-]{1,100};base64,/u,
]

function safeText(value: unknown, session: Session): string {
  if (typeof value !== 'string') invalid()
  if (value.length > maxBytes || Buffer.byteLength(value) > maxBytes) throw new Error('CLOUD_TOO_LARGE')
  if (!value.trim() || /[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)) invalid()
  const text = value.normalize('NFKC').replace(/\p{Cf}/gu, '')
  if (!text.trim()) invalid()
  const lower = text.toLowerCase()
  if (lower.includes(session.accountId.toLowerCase()) ||
      (session.deviceId.length >= 8 && lower.includes(session.deviceId.normalize('NFKC').toLowerCase())) ||
      restricted.some(pattern => pattern.test(text))) throw new Error('CLOUD_FEEDBACK_FORBIDDEN')
  return value
}

function sample(input: Input, session: Session) {
  if (Object.keys(input).some(key => !fields.has(key))) invalid()
  const { id, role, kind, status, durationMs, version } = input
  if (typeof id !== 'string' || !eventId.test(id) || typeof role !== 'string' || !roles.has(role) ||
      (kind !== 'local' && kind !== 'model') || (status !== 'succeeded' && status !== 'failed') ||
      typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0 ||
      typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) invalid()
  const operation = safeText(input.operation, session)
  if (operation.length > 64 || operation.trim() !== operation || operation.includes('://') ||
      !/^[\p{L}\p{N}][\p{L}\p{N}\p{M}_.:+/ ·()（）-]*$/u.test(operation)) invalid()
  return {
    id: id.toLowerCase(),
    data: {
      role, kind, operation, status, durationMs, version,
      ...(Object.hasOwn(input, 'demand') && { demand: safeText(input.demand, session) }),
      ...(Object.hasOwn(input, 'response') && { response: safeText(input.response, session) }),
    },
  }
}

// A bounded ring per shard avoids a single hot row in PostgreSQL. Only the
// current slot is inspected. Samples and their deduplication entries expire
// together. There is no per-user bucket or background work on other requests.
const samples = 'cloud.feedback.samples.v1'
const slots = 'cloud.feedback.slots.v1'
const heads = 'cloud.feedback.heads.v1'
const shards = 32
const capacity = 256

export function submitFeedback(store: Store, session: Session, input: Input, now: () => number = Date.now) {
  if (session.trusted !== true) throw new Error('AUTH_DEVICE_FORBIDDEN')
  const { id, data } = sample(input, session)
  // Independent random event IDs prevent linking one account's submissions
  // through a stable account tag. Neither identifier is stored in the sample.
  const key = createHash('sha256').update(JSON.stringify([samples, session.accountId, id])).digest('hex')
  const shard = String(parseInt(key.slice(0, 2), 16) % shards)
  store.transaction(() => {
    if (store.get(samples, key) !== undefined) return
    const offset = store.get<number>(heads, shard) ?? 0
    const slot = shard + '/' + offset
    const previous = store.get<string>(slots, slot)
    if (previous) store.delete(samples, previous)
    store.set(samples, key, { ...data, receivedOn: new Date(now()).toISOString().slice(0, 10) })
    store.set(slots, slot, key)
    store.set(heads, shard, (offset + 1) % capacity)
  })
  return { ok: true }
}
