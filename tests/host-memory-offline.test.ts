import { strict as assert } from 'node:assert'
import { randomBytes } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { MemoryLibrary } from '../src/host/library.ts'
import { Rooms } from '../src/host/rooms.ts'
import type { MemoryView } from '../src/shared/api.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'

const password = 'private-test-123'
function fixture(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'maxfo-offline-memory-'))
  const db = new SqliteStore()
  let time = Date.now()
  const now = () => time
  const cloud = createCloud(db, { auth: { now, offlineWindowMs: 5_000 } })
  const keys = new Map<string, Buffer>()
  const clients: SyncClient[] = []
  const device = (deviceId: string, call: Call = cloud.call) => {
    if (!keys.has(deviceId)) keys.set(deviceId, randomBytes(32))
    const client = new SyncClient({
      deviceId, now, call, masterKey: keys.get(deviceId)!,
      openStore: accountId => SqliteStore.forAccount(join(dir.path, deviceId), accountId),
    })
    clients.push(client)
    return client
  }
  t.after(() => {
    clients.forEach(client => client.expire())
    db.close()
    dir.remove()
  })
  return { cloud, device, root:dir.path, advance: (ms: number) => { time += ms } }
}

async function start(client: SyncClient) {
  const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
  const lib = new MemoryLibrary(client, rooms)
  await lib.refresh()
  return { rooms, lib, refresh: async () => {
    rooms.update(await client.refresh())
    await lib.refresh()
  } }
}

test('个人离线编辑、本机历史和检索立即生效，密封队列重启后自动同步一次', async t => {
  const { device, cloud, root } = fixture(t)
  let offline = false
  const seen: string[] = []
  const call: Call = async (action, input, token) => {
    if (offline) { seen.push(action); throw new Error('NETWORK') }
    return cloud.call(action, input, token)
  }
  const client = device('left', call)
  const user = await client.register('记忆一', password)
  const scopeId = user.accountId
  const { rooms, lib } = await start(client)
  const original = await lib.command('memory.save', { scopeId, text:'月报用元' }) as MemoryView
  const before = lib.basis(scopeId)
  offline = true
  const change = { ...original, text:'月报用万元', requestId:'offline-update' }
  const updated = await lib.command('memory.save', change, true) as MemoryView
  assert.equal(updated.version, 2)
  assert.notEqual(updated.revisionKey, original.revisionKey)
  assert.deepEqual(await lib.command('memory.save', change, true), updated)
  await assert.rejects(lib.command('memory.save', { ...change, text:'不能改写请求' }, true))
  await assert.rejects(lib.command('memory.save', { ...original, text:'旧版' }, true))
  const added = await lib.command('memory.save', { scopeId, text:'离线保留的匿名校验资料', requestId:'offline-new' }, true) as MemoryView
  assert.notEqual(lib.basis(scopeId), before)
  assert.deepEqual(await lib.search(scopeId, '月报'), ['月报用万元'])
  assert.deepEqual(await lib.command('memory.history', { id:original.id }, true), [original, updated])
  assert.equal(lib.outbox().length, 2)
  assert.ok(lib.outbox().every(item => item.status === 'pending' && !item.text))
  assert.deepEqual(client.outbox(), [])
  await assert.rejects(lib.command('memory.discard', { id:lib.outbox()[0].id }, true))
  await assert.rejects(lib.command('memory.save', { scopeId, text:'Authorization: Bearer SensitiveKey1234567' }, true))
  assert.deepEqual(seen, [])
  const expected = lib.view().sort((a,b)=>a.id.localeCompare(b.id))
  const oldState = rooms.state
  lib.close()
  client.expire()
  for (const file of readdirSync(join(root, 'left'))) {
    const raw = readFileSync(join(root,'left',file))
    assert.equal(raw.includes(Buffer.from(added.text)), false)
  }
  offline = false
  const resumed = device('left',call)
  await resumed.login(user.username, password)
  offline = true
  const restored = new MemoryLibrary(resumed, new Rooms(resumed, oldState, randomBytes(32)))
  assert.deepEqual(restored.view().sort((a,b)=>a.id.localeCompare(b.id)),expected)
  assert.deepEqual(await restored.command('memory.history', {id:original.id}, true), [original,updated])
  assert.deepEqual(seen, [])
  offline = false
  await resumed.refresh()
  await restored.refresh()
  await restored.refresh()
  assert.deepEqual(restored.outbox(), [])
  assert.equal((await resumed.syncPrivate()).length, 3)
  assert.deepEqual(await restored.command('memory.save', change), updated)
  const peer = device('right')
  await peer.login(user.username,password)
  await peer.unlockHistory(user.recoveryKey!)
  const copy = await start(peer)
  assert.deepEqual(copy.lib.view().sort((a,b)=>a.id.localeCompare(b.id)),expected)
  assert.deepEqual(await copy.lib.command('memory.history', { id:original.id }), [original,updated])
})

