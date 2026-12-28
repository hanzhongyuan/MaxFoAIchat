// Replay the frozen verifier without changing either the workspace or the plan.
// A concurrent edit of scripts/review/bridge.ts left the only used export unchanged.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { sha256 } from '../longmem/data.ts'

const tag = 'run-XaKQRH'
const root = resolve(import.meta.dirname,'../../..')
const base = 'artifacts/longmem-fresh'
const relative = join(base,tag)
const original = join(root,relative)
const save = process.argv[2] === '--save'
assert(process.argv.length === 2 || (save && process.argv.length === 3))
const planBytes = readFileSync(join(original,'plan.json'))
assert.equal(sha256(planBytes),'ddce7ff8ecf0383f6c54e70e3074f26af499f9035f01aa596f63af84ef86915b')
const plan = JSON.parse(planBytes)
const bridge = 'scripts/review/bridge.ts'
const frozen = join(original,'bridge.registered.txt')
const helper = path => readFileSync(path,'utf8').match(/export function writeNew\(.+?\n\}/s)[0]
assert.equal(sha256(readFileSync(frozen)),plan.hashes[bridge])
assert.equal(helper(frozen),helper(join(root,bridge)))

// Temporary tree belongs solely to this invocation. The ordinary verifier still
// compares every preregistered file byte-for-byte, including its own source.
using scratch = mkdtempDisposableSync(join(root,base,'replay-'))
const mirror = realpathSync.native(scratch.path)
assert.equal(dirname(mirror),realpathSync.native(join(root,base)))
const copy = (file,from=join(root,file)) => {
  const target = join(mirror,file)
  mkdirSync(dirname(target),{recursive:true})
  copyFileSync(from,target,constants.COPYFILE_EXCL)
}
cpSync(join(root,'src'),join(mirror,'src'),{recursive:true})
cpSync(original,join(mirror,relative),{recursive:true})
for (const file of ['package.json','.cache/longmem/longmemeval_oracle.json','scripts/scenarios/longmem/engine.ts',
  'artifacts/retrieval-pressure/holdout-commitment.json','artifacts/retrieval-pressure/fusion-results.json']) copy(file)
for (const [file,hash] of Object.entries(plan.hashes)) {
  if (!file.startsWith('src/')) copy(file,file===bridge ? frozen : join(root,file))
  assert.equal(sha256(readFileSync(join(mirror,file))),hash,file)
}
const stdout = execFileSync(process.execPath,[
  'scripts/scenarios/longmem-fresh/verify.ts',tag,...(save ? ['--save'] : []),
],{cwd:mirror,encoding:'utf8'})
const proof = JSON.parse(stdout)
assert.equal(proof.verified,12)
assert.equal(proof.reportSha256,sha256(readFileSync(join(original,'report.json'))))
assert.equal(proof.sealSha256,sha256(readFileSync(join(original,'sealed.json'))))
if (save) {
  copyFileSync(join(mirror,relative,'verification.json'),join(original,'verification.json'),constants.COPYFILE_EXCL)
}
assert.deepEqual(proof, JSON.parse(readFileSync(join(original,'verification.json'),'utf8')))
const { rankings, ...summary } = proof
const missing = rankings.map(r=>[r.slot,r.evidence.filter(e=>!e.delivered).map(e=>[e.key,e.k5cos])])
console.log(JSON.stringify({...summary,missing:Object.fromEntries(missing)}))
