import { createPublicKey, verify } from 'node:crypto'
import type { PublicAccount } from '../auth/index.ts'
import type { ChatMessage } from './types.ts'

type Route = Pick<ChatMessage, 'conversationId' | 'senderId' | 'clientId' | 'mode' | 'revision' | 'agentId' | 'attachmentIds'>
interface Header {
  version: 1
  ephemeral: string
  recipients: [string, number, string][]
  body: string
}

// Both ends use one canonical representation. Server positions are relative
// to a membership. A quoted source can be hidden from a newer participant.
export function routeOf(msg: Route) {
  return ['maxfo.message.1', msg.conversationId, msg.senderId, msg.clientId,
    msg.mode, msg.revision, msg.agentId ?? null, msg.attachmentIds ?? []]
}

export function signatureInput(msg: Route, h: Header) {
  return Buffer.from(JSON.stringify([routeOf(msg), h.version, h.ephemeral, h.recipients, h.body]), 'utf8')
}

function decode(value: unknown) {
  if (typeof value !== 'string' || !value) throw new Error()
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value) throw new Error()
  return bytes
}

function publicKey(encoded: string, type: 'ed25519' | 'x25519') {
  const key = createPublicKey({ key: decode(encoded), format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== type) throw new Error()
  return key
}

/** Validate the signed audience, not just the caller's claimed recipientIds.
 * The service has no private keys and cannot decrypt the payload.
 * Keyless test accounts can exchange opaque test data only with each other. */
export function verifyEnvelope(msg: ChatMessage, members: PublicAccount[]) {
  if (members.every(m => !m.identityPublicKey)) return
  try {
    const source = members.find(m => m.accountId === msg.senderId)
    const signing = JSON.parse(decode(source?.identityPublicKey).toString('utf8')).s
    const h = JSON.parse(decode(msg.ciphertext).toString('utf8')) as Header & { signature: string }
    if (h.version !== 1 || Object.keys(h).length !== 5 || !Array.isArray(h.recipients) ||
        h.recipients.length !== members.length || decode(h.body).length <= 28) throw new Error()
    publicKey(h.ephemeral, 'x25519')
    const ids = new Map(members.map(m => [m.accountId, m]))
    for (const row of h.recipients) {
      if (!Array.isArray(row) || row.length !== 3) throw new Error()
      const [uid, rev, wrapped] = row
      const member = ids.get(uid)
      if (!member?.identityPublicKey || member.identityVersion !== rev || decode(wrapped).length <= 28) throw new Error()
      ids.delete(uid)
    }
    const signature = decode(h.signature)
    if (ids.size || signature.length !== 64 ||
        !verify(null, signatureInput(msg, h), publicKey(signing, 'ed25519'), signature)) throw new Error()
  } catch {
    throw new Error('CHAT_ENVELOPE_UNVERIFIED')
  }
}
