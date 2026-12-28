import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeNew } from '../../review/bridge.ts'
import { cases, directory, sha256, type Input } from './cases.ts'

// Post-run retrieval sensitivity only. No calls to a model, no relabeling or regrading.
// Inputs are restricted to the synthetic history and the previously verified rank order.
const tag=process.argv[2]
assert.match(tag,/^run-[A-Za-z0-9]{6}$/)
const dir=join(directory,tag)
const bytes=readFileSync(join(dir,'report.json'))
const proof=JSON.parse(readFileSync(join(dir,'verification.json'),'utf8'))
assert.equal(sha256(bytes),proof.reportHash)
const report=JSON.parse(bytes.toString('utf8'))

function pairs(text:string) {
  return new Set(Array.from(text.normalize('NFKC').matchAll(/(?=(\p{Script=Han}{2}))/gu),m=>m[1]))
}
function alternatives(input:Input, order:string[]) {
  const top=order.slice(0,10)
  const turns=input.turns
  const byKey=new Map(turns.map(t=>[t.key,t]))
  const group=(ids:string[])=>new Set(ids.map(id=>byKey.get(id)!.session))
  const sessions=group(top)
  const firstFive=new Set([...sessions].slice(0,5))
  const selected=turns.filter(t=>top.includes(t.key))
  const dialogue=turns.filter(t=>sessions.has(t.session))
  const exclude=pairs(input.question)
  const terms=new Map<string,Set<number>>()
  for (const turn of selected) for (const gram of pairs(turn.content)) {
    if (exclude.has(gram)) continue
    if (!terms.has(gram)) terms.set(gram,new Set())
    terms.get(gram)!.add(turn.session)
  }
  const repeated=new Set([...terms].filter(([,s])=>s.size>=2).map(([gram])=>gram))
  const linked=turns.filter(t=>!top.includes(t.key) && [...pairs(t.content)].some(p=>repeated.has(p)))
  const add=(ids:string[],extra:typeof turns)=>[...new Set(ids.concat(extra.map(t=>t.key)))]
  return {
    pools:{
      default10:top, first12:order.slice(0,12), first16:order.slice(0,16), first20:order.slice(0,20),
      pairedFive:turns.filter(t=>firstFive.has(t.session)).map(t=>t.key),
      addReplies:add(top,dialogue.filter(t=>t.role==='assistant')),
      addSharedTerms:add(top,linked), combined:add(add(top,linked),dialogue.filter(t=>t.role==='assistant')),
    },
    connections:linked.map(t=>({key:t.key,terms:[...pairs(t.content)].filter(g=>repeated.has(g))})),
  }
}
const rows=cases.map(({slot,input,expected},i)=>{
  const row=report.results[i]
  assert.equal(row.slot,slot)
  assert.deepEqual(row.expected,expected)
  const {pools,connections}=alternatives(input,row.order)
  assert.deepEqual(row.top,pools.default10)
  const counts=Object.fromEntries(Object.entries(pools).map(([name,pool])=>[name,{
    count:pool.length,hit:expected.sources.filter(k=>pool.includes(k)),missing:expected.sources.filter(k=>!pool.includes(k)),
    added:pool.filter(k=>!pools.default10.includes(k)),
    dropped:pools.default10.filter(k=>!pool.includes(k)),
  }]))
  return {slot,counts,connections}
})
const summary=Object.fromEntries(Object.keys(rows[0].counts).map(name=>{
  const summed=rows.map(r=>r.counts[name])
  return [name,{hits:summed.flatMap(r=>r.hit).length,complete:summed.filter(r=>!r.missing.length).length,
    candidates:summed.reduce((s,r)=>s+r.count,0),lost:rows.filter(r=>r.counts[name].missing.length).map(r=>r.slot)}]
}))
const diagnosis={tag,reportHash:proof.reportHash,
  scope:'首次答复封存后的离线检索诊断，仅比较候选集，不代表模型答对或已部署。',
  pairedFive:'原始前十中先命中的五个不同会话，各取完整问答。',
  addReplies:'对前十命中的用户发言补取同会话的助手回复。',
  addSharedTerms:'取前十中至少两个不同会话共现、原查询未出现的连续两个汉字，补取同一授权历史中命中任一词组的其他发言。',
  combined:'合并 addReplies 与 addSharedTerms 的单步扩展并去重。',summary,rows}
const output=join(dir,'diagnosis.json')
if (process.argv[3]==='--save') writeNew(output,diagnosis)
else assert.deepEqual(JSON.parse(readFileSync(output,'utf8')),diagnosis)
console.log(JSON.stringify(summary,null,2))
