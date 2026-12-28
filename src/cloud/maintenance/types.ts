import type { Backend } from './store.ts'

export interface Config extends Backend {
  backupDir: string
  /** The actual application's operator override. Never take this from a browser. */
  adminIds?: readonly string[]
}

export interface Progress {
  phase: 'reading' | 'packing' | 'verifying' | 'uploading' | 'restoring' | 'checking' | 'publishing'
  rows: number
  blocks: number
  bytes: number
  total?: number
}
export type Report = (status: Progress) => void

export interface Info {
  version: 1
  id: string
  createdAt: string
  database: 'sqlite' | 'postgres'
  migrate: boolean
  adminIds: string[]
}
export interface Totals {
  rows: number
  accounts: number
  files: number
  blocks: number
  objectBytes: number
}
export interface Details extends Totals {
  file: string
  size: number
  sha256: string
  createdAt: string
  database: Info['database']
  migrate: boolean
  administrators: number
}
export const noop: Report = () => {}
export const maxRecord = 64 * 1024 * 1024

const errors = new Set([
  'INVALID_DIRECTORY', 'INVALID_NAME', 'NO_BACKUP', 'EMPTY_UPLOAD', 'BAD_PACKAGE',
  'CORRUPT_PACKAGE', 'WRONG_PASSPHRASE', 'PASSPHRASE_REQUIRED', 'OBJECT_INTEGRITY',
  'TARGET_NOT_EMPTY', 'SOURCE_MISSING', 'INVALID_STORE', 'INVALID_ROW', 'NOT_PAUSED',
  'CLOUD_BUSY', 'RESTORE_PENDING', 'MIGRATION_PAUSED', 'STORE_MISMATCH',
  'COMMIT_UNKNOWN', 'ADMIN_CONFLICT', 'RECORD_TOO_LARGE', 'BACKUP_BUSY', 'PACKAGE_CHANGED',
  'CLOUD_MAIL_CONFIG_INVALID', 'CLOUD_MAIL_ENV_LOCKED', 'AUTH_EMAIL_UNAVAILABLE',
])

export function safeError(err: unknown) {
  if (err instanceof Error && errors.has(err.message)) return err.message
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const sqlite = (err as { errcode?: number } | undefined)?.errcode
  if (code === 'ERR_SQLITE_ERROR' && sqlite !== undefined) {
    if ((sqlite & 255) === 13) return 'DISK_FULL'
    if ([5, 6].includes(sqlite & 255)) return 'CLOUD_BUSY'
  }
  if (err instanceof Error && err.message === 'DISK_FULL') return 'DISK_FULL'
  if (code === 'ENOSPC' || code === 'EDQUOT' || code === '53100') return 'DISK_FULL'
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'ACCESS_DENIED'
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === '28P01' || code === '3D000') return 'DATABASE_UNAVAILABLE'
  if (code === '55P03' || code === 'SQLITE_BUSY') return 'CLOUD_BUSY'
  return 'OPERATION_FAILED'
}
