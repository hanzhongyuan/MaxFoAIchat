import type { Store } from '../../kernel/store/index.ts'

export const objects = 'cloud.files.objects'

/** Only opaque routing data belongs here. Descriptions, names, keys and
 * plaintext checksums travel inside the encrypted chat or account envelope. */
export interface CloudFile {
  id: string
  kind: 'attachment' | 'backup'
  owner: string
  ownerIdentity?: number
  conversationId?: string
  revision?: number
  messageId?: string
  size: number
  chunkSize: number
  hashes: string[]
  storage: 'disk' | 'db'
  createdAt: number
  completedAt?: number
  revokedAt?: number
}

export interface AttachmentBinding {
  accountId: string
  conversationId: string
  messageId: string
  revision: number
}

/** Called inside the same transaction that publishes the message.
 * A copied id or a second delivery of a different message cannot rebind it. */
export function bindAttachments(store: Store, scope: AttachmentBinding, ids: readonly string[]): void {
  if (!Array.isArray(ids) || ids.length > 32 || new Set(ids).size !== ids.length) {
    throw new Error('FILES_INVALID')
  }
  store.transaction(() => {
    for (const id of ids) {
      const file = typeof id === 'string' ? store.get<CloudFile>(objects, id) : undefined
      if (!file || file.kind !== 'attachment' || file.owner !== scope.accountId ||
          file.completedAt === undefined || file.revokedAt !== undefined || file.conversationId !== scope.conversationId ||
          file.revision !== scope.revision || !scope.messageId ||
          (file.messageId && file.messageId !== scope.messageId)) {
        throw new Error('FILES_BINDING_DENIED')
      }
      store.set(objects, id, { ...file, messageId: scope.messageId })
    }
  })
}
