import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fingerprint, writeNew } from '../../review/bridge.ts'

export const root = resolve(import.meta.dirname, '../../../artifacts/memory-journey')
const raw = readFileSync(join(import.meta.dirname, 'plan.json'), 'utf8')
export const plan = JSON.parse(raw) as typeof import('./plan.json')

export function lockedRun(id: string) {
  assert.match(id, /^run-[a-zA-Z0-9]{6}$/u)
  const path = join(root, id)
  assert.equal(realpathSync.native(path), path)
  assert.equal(readFileSync(join(path, 'plan.json'), 'utf8'), raw)
  assert.equal(readFileSync(join(path, 'plan.sha256'), 'utf8').trim(), fingerprint(raw))
  return path
}

if (import.meta.main) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync.native(root), root)
  const path = mkdtempSync(join(root, 'run-'))
  writeNew(join(path, 'plan.json'), raw)
  writeNew(join(path, 'plan.sha256'), fingerprint(raw) + '\n')
  console.log(path, fingerprint(raw))
}
