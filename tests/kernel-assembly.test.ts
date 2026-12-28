import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { watchHost } from '../src/kernel/assembly/watchdog.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { AssemblyError, AssemblyHost, createAssembly, PackageCatalog, packageBytes, preflight, Publication } from '../src/kernel/assembly/index.ts'
import type { PackageManifest } from '../src/kernel/assembly/index.ts'
import type { AssemblySpec, Builtin, Contract, Handler, HostOptions, Lifetime, Loader,
  Loaders, Manifest, Phase, Requirement, Selection } from '../src/kernel/assembly/index.ts'

const text = {type: 'string', maxLength: 4096}
const normalize = 'org.example.text'
const consumer = 'org.example.consumer'
const p = 'org.example.clean'
const q = 'org.example.alternative'
const d = 'org.example.independent'
const allowed: HostOptions = {trust: () => true}
const select: Selection = {enabled: true, mode: 'A', start: 'auto', phase: 2}
const normalizeContract: Contract = {
  id: normalize, version: '1.1.0', kind: 'single',
  methods: {run: {input: text, output: text, effect: 'pure', examples: [
    {input: '   abc   ', output: 'abc'}, {input: ' B a ', output: 'B a'}
  ]}}
}
function dependency(contract = normalize, extra: Partial<Requirement> = {}): Requirement {
  return {alias: 'clean', contract, range: '^1.0.0', required: true, ...extra}
}
function manifest(id: string, contract = normalize, requires: Requirement[] = [], lifetime: Lifetime = 'singleton'): Manifest {
  return {id, version: '2.0.0', modes: ['A'],
    provides: [{name: 'svc', contract: contract + '@1.1.0', lifetime, exportToChildren: true}], requires}
}
function contract(id: string): Contract { return {...normalizeContract, id} }
function spec(manifests: Manifest[] = [manifest(p)], contracts = [normalizeContract], rev = 1): AssemblySpec {
  return {
    profileId: 'test', planRev: rev, contracts,
    bundles: manifests.map(plugin => ({
      bundle: plugin.id, publisher: 'org.example', version: '2.0.' + rev, digest: rev.toString(16).padStart(64, 'a'),
      plugins: [plugin]
    })),
    plugins: Object.fromEntries(manifests.map(item => [item.id, select])),
    scopes: { child: {}, restricted: {deny: [normalize + '@1']} }
  }
}
function service(handler: Handler): Loader {
  return () => ({services: {svc: () => ({run: handler})}})
}
function builtin(id: string, handler: Handler = v => v): Builtin {
  return {id, methods: { run: {input: true, output: true, handle: handler} }}
}
const clean = service(input => String(input).replace(/^ +| +$/g, ''))
const loaders: Loaders = {[p]: clean}
const code = (value: string) => (error: unknown) => error instanceof AssemblyError && error.code === value

test('T01/T02 BARE preflights an offline plan without loading any code', async () => {
  const host = createAssembly([])
  await host.start()
  assert.equal(host.status, 'BARE')
  await assert.rejects(host.invoke(normalize, 'run', null), code('STORE_UNAVAILABLE'))
  assert.equal(preflight(spec()).batches[0][0], p)
  await host.stop()
})

test('T03/T10/T12 verify the foundation digest before L2, fail closed without echoing secrets', async () => {
  for (const bad of ['stale', 'error']) {
    let calls = 0
    const host = new AssemblyHost(spec(), {[p]: ctx => {calls++; return clean(ctx)}}, {
      ...allowed, restore: () => {
        if (bad === 'stale') return 'wrong version'
        throw new Error('sensitive diagnostic')
      }
    })
    await host.start()
    assert.equal(host.status, 'SAFE')
    assert.equal(host.inspect().reason, bad === 'stale' ? 'CONFIG_MISMATCH' : 'STORE_UNAVAILABLE')
    assert.doesNotMatch(JSON.stringify(host.inspect()), /sensitive/)
    assert.equal(calls, 0)
    await host.stop()
  }
  let starts = 0
  const manual = createAssembly([{...builtin(p), start: 'manual', initialize() { starts++ }}])
  await manual.start()
  await assert.rejects(manual.invoke(p, 'run', {}), code('NOT_READY'))
  assert.equal(starts, 0)
  await manual.enable(p)
  assert.deepEqual(await manual.invoke(p, 'run', {ok:1}), {ok:1})
  assert.equal(starts, 1)
  await manual.stop()
})

test('T04/T05 conflicting bytes, incompatible ranges, invalid schemas and unknown options reject statically', () => {
  const input = spec()
  const altered = {...input.bundles[0], digest: 'b'.repeat(64)}
  assert.throws(() => preflight({...input, bundles: [...input.bundles, altered]}), code('PACKAGE_CONFLICT'))
  assert.throws(() => preflight({...input, bundles: [{...altered, engines: '>=2'}]}), code('INCOMPATIBLE'))
  const deep: Record<string, unknown> = {}
  let cursor = deep
  for (let i = 0; i < 40; i++) {const child = {}; cursor.items = child; cursor = child}
  for (const schema of [deep, {$ref:'https://invalid.invalid'}, {pattern: '^.+$'}, {$async:true}]) {
    assert.throws(() => preflight(spec(undefined, [{...normalizeContract, methods: {run:{input:schema, output:true}}}])),
      code('INVALID_MANIFEST'))
  }
  assert.throws(() => preflight({...input, exec: 'anything'} as AssemblySpec), code('INVALID_MANIFEST'))
  assert.throws(() => new AssemblyHost(input, loaders), code('UNTRUSTED_PACKAGE'))
  const bOnly = spec([{...manifest(p), modes:['B']}])
  assert.throws(() => preflight(bOnly), code('INCOMPATIBLE'))
  assert.throws(() => preflight({...bOnly, plugins: {[p]: {...select, mode:'B'}}}), code('SANDBOX_UNAVAILABLE'))
})

