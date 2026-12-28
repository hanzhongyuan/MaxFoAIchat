import { createHash } from 'node:crypto'
import type { ChatMessage } from '../chat/types.ts'

export const fileTextPurpose = 'maxfo.workspace.text.1'
export interface FileCopyRoute {
  projectId: string
  revision: number
  grantId: string
  fileCode: string
  version: string
  ownerId: string
  accountId: string
  deviceId: string
}
export interface FileCopyWire { route: FileCopyRoute; ciphertext: string }

/** A sealed copy is never a chat message. Give its existing signed envelope
 * a separate route, bound to one read grant, recipient device and version. */
export function fileCopyMessage(route: FileCopyRoute, ciphertext = ''): ChatMessage {
  const { projectId, revision, grantId, fileCode, version, ownerId, accountId, deviceId } = route
  const id = createHash('sha256').update(JSON.stringify([fileTextPurpose, projectId, revision,
    grantId, fileCode, version, ownerId, accountId, deviceId])).digest('hex')
  return { id, clientId: id, conversationId: fileTextPurpose + '.' + id, senderId: ownerId,
    senderName: '', mode: 'message', seq: 0, createdAt: 0, revision, ciphertext }
}