test('同号不同版本的连续编辑、远端删除与过期删除均隔离，独立修改继续上传', async t => {
  const { device } = fixture(t)
  const left=device('left'), right=device('right')
  const user=await left.register('记忆二',password)
  const scopeId=user.accountId
  const a=await start(left)
  const update=await a.lib.command('memory.save',{scopeId,text:'图表原样式'}) as MemoryView
  const remove=await a.lib.command('memory.save',{scopeId,text:'准备删除的资料'}) as MemoryView
  const stale=await a.lib.command('memory.save',{scopeId,text:'原摘要格式'}) as MemoryView
  await right.login(user.username,password)
  await right.unlockHistory(user.recoveryKey!)
  const b=await start(right)
  const ours=await a.lib.command('memory.save',{...update,text:'本机第二版图表'},true) as MemoryView
  await a.lib.command('memory.save',{...ours,text:'本机第三版图表'},true)
  await a.lib.command('memory.save',{...remove,text:'本机待复核的稿件'},true)
  await a.lib.command('memory.delete',{...stale},true)
  const separate=await a.lib.command('memory.save',{scopeId,text:'独立的风格约定'},true)
  const theirs=await b.lib.command('memory.save',{...update,text:'另一设备第二版图表'}) as MemoryView
  assert.equal(ours.version,theirs.version)
  assert.notEqual(ours.revisionKey,theirs.revisionKey)
  await b.lib.command('memory.delete',{...remove})
  const kept=await b.lib.command('memory.save',{...stale,text:'更新后的摘要格式'})
  const before=(await right.syncPrivate()).length
  await a.refresh()
  await a.refresh()
  await b.refresh()
  const pending=a.lib.outbox()
  assert.equal(pending.length,4)
  assert(pending.every(item=>item.status==='conflict' && !!item.reason))
  assert(pending.some(item=>item.text==='本机第三版图表'))
  assert.equal((await left.syncPrivate()).length,before+1)
  assert.equal(a.lib.view().length,3)
  for(const item of [theirs,kept,separate]) assert.deepEqual(a.lib.view().find(r=>r.id===(item as MemoryView).id),item)
  assert.deepEqual(await a.lib.search(scopeId,'图表'),['另一设备第二版图表'])
  assert.deepEqual(await a.lib.command('memory.history',{id:update.id},true),[update,theirs])
  await assert.rejects(a.lib.command('memory.save',{...ours,text:'过期编辑'},true))
  await assert.rejects(a.lib.command('memory.history',{id:remove.id},true))
  assert.deepEqual(a.lib.view(),b.lib.view())
  for(const item of pending) await a.lib.command('memory.discard',{id:item.id},true)
  assert.deepEqual(a.lib.outbox(),[])
  await a.refresh()
  assert.equal((await left.syncPrivate()).length,before+1)
  assert.deepEqual(a.lib.view(),b.lib.view())
})