test('T06/T07/T08/T15/KX01 thresholds admit P -> C -> Q, reject actual C <-> Q and count aliases once', () => {
  const contracts: Contract[] = [{...normalizeContract, kind:'multiple'}, contract(consumer)]
  const components = (minCount: number) => [
    manifest(q, normalize, [dependency(consumer)]), manifest(p),
    manifest(consumer, consumer, [dependency(normalize, {minCount})])
  ]
  const first = preflight(spec(components(1), contracts))
  const second = preflight(spec(components(1).reverse(), contracts.toReversed()))
  assert.deepEqual(first.batches, [[p], [consumer], [q]])
  assert.deepEqual(first.witnesses[consumer], [p])
  assert.equal(first.digest, second.digest)
  assert.ok(Object.isFrozen(first.bindings[normalize + '@1']))
  assert.throws(() => preflight(spec(components(2), contracts)), error =>
    code('DEPENDENCY_CYCLE')(error) && String(error).includes(q) && String(error).includes(consumer))
  const restricted = preflight({
    ...spec(components(2), contracts), aliases:{one:p+'#svc', two:'one'},
    bindings:{[normalize + '@1']:['one','two']}
  })
  assert.deepEqual(restricted.bindings[normalize + '@1'], [p+'#svc'])
  assert.match(restricted.blocked[consumer], /MISSING_REQUIRED/)
  assert.match(restricted.blocked[q], /MISSING_REQUIRED/)
  const wrong = spec(components(1), contracts)
  assert.throws(() => preflight({...wrong, plugins: {...wrong.plugins, [consumer]: {...select, phase:1}}}),
    code('REVERSE_PHASE'))
  const weak = [manifest(p,normalize,[dependency(consumer,{required:false})]),
    manifest(consumer,consumer,[dependency(normalize,{required:false})])]
  assert.equal(preflight(spec(weak,contracts)).batches.length, 1)
  assert.throws(() => preflight(spec([manifest(p,normalize,[dependency()])])), code('DEPENDENCY_CYCLE'))
})

test('T09/KX03 a failed lazy dependency consumes no restart budget on a blocked consumer', async () => {
  let good = false
  let starts = 0
  const host = createAssembly([
    {...builtin(p), start:'lazy', ready: () => good},
    {...builtin(consumer, (input,ctx) => ctx.invoke('clean','run',input)),
      requires:[dependency(p)], initialize() { starts++ }},
    builtin(d)
  ])
  await host.start()
  assert.equal(host.status, 'DEGRADED')
  assert.equal(starts, 0)
  assert.equal(host.inspect().plugins.find(x => x.id === consumer)?.attemptsFailed, 0)
  assert.equal(await host.invoke(d, 'run', 'ok'), 'ok')
  good = true
  await host.restart(p, true)
  assert.equal(host.status, 'SERVING')
  assert.equal(starts, 1)
  assert.equal(await host.invoke(consumer, 'run', 'ok'), 'ok')
  await host.stop()
})

test('T11/KX03 twenty callers share one lazy activation and their independent deadlines', async () => {
  let started = 0
  let attempts = 0
  let concurrency = 0
  let peak = 0
  const host = createAssembly([{
    ...builtin(p, async value => {
      attempts++
      peak = Math.max(peak, ++concurrency)
      await sleep(5)
      concurrency--
      return value
    }),
    start:'lazy',
    async initialize() { started++; await sleep(75) }
  }], {queueMs:50})
  await host.start()
  const results = await Promise.allSettled(Array.from({length:20}, (_, n) =>
    host.invoke(p,'run',n,{timeoutMs:n === 0 ? 5 : 2000})))
  assert.equal(results[0].status, 'rejected')
  assert.deepEqual(results.slice(1).map(r => r.status), Array(19).fill('fulfilled'))
  assert.deepEqual([started, attempts, peak], [1,19,16])
  await host.stop()
})

test('T13/T14 immutable single binding, method inputs and outputs are JSON values with matching schemas', async () => {
  const input = spec([manifest(p),manifest(q)])
  assert.throws(() => preflight(input),code('AMBIGUOUS'))
  const locked = preflight(spec()).bindings
  const host = new AssemblyHost(input,{[p]: clean,[q]: service(() => 'wrong')}, {...allowed, locked})
  await host.start()
  for (const value of ['', '   ', '  a B  ', '\tA\n', 'x'.repeat(4096)]) {
    assert.equal(await host.invoke(normalize,'run',value), value.replace(/^ +| +$/g, ''))
  }
  for (const invalid of [[], {}, null, NaN, ' '.repeat(4097), undefined, new Date()]) {
    await assert.rejects(host.invoke(normalize,'run',invalid), code('INVALID_ARGUMENT'))
  }
  await host.stop()
  const bad = new AssemblyHost(spec(),{[p]:service(() => false)},allowed)
  await bad.start()
  await assert.rejects(bad.invoke(normalize, 'run', ''), code('INVALID_RESULT'))
  await bad.stop()
})

test('T15/T22/T23 disconnection of a selected service never changes its key or restores manual stops', async () => {
  const input = spec([manifest(p),manifest(q),manifest(consumer,consumer,[dependency()]),
    manifest(d,d,[dependency(normalize,{required:false})])],
  [{...normalizeContract,kind:'multiple'},contract(consumer),contract(d)])
  const host = new AssemblyHost(input,{[p]:clean,[q]:clean,[consumer]:clean,[d]:clean},allowed)
  await host.start()
  assert.deepEqual(host.previewDisable(p).blocked, [])
  await host.disable(p)
  await assert.rejects(host.invoke(normalize,'run','p',{key:p+'#svc'}), code('UNAVAILABLE'))
  assert.equal(await host.invoke(consumer,'run',' a '), 'a')
  assert.deepEqual(host.previewDisable(q).blocked, [consumer])
  await host.disable(q)
  await assert.rejects(host.invoke(consumer,'run',' a '), code('MISSING_REQUIRED'))
  assert.deepEqual(host.inspect().plugins.find(x => x.id === d)?.degraded, ['clean'])
  await host.disable(consumer)
  await host.enable(p)
  await assert.rejects(host.invoke(consumer,'run',' a '), code('UNAVAILABLE'))
  assert.deepEqual(host.inspect().plugins.find(x => x.id === d)?.degraded, [])
  await host.stop()
})

