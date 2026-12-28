// Post-seal diagnostics. No model transport, no answer generation or changes to grading.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { MemoryManager } from '../../../src/harness/memory/index.ts'
import { ContextBuilder } from '../../../src/harness/context/index.ts'
import { digest } from '../../../src/harness/context/policy.ts'
import { embed, embeddingInfo } from '../../../src/host/embeddings.ts'
import { sha256 } from '../longmem/data.ts'
import { fusion } from '../longmem-additional/engine.ts'
import { root, directory, inputs } from './plan.ts'

const tag = 'run-XaKQRH'
const path = join(directory,tag)
const dest = join(directory,'diagnostic')
const read = name => readFileSync(join(path,name+'.json'))
const json = name => JSON.parse(read(name))
const report = json('report'), proof = json('verification'), plan = json('plan'), seal = json('sealed')
assert.equal(sha256(read('verification')),'a68556a5f6606a05043684a643cbdd3cf29fc6fa0c8b7530d7aea27a3f743daa')
assert.equal(sha256(read('report')),proof.reportSha256)
assert.equal(sha256(read('sealed')),proof.sealSha256)
assert.equal(sha256(read('plan')),seal.planSha256)
assert(!process.env.MAXFO_VECTORS_FILE?.trim())
assert.deepEqual(embeddingInfo(),plan.encoder)
assert.deepEqual(fusion,plan.fusion)
const sources = ['src/harness/memory/view.ts','src/harness/rag/rank.ts','src/host/embeddings.ts',
  'src/harness/context/index.ts','src/harness/context/optimizer.ts','src/harness/context/render.ts',
  'src/harness/context/policy.ts','scripts/scenarios/longmem-additional/engine.ts',
  'scripts/scenarios/longmem-fresh/plan.ts','scripts/scenarios/longmem-fresh/diagnostic.mjs']
const hashes = Object.fromEntries(sources.map(s => [s,sha256(readFileSync(join(root,s)))]))
for (const s of sources) if (plan.hashes[s]) assert.equal(hashes[s],plan.hashes[s],s)
const sum = list => list.reduce((a,b)=>a+b,0)
const chars = text => [...text].length
const tokens = chars => Math.ceil(chars/4)
const tags = {
  top10:'软件默认前 10',top20:'前 20',top40:'前 40',top60:'前 60',ranked:'全部排名候选',
  sessions:'前 10 命中会话全部发言',sessionsPlusUsers:'前 10 加同会话用户发言',
  sessionsUsers:'前 10 命中会话仅用户',topUsers:'按默认名次取前 10 条用户发言',
  allUsers:'全部用户发言',all:'完整原库',
}

