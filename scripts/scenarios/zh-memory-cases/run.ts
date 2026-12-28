import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, lstatSync } from 'node:fs'
import { basename, join } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { waitForReply } from '../../wait-for-reply.ts'
import { embeddingInfo } from '../../../src/host/embeddings.ts'
import { cases, directory, groups, root, sha256 } from './cases.ts'
import { fusion, k, runCase, type Packet, type Trace } from './engine.ts'
import { measure, totals } from './measure.ts'

function read(path:string) {
  const stat=lstatSync(path)
  assert(stat.isFile() && stat.nlink===1 && stat.size<500000 && realpathSync.native(path)===path)
  return readFileSync(path)
}
function registration() {
  const files = ['cases.ts','measure.ts','engine.ts','run.ts'].map(f=>'scripts/scenarios/zh-memory-cases/'+f)
    .concat('scripts/review/bridge.ts','scripts/wait-for-reply.ts','src/host/embeddings.ts','src/host/library.ts',
      'src/harness/memory/view.ts','src/harness/rag/rank.ts','src/harness/context/index.ts',
      'src/harness/runtime/index.ts','src/harness/model/index.ts')
  assert(readFileSync(join(root,'src/host/library.ts'),'utf8').includes('lookupFusion: { k: 5, weightByCosine: true }'))
  assert(readFileSync(join(root,'src/harness/memory/view.ts'),'utf8').includes('query: string, limit = 10)'))
  return {
    corpus:'全合成中文，12 套独立历史，不计入公开题。按题号冻结，只答一次。', k, fusion,
    groups,cases,encoder:embeddingInfo(),runtime:{node:process.version,icu:process.versions.icu},
    rule:'strictFact 要求 values 数组和 ask 字符串逐项严格一致，独立于来源。每条必要来源分别计前十、完整投递、已投递且被引用。passed 还要求结构正确、引用集合完全一致且均已完整投递。无人工加分。',
    reader:'每组一个全新无历史答题者，仅阅读组内三份软件请求，独立答题，按顺序写入三行原始输出。',
    hashes:Object.fromEntries(files.map(f=>[f,sha256(readFileSync(join(root,f)))])),
  }
}
function location(out:string,slot:string) {
  const reader=groups.findIndex(g=>g.includes(slot))
  assert(reader>=0)
  const folder=join(out,'reader-'+(reader+1))
  return {request:join(folder,slot+'.json'),answer:join(folder,'replies.txt'),index:groups[reader].indexOf(slot)}
}
function decode(bytes:Buffer) {
  const lines=new TextDecoder('utf-8',{fatal:true}).decode(bytes).trimEnd().split(/\r?\n/u)
  assert(lines.length===3 && lines.every(s=>s.trim() && s.length<2000))
  return lines
}
type Receipt={slot:string,issuedAt:string,receivedAt:string,requestHash:string,readerHash:string,
  answerHash:string,trace:Trace}
