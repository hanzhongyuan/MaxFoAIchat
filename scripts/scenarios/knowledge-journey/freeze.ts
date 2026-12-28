import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fingerprint, writeNew } from '../../review/bridge.ts'

export const root = resolve(import.meta.dirname, '../../../artifacts/knowledge-journey')
const original = readFileSync(join(import.meta.dirname, 'plan.json'), 'utf8')
export const plan = JSON.parse(original) as typeof import('./plan.json')
export const lanes = ['extract', 'reread', 'cross', 'chat'] as const

export function frozen(id: string) {
  assert.match(id, /^run-[a-zA-Z0-9]{6}$/u)
  const dir = join(root, id)
  assert.equal(realpathSync.native(dir), dir)
  assert.equal(readFileSync(join(dir, 'plan.json'), 'utf8'), original)
  assert.equal(readFileSync(join(dir, 'plan.sha256'), 'utf8').trim(), fingerprint(original))
  return dir
}

if (import.meta.main) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  assert.equal(realpathSync.native(root), root)
  const dir = mkdtempSync(join(root, 'run-'))
  for (const lane of lanes) mkdirSync(join(dir, lane), { mode: 0o700 })
  writeNew(join(dir, 'plan.json'), original)
  writeNew(join(dir, 'plan.sha256'), fingerprint(original) + '\n')
  console.log(dir, fingerprint(original))
}
