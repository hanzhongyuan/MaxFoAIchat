import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { rankHybrid } from '../../../src/harness/rag/index.ts'
import { embed } from '../../../src/host/embeddings.ts'
import { sha256, type Case } from './cases.ts'
import { fusion, k, type Packet, type Trace } from './engine.ts'

export function measure(row: Case, trace: Trace, packet: Packet) {
  const { input, slot, type, expected } = row
  assert.equal(trace.requestDigest,sha256(JSON.stringify(packet)))
  assert.equal(packet.messages.at(-1)?.content,input.question)
  assert.equal(trace.status,'answered')
  assert.deepEqual(packet.tools,[])
  const corpus = input.turns.map(({ key,date,role,content }, i) => {
    const text = '[' + date + '] ' + role + '\n' + content
    const write = trace.writes[i]
    assert.equal(write.key,key)
    assert.equal(write.sha256,sha256(text))
    return { id:write.id, key, text:text+' general' }
  })
  const order = rankHybrid(corpus,input.question,{embed,...fusion,limit:corpus.length})
    .map(h=>corpus.find(c=>c.id===h.id)!.key)
  const top = trace.top.map(t=>t.key)
  assert.deepEqual(order.slice(0,k),top)
  const delivered = trace.delivered.filter(d=>d.complete).map(d=>{
    const block = trace.writes.find(w=>w.key===d.key)!
    const turn = input.turns.find(t=>t.key===d.key)!
    assert(top.includes(d.key))
    assert.equal(packet.messages[d.index].content,
      '【记忆 '+block.id+'@'+block.version+'】\n['+turn.date+'] '+turn.role+'\n'+turn.content)
    return d.key
  })
  let parsed
  try { parsed = JSON.parse(trace.answer) } catch { parsed = null }
  const object = !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
  const values: unknown[] = object && Array.isArray(parsed.values) ? parsed.values : []
  const citations: string[] = object && Array.isArray(parsed.sources) &&
    parsed.sources.every((s:unknown)=>typeof s === 'string') ? parsed.sources : []
  const schema = Boolean(object && isDeepStrictEqual(Object.keys(parsed).sort(),['ask','sources','values']) &&
    values.length === expected.values.length && values.every(v=>v === null || typeof v === 'string') &&
    typeof parsed.ask === 'string' && parsed.sources === citations && new Set(citations).size===citations.length)
  const strictValues = isDeepStrictEqual(values,expected.values)
  const strictFact = Boolean(strictValues && object && parsed.ask === expected.ask)
  const facts = expected.values.map((v,i)=>({ expected:v, actual:values[i] ?? null, match:values[i]===v }))
  const evidence = expected.sources.map(key=>({
    key, rank:order.indexOf(key)+1 || null, retrieved:top.includes(key), delivered:delivered.includes(key),
    cited:citations.includes(key), supported:delivered.includes(key) && citations.includes(key),
  }))
  const allRetrieved = evidence.every(e=>e.retrieved)
  const allDelivered = evidence.every(e=>e.delivered)
  const allCited = evidence.every(e=>e.supported)
  const extra = citations.filter(c=>!expected.sources.includes(c))
  const unseen = citations.filter(c=>!delivered.includes(c))
  const exactCitations = allCited && !extra.length && citations.length===expected.sources.length
  const passed = strictFact && schema && exactCitations
  return {slot,type,question:input.question,expected,answer:trace.answer,schema,strictValues,strictFact,
    facts,allRetrieved,allDelivered,allCited,extra,unseen,exactCitations,passed,evidence,
    top,delivered,order,gaps:trace.gaps,dimensions:trace.vectorDimensions}
}

type Row = ReturnType<typeof measure>
export function totals(rows: Row[]) {
  function count(group:Row[]) {
    const n=(p:(r:Row)=>boolean)=>group.filter(p).length
    const ev=group.flatMap(r=>r.evidence)
    const facts=group.flatMap(r=>r.facts)
    const known=facts.filter(f=>f.expected!==null)
    return {
      questions:group.length,schema:n(r=>r.schema),strictValues:n(r=>r.strictValues),strictFact:n(r=>r.strictFact),
      known:known.length,knownCorrect:known.filter(f=>f.match).length,
      missing: facts.length-known.length, missingCorrect:facts.filter(f=>f.expected===null && f.match).length,
      allRetrieved:n(r=>r.allRetrieved),allDelivered:n(r=>r.allDelivered),allCited:n(r=>r.allCited),
      exactCitations:n(r=>r.exactCitations),strictWithEvidence:n(r=>r.strictFact && r.allDelivered),
      passed:n(r=>r.passed),required:ev.length,retrieved:ev.filter(e=>e.retrieved).length,
      delivered:ev.filter(e=>e.delivered).length,citedAndDelivered:ev.filter(e=>e.supported).length,
      retrievalLoss:ev.filter(e=>!e.retrieved).length,contextLoss:ev.filter(e=>e.retrieved && !e.delivered).length,
      citationLoss:ev.filter(e=>e.delivered && !e.cited).length,extra:group.flatMap(r=>r.extra).length,
      unseen:group.flatMap(r=>r.unseen).length,requests:group.flatMap(r=>r.top).length,
      complete:group.flatMap(r=>r.delivered).length,
    }
  }
  return { ...count(rows), byType:Object.fromEntries([...new Set(rows.map(r=>r.type))]
    .map(type=>[type,count(rows.filter(r=>r.type===type))])) }
}
