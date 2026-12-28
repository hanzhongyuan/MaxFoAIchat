/** node --test ui/outbox-review/outbox-review.test.mjs · in-memory renderer build, isolated host data */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { before, test } from 'node:test'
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
  const command = async (action,input) => { state.value = await window.submitReview(action,input) }
  const app = createApp({render:()=>h(InboxSheet,{which:'outbox',onClose:()=>app.unmount()})})
  window.refreshReview = data => {
    const first = !state.value
    state.value = data
    if (first) app.provide(key,{state,me:data.session.accountId,command,notify:()=>{}}).mount('#app')
  }
`
let script, style
before(async () => {
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'test-outbox',resolveId(id){if(id==='outbox-spec') return id},
      load(id){if(id==='outbox-spec') return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'outbox-spec',output:{inlineDynamicImports:true}}},
  })
  script = output.find(o=>o.type==='chunk').code
  style = output.find(o=>o.fileName.endsWith('.css')).source
})

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER,headless:true})
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (e) { failures.push(e) }
  }
  throw new AggregateError(failures,'需要 Chrome、Edge 或 MAXFO_TEST_BROWSER')
}

async function sheet(t,initial,dispatch) {
  const browser = await launch()
  const calls = [], errors = []
  t.after(async () => { await browser.close(); assert.deepEqual(errors,[]) })
  const page = await browser.newPage({viewport:{width:320,height:600},locale:'zh-CN'})
  page.setDefaultTimeout(10_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>route.abort())
  await page.setContent('<!doctype html><meta charset="utf-8"><div id="app"></div>')
  await page.exposeFunction('submitReview',(action,input)=>{
    calls.push([action,input])
    return dispatch(action,input)
  })
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>typeof window.refreshReview==='function')
  const refresh = data=>page.evaluate(value=>window.refreshReview(value),data)
  await refresh(initial)
  const dialog = page.getByRole('dialog',{name:'待发箱'})
  await dialog.waitFor()
  const button = name=>dialog.getByRole('button',{name,exact:true})
  const check = name=>dialog.getByRole('checkbox',{name})
  const fit = async ()=>assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer,label')]
    .every(el=>el.scrollWidth<=el.clientWidth)))
  return {dialog,button,check,calls,refresh,fit}
}

test('P14 · 同群同文、执行者同名，重连仅发送勾选项，普通消息不派工，指派沿用原执行者', {timeout:90_000},async t=>{
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  let offline = false
  const session = new Session(installation(join(dir.path,'owner'),'embedded'),{...cloud,async call(...args){
    if (offline) throw new Error('CLOUD_UNAVAILABLE')
    return cloud.call(...args)
  }})
  dir.defer(async ()=>{offline=false; await session.close(); db.close()})
  const call = async (action,input={})=>(await session.call(action,input)).data
  await call('register',{username:'待发核对',password:randomUUID()})
  const agent = async role=>{
    const state = await call('agent.create',{name:'小程',role,requestId:randomUUID()})
    return state.conversations.find(c=>c.id===state.activeId).agentIds[0]
  }
  const first = await agent('初校'), second = await agent('终校'), twin = await agent('初校')
  assert.notEqual(first,twin)
  const conversationId = (await call('create',{kind:'project',title:'月报',agentIds:[first,second,twin],requestId:randomUUID()})).activeId
  const text = '核对本期数据'
  const [plain,assigned,obsolete,other] = [randomUUID(),randomUUID(),randomUUID(),randomUUID()]
  offline = true
  await call('send',{conversationId,text,requestId:plain})
  await call('send',{conversationId,text,requestId:assigned,agentId:first})
  await call('send',{conversationId,text,requestId:obsolete,agentId:second})
  const queued = await call('send',{conversationId,text,requestId:other,agentId:twin})
  assert.equal(queued.online,false)
  const {dialog,button,check,calls,refresh,fit} = await sheet(t,queued,call)
  const message = check(/月报.*仅发消息.*核对本期数据/)
  const proofreader = id=>check(new RegExp('月报.*派给 小程 · 初校（'+id.slice(-8)+'）.*核对本期数据'))
  const work = proofreader(first)
  const duplicate = proofreader(twin)
  const drop = check(/月报.*派给 小程 · 终校.*核对本期数据/)
  await work.check()
  assert.ok(!await duplicate.isChecked())
  assert.ok(await button('发送所选（1）').isDisabled())
  await work.uncheck()
  offline = false
  const back = await call('open',{conversationId})
  await refresh(back)
  assert.equal(back.outbox.length,4)
  assert.equal(back.projects[0].tasks.length,0)
  assert.equal(await dialog.locator('input:checked').count(),0)
  await message.check()
  await work.check()
  await drop.check()
  await duplicate.check()
  assert.equal(await dialog.getByRole('status').innerText(),'含 3 条派工')
  await fit()
  await work.uncheck()
  await drop.uncheck()
  await duplicate.uncheck()
  assert.equal(await dialog.getByRole('status').innerText(),'含 0 条派工')
  await button('发送所选（1）').click()
  await message.waitFor({state:'hidden'})
  assert.equal((await call('state')).projects[0].tasks.length,0)
  await drop.check()
  await duplicate.check()
  await button('删除').click()
  assert.equal(await dialog.getByRole('status').innerText(),'删除所选的 2 条消息（含 2 条派工）？')
  await fit()
  await button('确认删除').click()
  await drop.waitFor({state:'hidden'})
  await duplicate.waitFor({state:'hidden'})
  await work.check()
  await button('发送所选（1）').click()
  // A progress notification can be in flight when the assignment receipt arrives.
  // Check the selected original and its task independently of the sheet's lifetime.
  await work.waitFor({state:'hidden'})
  assert.deepEqual(await dialog.getByRole('alert').allInnerTexts(),[])
  assert.equal(calls.length,4)
  assert.deepEqual(calls.filter(([action])=>action==='outbox.send'),[['outbox.send',{id:plain}],['outbox.send',{id:assigned}]])
  assert.deepEqual(calls.filter(([action])=>action==='outbox.delete').map(([,input])=>input.id).sort(),[obsolete,other].sort())
  const sent = await call('state')
  assert.deepEqual(sent.outbox.filter(r=>[plain,assigned,obsolete,other].includes(r.id)),[])
  const originals = sent.messages.filter(m=>m.mine && m.text===text)
  assert.equal(originals.length,2)
  const assignedMessage = originals.find(m=>m.assigneeId===first)
  assert.ok(assignedMessage)
  assert.deepEqual(sent.projects[0].tasks.map(t=>[t.sourceMessageId,t.assigneeId]),[[assignedMessage.id,first]])
})

test('P14 · 界面投影，外部执行者显示归属，失效指派可删除，核对中不可操作，批量发送逐条复查', {timeout:60_000},async t=>{
  const guest = {id:'guest-12345678',name:'小程',role:'校对',ownerId:'peer',ownerName:'小林',shared:true}
  const room = {id:'task',kind:'task',title:'复核',ownerId:'me',memberIds:['me','peer'],agentIds:[guest.id]}
  const grant = {conversationId:room.id,requesterId:'me',ownerId:'peer',agentId:guest.id,status:'active',expiresAt:Date.now()+120_000}
  const project = {conversationId:room.id,status:'active',control:{canRun:true,paused:false}}
  const row = {conversationId:room.id,text:'同一段正文',createdAt:Date.now(),status:'pending'}
  const data = {session:{accountId:'me'},online:true,todos:[],collaborations:[grant],agents:[guest],
    conversations:[room],projects:[project],outbox:[{...row,id:'plain'},{...row,id:'work',assigneeId:guest.id},
      {...row,id:'unknown',assigneeId:guest.id,status:'checking'}]}
  const {dialog,button,check,calls,refresh,fit} = await sheet(t,data,(action,input)=>{
    data.outbox = data.outbox.filter(r=>r.id!==input.id)
    grant.status = 'revoked'
    return data
  })
  assert.ok(await check(/派给 小程@小林.*核对中/).isDisabled())
  const plain = check(/仅发消息/)
  const work = check(/派给 小程@小林.*同一段正文$/)
  await work.check()
  await refresh({...data,outbox:[{...row,id:'work'}]})
  assert.equal(await dialog.locator('input:checked').count(),0,'原指派不得沿用勾选状态降为普通消息')
  const twin = {...guest,id:'other-12345678'}
  await refresh({...data,agents:[guest,twin],conversations:[{...room,agentIds:[guest.id,twin.id]}],
    outbox:[data.outbox[1],{...row,id:'other',assigneeId:twin.id}]})
  await check(/派给 小程@小林 · 校对（guest-12345678）/).waitFor()
  await check(/派给 小程@小林 · 校对（other-12345678）/).waitFor()
  await fit()
  await refresh(data)
  await plain.check()
  await work.check()
  const submit = button('发送所选（2）')
  assert.ok(await submit.isEnabled())
  for (const patch of [{agents:[]},{agents:[{...guest,manager:true}]},{conversations:[{...room,agentIds:[]}]},
    {conversations:[{...room,ownerId:'peer'}]},{projects:[{...project,control:{canRun:false}}]},
    {projects:[{...project,control:{canRun:true,holderId:'other'}}]},
    {projects:[{...project,status:'closed'}]},{collaborations:[{...grant,expiresAt:0}]}]) {
    await refresh({...data,...patch})
    assert.equal(await check(/仅发消息/).count(),1)
    assert.ok(await submit.isDisabled())
    assert.ok(await button('删除').isEnabled())
    await dialog.getByText(/暂不能发送/).waitFor()
  }
  assert.deepEqual(calls,[])
  await refresh(data)
  await submit.click()
  await dialog.getByRole('alert').filter({hasText:/已提交 1 条.*请重新核对剩余消息/}).waitFor()
  assert.deepEqual(calls,[['outbox.send',{id:'plain'}]])
  assert.ok(await button('发送所选（1）').isDisabled())
  await button('删除').click()
  await button('确认删除').click()
  await work.waitFor({state:'hidden'})
  assert.deepEqual(calls.at(-1),['outbox.delete',{id:'work'}])
  assert.equal(await dialog.getByRole('checkbox').count(),1)
  assert.ok(await check(/核对中/).isDisabled())
})

test('P14 · 离线编辑可取消，重连清除勾选，改派工需再次授权并手动选发', {timeout:90_000},async t=>{
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const released = []
  let offline = false
  const session = new Session(installation(join(dir.path,'owner'),'embedded'),{...cloud,async call(action,input,token){
    if (action==='chat.send' || action==='files.begin') released.push(action)
    if (offline) throw new Error('CLOUD_UNAVAILABLE')
    return cloud.call(action,input,token)
  }})
  dir.defer(async ()=>{offline=false; await session.close(); db.close()})
  const call = async (action,input={})=>(await session.call(action,input)).data
  await call('register',{username:'离线编辑',password:randomUUID()})
  const owner = await call('agent.create',{name:'小程',role:'复核',requestId:randomUUID()})
  const agentId = owner.agents.find(a=>a.role==='复核').id
  const conversationId = (await call('create',{kind:'project',title:'月报',agentIds:[agentId],requestId:randomUUID()})).activeId
  const plain = randomUUID(), assigned = randomUUID()
  offline = true
  await call('send',{conversationId,requestId:plain,text:'普通原文'})
  const queued = await call('send',{conversationId,requestId:assigned,text:'旧任务',agentId,attachment:{name:'依据.txt',base64:'YQ=='}})
  const {dialog,button,check,calls,refresh,fit} = await sheet(t,queued,call)
  const edit = text=>dialog.locator('.entry').filter({hasText:text}).getByRole('button',{name:'编辑'})
  const editor = dialog.getByRole('textbox',{name:'编辑待发消息'})
  const save = button('保存修改')
  await check(/普通原文/).check()
  await edit('普通原文').click()
  assert.equal(await editor.inputValue(),'普通原文')
  await editor.fill('准备取消')
  await button('取消编辑').click()
  assert.ok(await check(/普通原文/).isChecked())
  assert.deepEqual(calls,[])
  await edit('普通原文').click()
  await editor.fill('   ')
  assert.ok(await save.isDisabled())
  await editor.fill('普通修订')
  await save.click()
  await check(/普通修订/).waitFor()
  assert.equal(await dialog.locator('input:checked').count(),0)
  await check(/旧任务/).check()
  await edit('旧任务').click()
  await editor.fill('按新任务核对')
  const confirm = check(/重新授权.*小程/)
  assert.ok(await save.isDisabled())
  await confirm.check()
  await editor.fill('按新任务核对数据')
  assert.ok(!await confirm.isChecked())
  await confirm.check()
  await fit()
  offline = false
  await refresh(await call('open',{conversationId}))
  assert.equal(await editor.inputValue(),'按新任务核对数据')
  assert.ok(!await confirm.isChecked())
  assert.ok(await save.isDisabled())
  await confirm.check()
  await save.click()
  const work = check(/派给 小程.*按新任务核对数据.*依据.txt/)
  await work.waitFor()
  assert.deepEqual(calls,[['outbox.edit',{id:plain,text:'普通修订'}],
    ['outbox.edit',{id:assigned,text:'按新任务核对数据',confirmAssigneeId:agentId}]])
  assert.equal(await dialog.locator('input:checked').count(),0)
  assert.deepEqual(released,[])
  await work.check()
  await refresh(await call('state'))
  assert.ok(await work.isChecked(),'正常在线刷新保留本人勾选')
  await button('发送所选（1）').click()
  await work.waitFor({state:'hidden'})
  const sent = await call('state')
  assert.deepEqual(sent.outbox.map(m=>m.text),['普通修订'])
  assert.equal(released.filter(action=>action==='files.begin').length,1)
  const message = sent.messages.find(m=>m.mine && m.text==='按新任务核对数据')
  assert.deepEqual(sent.projects[0].tasks.map(t=>[t.sourceMessageId,t.assigneeId]),[[message.id,agentId]])
  await edit('普通修订').click()
  await editor.fill('保留我的修改')
  await refresh(await call('outbox.delete',{id:sent.outbox[0].id}))
  await dialog.getByRole('alert').filter({hasText:/消息或权限已变化/}).waitFor()
  assert.equal(await editor.inputValue(),'保留我的修改')
  assert.ok(await save.isDisabled())
})
