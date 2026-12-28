/** The host retains private backup envelopes and all directory bindings. */
export interface BackupRestorePlan {
  planId: string
  accountId: string
  deviceId: string
  directory: string
  partial: boolean
  items: BackupRestoreItem[]
}

export interface BackupRestoreItem {
  id: string
  name: string
  version: string
  size: number
  status: 'missing' | 'same' | 'newer' | 'conflict' | 'restored' | 'failed'
  /** An explicitly selected file name in the recovery directory. */
  destination?: string
  reviewLinks?: boolean
}

export interface BackupRestoreRename {
  id: string
  name: string
}
