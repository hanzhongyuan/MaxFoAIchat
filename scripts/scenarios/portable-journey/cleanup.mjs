import assert from 'node:assert/strict'
import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'

export const prefix = 'MaxFo 简报-'

function checkTarget(scratch, base) {
  assert.ok(realpathSync.native(scratch) === scratch && dirname(scratch) === base)
  assert.ok(basename(scratch).startsWith(prefix) && /^[A-Za-z0-9]{6}$/.test(basename(scratch).slice(prefix.length)))
  assert.ok(lstatSync(scratch).isDirectory())
}

function contents(scratch) {
  return readdirSync(scratch, { recursive: true, withFileTypes: true }).map(entry => {
    const path = join(entry.parentPath, entry.name)
    assert.ok(path.startsWith(scratch + sep) && (entry.isFile() || entry.isDirectory()))
    return { path, directory: entry.isDirectory() }
  })
}

// Never inspect the contents of an IME log. Only a narrow allowlist of paths
// may count as IME residue. Any other leftover is a separate cleanup failure.
export function describeTemp(scratch, base) {
  if (!existsSync(scratch)) return { status: 'clean' }
  checkTarget(scratch, base)
  const left = contents(scratch)
  const names = left.filter(item => !item.directory).map(item => relative(scratch, item.path).split(sep).join('/'))
  const log = /^临时 用户\/AppData\/LocalLow\/SogouPY\/(?:LOG\/APP\/SGTool_\d+\.log|logs\/SGTool\/\d+\/log\.txt)$/
  const onlyLogs = names.length > 0 && names.every(name => log.test(name)) &&
    left.filter(item => item.directory).every(item =>
      names.some(name => name.startsWith(relative(scratch, item.path).split(sep).join('/') + '/')))
  if (!onlyLogs) return { status: 'failed', tempDir: basename(scratch), remainingEntries: left.length }
  return { status: 'ime-logs-retained', tempDir: basename(scratch), files: names.map(name => ({
    name, bytes: lstatSync(join(scratch, name)).size,
  })) }
}

export function cleanup(scratch, base) {
  checkTarget(scratch, base)
  try { rmSync(scratch, { recursive: true, maxRetries: 8, retryDelay: 300 }) }
  catch (error) {
    if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(error.code)) throw error
    // A native helper may hold a single log open. Continue removing all
    // unrelated test files. Do not terminate any process or touch its profile.
    const entries = contents(scratch).sort((a, b) => b.path.length - a.path.length)
    for (const { path, directory } of [...entries, { path: scratch, directory: true }]) {
      try {
        if (!existsSync(path)) continue
        assert.equal(realpathSync.native(path), path)
        if (directory) rmdirSync(path)
        else unlinkSync(path)
      } catch (e) {
        if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES', 'ENOENT'].includes(e.code)) throw e
      }
    }
  }
  return describeTemp(scratch, base)
}
