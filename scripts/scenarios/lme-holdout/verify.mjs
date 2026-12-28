import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { read } from '../longmem/run.ts'
import { writeNew } from '../../review/bridge.ts'
import { sha256 } from '../longmem/data.ts'
import { score } from '../longmem/score.ts'
import { assess,totals } from '../longmem-fresh/assessment.ts'
import { numbers,inputs,keys,directory,slots,arms,live,hashes,planPath } from './plan.ts'
import { readJson,archive,sum } from './retrieve.mjs'
import { confirmRegistration } from './registration.mjs'
import { runOne,digestFile,packetsSha256,locations,pins,validated } from './run.mjs'
import { coverage,coverageFile } from './coverage.mjs'
import { proofPath } from './audit-packets.mjs'

export const original='run-ZNm9vy'
const sealDigest='5d556187a1f0e3e2b5e3becc02ae8dbe3fd59244f3c093adf399efa19c7e066c'
const fixedTrace=trace=>{
  const {accountId,workId,manifest,transmission,modelRequest,...facts}=trace
  return facts
}
const fields=['strict','strictFull','matched','matchedFull','full']
const values=check=>({strict:check.strict,strictFull:check.strictFull,matched:check.format.matched,
  matchedFull:check.format.supported,full:check.full,unknown:check.unknown})
export function compare(rows,from,to) {
  const select=(field,x,y)=>rows.filter(r=>r.results[from][field]===x && r.results[to][field]===y).map(r=>r.number)
  return {from,to,...Object.fromEntries(fields.map(field=>[field,{
    gained:select(field,false,true),lost:select(field,true,false),
    both:select(field,true,true),neither:select(field,false,false),
  }]))}
}

