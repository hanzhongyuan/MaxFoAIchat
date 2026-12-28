// Benchmark only. The public memory service does not supply transcript coordinates.
// These coordinates come from trusted test ingestion, never from query or memory text.
import assert from 'node:assert/strict'
import type { MemoryContext, MemoryRevision, MemoryService } from '../../../src/harness/memory/index.ts'

type PublicReader = Pick<MemoryService,'lookup'|'list'|'basis'|'revalidate'>
type Speaker = 'user' | 'assistant'
export type FixtureLink = Readonly<{
  scopeId: string, recordId: string, version: number, sourceId: string, sourceVersion: number,
  role: Speaker, end: number, session: number, position: number
}>
export type FixtureOption = Readonly<{mode:'fixture-session-users', links:readonly FixtureLink[]}>
const valid = (n:number)=>Number.isSafeInteger(n) && n>0
const recordKey = (scope:string,id:string)=>JSON.stringify([scope,id])

// One complete original source per revision. Neither the source nor a memory
// body is copied to the index. The caller supplies independent ordered positions.
export function bindFixture(row:MemoryRevision, session:number, position:number):FixtureLink {
  const [source]=row.sources
  assert(row.confirmed && !row.deleted && !row.relations.length && row.sources.length===1)
  assert(source.from===0 && valid(source.to) && source.expiresAt===undefined)
  assert(source.speaker==='user'||source.speaker==='assistant')
  assert(valid(session) && valid(position))
  return Object.freeze({scopeId:row.scopeId,recordId:row.id,version:row.version,
    sourceId:source.id,sourceVersion:source.version,role:source.speaker,end:source.to,session,position})
}

function bindingTable(links:readonly FixtureLink[]) {
  const rows=new Map<string,FixtureLink>(),sources=new Set<string>(),positions=new Set<string>()
  for(const link of links) {
    const key=recordKey(link.scopeId,link.recordId),origin=recordKey(link.scopeId,link.sourceId)
    const slot=JSON.stringify([link.scopeId,link.session,link.position])
    assert(valid(link.position) && valid(link.session))
    assert(!rows.has(key) && !sources.has(origin) && !positions.has(slot),'Ambiguous fixture coordinates')
    rows.set(key,link)
    sources.add(origin)
    positions.add(slot)
  }
  return rows
}

// Call again for a fresh read after any asynchronous boundary. A basis does not
// attest to continuing source visibility. No handler, grant or storage is created.
export function fixtureLookup(memory:PublicReader,ctx:MemoryContext,query:string,option?:FixtureOption) {
  const supplement:MemoryRevision[]=[]
  if (option?.mode!=='fixture-session-users' || !option.links.length) {
    return {lookup:memory.lookup(ctx,query),supplement}
  }
  const table=bindingTable(option.links)
  const basis=memory.basis(ctx)
  const lookup=memory.lookup(ctx,query)
  const seen=new Set(lookup.items.map(row=>recordKey(row.scopeId,row.id)))
  function resolve(row:MemoryRevision) {
    if (!row.confirmed || row.scopeId!==ctx.scopeId || row.deleted || row.relations.length || row.sources.length!==1) return
    const link=table.get(recordKey(row.scopeId,row.id))
    const source=row.sources[0]
    if (!link || row.version!==link.version || source.id!==link.sourceId || source.version!==link.sourceVersion ||
      source.speaker!==link.role || source.from!==0 || source.to!==link.end || source.expiresAt!==undefined) return
    return link
  }
  const touched=new Set<number>()
  for (const row of lookup.items) {
    const link=resolve(row)
    if (link) touched.add(link.session)
  }
  if (touched.size) {
    // list() grants no wider access than the very same live read context.
    // No raw source, history, pending, replica or private store lookup.
    const candidates=memory.list(ctx).flatMap(row=>{
      const link=resolve(row)
      return link?.role==='user' && touched.has(link.session) && !seen.has(recordKey(row.scopeId,row.id))
        ? [{row,link}]:[]
    })
    candidates.sort((a,b)=>a.link.session-b.link.session || a.link.position-b.link.position)
    supplement.push(...candidates.map(c=>c.row))
  }
  assert(memory.revalidate(ctx,basis).valid,'Memory basis changed during fixture selection')
  if (supplement.length) {
    // A source-only permission change need not change the memory basis. Check
    // both the triggering hit and every supplement against the last projection.
    const visible=new Set(memory.list(ctx).map(resolve).filter(link=>link!==undefined))
    const seeded=new Set(lookup.items.map(resolve).filter(link=>link && visible.has(link))
      .map(link=>link!.session))
    for (const row of supplement) {
      const link=resolve(row)
      assert(link && visible.has(link) && seeded.has(link.session),'Fixture source visibility changed')
    }
  }
  return {lookup,supplement}
}
