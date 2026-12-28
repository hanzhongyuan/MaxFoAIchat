import { createPublicKey, verify } from 'node:crypto'

type Envelope = Record<string, unknown>
type Signer = { accountId: string, identityVersion: number, deviceId: string }
const sensitive = new Set([
  'control.fileTextRequest', 'control.fileTextSubmit', 'control.fileTextRead',
  'control.rebuildManager', 'control.removeTemporary',
  'control.grant', 'control.revokeGrant', 'control.revokeProjectGrants', 'control.approve', 'control.cancelApproval',
  'control.abort', 'control.prepare', 'control.release', 'control.receipt',
])
const administration = new Set([
  'control.acquire', 'control.renew', 'control.stage', 'control.append', 'control.commit',
  'control.revokeLease', 'control.setBackup', 'control.cancelTransfer',
  'control.handoff', 'control.confirmRecovery', 'control.pause', 'control.withdrawPause',
  'control.acceptPause', 'control.ackPause', 'control.resume', 'control.tombstone',
])

export function needsControlSignature(action: string): boolean {
  return sensitive.has(action) || administration.has(action)
}

/** The authenticated session chooses the signer and device. Bind the entire
 * wire request, including scope, revision, recipient, expiry and dependencies.
 * Object key order may change across a JSON/HTTP round trip. */
export function controlPayload(action: string, input: Envelope, session: Signer): Buffer | undefined {
  if (!needsControlSignature(action)) return
  const { signature: _signature, ...body } = input
  const signed = ['maxfo.control.1', action, session.accountId, session.identityVersion, session.deviceId, body]
  return Buffer.from(JSON.stringify(signed, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]))
  }), 'utf8')
}

function decode(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 8192) throw new Error()
  const data = Buffer.from(value, 'base64url')
  if (data.toString('base64url') !== value) throw new Error()
  return data
}

export function verifyControl(action: string, input: Envelope, session: Signer, publicKey?: string) {
  const payload = controlPayload(action, input, session)
  if (!payload) return
  // Keyless embedded fixtures can exercise lease and cursor transitions.
  // They cannot mint approvals, delegate a permission or release an action.
  if (!publicKey && !sensitive.has(action) && !input.signature) return
  try {
    const pair = JSON.parse(decode(publicKey).toString('utf8'))
    const key = createPublicKey({ type: 'spki', format: 'der', key: decode(pair.s) })
    const signature = decode(input.signature)
    if (key.asymmetricKeyType !== 'ed25519' || signature.length !== 64 ||
      !verify(null, payload, key, signature)) throw new Error()
  } catch {
    throw new Error('CONTROL_SIGNATURE_INVALID')
  }
}
