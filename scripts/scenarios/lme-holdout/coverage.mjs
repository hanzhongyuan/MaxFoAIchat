import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { directory,keys,inputs,live,hashes } from './plan.ts'
import { variants,sum,archive,readJson } from './retrieve.mjs'
import { digestFile,packetsSha256 } from './run.mjs'

export const coverageFile=join(directory,'coverage.json')
const ratio=(n,d)=>d?n/d:null
const flags=['selected','complete','partial','omitted','selectedHits','hits','full','sessionHits','sessionFull',
  'unlabelled','unlabelledChars','completeChars','inputChars','memoryChars','added','addedHits','addedChars','addedUnlabelledChars']
const count=rows=>Object.fromEntries(variants.map(arm=>{
  const stats=rows.map(row=>row.byArm[arm])
  const totals=Object.fromEntries(flags.map(field=>[field,sum(stats.map(r=>+r[field]))]))
  const required=sum(rows.map(r=>r.evidence.length))
  const sessions=sum(rows.map(r=>r.sessions.length))
  return [arm,{questions:rows.length,required,sessions,...totals,
    recall:ratio(totals.hits,required),sessionRecall:ratio(totals.sessionHits,sessions),
    completeRatio:ratio(totals.full,rows.length),unlabelledRatio:ratio(totals.unlabelled,totals.complete),
    unlabelledCharRatio:ratio(totals.unlabelledChars,totals.completeChars),
    meanInputChars:ratio(totals.inputChars,rows.length),addedUnlabelledRatio:ratio(totals.added-totals.addedHits,totals.added),
    addedUnlabelledCharRatio:ratio(totals.addedUnlabelledChars,totals.addedChars),
    missingInSelection:required-totals.selectedHits,contextLoss:totals.selectedHits-totals.hits}]
}))

function differences(rows,a,b) {
  const filter=(x,y)=>rows.filter(r=>r.byArm[a].full===x && r.byArm[b].full===y).map(r=>r.number)
  const evidence=(a,b)=>rows.flatMap(r=>r.byArm[a].missing.filter(k=>!r.byArm[b].missing.includes(k)).map(k=>[r.number,k]))
  return {from:a,to:b,gained:filter(false,true),lost:filter(true,false),stillMissing:filter(false,false),
    completeBoth:filter(true,true),evidenceGained:evidence(a,b),evidenceLost:evidence(b,a)}
}

export function coverage(save=false) {
  assert.equal(digestFile(archive),packetsSha256)
  const refs=keys(false),cases=inputs()
  assert(refs.every(k=>k.answer===''))
  const rows=readJson(archive).rows.map((packet,i)=>{
    const {number,id,type,evidence,sessions}=refs[i]
    assert.equal(number,packet.number)
    const turns=new Map(cases[i].turns.map(t=>[t.key,t]))
    const targets=evidence.map(key=>({key,role:turns.get(key).role,rank:packet.ranked.indexOf(key)+1||null}))
    const top10=packet.results.default.selected
    assert.deepEqual(top10,packet.ranked.slice(0,10))
    const byArm=Object.fromEntries(variants.map(arm=>{
      const {complete,selected,omitted,partial,inputChars,memoryChars,rendered}=packet.results[arm]
      const completeSessions=new Set(complete.map(k=>turns.get(k).session))
      const sessionHits=sessions.filter(s=>completeSessions.has(s)).length
      const unlabelled=complete.filter(k=>!evidence.includes(k))
      const missing=evidence.filter(k=>!complete.includes(k))
      const selectionLoss=missing.filter(k=>!selected.includes(k))
      const contextLoss=missing.filter(k=>selected.includes(k))
      const added=complete.filter(k=>!top10.includes(k))
      const cost=list=>sum(list.map(k=>rendered[k]))
      assert.equal(complete.length+partial.length+omitted.length,selected.length)
      assert.equal(cost([...complete,...partial]),memoryChars)
      assert.equal(unlabelled.length+evidence.length-missing.length,complete.length)
      return [arm,{selected:selected.length,complete:complete.length,partial:partial.length,omitted:omitted.length,
        selectedHits:evidence.length-selectionLoss.length,hits:evidence.length-missing.length,full:missing.length===0,
        sessionHits,sessionFull:sessionHits===sessions.length,unlabelled:unlabelled.length,unlabelledChars:cost(unlabelled),
        completeChars:cost(complete),unlabelledRatio:ratio(unlabelled.length,complete.length),
        unlabelledCharRatio:ratio(cost(unlabelled),cost(complete)),inputChars,memoryChars,
        added:added.length,addedHits:added.filter(k=>evidence.includes(k)).length,addedChars:cost(added),
        addedUnlabelledChars:cost(added.filter(k=>!evidence.includes(k))),missing,selectionLoss,contextLoss}]
    }))
    return {number,id,type,blind:live.includes(number),turns:packet.turns,histories:packet.sessions,
      vectorDimensions:packet.vectorDimensions,lookupGaps:packet.gaps,top10,evidence:targets,sessions,
      headroom:packet.headroom,overshoot:packet.overshoot,byArm}
  })
  const layers={all:rows,blind:rows.filter(r=>r.blind),other:rows.filter(r=>!r.blind),
    one:rows.filter(r=>r.histories===1),two:rows.filter(r=>r.histories===2),
    many:rows.filter(r=>r.histories>=3),multi:rows.filter(r=>r.histories>1)}
  const totals=Object.fromEntries(Object.entries(layers).map(([name,rs])=>[name,count(rs)]))
  const pairs=[['default','session'],['default','budget'],['budget','session'],['oneMore','session']]
  const paired=pairs.map(([a,b])=>differences(rows,a,b))
  const data={packetsSha256,hashes:hashes(['scripts/scenarios/lme-holdout/coverage.mjs']),
    evidenceAuthors:Object.fromEntries(['user','assistant'].map(role=>[role,rows.flatMap(r=>r.evidence).filter(e=>e.role===role).length])),
    totals,paired,rows}
  if (save) writeNew(coverageFile,data)
  else assert.deepEqual(data,readJson(coverageFile))
  return data
}
if (import.meta.main) {
  const data=coverage(process.argv[2]==='--save')
  console.table(Object.entries(data.totals.all).map(([arm,row])=>{
    const {required,hits,full,complete,inputChars,partial,unlabelledRatio,unlabelledCharRatio,contextLoss}=row
    return {arm,required,hits,full,complete,inputChars,partial,unlabelledRatio,unlabelledCharRatio,contextLoss}
  }))
  console.log(data.evidenceAuthors,data.paired.map(p=>[p.from,p.to,p.gained,p.lost]))
  console.log('coverage',digestFile(coverageFile))
}
