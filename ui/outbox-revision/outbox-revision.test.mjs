/** node --test ui/outbox-revision/outbox-revision.test.mjs */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'

const entry = `
  import { createApp, h, shallowRef } from 'vue'
  import InboxSheet from '/ui/components/InboxSheet.vue'
  import { key } from '/ui/desk.ts'
  import '/ui/style.css'
  const state = shallowRef()
  const command = async (action,input) => { state.value = await window.dispatchItem(action,input) }
  const app = createApp({render:()=>h(InboxSheet,{which:'outbox',onClose:()=>app.unmount()})})
  window.updateInbox = data => {
    const first = !state.value
    state.value = data
    if (first) app.provide(key,{state,me:data.session.accountId,command,notify:()=>{}}).mount('#app')
  }
`

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER,headless:true})
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (e) { failures.push(e) }
  }
  throw new AggregateError(failures,'需要 Chrome、Edge 或 MAXFO_TEST_BROWSER')
}

async function render(dir,dispatch) {
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'test-revision',resolveId(id){if(id==='revision-spec') return id},
      load(id){if(id==='revision-spec') return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'revision-spec',output:{inlineDynamicImports:true}}},
  })
  const browser = await launch()
  const errors = []
  dir.defer(async ()=>{await browser.close(); assert.deepEqual(errors,[])})
  const page = await browser.newPage({viewport:{width:320,height:600},locale:'zh-CN'})
  page.setDefaultTimeout(10_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>route.abort())
  await page.setContent('<!doctype html><meta charset="utf-8"><div id="app"></div>')
  await page.exposeFunction('dispatchItem',dispatch)
  await page.addStyleTag({content:output.find(o=>o.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(o=>o.type==='chunk').code})
  await page.waitForFunction(()=>typeof window.updateInbox==='function')
  const update = data=>page.evaluate(value=>window.updateInbox(value),data)
  const dialog = page.getByRole('dialog',{name:'待发箱'})
  return {dialog,update}
}

