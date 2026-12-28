import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { directory } from './plan.ts'
import { sha256 } from '../longmem/data.ts'

const baseline='run-XaKQRH', experiment='plus-1VH45J'
const bytes=(run,name)=>readFileSync(join(directory,run,name+'.json'))
const read=(run,name)=>JSON.parse(bytes(run,name))
const checks = {
  [baseline]:'a68556a5f6606a05043684a643cbdd3cf29fc6fa0c8b7530d7aea27a3f743daa',
  [experiment]:'259719c0f2ce90f33bbf3aa5ac75995ccb81b93711ad913ead8a89ff1ed87245',
}
assert.equal(sha256(bytes('diagnostic','coverage')),'a780f4a62c7f3ebb04de0b3f7ec4711f670245ec3037453513a1a2bd85945e32')
const diagnostic=read('diagnostic','coverage')
const seen=new Set()
const load = tag=>{
  const proof=read(tag,'verification'),seal=read(tag,'sealed'),report=read(tag,'report')
  assert.equal(sha256(bytes(tag,'verification')),checks[tag])
  assert.equal(sha256(bytes(tag,'sealed')),proof.sealSha256)
  assert.equal(sha256(bytes(tag,'plan')),seal.planSha256)
  assert.equal(sha256(bytes(tag,'report')),proof.reportSha256)
  const plan=read(tag,'plan')
  assert.deepEqual(plan.sample,read(baseline,'plan').sample)
  assert.deepEqual(plan.blindGroups,read(baseline,'plan').blindGroups)
  for(const path of ['scripts/scenarios/longmem/score.ts','scripts/scenarios/longmem-fresh/assessment.ts',
    'artifacts/verification/longmem-pairs-v2/formats.mjs','src/host/embeddings.ts','src/harness/rag/rank.ts']) {
    assert.equal(plan.hashes[path],read(baseline,'plan').hashes[path])
  }
  return report.results.map(({slot,assessment,grade,top,complete},i)=>{
    const source=seal.receipts[i]
    assert.equal(sha256(bytes(tag,slot)),source.receiptSha256)
    assert.equal(sha256(bytes(tag,'local/'+slot+'/request')),source.requestHash)
    assert.equal(sha256(bytes(tag,'local/'+slot+'/answer')),source.answerHash)
    const packet=read(tag,'local/'+slot+'/request')
    const trace=read(tag,slot).trace
    const prior=read(baseline,'local/'+slot+'/request')
    assert.deepEqual(packet.messages.slice(0,11),prior.messages.slice(0,-1))
    assert.deepEqual(packet.messages.at(-1),prior.messages.at(-1))
    assert.deepEqual(packet.tools,prior.tools)
    for(const id of [trace.accountId,trace.workId,trace.manifest,trace.transmission,trace.modelRequest]){
      assert(id && !seen.has(id))
      seen.add(id)
    }
    const stats=diagnostic.rows[i].results[tag===baseline?'top10':'sessionsPlusUsers']
    assert.deepEqual(top,stats.candidateKeys)
    assert.deepEqual(complete,stats.completeKeys)
    assert.equal(stats.preparedHits,grade.delivered.hits)
    assert.equal(trace.answer,grade.answer)
    const chars=packet.messages.reduce((n,m)=>n+[...m.content].length,0)
    const units=Buffer.byteLength(JSON.stringify(packet))+64+packet.messages.length*24
    assert.equal(chars,stats.preparedOverallChars)
    assert.equal(units,stats.used)
    return {slot,id:grade.id,type:grade.type,answer:grade.answer,strict:assessment.strict,
      full:assessment.full,strictFull:assessment.strictFull,format:assessment.format.matched,
      formatFull:assessment.format.supported,missing:grade.delivered.missing,
      required:grade.delivered.required,hits:grade.delivered.hits,selected:top.length,
      userChars:stats.preparedUserChars,inputChars:chars,tokensApprox:Math.ceil(chars/4),units}
  })
}
const a=load(baseline),b=load(experiment)
assert.equal(a.length,12)
assert.equal(b.length,a.length)
assert.equal(seen.size,120)
const sum=(items,key)=>items.reduce((v,r)=>v+Number(r[key]),0)
const metrics=['strict','full','strictFull','format','formatFull']
const scores=Object.fromEntries(metrics.map(key=>[key,{
  baseline:sum(a,key),supplemented:sum(b,key),
  gained:a.filter((v,i)=>!v[key] && b[i][key]).map(v=>v.slot),
  lost:a.filter((v,i)=>v[key] && !b[i][key]).map(v=>v.slot),
}]))
const costs=Object.fromEntries(['hits','selected','userChars','inputChars','tokensApprox','units'].map(key=>[key,{
  baseline:sum(a,key),supplemented:sum(b,key),delta:sum(b,key)-sum(a,key),
}]))
const pairs=a.map((v,i)=>{
  const w=b[i]
  assert.equal(v.slot,w.slot)
  assert.equal(v.id,w.id)
  assert.equal(v.required,w.required)
  assert(w.missing.every(key=>v.missing.includes(key)))
  return {slot:v.slot,before:v,after:w,gained:metrics.filter(k=>!v[k]&&w[k]),lost:metrics.filter(k=>v[k]&&!w[k]),
    extraChars:w.inputChars-v.inputChars,extraTokensApprox:w.tokensApprox-v.tokensApprox,
    extraUnits:w.units-v.units}
})
const result={baseline,experiment,postHoc:true,checks,scores,costs,pairs}
const target=join(directory,experiment,'paired.json')
if (process.argv[2]==='--save') writeFileSync(target,JSON.stringify(result,null,2)+'\n',{flag:'wx'})
else assert.deepEqual(JSON.parse(readFileSync(target)),result)
console.log(JSON.stringify({scores,costs},null,2))
console.table(pairs.map(({slot,before:v,after:w})=>({slot,before:v.answer,after:w.answer,
  hits:v.hits+'→'+w.hits,chars:v.inputChars+'→'+w.inputChars,tokens:v.tokensApprox+'→'+w.tokensApprox,
  units:v.units+'→'+w.units})))
