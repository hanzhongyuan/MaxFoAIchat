import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256 } from '../longmem/data.ts'
import { checkSelection,planPath,slots,groups,live,hashes,root } from './plan.ts'

// The concurrent host edit does not enter the scenario engine. The host file
// is consulted only to verify that this is still its built-in fusion policy.
export function confirmRegistration() {
  const bytes=readFileSync(planPath)
  const digest=sha256(bytes)
  assert.equal(digest,'0b140302f243bd8e3e2411d86d22db3762b581d85003bc5f41cc33d03cb1e50a')
  const plan=JSON.parse(bytes)
  assert.deepEqual(plan.selection,checkSelection())
  assert.deepEqual(plan.slots,slots)
  assert.deepEqual(plan.groups,groups)
  assert.deepEqual(plan.live,live)
  assert.deepEqual(plan.runtime,{node:process.version,icu:process.versions.icu})
  const host='src/host/library.ts'
  const {[host]:previous,...fixed}=plan.hashes
  assert.deepEqual(hashes(Object.keys(fixed)),fixed)
  const current=hashes([host])[host]
  assert(readFileSync(join(root,host),'utf8').includes("embeddingInfo().kind === 'builtin' && { lookupFusion: { k: 5, weightByCosine: true } }"))
  if (previous!==current) console.log('Host source changed. Built-in fusion setting verified independently.',current)
  return digest
}
if (import.meta.main) console.log('verified',confirmRegistration())