async function diagnose(input,i) {
  const row = report.results[i], slot = row.slot, receipt = json(slot), {trace} = receipt
  assert.equal(sha256(read(slot)),seal.receipts[i].receiptSha256)
  const request = json('local/'+slot+'/request')
  assert.equal(sha256(JSON.stringify(request)),trace.requestDigest)
  const db = new SqliteStore(':memory:')
  try {
    const owner = {actorId:trace.accountId,scopeId:'private-history',purpose:'answer'}
    const memory = new MemoryManager(db,{
      embed,lookupFusion:fusion,
      authorize:(who,action,scope)=>who.actorId===owner.actorId && who.scopeId===owner.scopeId &&
        who.purpose===owner.purpose && scope===owner.scopeId &&
        ['scope','source','propose','review','confirm','read','sync'].includes(action),
      verifyEvidence:(_,ref)=>input.turns.some(t=>t.key===ref.id && ref.speaker===t.role &&
        ref.version===1 && ref.from===0 && ref.to===t.content.length),
    })
    memory.ensureScope(owner,{namespaceId:owner.actorId})
    const turns = input.turns.map(({key,session,date,role,content},j)=>{
      const text = '[' + date + '] ' + role + '\n' + content
      const pending = memory.propose(owner,{text,sources:[
        {id:key,version:1,speaker:role,from:0,to:content.length},
      ]},{operationId:key})
      const record = memory.confirm(owner,pending.id,pending.version)
      const {id,version} = record
      assert.deepEqual({key,candidate:record.candidateId,id,version,sha256:sha256(record.text)},trace.writes[j])
      assert.equal(record.text,text.trim())
      return {key,session,role,content,material:{kind:'memory',id,version:String(version),scope:owner.scopeId,text:record.text}}
    })
    const byId = new Map(turns.map(t=>[t.material.id,t]))
    const lookup = n => memory.lookup(owner,input.question,n).items.map(hit=>byId.get(hit.id))
    const ranked = lookup(turns.length)
    const first = lookup(undefined)
    assert.deepEqual(first.map(t=>t.key),row.top)
    const touched = new Set(first.map(t=>t.session))
    const user = t => t.role==='user'
    const others = turns.filter(t=>touched.has(t.session) && !first.includes(t))
    const modes = {
      top10:first, top20:lookup(20), top40:lookup(40), top60:lookup(60), ranked,
      sessions:[...first,...others], sessionsPlusUsers:[...first,...others.filter(user)],
      sessionsUsers:[...first,...others].filter(user), topUsers:ranked.filter(user).slice(0,10),
      allUsers:turns.filter(user),all:turns,
    }
    assert.deepEqual(Object.keys(modes),Object.keys(tags))
    for (const n of [10,20,40,60]) assert.deepEqual(modes['top'+n],ranked.slice(0,n))
    const byKey = new Map(turns.map(t=>[t.key,t]))
    for (const e of proof.rankings[i].evidence) {
      assert.equal(ranked.indexOf(byKey.get(e.key))+1||null,e.k5cos)
    }
    const required = row.grade.evidence
    const blocks = [request.messages[0],request.messages.at(-1)].map((m,index)=>({
      kind:m.role,id:'turn-'+index,version:digest(m),step:index,text:m.content,required:true,
    }))
    const results = {}
    for (const [name,selected] of Object.entries(modes)) {
      assert.equal(new Set(selected).size,selected.length)
      const builder = new ContextBuilder(db,{authorize:(ctx,ref)=>ctx.actorId==='diagnostic' &&
        (!ref.scope || ref.scope===owner.scopeId)})
      const ctx = {workId:slot+'-'+name,runId:slot+'-'+name,actorId:'diagnostic',model:'local-responder',
        audience:[trace.accountId],protocol:'openai-compatible',window:65536,reserve:4096,
        policy:'longmem-local-1',acceptsTools:false}
      const built = await builder.build(ctx,[...selected.map(t=>t.material),...blocks])
      const ready = built.status==='ready'
      if (ready) assert(builder.verify(ctx,built.manifestId,'send',built.request).ok)
      if (name==='top10') assert.deepEqual(built.request,request)
      const complete = ready ? builder.inputs(ctx,built.manifestId)
        .filter(f=>f.kind==='memory' && f.coverage==='complete').map(f=>{
          const t=byId.get(f.id)
          assert.equal(built.request.messages[f.start].content,'【记忆 '+f.id+'@'+f.version+'】\n'+t.material.text)
          return t
        }) : []
      const candidateHits = required.filter(key=>selected.includes(byKey.get(key)))
      const preparedHits = required.filter(key=>complete.includes(byKey.get(key)))
      if (name==='top10') assert.deepEqual(complete.map(t=>t.key),row.complete)
      const loss = {
        selection:required.filter(k=>!candidateHits.includes(k)),
        context:candidateHits.filter(k=>!preparedHits.includes(k)),
      }
      assert.equal(required.length,preparedHits.length+loss.selection.length+loss.context.length)
      const candidateUserChars = sum(selected.filter(user).map(t=>chars(t.content)))
      const candidateAssistantChars = sum(selected.filter(t=>!user(t)).map(t=>chars(t.content)))
      const materialChars = sum(selected.map(t=>chars('【记忆 '+t.material.id+'@'+t.material.version+'】\n'+t.material.text)))
      const candidateOverallChars = materialChars + sum(blocks.map(b=>chars(b.text)))
      const preparedUserChars = sum(complete.filter(user).map(t=>chars(t.content)))
      const preparedOverallChars = sum(built.request.messages.map(m=>chars(m.content)))
      results[name] = {
        count:selected.length,users:selected.filter(user).length,sessionCount:new Set(selected.map(t=>t.session)).size,
        hits:candidateHits.length,full:candidateHits.length===required.length,prepared:complete.length,
        preparedHits:preparedHits.length,preparedFull:preparedHits.length===required.length,loss,
        ready,reason:built.gaps.map(g=>g.reason),initial:built.initial,used:built.used,capacity:built.capacity,
        candidateUserChars,userTokensApprox:tokens(candidateUserChars),candidateAssistantChars,
        candidateOverallChars,inputTokensApprox:tokens(candidateOverallChars),preparedUserChars,preparedOverallChars,
        preparedInputTokensApprox:tokens(preparedOverallChars),
        candidateKeys:selected.map(t=>t.key),completeKeys:complete.map(t=>t.key),
      }
    }
    return {slot,turns:turns.length,sessions:new Set(turns.map(t=>t.session)).size,required,
      evidenceAuthors:required.map(k=>byKey.get(k).role),unranked:turns.filter(t=>!ranked.includes(t)).map(t=>t.key),
      finalQuestionChars:chars(input.question),results}
  } finally {db.close()}
}
const rows=[]
for (const [i,input] of inputs().entries()) rows.push(await diagnose(input,i))
const totals = Object.fromEntries(Object.keys(tags).map(name=>{
  const stats=rows.map(r=>r.results[name])
  const counts=Object.fromEntries(['count','users','hits','full','prepared','preparedHits','preparedFull',
    'candidateUserChars','userTokensApprox','candidateAssistantChars','candidateOverallChars','inputTokensApprox',
    'preparedUserChars','preparedOverallChars','preparedInputTokensApprox'].map(field=>[field,sum(stats.map(s=>+s[field]))]))
  const paused=rows.filter(r=>!r.results[name].ready).map(r=>r.slot)
  return [name,{...counts,paused,selectionLoss:report.summary.required-counts.hits,contextLoss:counts.hits-counts.preparedHits}]
}))
assert.equal(totals.top10.preparedHits,report.summary.delivered)
assert.equal(totals.top10.preparedFull,report.summary.fullEvidence)
assert.equal(totals.top10.count,proof.requested)
assert.equal(totals.all.count,report.summary.proposedAndConfirmed)
const diagnostic = {tag,postHoc:true,additionalReplies:0,reportSha256:proof.reportSha256,sealSha256:proof.sealSha256,
  hashes,tags,required:report.summary.required,totals,rows}
const file = join(dest,'coverage.json')
if (process.argv[2]==='--save') {
  mkdirSync(dest,{recursive:true})
  writeFileSync(file,JSON.stringify(diagnostic,null,2)+'\n',{flag:'wx'})
} else assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),diagnostic)
console.table(Object.entries(totals).map(([name,t])=>({name,turns:t.count,pre:t.hits,full:t.full,
  readyEvidence:t.preparedHits,readyFull:t.preparedFull,contextLoss:t.contextLoss,paused:t.paused.join('/'),
  userChars:t.candidateUserChars,promptChars:t.candidateOverallChars})))