test('离线候选确认、拒绝、删除与从未发送的旧稿清理', async t => {
  const { device } = fixture(t)
  const client=device('device')
  const {accountId:scopeId}=await client.register('记忆三',password)
  const {lib,refresh}=await start(client)
  const pending=await lib.command('memory.propose',{scopeId,text:'个人习惯应使用短句'}) as MemoryView
  const rejected=await lib.command('memory.propose',{scopeId,text:'不再需要的建议'}) as MemoryView
  const changed=await lib.command('memory.propose',{scopeId,text:'需复核的建议'}) as MemoryView
  const approved=await lib.command('memory.save',{scopeId,text:'原审批意见'}) as MemoryView
  assert.equal(pending.confirmed,false)
  const before=(await client.syncPrivate()).length
  const confirmed=await lib.command('memory.confirm',{...pending},true) as MemoryView
  assert.equal(confirmed.confirmed,true)
  assert.deepEqual(await lib.search(scopeId,'短句'),[confirmed.text])
  const beforeReject = lib.basis(scopeId)
  const reject={id:rejected.id,version:rejected.version,requestId:'offline-reject'}
  const deleted=await lib.command('memory.delete',reject,true)
  assert.deepEqual(await lib.command('memory.delete',reject,true),deleted)
  assert.equal(lib.basis(scopeId),beforeReject)
  const candidate=await lib.command('memory.save',{...changed,text:'不要发送的本机提议'},true) as MemoryView
  assert.deepEqual(await lib.command('memory.delete',{...candidate},true),
    {id:candidate.id,version:candidate.version+1,deleted:true})
  const edit=await lib.command('memory.save',{...approved,text:'不要发送的本机审批稿'},true) as MemoryView
  await lib.command('memory.delete',{...edit},true)
  const fresh={scopeId,text:'不要发送的新增记忆',requestId:'offline-create-erase'}
  const head=await lib.command('memory.save',fresh,true) as MemoryView
  const latest=await lib.command('memory.save',{...head,text:'不要发送的修订内容'},true) as MemoryView
  const erase={...latest,requestId:'erase-draft'}
  const removed=await lib.command('memory.delete',erase,true)
  assert.deepEqual(await lib.command('memory.delete',erase,true),removed)
  await assert.rejects(lib.command('memory.save',fresh,true))
  assert.deepEqual(lib.view(),[confirmed])
  assert.deepEqual(lib.outbox().map(item=>item.action),['save','reject','reject','delete'])
  assert.deepEqual(await lib.search(scopeId,'审批'),[])
  await assert.rejects(lib.command('memory.history',{id:approved.id},true))
  await refresh()
  assert.deepEqual(lib.view(),[confirmed])
  assert.deepEqual(lib.outbox(),[])
  const history=await client.syncPrivate()
  assert.equal(history.length,before+4)
  assert.doesNotMatch(JSON.stringify(history),/不要发送/)
})

test('离线授权只限本人，授权过期可看本机历史，设备被撤销后不补发',async t=>{
  const {device,advance}=fixture(t)
  const client=device('main'), peer=device('peer')
  const user=await client.register('记忆四',password)
  const scopeId=user.accountId
  const group=await client.call<ConversationView>('chat.create',{kind:'project',title:'测试项目'})
  const {lib,refresh}=await start(client)
  const personal=await lib.command('memory.save',{scopeId,text:'本人历史'}) as MemoryView
  const groupRow=await lib.command('memory.save',{scopeId:group.id,text:'群约定'}) as MemoryView
  for(const action of ['memory.history','memory.save','memory.delete','memory.confirm','memory.propose','memory.extract']) {
    await assert.rejects(lib.command(action,{...groupRow,text:'无权离线变更群记忆'},true),/无权/)
  }
  await assert.rejects(lib.command('memory.save',{scopeId:'other',text:'错账号'},true),/无权/)
  await assert.rejects(lib.command('memory.propose',{scopeId,text:'不可离线提议'},true),/无权/)
  await lib.command('memory.save',{scopeId,text:'撤销前的离线修改'},true)
  advance(6_000)
  assert.equal(client.canAskOffline(),false)
  await assert.rejects(lib.command('memory.delete',{...personal},true),/离线授权已过期/)
  assert.deepEqual(await lib.command('memory.history',{id:personal.id},true),[personal])
  await peer.login(user.username,password)
  await peer.unlockHistory(user.recoveryKey!)
  const entries=(await peer.syncPrivate()).length
  await peer.call('auth.revokeDevice',{deviceId:'main'})
  await assert.rejects(refresh(),/REVOKED/)
  assert.throws(()=>lib.view())
  await assert.rejects(lib.command('memory.history',{id:personal.id},true))
  assert.equal((await peer.syncPrivate()).length,entries)
})