test('P14 · 协作到期但原执行者仍在群，旧指派和普通附件都禁发可删，新消息可单独发', {timeout:90_000},async t=>{
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  dir.defer(()=>db.close())
  const service = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const calls = [], uploads = [], sends = []
  let offline = false
  const owner = new Session(installation(join(dir.path,'owner'),'embedded'),{...service,async call(action,input,token){
    if (offline) throw new Error('CLOUD_UNAVAILABLE')
    if (action.startsWith('files.')) uploads.push(action)
    if (action==='chat.send') sends.push(input.clientId)
    return service.call(action,input,token)
  }})
  dir.defer(async ()=>{offline=false; await owner.close()})
  const peer = new Session(installation(join(dir.path,'peer'),'embedded'),service)
  dir.defer(()=>peer.close())
  const use = session=>async (action,input={})=>(await session.call(action,{requestId:randomUUID(),...input})).data
  const call = use(owner), other = use(peer)
  const {dialog,update} = await render(dir,(action,input)=>{
    calls.push([action,input.id])
    return call(action,input)
  })

  const {session} = await call('register',{username:'待发箱群主',password:randomUUID()})
  const username = '待发箱协作者'
  await other('register',{username,password:randomUUID()})
  await call('friend.request',{username})
  const invite = (await other('state')).requests.find(r=>r.from.accountId===session.accountId)
  await other('friend.respond',{requestId:invite.id,accept:true})
  const agent = await call('agent.create',{name:'小程',role:'校对'})
  const agentId = agent.agents.find(a=>a.role==='校对').id
  const shared = await other('agent.create',{name:'小林',role:'翻译',shared:true})
  const guest = shared.agents.find(a=>a.role==='翻译').id
  const parentId = (await call('create',{kind:'project',title:'月报',agentIds:[agentId]})).activeId
  const conversationId = (await call('create',{kind:'task',title:'译文',parentId,agentIds:[agentId]})).activeId
  const expiresAt = Date.now()+120_000
  const grant = await call('collaboration.request',{conversationId,agentId:guest,taskId:'translation',
    materialVersion:'demo-v1',modelId:'演示助手',payerId:session.accountId,expiresAt})
  const id = grant.collaborations.find(g=>g.conversationId===conversationId).id
  await other('collaboration.authorize',{id,approvals:{cooperate:true}})
  await call('collaboration.authorize',{id,approvals:{invite:true,memoryHistory:true,materials:true,payment:true}})
  await call('collaboration.activate',{id})

  const plain = randomUUID(), assigned = randomUUID(), fresh = randomUUID()
  const original = {conversationId,text:'核对示例',attachment:{name:'示例.txt',base64:'YQ=='}}
  offline = true
  await call('send',{...original,requestId:plain})
  const queued = await call('send',{...original,requestId:assigned,agentId})
  assert.equal(queued.online,false)
  await update(queued)
  const button = name=>dialog.getByRole('button',{name,exact:true})
  const check = name=>dialog.getByRole('checkbox',{name})
  const work = check(/派给 小程.*核对示例.*示例.txt/)
  const old = check(/仅发消息.*核对示例.*示例.txt/)
  await work.check()
  assert.ok(await button('发送所选（1）').isDisabled())
  await button('删除').click()
  assert.ok(await button('确认删除').isEnabled())
  offline = false
  const back = await call('open',{conversationId})
  await update(back)
  assert.ok(!await work.isChecked(),'重连后由本人重新勾选')
  assert.equal(await button('确认删除').count(),0)
  assert.ok(await button('发送所选（0）').isDisabled())
  await work.check()
  assert.ok(await button('发送所选（1）').isEnabled())

  // The assignee is unchanged. Only the approved audience for the original drafts expired.
  t.mock.method(Date,'now',()=>expiresAt)
  const expired = await call('open',{conversationId})
  const room = data=>data.conversations.find(c=>c.id===conversationId)
  assert.equal(expired.collaborations.find(g=>g.id===id).status,'revoked')
  assert.ok(room(expired).revision>room(back).revision)
  assert.ok(room(expired).agentIds.includes(agentId))
  assert.ok(!room(expired).agentIds.includes(guest))
  assert.deepEqual(expired.outbox.filter(m=>m.audienceChanged).map(m=>m.id).sort(),[assigned,plain].sort())
  await update(expired)
  assert.ok(await work.isChecked())
  assert.ok(await button('发送所选（1）').isDisabled())
  assert.ok(await button('删除').isEnabled())
  await work.uncheck()
  await old.check()
  assert.ok(await button('发送所选（1）').isDisabled())
  assert.equal(await dialog.locator('label').filter({hasText:/范围.*暂不能发送/}).count(),2)
  assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer,label')]
    .every(el=>el.scrollWidth<=el.clientWidth)))
  const current = await call('send',{conversationId,text:'新范围示例',queueOnly:true,requestId:fresh})
  await update(current)
  const recent = check(/仅发消息.*新范围示例/)
  await recent.check()
  assert.ok(await button('发送所选（2）').isDisabled())
  assert.deepEqual(calls,[])
  await old.uncheck()
  await button('发送所选（1）').click()
  await recent.waitFor({state:'hidden'})
  assert.deepEqual(calls,[['outbox.send',fresh]])
  await old.check()
  await work.check()
  await button('删除').click()
  await button('确认删除').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(calls.slice(1).sort(),[['outbox.delete',assigned],['outbox.delete',plain]].sort())
  assert.deepEqual(uploads,[])
  assert.deepEqual(sends.filter(key=>[plain,assigned,fresh].includes(key)),[fresh])
  const after = await call('open',{conversationId})
  assert.deepEqual(after.outbox,[])
  assert.deepEqual(after.projects.find(p=>p.conversationId===conversationId).tasks,[])
})
