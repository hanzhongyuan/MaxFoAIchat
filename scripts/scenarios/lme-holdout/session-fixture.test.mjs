import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { MemoryManager } from '../../../src/harness/memory/index.ts'
import { embed,embeddingInfo } from '../../../src/host/embeddings.ts'
import { fixtureLookup,bindFixture } from './session-fixture.ts'
import { inputs } from './plan.ts'
import { archive,readJson } from './retrieve.mjs'
import { digestFile,packetsSha256 } from './run.mjs'

const option=links=>({mode:'fixture-session-users',links})
function setup(t) {
  const db=new SqliteStore(':memory:')
  t.after(()=>db.close())
  const ctx={actorId:'owner',scopeId:'main',purpose:'answer',permissionVersion:1}
  const hidden=new Set(),hiddenSources=new Set(),links=[]
  let serial=0,now=100
  const memory=new MemoryManager(db,{
    authorize:(who,action,scope,id)=>who.actorId==='owner' && ['main','other','parent'].includes(scope)
      && !(action==='read' && hidden.has(id)) && !(action==='source' && hiddenSources.has(id)),
    now:()=>now,
    verifyEvidence:(_,ref)=>ref.from===0 && ref.to>0 && ref.version===1,
  })
  const other={...ctx,scopeId:'other'},parent={...ctx,scopeId:'parent'}
  memory.ensureScope(parent)
  memory.ensureScope(ctx,{parentScopeId:parent.scopeId})
  memory.ensureScope(other)
  function save(text,{scope=ctx,role='user',session=1,position=++serial,extra={},pending=false}={}) {
    const id='source-'+(++serial)
    const p=memory.propose(scope,{text,sources:[{id,version:1,speaker:role,from:0,to:text.length}],...extra},
      {operationId:'row-'+serial})
    if (pending) return p
    const row=memory.confirm(scope,p.id,p.version)
    links.push(bindFixture(row,session,position))
    return row
  }
  const select=(context=ctx,query='needlelookup')=>fixtureLookup(memory,context,query,option(links))
  return {memory,ctx,other,parent,links,save,select,hidden,hiddenSources,advance:()=>{now=300}}
}
const ids=rows=>rows.map(r=>r.id)

test('No option or no mapping delegates exactly one lookup, without reading any additional rows',t=>{
  const {ctx,memory,save}=setup(t)
  save('needlelookup')
  save('water')
  const expected=memory.lookup(ctx,'needlelookup')
  for (const mode of [undefined,option([])]) {
    let calls=0
    const reader={lookup:(...args)=>{calls++;return memory.lookup(...args)}}
    const result=fixtureLookup(reader,ctx,'needlelookup',mode)
    assert.equal(calls,1)
    assert.deepEqual(result,{lookup:expected,supplement:[]})
  }
})

test('A signed origin marker alone or a user-looking body does not encode a conversation',t=>{
  const {ctx,memory,save,select}=setup(t)
  save('unseen extra')
  const proposal=memory.propose(ctx,{text:'[session 1] user needlelookup',extensions:{session:1,role:'user'}},
    {operationId:'s1t1',originId:'opaque-origin'})
  const current=memory.confirm(ctx,proposal.id,proposal.version)
  assert.deepEqual(current.sources,[])
  assert.equal(memory.sourceState(ctx,'opaque-origin'),'processed')
  assert.throws(()=>bindFixture(current,1,1))
  const result=select()
  assert.deepEqual(ids(result.lookup.items),[current.id])
  assert.deepEqual(result.supplement,[])
})

test('Preserve the default prefix and order only user supplements from touched sessions',t=>{
  const {ctx,memory,save,select,links}=setup(t)
  const first=save('needlelookup',{role:'assistant',position:1})
  const last=save('suspension',{position:7})
  const next=save('water',{position:3})
  save('assistant note',{role:'assistant',position:5})
  save('foreign note',{session:2,position:3})
  links.reverse()
  const result=select()
  assert.deepEqual(result.lookup,memory.lookup(ctx,'needlelookup'))
  assert.deepEqual(ids(result.lookup.items),[first.id])
  assert.deepEqual(ids(result.supplement),[next.id,last.id])
  assert.deepEqual(select(ctx,'notfound').supplement,[])
  assert.throws(()=>select({...ctx,actorId:'visitor'}),{code:'denied'})
})