test('T16 pipelines have ordered, exact steps; optional steps can only use an identity-compatible bypass', async () => {
  const chain: Contract = {...normalizeContract,kind:'pipeline'}
  const a = manifest(p)
  const b = manifest(q)
  const optional = {...b, provides:[{...b.provides![0],optional:true}]}
  const input = {...spec([a,optional],[chain]),bindings:{[normalize+'@1']:[p+'#svc', q+'#svc']}}
  const host = new AssemblyHost(input,{[p]:clean,[q]:service(v=>String(v).toUpperCase())}, allowed)
  await host.start()
  assert.equal(await host.invoke(normalize,'run',' a '),'A')
  await host.disable(q)
  assert.equal(await host.invoke(normalize,'run',' a '),'a')
  await host.disable(p)
  await assert.rejects(host.invoke(normalize,'run',' a '), code('UNAVAILABLE'))
  await host.stop()
  assert.throws(() => preflight({...input,bindings:{[normalize+'@1']:[p+'#svc','missing']}}), code('MISSING_REQUIRED'))
  const insecure = {...optional, provides:[{...optional.provides[0], securityCritical:true}]}
  assert.throws(() => preflight({...spec([a,insecure],[chain]),bindings:input.bindings}),code('INVALID_BYPASS'))
})

test('T17-T21/T60 root ownership, coalesced scope construction, transient handles and ordered cleanup', async () => {
  const freed: string[] = []
  let created = 0
  const loader: Loader = () => ({services:{svc:async ctx => {
    const n = ++created
    ctx.defer(()=>{freed.push(ctx.scopeId)})
    await Promise.resolve()
    return {run:()=>ctx.scopeId+'#'+n}
  }}})
  const host = new AssemblyHost(spec([
    manifest(p),manifest(q,q,[],'scoped'),manifest(d,d,[],'transient')
  ],[normalizeContract,contract(q),contract(d)]),{[p]:loader,[q]:loader,[d]:loader},allowed)
  await host.start()
  for (const id of ['a','b']) host.openScope(id,'child')
  assert.equal(await host.invoke(normalize,'run','',{scope:'a'}),'root#1')
  assert.equal(await host.invoke(normalize,'run','',{scope:'b'}),'root#1')
  const parallel = await Promise.all(Array.from({length:8},() => host.invoke(q,'run','',{scope:'a'})))
  assert.deepEqual(parallel, Array(8).fill('a#2'))
  assert.equal(await host.invoke(q,'run','',{scope:'b'}),'b#3')
  const temporary = await host.resolve(d,{scope:'b'})
  assert.equal(await temporary.invoke('run',''),'b#4')
  assert.equal(await temporary.invoke('run',''),'b#4')
  await temporary.release()
  await assert.rejects(temporary.invoke('run',''),code('STALE_HANDLE'))
  assert.equal(await host.invoke(d,'run','',{scope:'b'}),'b#5')
  assert.deepEqual(freed,['b','b'])
  host.openScope('a1','restricted','a')
  await assert.rejects(host.invoke(normalize,'run','',{scope:'a1'}),code('DENIED'))
  await host.invoke(q,'run','',{scope:'a1'})
  await Promise.all([host.closeScope('a'),host.closeScope('a')])
  assert.deepEqual(freed.slice(-2), ['a1','a'])
  await assert.rejects(host.invoke(q,'run','',{scope:'a1'}),code('SCOPE_CLOSED'))
  assert.throws(()=>host.openScope('a','child'),code('SCOPE_CONFLICT'))
  await host.closeScope('b')
  for(let n=0; n<1_000; n++) {
    const scope = 'temp-'+n
    host.openScope(scope,'child')
    await host.invoke(q,'run','',{scope})
    await host.closeScope(scope)
  }
  assert.equal(host.inspect().scopes,1)
  assert.equal(host.inspect().instances,1)
  assert.equal(freed.length,created-1)
  await Promise.all([host.stop(),host.stop()])
  assert.equal(freed.length,created)
  assert.equal(freed.at(-1),'root')
  assert.deepEqual(host.inspect().unclean,[])
})

test('T18 reject a singleton capturing a scoped service through a transient with a complete path', () => {
  const input = spec([
    manifest(p,normalize,[dependency(q)]), manifest(q,q,[dependency(d)],'transient'),
    manifest(d,d,[],'scoped')
  ],[normalizeContract,contract(q),contract(d)])
  assert.throws(()=>preflight(input), error => code('CAPTIVE_DEPENDENCY')(error) &&
    String(error).includes([p,q,d].map(v=>v+'#svc').join(' -> ')))
})

test('T24/KX09 failed initialization never publishes partial services and unwinds callbacks serially', async () => {
  const trace: string[] = []
  const host = createAssembly([
    {...builtin(p), initialize(ctx){
      ctx.defer(()=>{trace.push('first')})
      ctx.defer(async()=>{await sleep(5);trace.push('second')})
      throw new Error('private configuration')
    }},
    {...builtin(d), dispose(){trace.push('provider')}},
    {...builtin(q), requires:[dependency(d)], async dispose(){await sleep(5);trace.push('consumer')}}
  ])
  await host.start()
  assert.deepEqual(trace,['second','first'])
  assert.equal(host.status,'DEGRADED')
  await assert.rejects(host.invoke(p,'run',''), code('NOT_READY'))
  await host.stop()
  assert.deepEqual(trace,['second','first','consumer','provider'])
})