test('发送未送达时须先重新核对，不能让常规历史队列抢先重发冲突稿',async t=>{
  const {device,cloud}=fixture(t)
  let drop=false
  let attempts=0
  let queuedId=''
  const a=device('local',async(action,input,token)=>{
    if(action==='chat.archiveHistory' && drop) {
      queuedId=String(input.clientId)
      attempts++
      throw new Error('NETWORK')
    }
    return cloud.call(action,input,token)
  })
  const user=await a.register('记忆五',password)
  const left=await start(a)
  const first=await left.lib.command('memory.save',{scopeId:user.accountId,text:'原始背景'}) as MemoryView
  const b=device('remote')
  await b.login(user.username,password)
  await b.unlockHistory(user.recoveryKey!)
  const right=await start(b)
  await left.lib.command('memory.save',{...first,text:'本机的修改'},true)
  drop=true
  await left.refresh()
  assert.equal(attempts,1)
  assert.equal(left.lib.outbox()[0].status,'pending')
  await assert.rejects(a.sendQueued(queuedId),/SYNC_PRIVATE_RECHECK_REQUIRED/)
  const remote=await right.lib.command('memory.save',{...first,text:'其他设备的修改'})
  await left.refresh()
  await left.refresh()
  assert.equal(attempts,1)
  const [conflict]=left.lib.outbox()
  assert.equal(conflict.status,'conflict')
  assert.deepEqual(left.lib.view(),[remote])
  await left.lib.command('memory.discard',{id:conflict.id})
  drop=false
  await left.refresh()
  assert.equal((await b.syncPrivate()).length,2)
  assert.deepEqual(left.lib.outbox(),[])
})

test('断网和丢失回执重试原加密信封，不重复入库',async t=>{
  const {device,cloud}=fixture(t)
  const wires:unknown[]=[]
  const client=device('main',async(action,input,token)=>{
    if(action==='chat.archiveHistory'){
      wires.push(input)
      if(wires.length===1)throw new Error('NETWORK')
      if(wires.length===2){
        await cloud.call(action,input,token)
        throw new Error('NETWORK')
      }
    }
    return cloud.call(action,input,token)
  })
  const {accountId:scopeId}=await client.register('记忆六',password)
  const {lib,refresh}=await start(client)
  const draft=await lib.command('memory.save',{scopeId,text:'弱网草稿'},true)
  await refresh()
  assert.equal(wires.length,1)
  await refresh()
  assert.equal(wires.length,2)
  assert.deepEqual(wires[0],wires[1])
  assert.equal(lib.outbox().length,1)
  await refresh()
  await refresh()
  assert.equal(wires.length,2)
  assert.deepEqual(lib.outbox(),[])
  assert.deepEqual(lib.view(),[draft])
  assert.equal((await client.syncPrivate()).length,1)
})

