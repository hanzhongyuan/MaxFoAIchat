import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { lstat, mkdtemp, mkdir, readdir, readFile, rename, rm, rmdir, writeFile, type FileHandle } from 'node:fs/promises'
import { runExclusive } from '../server/maintenance.ts'
import { unpack, verifyTarget, type Checked } from './archive.ts'
import { destinations, openDownload, syncDirectory } from './files.ts'
import { inspectStore, loadEmpty } from './store.ts'
import { noop, type Config, type Report } from './types.ts'

export function stat(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

async function empty(folder: string) {
  const info = await stat(folder)
  if (info && (!info.isDirectory() || (await readdir(folder)).length)) throw new Error('TARGET_NOT_EMPTY')
}

export async function assertUnusedFiles(root: string) {
  if (await stat(join(root, 'administrators.json'))) throw new Error('TARGET_NOT_EMPTY')
  await empty(join(root, 'objects'))
}

function admins(config: Config, checked: Checked) {
  const list = checked.info.adminIds
  const explicit = config.adminIds?.map(s => s.trim()).filter(Boolean) ?? []
  if (explicit.length && JSON.stringify([...explicit].sort()) !== JSON.stringify([...list].sort())) {
    throw new Error('ADMIN_CONFLICT')
  }
  return JSON.stringify(list)
}

type Selection = { file: string, passphrase: string, expectedSha256?: string }
type Input = Selection & { handle: FileHandle, size: number }

function matchSelection(input: Selection, checked: Checked) {
  if (input.expectedSha256 !== undefined && input.expectedSha256 !== checked.details.sha256) {
    throw new Error('PACKAGE_CHANGED')
  }
}

/** Commit only after every encrypted frame and every referenced block is valid.
 * Publishing restore.pending before COMMIT keeps a crash from reopening a
 * target whose database and object directory are at different stages. */
async function stage(config: Config, input: Input, report: Report) {
  const { root } = config
  if (await inspectStore(config) === 'used') throw new Error('TARGET_NOT_EMPTY')
  await assertUnusedFiles(root)
  const folder = await mkdtemp(join(root, '.import-'))
  const blocks = join(folder, 'objects')
  let sealed = false
  try {
    await mkdir(blocks, { mode: 0o700 })
    return await loadEmpty(config, async put => {
      const checked = await unpack(input.handle, input.size, input.file, input.passphrase, report, {
        rows: put,
        object: (name, data) => writeFile(join(blocks, name), data, { flag: 'wx', mode: 0o600, flush: true }),
      })
      matchSelection(input, checked)
      await writeFile(join(folder, 'administrators.json'), admins(config, checked),
        { flag: 'wx', mode: 0o600, flush: true })
      await writeFile(join(folder, 'archive.sha256'), checked.details.sha256, { flag: 'wx', mode: 0o600, flush: true })
      await syncDirectory(blocks)
      await syncDirectory(folder)
      await rename(folder, join(root, 'restore.pending'))
      sealed = true
      await syncDirectory(root)
      return checked
    })
  } finally {
    if (!sealed) await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function readSmall(path: string) {
  const f = await stat(path)
  if (!f?.isFile() || f.nlink !== 1 || f.size > 1024 * 1024) throw new Error('RESTORE_PENDING')
  return readFile(path, 'utf8')
}

async function resumeImport(config: Config, input: Input, report: Report) {
  const pending = join(config.root, 'restore.pending')
  if (!(await stat(pending))?.isDirectory()) throw new Error('RESTORE_PENDING')
  const sha = await readSmall(join(pending, 'archive.sha256'))
  const checked = await unpack(input.handle, input.size, input.file, input.passphrase, report)
  matchSelection(input, checked)
  if (sha !== checked.details.sha256) throw new Error('RESTORE_PENDING')
  admins(config, checked)
  // Database commits are atomic. A lost acknowledgement can therefore mean
  // either a complete target (verified below) or an empty target to replay.
  const state = await inspectStore(config)
  if (state === 'missing' || (state === 'empty' && checked.details.rows > 0)) {
    await loadEmpty(config, async put => {
      const seen = await unpack(input.handle, input.size, input.file, input.passphrase, report, {
        rows: put, object: async () => {},
      })
      if (seen.details.sha256 !== sha) throw new Error('CORRUPT_PACKAGE')
    })
  }
  return checked
}

async function publish(config: Config, checked: Checked, report: Report) {
  const { root } = config
  const pending = join(root, 'restore.pending')
  const staged = join(pending, 'objects'), target = join(root, 'objects')
  const newAdmins = join(pending, 'administrators.json'), adminsPath = join(root, 'administrators.json')
  const from = await stat(staged)
  if (from && !from.isDirectory()) throw new Error('RESTORE_PENDING')
  const objects = from ? staged : target
  if (!(await stat(objects))?.isDirectory()) throw new Error('RESTORE_PENDING')
  await verifyTarget(config, checked, objects, report)
  if ((await readdir(objects)).length !== checked.details.blocks) throw new Error('OBJECT_INTEGRITY')
  const source = await stat(newAdmins)
  if (await readSmall(source ? newAdmins : adminsPath) !== admins(config, checked)) throw new Error('ADMIN_CONFLICT')
  report({ phase: 'publishing', rows: checked.details.rows, blocks: checked.details.blocks,
    bytes: checked.details.size, total: checked.details.size })
  if (from) {
    await empty(target)
    if (await stat(target)) await rmdir(target)
    await rename(staged, target)
  }
  if (source) {
    if (await stat(adminsPath)) throw new Error('ADMIN_CONFLICT')
    await rename(newAdmins, adminsPath)
  }
  await syncDirectory(root)
  await syncDirectory(pending)
  // One rename removes the barrier. The directory contains only the hash.
  const receipt = join(root, '.restored-' + randomBytes(12).toString('hex'))
  await rename(pending, receipt)
  await syncDirectory(root)
  await rm(receipt, { recursive: true, force: true, maxRetries: 2 }).catch(() => {})
}

export async function restoreBackup(config: Config, input: Selection, report: Report = noop) {
  const { root } = await destinations(config)
  const { handle, size } = await openDownload(config, input.file)
  try {
    return await runExclusive(root, async gate => {
      if (gate.paused) throw new Error('MIGRATION_PAUSED')
      const params = { ...input, size, handle }
      const target = { ...config, root }
      const checked = await stat(join(root, 'restore.pending'))
        ? await resumeImport(target, params, report)
        : await stage(target, params, report)
      await publish(target, checked, report)
      return checked.details
    })
  } finally { await handle.close() }
}