test('T31/KX10 enforce declared permissions, recheck on return, and reject escaped proxies', async () => {
  let allowedNow = true
  let ref: (()=>Promise<unknown>) | undefined
  const host = createAssembly([
    {id:p, methods:{run:{input:true,output:true,permission:'org.example.use',handle:async (v)=>{
      await Promise.resolve()
      allowedNow = false
      return v
    }}}},
    {...builtin(d, async (v,ctx)=>{
      ref = ()=>ctx.invoke('clean','run',v)
      return await ref()
    }), requires:[dependency(p)]}
  ], {authorize: access=>!access.permission || allowedNow})
  await host.start()
  await assert.rejects(host.invoke(d,'run',''),code('DENIED'))
  await assert.rejects(ref!(),code('STALE_HANDLE'))
  await assert.rejects(host.invoke(p,'run',''),code('DENIED'))
  assert.equal(allowedNow,false)
  await host.stop()
})

test('External contract requires a journal and the effect callback is single use', async () => {
  let count = 0
  const impl: Builtin = {id:p, methods:{run:{
    input:true,output:true,effect:'external',permission:'org.example.publish',
    handle:()=>++count
  }}}
  for(const guarded of [false,true]) {
    const host = createAssembly([impl],{authorize:()=>true,
      external:guarded ? async (_a,_i,_c,callback)=>{
        const result=await callback()
        await assert.rejects(callback(),code('STALE_HANDLE'))
        return result
      }:undefined
    })
    await host.start()
    await assert.rejects(host.invoke(p,'run',null),code('INVALID_ARGUMENT'))
    if(guarded) assert.equal(await host.invoke(p,'run',null,{operationId:'post-1'}),1)
    else await assert.rejects(host.invoke(p,'run',null,{operationId:'post-1'}),code('STORE_UNAVAILABLE'))
    await host.stop()
  }
  assert.equal(count,1)
})

test('T56 finite crash recovery, old notices ignored and healthy siblings continue', async () => {
  let now = 0
  const host = createAssembly([builtin(p),builtin(q)], {now:()=>now})
  await host.start()
  for (let n=0; n<4; n++) {
    const activation = host.inspect().plugins.find(x => x.id===p)!.activationId!
    assert.equal(await host.fault(p,activation),true)
    assert.equal(await host.fault(p,activation),false)
    await assert.rejects(host.restart(p),code('UNAVAILABLE'))
    now += 30_001
    if (n<3) await host.restart(p)
  }
  assert.equal(host.inspect().plugins.find(x=>x.id===p)?.state,'QUARANTINED')
  assert.equal(await host.invoke(q,'run','ok'),'ok')
  await assert.rejects(host.restart(p),code('UNAVAILABLE'))
  await host.restart(p,true)
  assert.equal(host.status,'SERVING')
  await host.stop()
})

test('T50/T51/KX02 same-baseline competition, concurrent references, incompatible semantics and migration failures', async () => {
  const db = new SqliteStore()
  const using = [manifest(p),manifest(consumer,consumer,[dependency()]),manifest(d,d)]
  const contracts = [normalizeContract,contract(consumer),contract(d)]
  const previous = spec(using,contracts)
  const next = spec(using,contracts,2)
  const updated: AssemblySpec = {...next, bundles:[next.bundles[0],...previous.bundles.slice(1)]}
  const run = {[p]:clean,[consumer]:clean,[d]:clean}
  const host = new AssemblyHost(previous,run,allowed)
  await host.start()
  const original = await host.resolve(normalize)
  const publication = new Publication(db, 'test')
  publication.initial(host.plan,'data7')
  const preview = ()=>publication.preview(host.plan, preflight(updated), 'data8')
  const options = (id:string)=>({approvedId:id, trial:run, live:run, host:allowed, verifyData:()=>true})
  const wrong = preview()
  await assert.rejects(publication.publish(host,wrong,updated,{
    ...options(wrong.id),trial:{...run,[p]:service(()=> 'wrong')}}),code('INCOMPATIBLE'))
  assert.equal(publication.read().planRev,1)
  const blocked = preview()
  await assert.rejects(publication.publish(host,blocked,updated,{
    ...options(blocked.id),verifyData:()=>false}),code('MIGRATION_BLOCKED'))
  const stale = preview()
  assert.deepEqual(stale.changed,[p])
  assert.deepEqual(stale.affected,[p,consumer].sort())
  await assert.rejects(publication.publish(host,stale,updated,{
    ...options(stale.id),onPhase:phase=>{if(phase==='MIGRATED'){publication.reference('new task',true)}}
  }),code('REV_CONFLICT'))
  assert.equal(publication.read().planRev,1)
  assert.equal(await original.invoke('run','  ok  '),'ok')
  assert.equal(await host.invoke(d,'run','  ok  '),'ok')
  const proposal=preview(), loser=preview()
  const active = await publication.publish(host, proposal, updated, options(proposal.id))
  assert.equal(publication.history(proposal.id)?.phase,'VERIFIED')
  await assert.rejects(original.invoke('run','x'),code('STALE_HANDLE'))
  assert.equal(await active.invoke(normalize,'run','  new  '),'new')
  await assert.rejects(publication.publish(active,loser,updated,options(proposal.id)),code('DENIED'))
  await assert.rejects(publication.publish(active,loser,updated,options(loser.id)),code('REV_CONFLICT'))
  assert.equal(publication.read().planRev,2)
  assert.equal(publication.read().publishedBy,proposal.id)
  await original.release()
  await active.stop()
  db.close()
})