export async function verify(tag=original,save=false) {
  assert.match(tag,/^run-[a-zA-Z0-9]{6}$/)
  const out=join(directory,tag)
  const startPath=join(out,'start.json'),issuedPath=join(out,'issued.json'),sealedPath=join(out,'sealed.json')
  const start=readJson(startPath),issued=readJson(issuedPath),sealed=readJson(sealedPath)
  if (tag===original) assert.equal(digestFile(sealedPath),sealDigest)
  const planSha256=confirmRegistration()
  assert.equal(start.tag,tag)
  assert.equal(sealed.tag,tag)
  assert.deepEqual(start.hashes,pins())
  assert.equal(start.planSha256,planSha256)
  assert.equal(start.packetsSha256,packetsSha256)
  assert.equal(digestFile(archive),packetsSha256)
  assert.equal(digestFile(startPath),sealed.startSha256)
  assert.equal(digestFile(issuedPath),sealed.issuedSha256)
  assert.equal(digestFile(proofPath),'882294b99276bd7d9adcd0dd0aef60f263ff2a79f54a2b24a0101cf7b6d07d0d')
  const proof=readJson(proofPath)
  assert.deepEqual(proof.scriptSha256,hashes(Object.keys(proof.scriptSha256)))
  assert.equal(proof.coverageSha256,digestFile(coverageFile))
  const packet=readJson(archive)
  assert.deepEqual(packet.hashes,hashes(Object.keys(packet.hashes)))
  const offline=coverage()
  assert.equal(readJson(planPath).registeredAt<=start.startedAt,true)
  assert(start.startedAt<=issued.issuedAt && issued.issuedAt<=sealed.sealedAt)
  assert.deepEqual(issued.codes,slots.map(s=>s.code).sort())
  assert.equal(sealed.receipts.length,slots.length)
  const cases=inputs(),replies=[],witness=new Set(),sent=[]
  for (const [index,slot] of slots.entries()) {
    const {reader,code,number,arm}=slot
    const p=locations(out,slot),receipt=readJson(p.receipt)
    const {trace,receivedAt,issuedAt,requestHash,answerHash}=receipt
    assert.deepEqual({reader,code,number,arm},slot)
    for (const field of Object.keys(slot)) assert.equal(receipt[field],slot[field])
    assert(start.startedAt<=issuedAt && issuedAt<=issued.issuedAt && issued.issuedAt<=receivedAt && receivedAt<=sealed.sealedAt)
    sent.push(issuedAt)
    assert.deepEqual(sealed.receipts[index],{code,requestHash,answerHash,receiptSha256:digestFile(p.receipt)})
    const bytes=read(p.request),answers=read(p.captured),request=JSON.parse(bytes)
    assert.equal(sha256(bytes),requestHash)
    assert.equal(sha256(answers),answerHash)
    assert.deepEqual(answers,read(p.answer))
    const reply=validated(answers,reader)[code]
    assert.equal(trace.answer,reply)
    assert.equal(sha256(JSON.stringify(request)),trace.requestDigest)
    for(const id of [trace.accountId,trace.workId,trace.transmission,trace.manifest,trace.modelRequest]) {
      assert(id && !witness.has(id))
      witness.add(id)
    }
    const i=numbers.indexOf(number)
    const replay=await runOne(cases[i],packet.rows[i],slot,async built=>{
      assert.deepEqual(built,request)
      return reply
    })
    assert.deepEqual(fixedTrace(replay),fixedTrace(trace))
    replies.push({i,slot,trace,request})
  }
  assert.equal(sent.sort().at(-1),issued.issuedAt)
  const refs=keys(true)
  const checks=replies.map(({i,slot,trace,request})=>{
    const grade=score(refs[i],trace)
    const check=assess(cases[i],grade,trace,request)
    const cost=offline.rows[i].byArm[slot.arm]
    assert.equal(cost.full,check.full)
    assert.equal(cost.hits,grade.delivered.hits)
    const result={...slot,...values(check),diagnosis:grade.diagnosis,rule:check.format.rule,
      missing:grade.delivered.missing,hits:cost.hits,required:grade.evidence.length,
      inputChars:cost.inputChars,answer:trace.answer,answerDigest:sha256(trace.answer),
      requestDigest:trace.requestDigest,referenceDigest:sha256(refs[i].answer)}
    return {slot,check,result}
  })
  const rows=live.map(number=>{
    const results=Object.fromEntries(arms.map(arm=>[arm,checks.find(x=>x.slot.number===number && x.slot.arm===arm).result]))
    assert.equal(new Set(Object.values(results).map(x=>x.reader)).size,3)
    return {number,type:refs[numbers.indexOf(number)].type,results}
  })
  const byArm=Object.fromEntries(arms.map(arm=>{
    const metrics=totals(checks.filter(x=>x.slot.arm===arm).map(x=>x.check))
    const cost=offline.totals.blind[arm]
    assert.equal(cost.inputChars,sum(rows.map(r=>r.results[arm].inputChars)))
    assert.equal(cost.full,metrics.full)
    return [arm,{...metrics,required:cost.required,hits:cost.hits,inputChars:cost.inputChars}]
  }))
  const pairs=[['default','session'],['default','budget'],['budget','session']].map(([a,b])=>compare(rows,a,b))
  const readerCounts=[1,2,3,4].map(reader=>{
    const mine=checks.filter(c=>c.slot.reader===reader)
    return {reader,cases:mine.length,questions:new Set(mine.map(x=>x.slot.number)).size,
      arms:Object.fromEntries(arms.map(a=>[a,mine.filter(x=>x.slot.arm===a).length]))}
  })
  const report={tag,planSha256,packetsSha256,sealSha256:digestFile(sealedPath),coverageSha256:digestFile(coverageFile),
    scriptSha256:hashes(['scripts/scenarios/lme-holdout/verify.mjs']),sealedAt:sealed.sealedAt,
    checkedRequests:replies.length,distinctRequests:new Set(checks.map(c=>c.result.requestDigest)).size,
    uniqueRuntimeIds:witness.size,readerCounts,byArm,pairs,rows}
  const dest=join(out,'report.json')
  if(save) writeNew(dest,report)
  else assert.deepEqual(report,JSON.parse(readFileSync(dest,'utf8')))
  console.table(arms.map(arm=>{
    const {strict,strictFull,matched,matchedFull,full,hits,required,inputChars}=byArm[arm]
    return {arm,strict,strictFull,matched,matchedFull,full,hits,required,inputChars}
  }))
  console.log('sealed and replayed',report.checkedRequests,'report',digestFile(dest))
  return report
}
if (import.meta.main) await verify(process.argv[2]??original,process.argv.includes('--save'))
