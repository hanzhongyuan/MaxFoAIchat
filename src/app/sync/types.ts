import type { Store } from '../../kernel/store/index.ts'
import type { ChatMessage } from '../../cloud/chat/types.ts'

export type Call = (action: string, input: Record<string, unknown>, token?: string) => Promise<unknown>
export interface SyncOptions {
  call: Call
  openStore: (accountId: string) => Store
  deviceId: string
  masterKey: string | Uint8Array
  now?: () => number
  onExpired?: () => void
}

/** Host-only session. Never pass a token, device secret or store handle to the UI. */
export interface SyncSession {
  accountId: string
  username: string
  deviceId: string
  token: string
  trusted: boolean
  locked: boolean
  identityVersion: number
  expiresAt: number
  offlineUntil: number
  challenge?: string
}

export interface LoginResult extends SyncSession {
  /** History recovery key, valid until rotated and independent of password reset. */
  recoveryKey?: string
  /** Single-use account recovery code, issued separately from the history key. */
  recoveryCode?: string
}

export interface SendOptions {
  clientId?: string
  /** Restrict this release to the exact audience revision the user reviewed. */
  expectedRevision?: number
  replyTo?: string
  agentId?: string
  attachmentIds?: string[]
  data?: unknown
  offline?: boolean
}

export interface PlainMessage extends Omit<ChatMessage, 'ciphertext'> {
  status: 'sent' | 'queued' | 'unknown'
  text: string
  data?: unknown
  attachmentIds?: string[]
  /** The author's local creation time, separate from the server receipt time. */
  authoredAt: number
}