test('T52/T53 the SQLite pointer survives process exit at each of the five phase boundaries', async () => {
  const folder=mkdtempSync(join(tmpdir(),'maxfo-publish-'))
  const phases: Phase[]=['STAGED','FROZEN','MIGRATED','COMMITTED','VERIFIED']
  // The subprocess exits without running any catch, finally, stop or database close hook.
  const script = `
    import {readFileSync} from 'node:fs'
    import {SqliteStore} from './src/kernel/store/index.ts'
    import {AssemblyHost, Publication, preflight} from './src/kernel/assembly/index.ts'
    const {file, phase, current, next, plugin}=JSON.parse(readFileSync(0,'utf8'))
    const db=new SqliteStore(file)
    const host={trust:()=>true}
    const live={[plugin]:()=>({services:{svc:()=>({run:input=>input.trim()})}})}
    const old=new AssemblyHost(current,live,host)
    await old.start()
    const journal=new Publication(db,'test')
    journal.initial(old.plan,'d1')
    journal.controlChanged()
    const proposal=journal.preview(old.plan,preflight(next),'d2')
    await journal.publish(old,proposal,next,{
      approvedId:proposal.id,host,trial:live,live,verifyData:()=>true,
      onPhase:point=>{if(point===phase)process.exit(87)}
    })
    throw new Error('missed phase')
  `
  try {
    for(const phase of phases) {
      const file=join(folder,phase+'.sqlite')
      const next=spec(undefined,undefined,2)
      const child=spawnSync(process.execPath,['--input-type=module','-e',script],{
        input:JSON.stringify({file,phase,current:spec(),next,plugin:p}),timeout:20_000,
        cwd:new URL('../',import.meta.url),encoding:'utf8',windowsHide:true
      })
      assert.equal(child.status,87,child.error?.message ?? child.stderr)
      const db=new SqliteStore(file)
      try {
        const publication=new Publication(db,'test')
        const rev=['COMMITTED','VERIFIED'].includes(phase) ? 2 : 1
        assert.equal(publication.read().planRev,rev)
        assert.equal(publication.read().controlRev,1)
        const restored=await publication.recover(pointer=>new AssemblyHost(pointer.planRev===2 ? next:spec(),loaders,allowed))
        assert.equal(await restored.invoke(normalize,'run',' yes '),'yes')
        await restored.stop()
      } finally { db.close() }
    }
  } finally {
    for(const phase of phases) for(const suffix of ['','-shm','-wal']) {
      rmSync(join(folder,phase+'.sqlite'+suffix),{force:true})
    }
    rmdirSync(folder)
  }
})

test('T04/T49/T55 offline packages verify a trusted publisher, bind immutable bytes and retain references', async () => {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const db=new SqliteStore()
  const plugin=manifest(p)
  let now=50
  const catalog=new PackageCatalog(db, publisher=>publisher==='org.example'
    ? {key:publicKey,modes:['A']} : undefined, ()=>now)
  const make=(name='entry.js',content='not executed')=>{
    const bytes=Buffer.from(content)
    const manifest:PackageManifest={
      format:1,publisher:'org.example',bundle:p,version:plugin.version,plugins:[plugin],
      entries:{[p]:{A:name}},files:{[name]:{
        size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')
      }},validFrom:10,expiresAt:100
    }
    return {manifest,files:{[name]:bytes},signature:sign(null,packageBytes(manifest),privateKey)}
  }
  for(const path of ['../tmp','../foo.js','C:/outside','lib//main','aux.dll','main.js:secret']){
    assert.throws(()=>catalog.install(make(path)), code('INVALID_MANIFEST'))
  }
  const modified=make()
  modified.files['entry.js'][0]++
  assert.throws(()=>catalog.install(modified),code('UNTRUSTED_PACKAGE'))
  const unsigned=make()
  unsigned.signature.fill(0)
  assert.throws(()=>catalog.install(unsigned),code('UNTRUSTED_PACKAGE'))
  const installed=catalog.install(make())
  const local={...spec(),bundles:[installed],plugins:{[p]:{...select,start:'lazy' as const}}}
  const host=new AssemblyHost(local,loaders,{trust:catalog.trust})
  await host.start()
  catalog.pin(installed.digest,{kind:'inbox',id:'pending-1'})
  assert.throws(()=>catalog.remove(installed.digest), code('MIGRATION_BLOCKED'))
  assert.equal(Buffer.from(catalog.entry(installed.digest,p,'A')).toString(),'not executed')
  assert.throws(()=>catalog.entry(installed.digest,p,'B'),code('DENIED'))
  now=100
  await assert.rejects(host.invoke(normalize,'run','test'),code('UNTRUSTED_PACKAGE'))
  assert.throws(()=>catalog.install(make()),code('UNTRUSTED_PACKAGE'))
  await host.stop()
  now=51
  catalog.pin(installed.digest,{kind:'inbox',id:'pending-1'},false)
  assert.ok(catalog.remove(installed.digest))
  assert.throws(()=>catalog.install(make('entry.js','different content')),code('PACKAGE_CONFLICT'))
  catalog.install(make())
  const profile=new AssemblyHost(local,loaders,{trust:catalog.trust})
  await profile.start()
  const journal=new Publication(db,'test')
  journal.initial(profile.plan,'old-data')
  assert.deepEqual(catalog.references(installed.digest),[{kind:'profile',id:'test'}])
  assert.throws(()=>catalog.remove(installed.digest),code('MIGRATION_BLOCKED'))
  const replacement=spec(undefined,undefined,2)
  const proposal=journal.preview(profile.plan,preflight(replacement),'new-data')
  const destination=await journal.publish(profile,proposal,replacement,{
    approvedId:proposal.id,live:loaders,trial:loaders,host:allowed,verifyData:()=>true
  })
  assert.deepEqual(catalog.references(installed.digest),[{kind:'rollback',id:proposal.id}])
  assert.throws(()=>catalog.remove(installed.digest),code('MIGRATION_BLOCKED'))
  journal.releaseRollback(proposal.id)
  assert.ok(catalog.remove(installed.digest))
  await destination.stop()
  db.close()
})