test('Even permitted inherited and attached rows never seed or receive cross-scope supplements',t=>{
  const {ctx,memory,other,parent,save,select}=setup(t)
  const joined={...ctx,extraScopes:[other.scopeId]}
  const extra=save('needlelookup',{scope:other})
  const inherited=save('inherited needlelookup',{scope:parent,extra:{inherit:true}})
  save('scoped',{scope:other})
  save('parent only',{scope:parent,extra:{inherit:true}})
  const candidate=save('local user statement')
  assert.deepEqual(new Set(ids(select(joined).lookup.items)),new Set([extra.id,inherited.id]))
  assert.deepEqual(select(joined).supplement,[])
  save('local needlelookup')
  const result=select(joined)
  assert.deepEqual(result.lookup,memory.lookup(joined,'needlelookup'))
  assert.deepEqual(ids(result.supplement),[candidate.id])
})

test('Pending, future, expired, suspended and unmet purpose or condition remain unavailable',t=>{
  const {save,select,advance}=setup(t)
  save('needlelookup')
  save('proposal',{pending:true})
  save('later',{extra:{validFrom:500}})
  save('restricted',{extra:{purposes:['other']}})
  save('inactive',{extra:{suspended:true}})
  save('condition',{extra:{conditions:{branch:'north'}}})
  const live=save('window',{extra:{validUntil:200}})
  assert.deepEqual(ids(select().supplement),[live.id])
  advance()
  assert.deepEqual(select().supplement,[])
})

test('A hidden source closes both sides of the join even where the memory itself remains readable',t=>{
  const {ctx,memory,save,select,hiddenSources,hidden}=setup(t)
  const seed=save('needlelookup'), added=save('visible')
  assert.deepEqual(ids(select().supplement),[added.id])
  const basis=memory.basis(ctx)
  hiddenSources.add(added.sources[0].id)
  assert.equal(memory.revalidate(ctx,basis).valid,true)
  assert.deepEqual(memory.read(ctx,added.id).sources,[])
  assert.deepEqual(select().supplement,[])
  hiddenSources.clear()
  hiddenSources.add(seed.sources[0].id)
  assert.deepEqual(ids(select().lookup.items),[seed.id])
  assert.deepEqual(select().supplement,[])
  hiddenSources.clear()
  hidden.add(added.id)
  assert.deepEqual(select().supplement,[])
})

test('Deleted, revoked and revised memories are not revived with a former fixture coordinate',t=>{
  const {ctx,memory,save,select}=setup(t)
  save('needlelookup')
  const changed=save('earlier'),revoked=save('withdrawn'),removed=save('removed')
  assert.equal(select().supplement.length,3)
  const draft=memory.edit(ctx,changed.id,changed.version,{topic:'correction'},{operationId:'edit'})
  const current=memory.confirm(ctx,draft.id,draft.version)
  assert.equal(current.version,2)
  assert.deepEqual(current.sources,changed.sources)
  assert.deepEqual(ids(select().supplement),[revoked.id,removed.id])
  memory.revoke(ctx,revoked.id)
  const deletion=memory.requestDelete(ctx,removed.id,removed.version,{operationId:'delete'})
  memory.confirm(ctx,deletion.id,deletion.version)
  assert.deepEqual(select().supplement,[])
})