function packet(path:string):Packet {return JSON.parse(read(path).toString('utf8'))}
function seal(out:string, receipts:Receipt[],sealedAt:string) {
  return {sealedAt,planHash:sha256(read(join(out,'plan.json'))),readerHashes:groups.map(g=>
    sha256(read(location(out,g[0]).answer))),receipts:receipts.map(r=>({slot:r.slot,
      receiptHash:sha256(read(join(out,r.slot+'.json'))),requestHash:r.requestHash,answerHash:r.answerHash}))}
}
function report(out:string,receipts:Receipt[]) {
  const results=receipts.map(({slot,trace},i)=>measure(cases[i],trace,packet(location(out,slot).request)))
  return {tag:basename(out),summary:totals(results),results}
}
async function execute() {
  const design=registration()
  mkdirSync(directory,{recursive:true})
  const out=realpathSync.native(mkdtempSync(join(directory,'run-')))
  for (const i of groups.keys()) mkdirSync(join(out,'reader-'+(i+1)),{mode:0o700})
  const plan={tag:basename(out),startedAt:new Date().toISOString(),...design}
  writeNew(join(out,'plan.json'),plan)
  console.log(out,sha256(read(join(out,'plan.json'))))
  const abort=new AbortController()
  process.once('SIGINT',()=>abort.abort())
  const work=cases.map(async ({slot,input})=>{
    const {request,answer,index}=location(out,slot)
    let issuedAt='', receivedAt='', requestHash='', readerHash=''
    const trace=await runCase(input,async (p,signal)=>{
      const raw=JSON.stringify(p,null,2)+'\n'
      requestHash=sha256(raw)
      issuedAt=new Date().toISOString()
      writeNew(request,raw)
      console.log('ready',slot)
      const rawAnswer=await waitForReply(answer,AbortSignal.any([signal,abort.signal]),250,read,b=>b)
      receivedAt=new Date().toISOString()
      readerHash=sha256(rawAnswer)
      return decode(rawAnswer)[index]
    })
    assert.equal(requestHash,sha256(read(request)))
    assert.equal(readerHash,sha256(read(answer)))
    const receipt={slot,issuedAt,receivedAt,requestHash,readerHash,answerHash:sha256(trace.answer),trace}
    writeNew(join(out,slot+'.json'),receipt)
    return receipt
  })
  const receipts=await Promise.all(work.map(p=>p.catch(e=>{abort.abort();throw e})))
  writeNew(join(out,'sealed.json'),seal(out,receipts,new Date().toISOString()))
  const output=report(out,receipts)
  writeNew(join(out,'report.json'),output)
  console.log(output.summary)
}
function stable(trace:Trace) {
  const {accountId,workId,manifest,transmission,modelRequest,...rest}=trace
  return rest
}
async function verify(tag:string,save:boolean) {
  assert.match(tag,/^run-[a-zA-Z0-9]{6}$/)
  const out=realpathSync.native(join(directory,tag))
  const json=(name:string)=>JSON.parse(read(join(out,name+'.json')).toString('utf8'))
  const plan=json('plan'),sealed=json('sealed')
  assert.deepEqual(plan,{tag,startedAt:plan.startedAt,...registration()})
  const receipts:Receipt[]=cases.map(c=>json(c.slot))
  assert.deepEqual(seal(out,receipts,sealed.sealedAt),sealed)
  const ids=new Set<string>()
  for (const [i,row] of cases.entries()) {
    const r=receipts[i],{trace}=r
    const {request,answer,index}=location(out,row.slot)
    assert.equal(row.slot,r.slot)
    assert.equal(r.requestHash,sha256(read(request)))
    assert.equal(r.readerHash,sha256(read(answer)))
    assert.equal(trace.answer,decode(read(answer))[index])
    assert.equal(sha256(trace.answer),r.answerHash)
    assert(plan.startedAt<=r.issuedAt && r.issuedAt<=r.receivedAt && r.receivedAt<=sealed.sealedAt)
    for (const id of [trace.accountId,trace.workId,trace.manifest,trace.transmission,trace.modelRequest]) {
      assert(id && !ids.has(id))
      ids.add(id)
    }
    const replay=await runCase(row.input,async p=>{
      assert.deepEqual(p,packet(request))
      return trace.answer
    })
    assert.deepEqual(stable(replay),stable(trace))
  }
  const overlapMs=Math.min(...receipts.map(r=>Date.parse(r.receivedAt))) -
    Math.max(...receipts.map(r=>Date.parse(r.issuedAt)))
  assert(overlapMs>0)
  const output=report(out,receipts)
  assert.deepEqual(json('report'),output)
  const proof={tag,replayed:receipts.length,overlapMs,distinctIds:ids.size,sealHash:sha256(read(join(out,'sealed.json'))),
    reportHash:sha256(read(join(out,'report.json'))),summary:output.summary}
  if (save) writeNew(join(out,'verification.json'),proof)
  else assert.deepEqual(json('verification'),proof)
  console.log(proof)
}
if (import.meta.main) {
  if (process.argv.length===2) await execute()
  else await verify(process.argv[2],process.argv[3]==='--save')
}
