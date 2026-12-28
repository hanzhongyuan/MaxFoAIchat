import { join } from 'node:path'
import { statfs } from 'node:fs/promises'
import { isPaused, readAdminIds, runExclusive, runShared } from '../server/maintenance.ts'
import { mailStatus, verifyAndSaveMail, type MailConfig } from '../server/mail.ts'
import { inspectStore } from './store.ts'
import { assertUnusedFiles, stat } from './restore.ts'
import { pack, unpack } from './archive.ts'
import { checkPassphrase } from './format.ts'
import { destinations, listFiles, newPackage, openDownload } from './files.ts'
import { noop, type Config, type Report } from './types.ts'

export { restoreBackup } from './restore.ts'
export { openDownload, saveUpload } from './files.ts'
export { safeError, type Config, type Progress, type Details } from './types.ts'

function publicMailStatus(root: string) {
  try {
    const { enabled, source } = mailStatus(root)
    return { enabled, source }
  } catch {
    // Keep backup and recovery available even when the mail configuration is damaged.
    return { enabled: false, source: 'invalid' } as const
  }
}

export async function configureMail(config: Config, settings: MailConfig) {
  const { root } = await destinations(config)
  await runShared(root, () => verifyAndSaveMail(root, settings))
}

export async function getStatus(config: Config) {
  const { root, backups } = await destinations(config)
  const pending = Boolean(await stat(join(root, 'restore.pending')))
  const paused = isPaused(root)
  let state = pending ? 'pending' : paused ? 'paused' : await inspectStore({ ...config, root }).catch(() => 'unavailable')
  if (state === 'empty' || state === 'missing') {
    try { await assertUnusedFiles(root) }
    catch { state = 'occupied' }
  }
  const { bavail, bsize } = await statfs(backups)
  return {
    database: config.postgres === undefined ? 'sqlite' : 'postgres',
    state, paused, pending, freeBytes: bavail * bsize, files: await listFiles(backups),
    administrators: readAdminIds(root, config.adminIds?.join(',')).length,
    mail: publicMailStatus(root),
  }
}

export async function createBackup(config: Config, input: { passphrase: string, migrate: boolean }, report: Report = noop) {
  checkPassphrase(input.passphrase)
  const { root, backups } = await destinations(config)
  const migrate = input.migrate === true
  if (await stat(join(root, 'restore.pending'))) throw new Error('RESTORE_PENDING')
  return newPackage(backups, migrate ? 'move' : 'backup', async (handle, file) => {
    const make = async () => {
      const saved = await pack({ ...config, root }, handle, input.passphrase, migrate, report)
      const { details } = await unpack(handle, saved.size, file, input.passphrase, report)
      if (details.sha256 !== saved.sha256) throw new Error('CORRUPT_PACKAGE')
      return details
    }
    if (!migrate) return runShared(root, make)
    return runExclusive(root, async gate => {
      if (gate.paused) throw new Error('MIGRATION_PAUSED')
      if (await stat(join(root, 'restore.pending'))) throw new Error('RESTORE_PENDING')
      const details = await make()
      gate.setPaused(true)
      return details
    })
  })
}

export async function verifyBackup(config: Config, input: { file: string, passphrase: string }, report: Report = noop) {
  checkPassphrase(input.passphrase)
  const { handle, size } = await openDownload(config, input.file)
  try { return (await unpack(handle, size, input.file, input.passphrase, report)).details }
  finally { await handle.close() }
}

export async function resumeServer(config: Config) {
  const { root } = await destinations(config)
  return runExclusive(root, async gate => {
    if (await stat(join(root, 'restore.pending'))) throw new Error('RESTORE_PENDING')
    if (!gate.paused) throw new Error('NOT_PAUSED')
    gate.setPaused(false)
    return { resumed: true }
  })
}
