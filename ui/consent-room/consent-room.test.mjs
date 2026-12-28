/** Local renderer only. Both dialogs use the production collaboration component. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { Rooms } from '../../src/host/rooms.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const entry = `
  import { createApp, h, nextTick, shallowRef } from 'vue'
  import InboxSheet from '/ui/components/InboxSheet.vue'
  import Collaborations from '/ui/components/Collaborations.vue'
  import { key } from '/ui/desk.ts'
  import '/ui/style.css'
  let app
  const state = shallowRef()
  window.calls = []
  window.show = async ({data,chat,refresh}) => {
    if (!refresh) app?.unmount()
    state.value = data
    if (!refresh) {
      app = createApp({render:()=>chat ? h(Collaborations,{chat}) : h(InboxSheet,{which:'pending'})})
      const command = async (action,input) => window.calls.push([action,input])
      app.provide(key,{state,me:data.session.accountId,command}).mount('#app')
    }
    await nextTick()
  }
`
async function render(t) {
  const {output} = await build({root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,
    plugins:[vue(),{name:'consent-room',resolveId(id){if(id==='consent')return id},
      load(id){if(id==='consent')return entry}}],logLevel:'error',
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'consent',output:{inlineDynamicImports:true}}}})
  const executablePath = process.env.MAXFO_TEST_BROWSER
  let browser
  const errors = []
  for(const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({channel,executablePath,headless:true}); break }
    catch(e) { errors.push(e) }
  }
  if(!browser) throw new AggregateError(errors)
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:320,height:660},locale:'zh-CN',offline:true})
  page.on('pageerror',error=>assert.fail(error.message))
  await page.route('**/*',route=>route.abort())
  await page.setContent('<!doctype html><meta charset="utf-8"><div id="app"></div>')
  await page.addStyleTag({content:output.find(o=>o.fileName.endsWith('.css')).source})
  await page.addScriptTag({type:'module',content:output.find(o=>o.type==='chunk').code})
  await page.waitForFunction(()=>typeof window.show==='function')
  return page
}

const first = {id:'4f1928be-42ff-4123-89a6-3240cd2db881',conversationId:'room-A',requesterId:'requester',
  ownerId:'peer',payerId:'peer',agentId:'agent',taskId:'盘点-01',duration:'once',modelId:'本机',materialVersion:'v1',
  createdAt:1,expiresAt:Date.now()+600_000,status:'pending',
  approvals:{invite:true,memoryHistory:true,materials:true,cooperate:false,payment:false}}
const second = {...first,id:'4f1928be-42ff-4a68-89a6-3240cd2db881',conversationId:'room-B',createdAt:2}
const a = {id:first.conversationId,parentId:'project-A',kind:'task',ownerId:'requester',title:'西区复核',
  memberIds:['requester'],agentIds:[],members:[{accountId:'requester',username:'成员甲'}],lastText:'私密原文'}
const b = {...a,id:second.conversationId,parentId:'project-B'}
const incoming = {session:{accountId:'peer',username:'审批人',locked:false},online:true,todos:[],outbox:[],
  friends:[{accountId:'requester',username:'群主'}],agents:[{id:'agent',ownerId:'peer',ownerName:'审批人',name:'禾苗'}],
  conversations:[],projects:[],collaborations:[first,second]}

test('本人席位失效时只投影本人状态，不附带失效成员清单', t=>{
  const store = new SqliteStore()
  t.after(()=>store.close())
  const client = {store,session:{accountId:'requester'},latest:()=>undefined}
  const rooms = new Rooms(client,{conversations:[]},Buffer.alloc(32))
  const stale = rooms.view({...a,staleMemberIds:['requester','other']})
  assert.equal(stale.viewerMembershipStale,true)
  assert.equal('staleMemberIds' in stale,false)
  assert.equal(rooms.view({...a,staleMemberIds:['other']}).viewerMembershipStale,undefined)
})

