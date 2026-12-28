import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ChatAgent } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { customizationOf } from '../src/shared/customization.ts'

test('推荐的等待时长只在单独确认时确定，重启后按原送达时间和五项授权核验', async t => {
  const start = Date.now()
  t.mock.timers.enable({apis:['Date'], now:start})
  const dir = mkdtempDisposableSync(join(tmpdir(),'invite-wait-'))
  const config = installation(dir.path,'embedded')
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const attempts:string[] = []
  const connect = () => new Session(config, {...cloud, call:async (action,input,token) => {
    if (action==='chat.activate') attempts.push(String(input.id))
    return cloud.call(action,input,token)
  }})
  let host = connect()
  const peer = new SyncClient({deviceId:'peer', masterKey:randomBytes(32), call:cloud.call, openStore:()=>new SqliteStore()})
  t.after(async () => {
    await host.close()
    peer.expire()
    db.close()
    dir.remove()
  })
  const credentials = {username:'推荐小组负责人',password:randomUUID()}
  const me = (await host.call('register',credentials)).data.session!
  const guest = await peer.register('来宾',randomUUID())
  const request = (await host.call('friend.request',{username:guest.username})).data.requests[0]
  await peer.call('chat.respond',{requestId:request.id,accept:true})
  const agent = await peer.call<ChatAgent>('chat.createAgent',{name:'小悠',role:'校订',shared:true})
  const parentId = (await host.call('create',{kind:'project',title:'译文校订'})).data.activeId!
  async function offer(taskId:string, cooperate:boolean) {
    const conversationId = (await host.call('create',{kind:'task',parentId,title:taskId})).data.activeId!
    const {data} = await host.call('collaboration.request',{
      conversationId,taskId,payerId:me.accountId,agentId:agent.id,modelId:'测试模型',
      materialVersion:'样稿1',expiresAt:start+7_200_000,
    })
    const id = data.collaborations.find(g=>g.conversationId===conversationId)!.id
    await host.call('collaboration.authorize',{id,approvals:{invite:true,memoryHistory:true,materials:true,payment:true}})
    if (cooperate) await peer.call('chat.authorize',{id,approvals:{cooperate:true}})
    return {id,conversationId,confirmed:true,autoInvite:true}
  }
  const setWait = async (inviteWaitMinutes:number) => {
    const {settings} = (await host.call('state',{})).data
    const saved = await host.call('settings.save',{settings:{...settings,customization:{inviteWaitMinutes}}})
    assert.equal(customizationOf(saved.data.settings).inviteWaitMinutes,inviteWaitMinutes)
  }
  const reopen = async (elapsed:number) => {
    await host.close()
    t.mock.timers.setTime(start+elapsed)
    host = connect()
    await host.call('login',credentials)
    for (let i=0; i<50 && !attempts.length; i++) await yieldToHost()
  }
  const original = await offer('等待授权',false)
  const longer = await offer('延后加入',true)
  const first = await host.call('invitation.recommend',original)
  const old = first.data.projects.find(p=>p.conversationId===original.conversationId)?.invitations?.[0]
  assert.equal(old?.dueAt,start+600_000)
  await setWait(35)
  // Omitting the field is the original ten-minute consent, never the current preference.
  await assert.rejects(host.call('invitation.recommend',longer),/等待时间已变化/)
  for (const inviteWaitMinutes of [9,35.5,1441,'35',null,34]) {
    await assert.rejects(host.call('invitation.recommend',{...longer,inviteWaitMinutes}),/单独确认|等待时间已变化/)
  }
  const {data} = await host.call('invitation.recommend',{...longer,inviteWaitMinutes:35})
  const published = data.projects.find(p=>p.conversationId===longer.conversationId)?.invitations?.[0]
  assert.equal(published?.inviteWaitMinutes,35)
  assert.equal(published?.publishedAt,start)
  assert.equal(published?.dueAt,start+35*60_000)
  assert.equal(data.messages.filter(m=>m.text.includes('发布满 35 分钟')).length,1)
  await setWait(10)
  const replay = await host.call('invitation.recommend',longer)
  assert.deepEqual(replay.data.projects.find(p=>p.conversationId===longer.conversationId)?.invitations?.[0],published)
  await reopen(35*60_000-1)
  assert.deepEqual(attempts,[])
  const before = (await host.call('state',{})).data
  assert.equal(before.projects.find(p=>p.conversationId===original.conversationId)?.invitations?.[0].dueAt,old.dueAt)
  assert.equal(before.projects.find(p=>p.conversationId===longer.conversationId)?.invitations?.[0].dueAt,published.dueAt)
  await reopen(35*60_000)
  assert.deepEqual(attempts,[longer.id])
  assert.deepEqual((await peer.refresh()).conversations.map(r=>r.id),[longer.conversationId])
})