test('A failed effect retains its operation identity and unknown outcome, without leaking exception text', async () => {
  const attempts: string[]=[]
  const host=createAssembly([{id:p, methods:{
    send:{input:true,output:true,effect:'external',permission:'org.example.post',
      handle:(_input,ctx)=>{
        attempts.push(ctx.operationId+'#'+ctx.attempt)
        throw new Error('private transport details')
      }}
  }}],{
    authorize:a=>a.operationId==='existing',
    external:async(a,_,ctx,run)=>{
      assert.equal(a.operationId,ctx.operationId)
      assert.equal(a.attempt,ctx.attempt)
      return run()
    }
  })
  await host.start()
  await assert.rejects(host.invoke(p,'send',null,{operationId:'other'}),code('DENIED'))
  await assert.rejects(host.invoke(p,'send',null,{operationId:'existing',attempt:2}),error=>
    error instanceof AssemblyError && error.outcome==='unknown' && error.retryable===false &&
    error.safeMessage==='SERVICE_FAILED' && !String(error).includes('private'))
  assert.deepEqual(attempts,['existing#2'])
  await host.stop()
})

test('The profile has one bounded queue across providers and cancellation releases the queued position', async () => {
  const withSlot = (plugin:Manifest):Manifest => ({...plugin,provides:[{...plugin.provides![0],maxConcurrent:1}]})
  const input=spec([withSlot(manifest(p)),withSlot(manifest(q,q))],[normalizeContract,contract(q)])
  const pending=Promise.withResolvers<void>()
  const entered=Promise.withResolvers<void>()
  let total=0
  const busy=service(async input=>{
    if(++total===2) entered.resolve()
    await pending.promise
    return input
  })
  const host=new AssemblyHost(input,{[p]:busy,[q]:busy},{...allowed,maxWaiters:1})
  await host.start()
  const active=[host.invoke(normalize,'run','first'),host.invoke(q,'run','second')]
  await entered.promise
  const abort=new AbortController()
  const queued=host.invoke(normalize,'run','third',{signal:abort.signal})
  await sleep(0)
  assert.equal(host.inspect().queued,1)
  await assert.rejects(host.invoke(q,'run','fourth'),code('BUSY'))
  abort.abort()
  await assert.rejects(queued,code('CANCELLED'))
  assert.equal(host.inspect().queued,0)
  pending.resolve()
  assert.deepEqual(await Promise.all(active),['first','second'])
  assert.equal(total,2)
  await host.stop()
})

test('Paused providers stop accepting new requests and resume only after a fresh successful probe', async () => {
  let probes=0
  const host=new AssemblyHost(spec(),{
    [p]:()=>({
      services:{svc:()=>({run:x=>x})},ready:()=>++probes===1,pause(){},resume(){}
    })
  },allowed)
  await host.start()
  await host.pause(p)
  await assert.rejects(host.invoke(normalize,'run','ok'),code('NOT_READY'))
  await assert.rejects(host.resume(p),code('PROBE_FAILED'))
  assert.equal(host.inspect().plugins[0].state,'FAULTED')
  assert.equal(probes,2)
  await host.stop()
})

test('T16 a pipeline cannot jump to a newly activated instance while a previous step is in flight', async () => {
  const input={...spec([manifest(p),manifest(q)],[{...normalizeContract,kind:'pipeline'}]),
    bindings:{[normalize+'@1']:[p+'#svc',q+'#svc']}}
  const entered=Promise.withResolvers<void>()
  const resume=Promise.withResolvers<void>()
  let later=0
  const host=new AssemblyHost(input,{
    [p]:service(async value=>{entered.resolve();await resume.promise;return value}),
    [q]:service(value=>{later++;return value})
  },allowed)
  await host.start()
  const inProgress=host.invoke(normalize,'run','text')
  await entered.promise
  await host.disable(q)
  await host.enable(q)
  resume.resolve()
  await assert.rejects(inProgress,code('STALE_HANDLE'))
  assert.equal(later,0)
  assert.equal(await host.invoke(normalize,'run','retry'),'retry')
  assert.equal(later,1)
  await host.stop()
})

test('T20/KX10 a resolved handle is bound to its original scope, key and parent cancellation', async () => {
  const input=spec([manifest(p),manifest(q)],[{...normalizeContract,kind:'multiple'}])
  const host=new AssemblyHost(input,{
    [p]:service((_,ctx)=>'one '+ctx.scopeId),[q]:service((_,ctx)=>'two '+ctx.scopeId)
  },allowed)
  await host.start()
  host.openScope('a','child')
  const cancel=new AbortController()
  const args={key:p+'#svc',scope:'a',signal:cancel.signal}
  const handle=await host.resolve(normalize,args)
  args.scope='root'
  args.key=q+'#svc'
  assert.equal(await handle.invoke('run','',args),'one a')
  cancel.abort()
  await assert.rejects(handle.invoke('run','',{signal:new AbortController().signal}),code('CANCELLED'))
  await handle.release()
  const pinned=await host.resolve(normalize,{key:p+'#svc'})
  await host.disable(p)
  await host.enable(p)
  await assert.rejects(pinned.invoke('run',''),code('STALE_HANDLE'))
  await pinned.release()
  await host.stop()
})

test('T27/T28 calculate host demand before startup, never use the A loader after a B failure', async () => {
  const b: Selection = {...select,mode:'B'}
  const input={...spec([{...manifest(p),modes:['A','B']},{...manifest(q,q),modes:['A','B']}],
    [normalizeContract,contract(q)]),plugins:{[p]:b,[q]:b}}
  assert.throws(()=>preflight(input,{allowIsolated:true,maxIsolated:1}),code('BUSY'))
  let local=0
  const host=new AssemblyHost(input,{[p]:ctx=>{local++;return clean(ctx)}},{
    ...allowed,isolated:(_n,ctx)=>{throw new Error(ctx.activationId)}
  })
  await host.start()
  assert.equal(host.status,'DEGRADED')
  assert.equal(host.inspect().plugins.every(r=>r.reason==='START_FAILED'),true)
  assert.equal(local,0)
  await host.stop()
})

