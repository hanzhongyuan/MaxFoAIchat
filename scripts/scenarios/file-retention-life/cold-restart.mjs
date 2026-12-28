// Real process boundary: no account database, Session, object cache or renderer is reused by the recipient.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createCloud, listenCloud, createCloudClient } from '../../../src/cloud/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { Session } from '../../../src/host/session.ts'
import { installation } from '../../../src/host/config.ts'
import { fingerprint, writeNew } from '../../review/bridge.ts'

const base = resolve(import.meta.dirname,'../../../artifacts/file-retention-life')
const attachment = text => ({ name:'花园值日表.txt',base64:Buffer.from(text).toString('base64') })
const versions = [attachment('第一版，周二上午给薄荷浇水。'),attachment('第二版，改在周三上午给薄荷浇水。')]
const call = (session,action,input={})=>session.call(action,{requestId:randomUUID(),...input})
async function child({home,now,identity}) {
  assert.equal(realpathSync.native(home),home)
  assert.ok(home.startsWith(join(base,'cold-tmp-')))
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = home
  delete process.env.MAXFO_VECTORS_FILE
  Date.now=()=>now
  const db=new SqliteStore(join(home,'server.sqlite'))
  const service=createCloud(db,{files:{objectRoot:join(home,'objects')}})
  const files=[]
  const listener=await listenCloud({...service,async call(action,input,token){
    if (action.startsWith('files.')) files.push({action,id:input.id,messageId:input.messageId})
    return service.call(action,input,token)
  }},{host:'127.0.0.1',port:0})
  const fetchLocal=globalThis.fetch
  globalThis.fetch=(url,...args)=>{
    assert.equal(new URL(url).origin,listener.url)
    return fetchLocal(url,...args)
  }
  const hosts=[]
  const make=name=>{
    const config=installation(join(home,name),'remote',randomBytes(32).toString('base64'))
    config.modelPort={fetch:async()=>assert.fail('普通群文件不应触发模型')}
    const host=new Session(config,createCloudClient(listener.url))
    hosts.push(host)
    return host
  }
  try {
    if (!identity) {
      const owner=make('original-owner'),member=make('original-member')
      const ownerLogin={username:'花园班长',password:randomUUID()}
      const memberLogin={username:'花园搭档',password:randomUUID()}
      const a=await call(owner,'register',ownerLogin)
      const b=await call(member,'register',memberLogin)
      await call(owner,'friend.request',{username:memberLogin.username})
      const invite=(await call(member,'state')).data.requests.find(r=>r.from.accountId===a.data.session.accountId)
      await call(member,'friend.respond',{requestId:invite.id,accept:true})
      const accountId=b.data.session.accountId
      const conversationId=(await call(owner,'create',{kind:'group',title:'花园值日群',memberIds:[accountId]})).data.activeId
      const refs=[]
      for (const [i,attachment] of versions.entries()) {
        const text='请按第'+(i+1)+'版值日表安排浇水。'
        const sent=await call(owner,'send',{conversationId,text,attachment})
        const original=sent.data.messages.find(row=>row.text===text)
        assert.ok(original?.attachment?.id)
        refs.push({id:original.attachment.id,messageId:original.id,text})
      }
      assert.notEqual(refs[0].id,refs[1].id)
      assert.equal(files.filter(f=>f.action==='files.complete').length,2)
      return {ownerLogin,memberLogin,accountId,ownerKey:a.result.recoveryKey,memberKey:b.result.recoveryKey,conversationId,refs}
    }
    const {ownerLogin,memberLogin,ownerKey,memberKey,conversationId,accountId,refs}=identity
    const owner=make('fresh-owner'),member=make('fresh-member')
    for (const [host,credentials,recoveryKey] of [[owner,ownerLogin,ownerKey],[member,memberLogin,memberKey]]) {
      assert.equal((await call(host,'login',credentials)).data.session.locked,true)
      await call(host,'unlock',{recoveryKey})
      await call(host,'open',{conversationId})
    }
    const state=(await call(member,'open',{conversationId})).data
    const list=(await call(member,'restore.inventory')).result
    assert.equal(list.items.length,2)
    assert.deepEqual(files.filter(f=>f.action==='files.get'),[])
    const evidence=[]
    const download=ref=>call(member,'attachment.download',{conversationId,id:ref.id})
    for (const i of [1,0]) {
      const ref=refs[i]
      const original=state.messages.find(row=>row.id===ref.messageId)
      assert.equal(original?.text,ref.text)
      assert.equal(original?.attachment?.id,ref.id)
      assert.equal(list.items.find(r=>r.id===ref.id)?.status,'downloadable')
      const obtained=(await download(ref)).result
      assert.deepEqual(obtained,versions[i])
      assert.ok(files.some(f=>f.action==='files.get' && f.id===ref.id && f.messageId===ref.messageId))
      evidence.push({version:i+1,filename:obtained.name,sha256:fingerprint(Buffer.from(obtained.base64,'base64')),
        originalMessageAndObjectMatch:true})
    }
    const cached=(await call(member,'restore.inventory')).result
    assert.ok(cached.items.length===2 && cached.items.every(r=>r.status==='verified'))
    await call(owner,'group.member',{conversationId,accountId,remove:true})
    const after=(await call(member,'state')).data
    let rejection
    try { await download(refs[0]) } catch (error) { rejection=error.message }
    assert.ok(rejection)
    const reads=files.filter(row=>row.action==='files.get').length
    assert.equal(reads,2)
    return {elapsedDays:365,downloadOrder:evidence,recordsOnFreshDevice:list.items.length,cacheVerified:2,
      fileReadRequests:reads,afterRemoval:rejection,groupVisibleAfterRemoval:after.conversations.some(row=>row.id===conversationId)}
  } finally {
    for (const host of hosts) await host.close()
    await listener.close()
    db.close()
  }
}

if (process.argv[2]==='worker') {
  const answer=await child(JSON.parse(readFileSync(0,'utf8')))
  process.stdout.write(JSON.stringify(answer))
} else {
  mkdirSync(base,{recursive:true})
  assert.equal(realpathSync.native(base),base)
  const privateDir=mkdtempDisposableSync(join(base,'cold-tmp-'))
  const out=mkdtempSync(join(base,'cold-'))
  const now=Date.now()
  const run=(time,identity)=>{
    const proc=spawnSync(process.execPath,[import.meta.filename,'worker'],{windowsHide:true,timeout:100000,
      encoding:'utf8',input:JSON.stringify({home:privateDir.path,now:time,identity})})
    if (proc.error) throw proc.error
    if (proc.status!==0) throw Error(proc.stderr.slice(-1500))
    return JSON.parse(proc.stdout)
  }
  try {
    const seed=run(now)
    const result=run(now+365*86400000,seed)
    const evidence={complete:true,script:fingerprint(readFileSync(import.meta.filename)),node:process.version,
      timestamp:new Date().toISOString(),clock:'Date.now in two separate Node processes, 365 simulated days apart',
      mode:'localhost HTTP and WebSocket, disk SQLite and file objects, 4 independent Session installations',
      ...result}
    writeNew(join(out,'evidence.json'),evidence)
    console.log(out,evidence)
  } finally { privateDir.remove() }
}