test('云端在校验后抢先提交同号新版本时，后续离线修改不能继承他人底稿', async t => {
  const {device,cloud}=fixture(t)
  let duringUpload: (() => Promise<void>) | undefined
  const client=device('left',async(action,input,token)=>{
    if(action==='chat.archiveHistory' && duringUpload) {
      const complete=duringUpload
      duringUpload=undefined
      await complete()
    }
    return cloud.call(action,input,token)
  })
  const user=await client.register('记忆七',password)
  const left=await start(client)
  const original=await left.lib.command('memory.save',{scopeId:user.accountId,text:'初稿'}) as MemoryView
  const peer=device('right')
  await peer.login(user.username,password)
  await peer.unlockHistory(user.recoveryKey!)
  const right=await start(peer)
  const first=await left.lib.command('memory.save',{...original,text:'本机第二版'},true) as MemoryView
  const speculativeBasis=left.lib.basis(user.accountId)
  await left.lib.command('memory.save',{...first,text:'本机第三版'},true)
  duringUpload=async()=>{ await right.lib.command('memory.save',{...original,text:'远端第二版'}) }
  await left.refresh()
  await right.refresh()
  assert.equal(left.lib.view()[0].text,'远端第二版')
  assert.equal(left.lib.view()[0].version,2)
  assert.deepEqual(left.lib.view(),right.lib.view())
  assert.notEqual(left.lib.basis(user.accountId),speculativeBasis)
  assert.equal(left.lib.basis(user.accountId),right.lib.basis(user.accountId))
  assert.deepEqual(left.lib.outbox().map(item=>item.status),['conflict','conflict'])
  assert.doesNotMatch(JSON.stringify(await peer.syncPrivate()),/本机第三版/)
})

test('已投递但回执丢失的编辑先核实原身份，只合并之后的未发送修改',async t=>{
  const {device,cloud}=fixture(t)
  let lose=false
  const client=device('lost',async(action,input,token)=>{
    const result=await cloud.call(action,input,token)
    if(action==='chat.archiveHistory'&&lose) { lose=false; throw new Error('NETWORK') }
    return result
  })
  const {accountId:scopeId}=await client.register('记忆八',password)
  const {lib,refresh}=await start(client)
  const initial=await lib.command('memory.save',{scopeId,text:'第一版资料'}) as MemoryView
  const sent=await lib.command('memory.save',{...initial,text:'已投递原稿'},true) as MemoryView
  lose=true
  await refresh()
  assert.equal(lib.outbox().length,1)
  const latest=await lib.command('memory.save',{...sent,text:'不能补传的后续修改'},true) as MemoryView
  await lib.command('memory.delete',{...latest},true)
  assert.deepEqual(lib.view(),[])
  assert.deepEqual(lib.outbox().map(item=>item.action),['save','delete'])
  await refresh()
  assert.deepEqual(lib.view(),[])
  assert.deepEqual(lib.outbox(),[])
  const history=await client.syncPrivate()
  assert.equal(history.length,3)
  assert.doesNotMatch(JSON.stringify(history),/不能补传的后续修改/)
})

test('修改提议在离线确认后再删除，只撤回对应的原已确认记忆',async t=>{
  const {device}=fixture(t)
  const client=device('first')
  const {accountId:scopeId}=await client.register('记忆九',password)
  const {lib,refresh}=await start(client)
  const original=await lib.command('memory.save',{scopeId,text:'每周复盘'}) as MemoryView
  const suggestion=await lib.command('memory.propose',{...original,text:'每月复盘'}) as MemoryView
  const edit=await lib.command('memory.save',{...suggestion,text:'从未发送的复盘稿'},true) as MemoryView
  assert.equal(edit.id,original.id)
  const erase={...edit,requestId:'remove-amended'}
  const receipt=await lib.command('memory.delete',erase,true)
  assert.deepEqual(receipt,{id:edit.id,version:edit.version+1,deleted:true})
  assert.deepEqual(lib.view(),[])
  await refresh()
  assert.deepEqual(lib.view(),[])
  assert.deepEqual(lib.outbox(),[])
  assert.deepEqual(await lib.command('memory.delete',erase),receipt)
  assert.doesNotMatch(JSON.stringify(await client.syncPrivate()),/从未发送的复盘稿/)
})
