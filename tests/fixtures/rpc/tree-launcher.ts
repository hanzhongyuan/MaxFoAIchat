// Dependency of the isolated supervisor import only. Accept only the two
// known versions of the repository's trusted plugin fixture.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnNodeWorker } from '../../../src/kernel/rpc/worker-job.ts'
export { ApprovedEntries, SHA256 } from '../../../src/kernel/rpc/launcher.ts'

const plugin = readFileSync(new URL('./plugin.mjs', import.meta.url), 'utf8')
const worker = fileURLToPath(new URL('./tree.mjs', import.meta.url))

export function launchTrusted({ entry, digest }: { entry: string, digest: string }) {
  const source = readFileSync(entry, 'utf8')
  assert.equal(createHash('sha256').update(source).digest('hex'), digest)
  assert.ok(source === plugin || source === plugin.replace("const fault = 'none'", "const fault = 'hungStop'"))
  const cwd = dirname(entry)
  const variant = basename(entry)
  assert.ok(variant === 'plugin.mjs' || variant === 'independent.mjs')
  // Same Windows tree owner as the production launcher. Only this fixture gets
  // the ability to populate a tree. Capture its immediate parent for verification.
  const child = spawnNodeWorker([worker, 'root', variant], cwd, 3)
  writeFileSync(join(cwd, 'manager.pid'), String(child.pid), { flag: 'wx' })
  const closed = new Promise<boolean>(resolve => child.once('close', () => resolve(true)))
  return { child, closed }
}
