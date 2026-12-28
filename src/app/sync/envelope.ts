import {
  createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, randomBytes, sign, verify, type KeyObject,
} from 'node:crypto'
import type { ChatMessage } from '../../cloud/chat/types.ts'
import { routeOf, signatureInput } from '../../cloud/chat/envelope.ts'
import type { PlainMessage } from './types.ts'

const encode = (buf: Buffer) => buf.toString('base64url')
const utf8 = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8')
// Node limits HKDF info to 1024 bytes. Large attachment sets and Unicode
// scopes can exceed it. AEAD still authenticates the complete original scope.
function kdfInfo(context: unknown[]) {
  const raw = utf8(context)
  return raw.length <= 1024 ? raw : Buffer.concat([
    Buffer.from('maxfo.long-context.1'), createHash('sha256').update(raw).digest(),
  ])
}
const unpack = <T>(value: string): T => JSON.parse(decode(value).toString('utf8')) as T
function decode(value: string, size?: number): Buffer {
  if (typeof value !== 'string' || !value.length) throw new Error('SYNC_INVALID_ENCODING')
  const buf = Buffer.from(value, 'base64url')
  if (value !== encode(buf) || (size !== undefined && buf.length !== size)) throw new Error('SYNC_INVALID_ENCODING')
  return buf
}

/** Encrypt structured local records as independent, scope-bound AEAD records. */
export function seal(key: Uint8Array, context: unknown, value: unknown): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 })
  cipher.setAAD(utf8(context))
  const bytes = Buffer.concat([cipher.update(utf8(value)), cipher.final()])
  return encode(Buffer.concat([iv, bytes, cipher.getAuthTag()]))
}

export function open<T>(key: Uint8Array, context: unknown, value: string): T {
  try {
    const buf = decode(value)
    if (buf.length <= 28) throw new Error()
    const cipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12), { authTagLength: 16 })
    cipher.setAAD(utf8(context))
    cipher.setAuthTag(buf.subarray(-16))
    return JSON.parse(Buffer.concat([cipher.update(buf.subarray(12, -16)), cipher.final()]).toString('utf8')) as T
  } catch {
    throw new Error('SYNC_CANNOT_DECRYPT')
  }
}

export interface SecretIdentity {
  // pkcs8 DER encodings, only ever stored in encrypted envelopes.
  e: string
  s: string
  proof: string
  /** Independent key for account-private domain snapshots and deltas. */
  shared: string
}
export interface ContactKey {
  accountId: string
  identityVersion: number
  publicKey: string
  retired?: boolean
  verified?: boolean
}
interface PublicPair { e: string; s: string }

const privateDer = (key: KeyObject) => encode(key.export({ type: 'pkcs8', format: 'der' }))
const publicDer = (key: KeyObject) => encode(key.export({ type: 'spki', format: 'der' }))
const privateKey = (value: string) => createPrivateKey({ key: decode(value), type: 'pkcs8', format: 'der' })
function publicKey(value: string, kind: 'x25519' | 'ed25519') {
  const k = createPublicKey({ key: decode(value), type: 'spki', format: 'der' })
  if (k.asymmetricKeyType !== kind) throw new Error('SYNC_INVALID_KEY')
  return k
}

export function devicePair() {
  const pair = generateKeyPairSync('x25519')
  return { secret: privateDer(pair.privateKey), publicKey: publicDer(pair.publicKey) }
}

/** The host signs a fully constructed control request, never renderer-supplied bytes. */
export function signControlPayload(identity: SecretIdentity, payload: Buffer) {
  return encode(sign(null, payload, privateKey(identity.s)))
}

