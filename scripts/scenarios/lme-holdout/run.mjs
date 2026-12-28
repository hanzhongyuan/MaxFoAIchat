import assert from 'node:assert/strict'
import { mkdirSync,mkdtempSync,readFileSync,realpathSync } from 'node:fs'
import { basename,join } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { sha256 } from '../longmem/data.ts'
import { read,decode } from '../longmem/run.ts'
import { runCase as original } from '../longmem-additional/engine.ts'
import { runCase as plus } from '../longmem-fresh/plus-engine.ts'
import { runCase as larger } from './budget.ts'
import { numbers,inputs,directory,groups,slots,hashes } from './plan.ts'
import { confirmRegistration } from './registration.mjs'
import { archive,readJson } from './retrieve.mjs'

export const pins=()=>hashes(['scripts/scenarios/lme-holdout/run.mjs','scripts/scenarios/lme-holdout/budget.ts',
  'scripts/scenarios/lme-holdout/registration.mjs','scripts/review/bridge.ts','scripts/wait-for-reply.ts','scripts/scenarios/longmem/run.ts'])
export const digestFile=path=>sha256(readFileSync(path))
export const packetsSha256='ccf0744a08916862a2c5a0dab9629d84631863bf60b3f9df2adba1281251f2ff'
export function locations(out,{reader,code}) {
  const room=join(out,'local','G'+reader)
  return {room,request:join(room,'requests',code+'.json'),answer:join(room,'answers.json'),
    captured:join(out,'captured','G'+reader+'.json'),receipt:join(out,code+'.json')}
}
export function validated(bytes,reader) {
  const obj=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
  assert.deepEqual(Object.keys(obj).sort(),[...groups[reader-1]].sort())
  for (const code of groups[reader-1]) assert.equal(decode(Buffer.from(JSON.stringify({answer:obj[code]}))),obj[code])
  return obj
}
export async function runOne(input,row,slot,respond) {
  const {arm,number}=slot
  assert.equal(number,row.number)
  const target=row.results[arm]
  const dispatch=arm==='default'?original:arm==='session'?plus:larger
  const trace=await dispatch(input,async(packet,signal)=>{
    assert.equal(sha256(JSON.stringify(packet)),target.requestDigest)
    assert.equal(packet.messages.reduce((n,m)=>n+[...m.content].length,0),target.inputChars)
    return respond(packet,signal)
  },target.selected.length)
  assert.equal(trace.requestDigest,target.requestDigest)
  assert.deepEqual(trace.top.map(v=>v.key),target.selected)
  assert.deepEqual(trace.delivered.filter(v=>v.complete).map(v=>v.key),target.complete)
  assert.deepEqual(trace.delivered.filter(v=>!v.complete).map(v=>v.key),target.partial)
  assert.equal(trace.status,'answered')
  return trace
}

async function run() {
  const planSha256=confirmRegistration()
  assert.equal(digestFile(archive),packetsSha256)
  const {rows,hashes:locked,planSha256:bound}=readJson(archive)
  assert.equal(bound,planSha256)
  assert.deepEqual(hashes(Object.keys(locked)),locked)
  const cases=inputs()
  const out=realpathSync.native(mkdtempSync(join(directory,'run-')))
  const tag=basename(out)
  const startedAt=new Date().toISOString()
  writeNew(join(out,'start.json'),{tag,startedAt,planSha256,packetsSha256,hashes:pins(),host:hashes(['src/host/library.ts'])})
  console.log('START',tag)
  mkdirSync(join(out,'captured'),{mode:0o700})
  for(const reader of [1,2,3,4]) {
    const {room}=locations(out,{reader})
    mkdirSync(join(room,'requests'),{recursive:true,mode:0o700})
  }
  const stop=new AbortController()
  process.once('SIGINT',()=>stop.abort())
  const issued=new Set(), deliveries=new Map()
  const ready=Promise.withResolvers()
  const receipts=await Promise.all(slots.map(async slot=>{
    const {reader,code,number}=slot
    const i=numbers.indexOf(number)
    const paths=locations(out,slot)
    let requestHash,answerHash,issuedAt,receivedAt
    const trace=await runOne(cases[i],rows[i],slot,async(packet,signal)=>{
      const raw=JSON.stringify(packet,null,2)+'\n'
      issuedAt=new Date().toISOString()
      requestHash=sha256(raw)
      writeNew(paths.request,raw)
      issued.add(code)
      if (issued.size===slots.length) {
        writeNew(join(out,'issued.json'),{issuedAt,codes:[...issued].sort()})
        console.log('READY',tag,groups)
        ready.resolve()
      }
      await ready.promise
      if (!deliveries.has(reader)) deliveries.set(reader,
        waitForReply(paths.answer,AbortSignal.any([signal,stop.signal]),250,read,bytes=>bytes)
          .then(bytes=>{
            const answers=validated(bytes,reader)
            writeNew(paths.captured,new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes))
            assert.equal(digestFile(paths.captured),sha256(bytes))
            return {answers,hash:sha256(bytes),time:new Date().toISOString()}
          }))
      const {answers,hash,time}=await deliveries.get(reader)
      receivedAt=time
      answerHash=hash
      return answers[code]
    })
    assert.equal(digestFile(paths.request),requestHash)
    assert.equal(digestFile(paths.answer),answerHash)
    const receipt={...slot,requestHash,answerHash,issuedAt,receivedAt,trace}
    writeNew(paths.receipt,receipt)
    console.log('received',code)
    return {code,requestHash,answerHash,receiptSha256:digestFile(paths.receipt)}
  }).map(p=>p.catch(e=>{stop.abort();throw e})))
  const seal={tag,sealedAt:new Date().toISOString(),startSha256:digestFile(join(out,'start.json')),
    issuedSha256:digestFile(join(out,'issued.json')),receipts}
  writeNew(join(out,'sealed.json'),seal)
  console.log('sealed',tag,digestFile(join(out,'sealed.json')))
}
if (import.meta.main) await run()