test('T29 an abandoned call still consumes the underlying slot until the handler exits', async () => {
  const source=manifest(p)
  const input=spec([{...source,provides:[{...source.provides![0],maxConcurrent:1}]}])
  const entered=Promise.withResolvers<void>()
  const finish=Promise.withResolvers<void>()
  let calls=0
  const host=new AssemblyHost(input,{[p]:service(async value=>{
    calls++
    entered.resolve()
    await finish.promise
    return value
  })},{...allowed,queueMs:10})
  await host.start()
  const ac=new AbortController()
  const first=host.invoke(normalize,'run','first',{signal:ac.signal})
  await entered.promise
  ac.abort()
  await assert.rejects(first,code('CANCELLED'))
  await assert.rejects(host.invoke(normalize,'run','second'),code('BUSY'))
  assert.equal(calls,1)
  finish.resolve()
  assert.equal(await host.invoke(normalize,'run','third'),'third')
  assert.equal(calls,2)
  await host.stop()
  assert.deepEqual(host.inspect().unclean,[])
})

test('KX09 a delayed external callback cannot open a new effect after shutdown has begun', async () => {
  const ready=Promise.withResolvers<void>()
  const release=Promise.withResolvers<void>()
  let sends=0
  const host=createAssembly([{id:p, methods:{
    send:{input:true,output:true,effect:'external',permission:'org.example.post',handle:()=>++sends}
  }}],{authorize:()=>true,external:async(_a,_v,_c,call)=>{
    ready.resolve()
    await release.promise
    return call()
  }})
  await host.start()
  const pending=host.invoke(p,'send','message',{operationId:'delivery-1'})
  await ready.promise
  const stopped=host.stop()
  release.resolve()
  await assert.rejects(pending,code('FENCE_LOST'))
  await stopped
  assert.equal(sends,0)
})

test('T52/T54 changes to the control watermark invalidate an approval and cannot be rolled back', async () => {
  const db=new SqliteStore()
  const publication=new Publication(db,'test')
  const host=new AssemblyHost(spec(),loaders,allowed)
  await host.start()
  publication.initial(host.plan,'old')
  const next=spec(undefined,undefined,2)
  const proposal=publication.preview(host.plan,preflight(next),'new')
  await assert.rejects(publication.publish(host,proposal,next,{
    approvedId:proposal.id,host:allowed,trial:loaders,live:loaders,
    verifyData(){publication.controlChanged();return true}
  }), code('REV_CONFLICT'))
  assert.equal(publication.read().controlRev,1)
  assert.equal(publication.read().dataGen,'old')
  assert.equal(publication.history(proposal.id)?.phase,'CANCELLED')
  assert.equal(host.frozen,false)
  assert.throws(()=>publication.preview(host.plan,host.plan,'old'),code('REV_CONFLICT'))
  await host.stop()
  db.close()
})

test('R-17/KX02 cancelling an upgrade before commit keeps the old generation, after commit keeps the new one', async () => {
  const db=new SqliteStore()
  const journal=new Publication(db,'test')
  const host=new AssemblyHost(spec(),loaders,allowed)
  await host.start()
  journal.initial(host.plan,'old')
  const next=spec(undefined,undefined,2)
  for (const phase of ['STAGED','FROZEN','MIGRATED','COMMITTED']) {
    const proposal=journal.preview(host.plan,preflight(next),'new')
    const abort=new AbortController()
    const switching=journal.publish(host,proposal,next,{
      approvedId:proposal.id,host:allowed,trial:loaders,live:loaders,verifyData:()=>true,
      signal:abort.signal,onPhase(at){ if(at===phase)abort.abort() }
    })
    if(phase==='COMMITTED'){
      const current=await switching
      assert.equal(journal.read().dataGen,'new')
      assert.equal(journal.history(proposal.id)?.phase,'VERIFIED')
      assert.equal(host.status,'STOPPED')
      assert.equal(await current.invoke(normalize,'run',' live '),'live')
      await current.stop()
    }else{
      await assert.rejects(switching,code('CANCELLED'))
      assert.equal(journal.read().dataGen,'old')
      assert.equal(journal.history(proposal.id)?.phase,'CANCELLED')
      assert.equal(host.preparing,false)
      assert.equal(host.frozen,false)
      assert.equal(await host.invoke(normalize,'run',' still here '),'still here')
    }
  }
  db.close()
})

test('R-17 a stalled lazy activation cannot borrow another initialization budget during shutdown', async () => {
  const entered=Promise.withResolvers<void>()
  const finish=Promise.withResolvers<void>()
  const disposed=Promise.withResolvers<void>()
  const host=createAssembly([{
    ...builtin(p),start:'lazy',
    async initialize(){entered.resolve();await finish.promise},
    dispose(){disposed.resolve()}
  }],{drainMs:15,cleanupMs:20,initMs:3000})
  await host.start()
  const invoke=assert.rejects(host.invoke(p,'run','test'))
  await entered.promise
  try {
    const cutoff=AbortSignal.timeout(1500)
    await Promise.race([host.stop(),once(cutoff,'abort').then(()=>assert.fail('shutdown exceeded its grace period'))])
    assert.equal(host.status,'STOPPED')
    assert.ok(host.inspect().unclean.includes(p))
  } finally { finish.resolve() }
  await Promise.all([invoke,disposed.promise])
  assert.equal(host.inspect().plugins[0].ready,false)
})

