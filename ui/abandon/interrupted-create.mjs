/** Private child of abandon.test.mjs. Exit only this process at a real commit boundary. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const { home, owner, taskId } = JSON.parse(fs.readFileSync(0,'utf8'))
const db = new SqliteStore(join(home,'embedded','routing.sqlite'))
const service = createCloud(db,{files:{objectRoot:join(home,'embedded','vault')}})
const session = new Session(installation(home,'embedded'),service)
const call = async (action,input={}) => (await session.call(action,{requestId:randomUUID(),...input})).data
const initial = taskId==='first'
const user = await call(initial ? 'register' : 'login',owner)
let conversationId
if (initial) {
  const agent = await call('agent.create',{name:'小周',role:'撰稿'})
  const assigneeId = agent.agents[0].id
  const room = await call('create',{kind:'project',title:'交付核对',goal:'核对三份交付',agentIds:[assigneeId]})
  conversationId = room.activeId
  const steps = [
    {id:'first',title:'整理日报',assigneeId},
    {id:'second',title:'汇总周报',assigneeId},
    {id:'receipt',title:'编写月报',assigneeId},
  ]
  const tasks = data => data.projects.find(p=>p.conversationId===conversationId).tasks
  let data = await call('project.plan',{conversationId,steps})
  const deadline = Date.now()+20_000
  while (tasks(data).some(t=>t.status!=='submitted') && Date.now()<deadline) {
    await delay(80)
    data = await call('state')
  }
  for (const task of tasks(data)) {
    assert.equal(task.status,'submitted')
    await call('project.accept',{conversationId,taskId:task.id,version:task.version})
  }
  fs.writeFileSync(join(home,'fixture.json'),JSON.stringify({
    conversationId,ownerId:user.session.accountId,workspace:data.settings.workspace,
  }))
} else {
  conversationId = JSON.parse(fs.readFileSync(join(home,'fixture.json'),'utf8')).conversationId
  await call('open',{conversationId})
}
const requestId = 'publish-'+taskId
const filename = taskId+'.md'
const state = await call('state')
const task = state.projects.find(p=>p.conversationId===conversationId).tasks.find(t=>t.id===taskId)
assert.equal(task.status,'accepted')
if (taskId==='receipt') {
  const write = SqliteStore.prototype.set
  SqliteStore.prototype.set = function(bucket,key,value) {
    if (bucket==='app.automation.commands' && key===JSON.stringify([conversationId,requestId])) process.exit(73)
    return write.call(this,bucket,key,value)
  }
} else {
  const link = fs.linkSync
  const root = fs.realpathSync.native(state.settings.workspace)
  fs.linkSync = (from,to) => {
    if (basename(to)===filename && fs.realpathSync.native(dirname(to))===root) process.exit(71)
    return link(from,to)
  }
  syncBuiltinESMExports()
}
await call('project.deliver',{conversationId,taskId,version:task.version,filename,requestId})
assert.fail('未在指定交付阶段中断')