test('Reject duplicate positions, sources and mappings, and refuse a basis change during selection',t=>{
  const {ctx,memory,links,save}=setup(t)
  save('needlelookup')
  const extra=save('example')
  for (const change of [{position:links[0].position},{sourceId:links[0].sourceId},{recordId:links[0].recordId}]) {
    const ambiguous=option([links[0],{...links[1],...change}])
    assert.throws(()=>fixtureLookup(memory,ctx,'needlelookup',ambiguous),/Ambiguous fixture/)
  }
  const reader={basis:memory.basis.bind(memory),lookup:memory.lookup.bind(memory),revalidate:memory.revalidate.bind(memory),
    list:context=>{const rows=memory.list(context);memory.revoke(context,extra.id);return rows}}
  assert.throws(()=>fixtureLookup(reader,ctx,'needlelookup',option(links)),/basis changed/)
})

test('A source-only change during selection invalidates the affected supplement or seed',t=>{
  const {ctx,memory,links,save,hiddenSources}=setup(t)
  const seed=save('needlelookup'), supplement=save('example')
  for (const target of [seed,supplement]) {
    hiddenSources.clear()
    const reader={basis:memory.basis.bind(memory),lookup:memory.lookup.bind(memory),revalidate:memory.revalidate.bind(memory),
      list:context=>{const rows=memory.list(context);hiddenSources.add(target.sources[0].id);return rows}}
    assert.throws(()=>fixtureLookup(reader,ctx,'needlelookup',option(links)),/source visibility changed/)
  }
})

test('A mandatory exception remains in the full lookup even if the default limit is exceeded',t=>{
  const {ctx,memory,save,select}=setup(t)
  const first=save('needlelookup')
  for (let n=1;n<=10;n++) save('needlelookup extra '+n)
  const pending=memory.propose(ctx,{text:'mandatory exception',relations:[
    {id:first.id,version:first.version,kind:'exception'},
  ]},{operationId:'exception'})
  const linked=memory.confirm(ctx,pending.id,pending.version)
  const result=select()
  assert(result.lookup.items.length>10)
  assert.deepEqual(result.lookup,memory.lookup(ctx,'needlelookup'))
  assert(ids(result.lookup.items).includes(linked.id))
})

test('All 24 frozen cases preserve their exact default and supplemented selection order',()=>{
  assert.equal(digestFile(archive),packetsSha256)
  const {rows,fusion,encoder}=readJson(archive)
  assert.deepEqual(encoder,embeddingInfo())
  let base=0,added=0
  for (const [i,input] of inputs().entries()) {
    const db=new SqliteStore(':memory:')
    try {
      const ctx={actorId:'owner',scopeId:'private-history',purpose:'answer'}
      const memory=new MemoryManager(db,{embed,lookupFusion:fusion,
        authorize:(who,action,scope)=>scope===ctx.scopeId && who.actorId===ctx.actorId &&
          ['scope','source','propose','review','confirm','read','sync'].includes(action),
        verifyEvidence:(_,ref)=>input.turns.some(t=>t.key===ref.id && ref.speaker===t.role &&
          ref.version===1 && ref.from===0 && ref.to===t.content.length)})
      memory.ensureScope(ctx,{namespaceId:ctx.actorId})
      const links=input.turns.map(({date,role,session,key,content},index)=>{
        const text='['+date+'] '+role+'\n'+content
        const candidate=memory.propose(ctx,{text,sources:[{id:key,version:1,speaker:role,from:0,to:content.length}]},
          {operationId:key})
        return bindFixture(memory.confirm(ctx,candidate.id,candidate.version),session,index+1)
      })
      const plain=fixtureLookup(memory,ctx,input.question)
      const {lookup,supplement}=fixtureLookup(memory,ctx,input.question,option(links))
      assert.deepEqual(plain.lookup,lookup)
      assert.deepEqual(plain.supplement,[])
      const keys=items=>items.map(item=>item.sources[0].id)
      assert.deepEqual(keys(lookup.items),rows[i].results.default.selected)
      assert.deepEqual(keys([...lookup.items,...supplement]),rows[i].results.session.selected)
      base+=lookup.items.length
      added+=supplement.length
    } finally {db.close()}
  }
  assert.equal(rows.length,24)
  assert.equal(base,232)
  assert.equal(added,187)
})