test('R-17/KX02 preparation gates long work across the host, then a committed restart replaces every activation', async () => {
  const db=new SqliteStore()
  const graph=[manifest(p),manifest(consumer,consumer,[dependency()]),manifest(d,d)]
  const independent:Contract={...contract(d),methods:{
    ...contract(d).methods,
    admit:{input:text,output:text,effect:'write',idempotent:true}
  }}
  const original=spec(graph,[normalizeContract,contract(consumer),independent])
  const replacement={...original,planRev:2,bundles:[{...original.bundles[0],version:'2.0.2',digest:'f'.repeat(64)},
    ...original.bundles.slice(1)]}
  const job=Promise.withResolvers<void>()
  let launches=0
  const loader:Loader=()=>({services:{svc:()=>({
    run:v=>String(v).trim(),admit:(workRef,ctx)=>{
      ctx.trackJob(String(workRef), () => { launches++; return job.promise })
      return workRef
    }
  })}})
  const live:Loaders={[p]:clean,[consumer]:clean,[d]:loader}
  const host=new AssemblyHost(original,live,{...allowed,drainMs:5})
  await host.start()
  const oldReader=await host.resolve(d)
  const journal=new Publication(db,'test')
  journal.initial(host.plan,'same')
  const proposal=journal.preview(host.plan,preflight(replacement),'same')
  const apply={approvedId:proposal.id,host:allowed,trial:live,live,verifyData:()=>true}
  assert.equal(await host.invoke(d,'admit','long-running'),'long-running')
  assert.equal(host.activeCalls,0)
  assert.equal(host.activeJobs,1)
  await assert.rejects(journal.publish(host,proposal,replacement,{...apply,prepareMs:10}),code('BUSY'))
  assert.equal(host.inspect().preparing,false)
  assert.equal(host.inspect().activeJobs,1)
  assert.deepEqual(host.inspect().unclean,[])
  assert.equal(journal.history(proposal.id)?.phase,'STAGED')
  const preparing=Promise.withResolvers<void>()
  const changing=journal.publish(host,proposal,replacement,{
    ...apply,
    async onPhase(phase){
      if(phase==='STAGED')preparing.resolve()
      if(phase==='COMMITTED')await assert.rejects(oldReader.invoke('run','d'),code('NOT_READY'))
    },
    async verifyData(){
      await assert.rejects(host.invoke(normalize,'run','p'),code('NOT_READY'))
      await assert.rejects(host.invoke(consumer,'run','c'),code('NOT_READY'))
      await assert.rejects(host.invoke(d,'admit','new job'),code('NOT_READY'))
      assert.equal(await oldReader.invoke('run',' d '),'d')
      return true
    }
  })
  await preparing.promise
  assert.equal(host.preparing,true)
  await assert.rejects(host.invoke(d,'admit','also denied'),code('NOT_READY'))
  await sleep(25) // exceeds the later 5 ms shutdown limit without interrupting the job
  assert.equal(host.activeJobs,1)
  assert.equal(journal.read().planRev,1)
  job.resolve()
  const next=await changing
  assert.equal(launches,1)
  assert.deepEqual(host.inspect().unclean,[])
  assert.equal(host.status,'STOPPED')
  await assert.rejects(oldReader.invoke('run','d'),code('STALE_HANDLE'))
  assert.equal(await next.invoke(d,'run',' d '),'d')
  await oldReader.release()
  await next.stop()
  db.close()
})

test('R-17/KX02 concurrent reference invalidates a service-only change without stopping healthy services', async () => {
  const db=new SqliteStore()
  const graph=[manifest(p),manifest(consumer,consumer,[dependency()]),manifest(d,d)]
  const original=spec(graph,[normalizeContract,contract(consumer),contract(d)])
  const replacement={...original,planRev:2,bundles:[{...original.bundles[0],version:'2.0.2',digest:'f'.repeat(64)},
    ...original.bundles.slice(1)]}
  const live={[p]:clean,[consumer]:clean,[d]:clean}
  const host=new AssemblyHost(original,live,allowed)
  await host.start()
  const journal=new Publication(db,'test')
  journal.initial(host.plan,'same')
  const reader=await host.resolve(d)
  const proposal=journal.preview(host.plan,preflight(replacement),'same')
  await assert.rejects(journal.publish(host,proposal,replacement,{
    approvedId:proposal.id,host:allowed,trial:live,live,
    async verifyData(){
      await assert.rejects(host.invoke(normalize,'run','p'),code('NOT_READY'))
      await assert.rejects(host.invoke(consumer,'run','c'),code('NOT_READY'))
      assert.equal(await reader.invoke('run',' d '),'d')
      journal.reference('new-work',true)
      return true
    }
  }),code('REV_CONFLICT'))
  assert.equal(host.frozen,false)
  assert.equal(host.preparing,false)
  assert.equal(await host.invoke(normalize,'run',' p '),'p')
  assert.equal(await reader.invoke('run','d'),'d')
  await reader.release()
  await host.stop()
  db.close()
})

test('R-17 A stalled synchronous A handler cannot answer fresh challenges or retain supervision', {timeout:20_000}, async () => {
  const script = `
    import {answerHostHeartbeat,createAssembly} from './src/kernel/assembly/index.ts'
    const host=createAssembly([{id:'org.test.stall',methods:{run:{
      input:true,output:true,
      handle(){
        process.send({type:'blocking'})
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15_000)
        return 'late'
      }
    }}}])
    await host.start()
    answerHostHeartbeat()
    process.on('message', m=>{
      if(m.type==='block')void host.invoke('org.test.stall','run',null)
    })
    process.send({type:'ready'})
  `
  const child=spawn(process.execPath,['--input-type=module','-e',script],{
    stdio:['ignore','ignore','ignore','ipc'],cwd:new URL('../',import.meta.url),windowsHide:true
  })
  const exited=once(child,'exit')
  const packet=(name:string)=>new Promise<void>((resolve,reject)=>{
    const listener=(msg:unknown)=>{
      if((msg as {type?:string})?.type===name){
        child.off('message',listener)
        child.off('exit',end)
        resolve()
      }
    }
    const end=()=>{child.off('message',listener);reject(new Error('child exited before '+name))}
    child.on('message',listener)
    child.once('exit',end)
  })
  try {
    await packet('ready')
    const fenced:string[]=[]
    const guard=watchHost(child,{intervalMs:25,timeoutMs:450,misses:2,onFence:reason=>{fenced.push(reason)}})
    assert.equal(await guard.probe(),true)
    const blocking=packet('blocking')
    child.send({type:'block'})
    await blocking
    assert.equal(await guard.probe(),false)
    await exited
    assert.equal(guard.closed,true)
    assert.equal(guard.reason,'unresponsive')
    assert.equal(await guard.probe(),false)
    assert.deepEqual(fenced,['unresponsive'])
    guard.close()
  } finally {
    if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL')
    await exited
  }
})
