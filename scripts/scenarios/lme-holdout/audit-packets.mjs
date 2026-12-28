// Independently recreate every offline packet with the complete product loop.
// Interrupt the in-process transport immediately before any answer is produced.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed } from '../../../src/host/embeddings.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { MemoryManager } from '../../../src/harness/memory/index.ts'
import { renderPart } from '../../../src/harness/context/render.ts'
import { confirmRegistration } from './registration.mjs'
import { directory,hashes,inputs,numbers } from './plan.ts'
import { readJson,archive,variants,sum } from './retrieve.mjs'
import { runOne,digestFile,packetsSha256 } from './run.mjs'
import { coverage,coverageFile } from './coverage.mjs'

export const proofPath=join(directory,'packet-audit.json')
const size=text=>[...text].length
const bytesForFile=path=>digestFile(join(directory,path))
function verifyOrdering(input,record,fusion) {
  const db=new SqliteStore(':memory:')
  try {
    const ctx={scopeId:'private-history',actorId:'auditor',purpose:'answer'}
    const mem=new MemoryManager(db,{embed,lookupFusion:fusion,
      authorize:(who,act,scope)=>scope===ctx.scopeId && who.actorId===ctx.actorId &&
        ['scope','source','propose','review','confirm','read','sync'].includes(act),
      verifyEvidence:(_,ref)=>input.turns.some(t=>t.key===ref.id && ref.speaker===t.role &&
        ref.version===1 && ref.from===0 && ref.to===t.content.length)})
    mem.ensureScope(ctx,{namespaceId:ctx.actorId})
    const history=input.turns.map(({date,content,role,key,session})=>{
      const draft=mem.propose(ctx,{text:'['+date+'] '+role+'\n'+content,
        sources:[{id:key,speaker:role,version:1,from:0,to:content.length}]},{operationId:key})
      const row=mem.confirm(ctx,draft.id,draft.version)
      const part=renderPart({},{kind:'memory',id:row.id,text:row.text,scope:ctx.scopeId,version:String(row.version)},[])
      const rendered='error' in part?null:part.messages[0].content
      return {key,role,session,id:row.id,text:[row.text,row.topic,row.subject].filter(Boolean).join(' '),
        cost:size(rendered??''),rendered,partial:!!part.partial}
    })
    const ids=new Map(history.map(t=>[t.id,t.key]))
    const keys=new Map(history.map(t=>[t.key,t]))
    const query=n=>mem.lookup(ctx,input.question,n).items.map(t=>ids.get(t.id))
    const ranked=query(input.turns.length)
    assert.deepEqual(ranked,record.ranked)
    assert.deepEqual(record.unranked,history.map(t=>t.key).filter(k=>!ranked.includes(k)))
    assert.deepEqual(record.gaps,mem.lookup(ctx,input.question).gaps)
    assert.equal(record.vectorDimensions,embed(input.question).length)
    const hybrid=rankHybrid(history,input.question,record.vectorDimensions?{embed,strictVector:true,...fusion}:{})
    assert.deepEqual(hybrid.map(t=>ids.get(t.id)),ranked)
    const base=query(undefined)
    const sessions=new Set(base.map(k=>keys.get(k).session))
    const added=history.filter(t=>t.role==='user' && sessions.has(t.session) && !base.includes(t.key))
    const session=[...base,...added.map(t=>t.key)]
    const cost=ks=>sum(ks.map(k=>keys.get(k).cost))
    const cap=cost(session)
    const prefixes=ranked.map((_,i)=>ranked.slice(0,i+1))
    const budget=prefixes.filter(ks=>cost(ks)<=cap).at(-1)??[]
    const choices={default:base,session,budget,oneMore:ranked.slice(0,budget.length+1)}
    for (const arm of variants) {
      const row=record.results[arm], chosen=choices[arm]
      assert.deepEqual(chosen,row.selected)
      assert.deepEqual(row.complete,chosen.filter(k=>keys.get(k).rendered!==null && !keys.get(k).partial))
      assert.deepEqual(row.partial,chosen.filter(k=>keys.get(k).partial))
      assert.deepEqual(row.omitted,chosen.filter(k=>keys.get(k).rendered===null))
      assert.deepEqual(row.rendered,Object.fromEntries(chosen.filter(k=>keys.get(k).rendered!==null).map(k=>[k,keys.get(k).cost])))
      assert.equal(row.memoryChars,cost(chosen))
    }
    assert.equal(record.headroom,cap-cost(budget))
    assert.equal(record.overshoot,budget.length===ranked.length?null:cost(choices.oneMore)-cap)
    return keys
  } finally {db.close()}
}

export async function audit(save=false) {
  const planSha256=confirmRegistration()
  assert.equal(digestFile(archive),packetsSha256)
  const packet=readJson(archive)
  assert.equal(packet.planSha256,planSha256)
  assert.deepEqual(hashes(Object.keys(packet.hashes)),packet.hashes)
  const samples=inputs()
  const ranks=[],digests=[]
  for (const [i,input] of samples.entries()) {
    const row=packet.rows[i],number=numbers[i]
    assert.equal(row.number,number)
    const byKey=verifyOrdering(input,row,packet.fusion)
    ranks.push(row.ranked.length)
    for (const arm of variants) {
      const stop=new Error('Packet inspected before answer')
      const result=row.results[arm]
      let seen=0
      await assert.rejects(runOne(input,row,{number,arm},async request=>{
        assert.equal(++seen,1)
        assert.deepEqual(request.tools,[])
        assert.equal(request.messages.at(-1).content,input.question)
        assert.deepEqual(request.messages.slice(1,-1).map(m=>m.content),
          result.selected.map(k=>byKey.get(k).rendered).filter(t=>t!==null))
        digests.push(result.requestDigest)
        throw stop
      }),e=>e===stop)
      assert.equal(seen,1)
    }
  }
  const checked=coverage()
  assert.equal(checked.rows.length,samples.length)
  const report={planSha256,packetsSha256,coverageSha256:digestFile(coverageFile),scriptSha256:hashes([
    'scripts/scenarios/lme-holdout/audit-packets.mjs','scripts/scenarios/lme-holdout/budget.ts',
    'scripts/scenarios/lme-holdout/registration.mjs','scripts/scenarios/lme-holdout/run.mjs']),
    checkedCases:samples.length,matchedPacketDigests:digests.length,distinctPackets:new Set(digests).size,
    rankedTurns:sum(ranks),repliesGenerated:0}
  if (save) writeNew(proofPath,report)
  else assert.deepEqual(report,readJson(proofPath))
  console.log(report,bytesForFile('packet-audit.json'))
  return report
}
if (import.meta.main) await audit(process.argv[2]==='--save')