export interface DeviceTarget {
  accountId: string
  identityVersion: number
  deviceId: string
  challenge: string
  publicKey: string
}
function targetContext(t: DeviceTarget) {
  return ['maxfo.device-transfer.1', t.accountId, t.identityVersion, t.deviceId, t.challenge, t.publicKey]
}
function transferKey(secret: string, peer: string, target: DeviceTarget) {
  const shared = diffieHellman({ privateKey: privateKey(secret), publicKey: publicKey(peer, 'x25519') })
  try {
    return Buffer.from(hkdfSync('sha256', shared, decode(target.publicKey), kdfInfo(targetContext(target)), 32))
  } finally { shared.fill(0) }
}
export function encryptTransfer(identity: SecretIdentity, target: DeviceTarget, recoveryKey: string) {
  const ephemeral = devicePair()
  const key = transferKey(ephemeral.secret, target.publicKey, target)
  try {
    const body = seal(key, targetContext(target), recoveryKey)
    const signature = encode(sign(null, utf8([targetContext(target), ephemeral.publicKey, body]), privateKey(identity.s)))
    return encode(utf8({ ephemeral: ephemeral.publicKey, body, signature }))
  } finally { key.fill(0) }
}
export function decryptTransfer(secret: string, ownPublic: string, target: DeviceTarget, envelope: string) {
  try {
    const { ephemeral, body, signature } = unpack<{ ephemeral: string; body: string; signature: string }>(envelope)
    if (!verify(null, utf8([targetContext(target), ephemeral, body]),
      publicKey(unpack<PublicPair>(ownPublic).s, 'ed25519'), decode(signature, 64))) throw new Error()
    const key = transferKey(secret, ephemeral, target)
    try { return open<string>(key, targetContext(target), body) } finally { key.fill(0) }
  } catch { throw new Error('SYNC_INVALID_TRANSFER') }
}

export function newIdentity(): SecretIdentity {
  return {
    e: privateDer(generateKeyPairSync('x25519').privateKey),
    s: privateDer(generateKeyPairSync('ed25519').privateKey),
    proof: encode(randomBytes(32)),
    shared: encode(randomBytes(32)),
  }
}

export function scopedKey(identity: SecretIdentity, accountId: string, version: number, scope: string) {
  if (typeof scope !== 'string' || !scope.length || scope.length > 8192) throw new Error('SYNC_INVALID_SCOPE')
  if (!identity.shared) throw new Error('SYNC_SHARED_KEY_UNAVAILABLE')
  const context = ['maxfo.account-shared.1', accountId, version, scope]
  const root = decode(identity.shared, 32)
  try {
    return { context, key: Buffer.from(hkdfSync('sha256', root, utf8([accountId, version]), kdfInfo(context), 32)) }
  } finally { root.fill(0) }
}
export function identityPublic(identity: SecretIdentity) {
  return encode(utf8({
    e: publicDer(createPublicKey(privateKey(identity.e))),
    s: publicDer(createPublicKey(privateKey(identity.s))),
  }))
}
export function backupIdentity(username: string, identity: SecretIdentity) {
  const key = randomBytes(32)
  const publicKey = identityPublic(identity)
  return {
    recoveryKey: encode(key),
    upload: {
      publicKey,
      historyProof: identity.proof,
      historyEnvelope: seal(key, ['maxfo.history.1', username, publicKey], identity),
    },
  }
}
export function restoreIdentity(username: string, publicKey: string, envelope: string, recoveryKey: string) {
  const secret = open<SecretIdentity>(decode(recoveryKey.trim(), 32), ['maxfo.history.1', username, publicKey], envelope)
  if (identityPublic(secret) !== publicKey) throw new Error('SYNC_IDENTITY_MISMATCH')
  return secret
}

interface Payload {
  text: string
  authoredAt: number
  replyTo?: string
  data?: unknown
}
interface Header {
  version: 1
  ephemeral: string
  recipients: [string, number, string][]
  body: string
}
interface Envelope extends Header { signature: string }
/** This is only a lookup hint. Never trust it until the full envelope and
 * sender signature have passed verification with the specified public key. */
