/** Read-only projection of visible records on one unlocked device. */
export interface RecoveryInventory {
  accountId: string
  deviceId: string
  /** Some records could not be checked. Even a complete list cannot discover unrecorded local originals. */
  partial: boolean
  items: RecoveryItem[]
}

export interface RecoveryItem {
  kind: 'backup' | 'attachment' | 'delivery' | 'source'
  /** Verified means this device can reproduce the exact bytes from its cache under current authority. */
  status: 'version-only' | 'downloadable' | 'verified' | 'missing-original'
  id: string
  name: string
  conversationId: string
  taskId?: string
  messageId?: string
  /** The recorded file version, or the accepted revision for a delivery without a backup. */
  version: string
  /** Present when a private backup also matches a visible project delivery receipt. */
  projectVersion?: string
  size?: number
  sha256?: string
  /** Only intact text excerpts are credited. No paths, summaries or original bytes are included. */
  ranges?: { from: number, to: number }[]
  expiresAt?: number
}
