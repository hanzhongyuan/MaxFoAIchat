import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Keep SQLite and socket paths short even when Windows expands %TEMP% to a long path.
const cache = resolve(import.meta.dirname, '../../.cache')

export function createUiTestDirectory(t) {
  mkdirSync(cache, { recursive: true })
  assert.equal(realpathSync.native(cache), cache)
  const path = mkdtempSync(join(cache, 'ui-'))
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  // Run last, even if setup or a session's close fails. Never sweep sibling runs.
  cleanup.defer(async () => {
    assert.equal(realpathSync.native(path), path)
    await rm(path, { recursive: true, maxRetries: 3, retryDelay: 150 })
  })
  return { path, defer: callback => cleanup.defer(callback) }
}