export function senderVersion(m: ChatMessage): number {
  try {
    const rows = unpack<Envelope>(m.ciphertext).recipients.filter(r => r[0] === m.senderId)
    const version = rows[0]?.[1]
    if (rows.length !== 1 || !Number.isSafeInteger(version) || version < 1) throw new Error()
    return version
  } catch { throw new Error('SYNC_MESSAGE_UNVERIFIED') }
}
function wrappingKey(secret: KeyObject, peer: string, route: unknown, ephemeral: string,
  accountId: string, version: number) {
  const shared = diffieHellman({ privateKey: secret, publicKey: publicKey(peer, 'x25519') })
  try {
    return Buffer.from(hkdfSync('sha256', shared, decode(ephemeral),
      kdfInfo(['maxfo.recipient.1', route, accountId, version]), 32))
  } finally { shared.fill(0) }
}

/** Fresh content key per message. Include the author for cross-device recovery. */
export function encryptMessage(msg: PlainMessage, sender: SecretIdentity, keys: ContactKey[]): string {
  if (keys.some(k => k.retired || k.verified === false) ||
      !keys.some(k => k.accountId === msg.senderId && k.publicKey === identityPublic(sender))) {
    throw new Error('SYNC_IDENTITY_MISMATCH')
  }
  const pair = generateKeyPairSync('x25519')
  const ephemeral = publicDer(pair.publicKey)
  const content = randomBytes(32)
  const route = routeOf(msg)
  try {
    const header: Header = {
      version: 1,
      ephemeral,
      recipients: keys.map(k => {
        const peer = unpack<PublicPair>(k.publicKey)
        const wrap = wrappingKey(pair.privateKey, peer.e, route, ephemeral, k.accountId, k.identityVersion)
        try {
          return [k.accountId, k.identityVersion,
            seal(wrap, [route, k.accountId, k.identityVersion], encode(content))]
        } finally { wrap.fill(0) }
      }),
      body: seal(content, route, { text: msg.text, data: msg.data, replyTo: msg.replyTo, authoredAt: msg.authoredAt }),
    }
    const signature = encode(sign(null, signatureInput(msg, header), privateKey(sender.s)))
    return encode(utf8({ ...header, signature }))
  } finally { content.fill(0) }
}

export function checkAttachmentIds(data: unknown, ids: string[]) {
  if (!data || typeof data !== 'object') return
  const d = data as Record<string, unknown>
  const parts = [d.attachment, ...(Array.isArray(d.attachments) ? d.attachments : []),
    ...(d.kind === 'attachment' ? [d] : [])]
  for (const part of parts) {
    if (part !== undefined && (!part || typeof part !== 'object' || !ids.includes((part as { id: string }).id))) {
      throw new Error('SYNC_ATTACHMENT_MISMATCH')
    }
  }
}

export function decryptMessage(msg: ChatMessage, identity: SecretIdentity, own: ContactKey,
  sender: ContactKey): PlainMessage {
  try {
    const { ciphertext, ...metadata } = msg
    const h = unpack<Envelope>(ciphertext)
    if (h.version !== 1 || sender.accountId !== msg.senderId ||
      !verify(null, signatureInput(msg, h), publicKey(unpack<PublicPair>(sender.publicKey).s, 'ed25519'),
        decode(h.signature, 64))) throw new Error()
    if (!h.recipients.some(r => r[0] === sender.accountId && r[1] === sender.identityVersion)) throw new Error()
    const self = h.recipients.find(r => r[0] === own.accountId && r[1] === own.identityVersion)
    if (!self) throw new Error()
    const route = routeOf(msg)
    const wrap = wrappingKey(privateKey(identity.e), h.ephemeral, route, h.ephemeral, self[0], self[1])
    const key = decode(open<string>(wrap, [route, self[0], self[1]], self[2]), 32)
    wrap.fill(0)
    try {
      const body = open<Payload>(key, route, h.body)
      if (typeof body.text !== 'string' || !Number.isSafeInteger(body.authoredAt) ||
          (msg.replyTo !== undefined && body.replyTo !== msg.replyTo)) throw new Error()
      checkAttachmentIds(body.data, msg.attachmentIds ?? [])
      return { ...metadata, text: body.text, authoredAt: body.authoredAt, status: 'sent',
        ...(body.data !== undefined && { data: body.data }) }
    } finally { key.fill(0) }
  } catch {
    throw new Error('SYNC_MESSAGE_UNVERIFIED')
  }
}
