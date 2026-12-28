import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { SyncClient } from '../../../src/app/sync/index.ts'
import { createCloud } from '../../../src/cloud/index.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'

// Independent control. No browser, HTTP host, chat model, or actual payment.
const root = resolve(import.meta.dirname,'../../../artifacts/real-peer-journey')
mkdirSync(root,{ recursive:true })
assert.equal(realpathSync.native(root),root)
const dir = mkdtempSync(join(root,'api-'))
const path = join(dir,'api-only.json')
const db = new SqliteStore()
const cloud = createCloud(db)
const device = id => new SyncClient({ deviceId:id,masterKey:randomBytes(32),call:cloud.call,openStore:()=>new SqliteStore() })
const A = device('A'), B = device('B')
const evidence = { layer:'SyncClient → createCloud',script:createHash('sha256').update(readFileSync(import.meta.filename)).digest('hex'),
  snapshots:[] }
try {
  await A.register('对照甲', randomUUID())
  await B.register('对照乙', randomUUID())
  const friend = await A.call('chat.request',{ username:'对照乙' })
  await B.call('chat.respond',{ requestId:friend.id,accept:true })
  const bot = await B.call('chat.createAgent',{ name:'复核员',role:'校对',shared:true })
  const project = await A.call('chat.create',{ kind:'project',title:'馆藏清点' })
  const deadline = Date.now()+86400000
  const ids = []
  for(const title of ['东馆小组','北馆小组']){
    const room = await A.call('chat.create',{ kind:'task',title,parentId:project.id })
    const grant = await A.call('chat.requestCollaboration',{ conversationId:room.id,revision:room.revision,
      agentId:bot.id,taskId:'复核-01',materialVersion:'清点表-v1',modelId:'本地未调用',
      payerId:B.session.accountId,expiresAt:deadline,duration:'once',requestId:randomUUID() })
    await A.call('chat.authorize',{ id:grant.id,approvals:{ invite:true,memoryHistory:true,materials:true } })
    ids.push({ id:grant.id,title,room:room.id })
  }
  evidence.requests = ids
  const capture = async phase => {
    const { collaborations,conversations,links } = await B.refresh()
    const snapshot = { phase,links:links.length,rooms:conversations.map(({ id,title,asAgentId })=>({ id,title,asAgentId })),
      grants:collaborations.map(({id,conversationId,status,approvals,taskId,modelId,expiresAt,materialVersion})=>
        ({id,conversationId,status,approvals,taskId,modelId,expiresAt,materialVersion})) }
    evidence.snapshots.push(snapshot)
    return snapshot
  }
  await capture('申请中')
  await B.call('chat.authorize',{ id:ids[0].id,approvals:{ cooperate:true,payment:true } })
  await capture('只确认东馆')
  await A.call('chat.activate',{ id:ids[0].id })
  await capture('东馆生效')
  await A.call('chat.finish',{ id:ids[0].id })
  await capture('东馆结束')
  await B.call('chat.revoke',{ id:ids[1].id })
  await capture('北馆撤销')
  writeFileSync(path,JSON.stringify(evidence,null,2)+'\n',{ flag:'wx' })
  const result = JSON.parse(readFileSync(path,'utf8'))
  const {snapshots,requests} = result
  assert.equal(new Set(requests.map(r=>r.room)).size,2)
  assert.equal(new Set(requests.map(r=>r.id)).size,2)
  assert.deepEqual(snapshots.map(s=>s.rooms.map(r=>r.title)),[[],[],['东馆小组'],[],[]])
  assert.equal(snapshots[2].rooms[0].asAgentId,bot.id)
  assert.ok(snapshots.every(s=>s.links===0))
  const grants = index => snapshots.map(s=>s.grants.find(g=>g.id===requests[index].id))
  assert.deepEqual(grants(0).map(g=>g.status),['pending','pending','active','finished','finished'])
  assert.deepEqual(grants(1).map(g=>g.status),['pending','pending','pending','pending','revoked'])
  assert.ok(grants(1).every(g=>!g.approvals.payment && !g.approvals.cooperate))
  for(const key of ['expiresAt','materialVersion','modelId','taskId']) {
    assert.equal(grants(0)[0][key],grants(1)[0][key])
  }
  console.log(path,'两群同号，单独确认东馆，北馆未获协作或付款许可，AI 好友数始终为零')
} finally {
  A.expire()
  B.expire()
  db.close()
}
