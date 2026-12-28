import { createHash } from 'node:crypto'
import type { ChatMessage, Collaboration } from './types.ts'

/** An operation belongs to the original assignment, including its audience
 * revision and immutable terms. No endpoint or model credential is routable. */
export interface RelayRoute {
  grantId: string
  conversationId: string
  clientId: string
  revision: number
  agentId: string
  modelId: string
  materialVersion: string
  taskId: string
  requesterId: string
  ownerId: string
  payerId: string
}
export interface RelayWire { route: RelayRoute; ciphertext: string }
export type RelayKind = 'request' | 'answer'

export function relayRoute(grant: Collaboration, clientId: string, revision: number): RelayRoute {
  const { id: grantId, conversationId, agentId, modelId, materialVersion, taskId, requesterId, ownerId, payerId } = grant
  return { grantId, conversationId, clientId, revision, agentId, modelId, materialVersion, taskId, requesterId, ownerId, payerId }
}

const hash = (items: unknown[]) => createHash('sha256').update(JSON.stringify(items)).digest('hex')

/** This marker stays inside the original signed, encrypted chat message.
 * An edited draft must receive fresh consent before it can be released. */
export function relayDigest(
  terms: Pick<RelayRoute, 'grantId' | 'taskId' | 'materialVersion' | 'modelId' | 'payerId'>, text: string,
) {
  return hash(['maxfo.relay.disclosure.1', terms.grantId, terms.taskId, terms.materialVersion, terms.modelId,
    terms.payerId, text])
}

export function relayAudience(route: RelayRoute, kind: RelayKind) {
  const { requesterId, payerId, ownerId } = route
  return [...new Set(kind === 'request' ? [requesterId, payerId] : [payerId, ownerId])]
}

/** Use the existing envelope codec in a separate signature domain. These
 * records are never inserted into a conversation, history or private inbox. */
export function relayMessage(route: RelayRoute, kind: RelayKind, ciphertext = ''): ChatMessage {
  const { grantId, taskId, clientId, revision, requesterId, ownerId, payerId, conversationId, agentId,
    materialVersion, modelId } = route
  const id = hash(['maxfo.relay.1', kind, grantId, taskId, clientId, revision, requesterId, ownerId, payerId,
    conversationId, agentId, materialVersion, modelId])
  return {
    id, clientId: id, conversationId: 'maxfo.relay.' + kind + '.' + id, revision,
    senderId: kind === 'request' ? requesterId : payerId, senderName: '',
    mode: 'message', seq: 0, createdAt: 0, ciphertext,
  }
}