test('同名同码跨项目，申请编号贯穿待办、付款、协作和群历史，失权即隐藏群名',async t=>{
  const page = await render(t)
  const show = (data,chat,refresh=false)=>page.evaluate(input=>window.show(input),{data,chat,refresh})
  const rows = page.getByRole('article')
  const card = rows.filter({hasText:first.id})
  const text = ()=>page.locator('body').innerText()
  const project = (room,title)=>({conversationId:room.id,tasks:[{id:first.taskId,title}]})
  const owner = {...incoming,session:{...incoming.session,accountId:'requester'},conversations:[a,b],
    projects:[project(b,'乙项目任务'),project(a,'甲项目任务')]}
  await show(owner)
  assert.equal(await rows.count(),2)
  assert.match(await card.innerText(),/甲项目任务.*西区复核/s)
  assert.match(await rows.filter({hasText:second.id}).innerText(),/乙项目任务.*西区复核/s)
  const stale = {...owner,conversations:[{...a,viewerMembershipStale:true}],projects:[{
    ...owner.projects[1],invitations:[{id:first.id,status:'pending'}]}]}
  await show(stale,undefined,true)
  assert.doesNotMatch(await text(),/西区复核|甲项目任务|已发布推荐/)
  const payer = {...incoming,session:{...incoming.session,accountId:'payer'},
    collaborations:[{...first,payerId:'payer'}],conversations:[a],projects:owner.projects}
  await show(payer)
  assert.equal(await card.getByRole('checkbox').count(),1)
  assert.equal(await card.getByRole('checkbox',{name:/承担调用费用/}).count(),1)
  assert.doesNotMatch(await text(),/西区复核|甲项目任务|成员甲|私密原文/)
  await show({...payer,conversations:[{...a,memberIds:['requester','payer']}]},undefined,true)
  assert.match(await card.innerText(),/西区复核/)
  assert.doesNotMatch(await text(),/甲项目任务|成员甲|私密原文/)
  await show({...payer,session:{...payer.session,accountId:'outsider'}})
  assert.equal(await rows.count(),0)
  await show(incoming)
  assert.equal(await rows.count(),2)
  assert.match(await card.innerText(),/盘点-01.*群名不可见/s)
  assert.ok(await page.locator('.sheet-body').evaluate(el=>el.scrollWidth<=el.clientWidth))
  for(const check of await card.getByRole('checkbox').all()) await check.check()
  await card.getByRole('button',{name:'确认所选授权'}).click()
  assert.deepEqual(await page.evaluate(()=>window.calls),[['collaboration.authorize',
    {id:first.id,approvals:{cooperate:true,payment:true}}]])
  const delegated = {...a,memberIds:['requester','peer'],agentIds:['agent'],asAgentId:'agent'}
  const active = {...first,status:'active'}
  const granted = {...incoming,conversations:[delegated],projects:owner.projects,collaborations:[active,second]}
  await show(granted,undefined,true)
  assert.match(await card.innerText(),/西区复核/)
  assert.doesNotMatch(await text(),/成员甲|私密原文|甲项目任务|乙项目任务|project-A|room-A/)
  for(const patch of [{online:false},{conversations:[]},{conversations:[a]},
    {conversations:[{...delegated,viewerMembershipStale:true}]},{conversations:[{...delegated,asAgentId:'other'}]},
    {collaborations:[{...active,expiresAt:1}]},{collaborations:[{...active,status:'revoked'}]},
    {session:{...incoming.session,locked:true}},{session:{...incoming.session,accountId:'stranger'}}]) {
    await show({...granted,...patch},undefined,true)
    assert.doesNotMatch(await text(),/西区复核|成员甲|私密原文|甲项目任务|乙项目任务/)
  }
  const history = {...owner,collaborations:[{...first,status:'finished'},{...second,status:'revoked'}]}
  await show(history)
  assert.equal(await rows.count(),0)
  await show(history,a)
  assert.equal(await rows.count(),1)
  assert.match(await card.innerText(),/已结束.*西区复核/s)
  await show({...history,conversations:[b]},a,true)
  assert.doesNotMatch(await text(),/西区复核|甲项目任务|乙项目任务/)
  assert.match(await card.innerText(),/群名不可见/)
  await show(history,b)
  assert.match(await rows.innerText(),/已撤销.*乙项目任务/s)
})
