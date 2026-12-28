/** node --test ui/project-receipts/project-receipts.test.mjs · real Tasks pane, isolated local browser */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { SyncClient } from '../../src/app/sync/index.ts'
import { createCloud } from '../../src/cloud/index.ts'
import { digest, installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'

const entry = `
  import { createApp, h, shallowRef } from 'vue'
  import { key } from '/ui/desk.ts'
  import Tasks from '/ui/components/Tasks.vue'
  import '/ui/style.css'
  const state = shallowRef()
  async function command(action,input={}) {
    const {data,result} = await window.dispatch(action,input)
    state.value = data
    return result
  }
  window.refresh = ()=>command('state')
  window.refresh().then(()=>{
    const app = createApp({render:()=>h(Tasks,{
      chat:state.value.conversations.find(c=>c.id===state.value.activeId),
      project:state.value.projects.find(p=>p.conversationId===state.value.activeId)
    })})
    window.notices = []
    app.provide(key,{state,command,me:state.value.session.accountId,notify:text=>window.notices.push(text)})
    app.mount('#app')
  })
`
let script, style
before(async()=>{
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'receipt-test',resolveId(id){if(id==='spec')return id},load(id){if(id==='spec')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'spec',output:{inlineDynamicImports:true}}}
  })
  script = output.find(o=>o.type==='chunk').code
  style = output.find(o=>o.fileName.endsWith('.css')).source
})
async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (e) { errors.push(e) }
  }
  throw new AggregateError(errors,'请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}
async function panel(t,dispatch) {
  const browser = await launch()
  const errors = [], calls = []
  t.after(async()=>{await browser.close();assert.deepEqual(errors,[])})
  const page = await browser.newPage({viewport:{width:320,height:620},locale:'zh-CN'})
  page.setDefaultTimeout(9000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    if (route.request().url()==='http://localhost/') {
      return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    }
    errors.push('意外网络请求')
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatch',(action,input)=>{
    if (action!=='state') calls.push({action,input})
    return dispatch(action,input)
  })
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  const dialog = page.getByRole('dialog',{name:'核对外部操作回执'})
  const button = name=>page.getByRole('button',{name,exact:true})
  const click = name=>button(name).click()
  return {page,calls,dialog,button,click,refresh:()=>page.evaluate(()=>window.refresh()),
    evidence:dialog.getByRole('textbox',{name:/原服务回单编号/}), save:button('登记回执'),
    consent:dialog.getByRole('checkbox',{name:/我已对照原回执/}),
    keyClosed:dialog.getByRole('checkbox',{name:/原服务已关闭该操作号/}),
    completed:dialog.getByRole('radio',{name:'原服务已完成'}), rejected:dialog.getByRole('radio',{name:'原服务已拒绝'})}
}

test('P13 · 恢复中的本机可对照新旧进度，取消、确认采纳与查看保留记录互不代替', {timeout:90_000},async t=>{
  const chat={id:'group',kind:'project',title:'报告',ownerId:'owner'}
  const control={canRun:false,paused:false,holderId:'device',reviewRecovery:true,label:'本机项目进度冲突'}
  const project={conversationId:chat.id,status:'active',control,tasks:[],events:[]}
  const data={session:{accountId:'owner',deviceId:'device'},devices:[],online:true,activeId:chat.id,conversations:[chat],projects:[project]}
  const task={id:'a',conversationId:chat.id,group:chat.title,title:'复核',status:'failed'}
  let canAdopt=false
  const {page,calls,click,button}=await panel(t,async(action,input)=>{
    if (action==='state')return {data}
    if (action==='control.preview')return {data,result:{
      expectedFence:3,headHash:'x',pending:0,schedules:[],tasks:[{...task,status:'submitted'},
        {...task,id:'b',title:'补充索引',status:'accepted'}],
      conflict:{token:'verified',localTasks:[task],canAdopt,...(!canAdopt&&{reason:'本机存在未决交付'})},
    }}
    if (action==='control.adoptProgress'){
      assert.equal(input.confirmed,true)
      assert.equal(input.token,'verified')
      assert.deepEqual(Object.keys(input).sort(),['confirmed','conversationId','requestId','token'])
      Object.assign(control,{reviewRecovery:false,canRun:true,hasSavedProgress:true,label:'本机调度'})
      return {data,result:control}
    }
    if(action==='control.savedProgress')return {data,result:[{savedAt:Date.now(),tasks:[{...task,text:'保留的原稿'}]}]}
    throw new Error('未确认时不能交接或发布')
  })
  await click('整个项目的调度')
  await click('核对两端进度')
  await page.getByText('本机存在未决交付').waitFor()
  assert.equal(await button('确认接管').count(),0)
  assert.equal(await button('保留本机记录并采用已同步进度').count(),0)
  assert.equal(await button('确认放弃本次接管').count(),1)
  await click('取消')
  assert.deepEqual(calls.map(c=>c.action),['control.preview'])
  canAdopt=true
  await click('核对两端进度')
  await page.getByText(/本机保留的任务 · 1/).waitFor()
  await page.getByText(/上次同步的在途任务 · 2/).waitFor()
  await page.getByText(/补充索引/).waitFor()
  await click('保留本机记录并采用已同步进度')
  await click('查看本机保留记录')
  await page.locator('summary').filter({hasText:'复核'}).click()
  await page.getByText('保留的原稿').waitFor()
  await click('返回调度')
  assert.deepEqual(calls.map(c=>c.action),['control.preview','control.preview','control.adoptProgress','control.savedProgress'])
})

test('P37 · 暂停和无调度权时只核对原回执，冲突、未决及权限变化不产生成功提示', {timeout:90_000},async t=>{
  const chat = {id:'group',kind:'project',title:'年报',ownerId:'owner'}
  const control = {canRun:false,paused:true,pending:true,holderId:'other',label:'项目已暂停'}
  const project = {conversationId:chat.id,status:'paused',control,tasks:[],events:[]}
  const data = {session:{accountId:'owner',deviceId:'device'},devices:[],online:true,activeId:chat.id,conversations:[chat],projects:[project]}
  const row = {conversationId:chat.id,decisionId:'d',operationId:'o',attemptId:'a',recipientId:'R',endpointId:'模拟服务',
    inputVersion:'v4',contentHash:digest('本地模拟正文'),releaseRevision:digest('本地放行'),releasedAt:Date.now()}
  let mode = 'conflict'
  const wait = Promise.withResolvers()
  const {page,calls,dialog,button,click,refresh,evidence,save,completed,consent} = await panel(t,async action=>{
    if (action==='state') return {data}
    if (action==='control.preview') return {data,result:{expectedFence:1,headHash:null,pending:1,tasks:[],schedules:[]}}
    if (action==='projectReceipt.list') return {data,result:[mode==='foreign'?{...row,conversationId:'other'}:row]}
    if (action==='projectReceipt.confirm') {
      if (mode==='conflict') { await wait.promise; throw new Error('原回执冲突，请核对原服务记录') }
      return {data,result:{decisionId:mode==='wrong'?'other':'d',result:'completed'}}
    }
    throw new Error('禁止其他操作')
  })
  await click('整个项目的调度')
  const entry = page.getByRole('button',{name:/核对外部回执/})
  assert.equal(await entry.count(),0,'暂停申请不能当作待核对回执')
  control.pendingReceipts = 1
  control.label = '项目已暂停。1 项外部操作待核对，不自动重发'
  await refresh()
  await entry.click()
  const fill = async()=>{
    await evidence.fill('模拟单号-9')
    await completed.check()
    await consent.check()
    assert.ok(await save.isEnabled())
  }
  await fill()
  await click('稍后核对')
  assert.deepEqual(calls,[{action:'projectReceipt.list',input:{conversationId:chat.id}}])
  await entry.click()
  assert.equal(await evidence.inputValue(),'')
  await fill()
  await save.click()
  assert.ok(await save.isDisabled())
  assert.ok(await button('稍后核对').isDisabled())
  wait.resolve()
  await dialog.getByRole('alert').filter({hasText:'原回执冲突'}).waitFor()
  await dialog.getByText(row.contentHash,{exact:true}).waitFor()
  assert.equal(await save.count(),0)
  for (const [failure,text] of [['wrong','未能核实登记结果'],['pending','原操作仍待核对'],['foreign','未取得完整的回执清单']]) {
    mode = failure
    await click('重新读取清单')
    if (failure!=='foreign') {
      assert.equal(await consent.isChecked(),false)
      await fill()
      await save.click()
    }
    await dialog.getByRole('alert').filter({hasText:text}).waitFor()
    assert.equal(await save.count(),0)
  }
  assert.deepEqual(await page.evaluate(()=>window.notices),[])
  assert.equal(calls.filter(c=>c.action==='projectReceipt.confirm').length,3)
  assert.ok(calls.every(c=>['projectReceipt.list','projectReceipt.confirm'].includes(c.action)))
  await click('稍后核对')
  await page.getByRole('dialog',{name:'项目调度'}).getByText(control.label,{exact:true}).waitFor()
  await click('本机接管')
  const warning = page.getByText(/1 项外部操作待核对，不会自动重发/)
  await warning.waitFor()
  mode = 'pending'
  await entry.click()
  await fill()
  control.pendingReceipts = 2
  await refresh()
  await dialog.getByRole('alert').filter({hasText:'待核对清单已变化'}).waitFor()
  assert.equal(await save.count(),0)
  await click('稍后核对')
  await warning.waitFor()
  assert.equal(calls.filter(c=>c.action==='projectReceipt.confirm').length,3)
  await entry.click()
  await dialog.waitFor()
  chat.asAgentId = 'delegate'
  await refresh()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await entry.count(),0)
  delete chat.asAgentId
  chat.ownerId = 'other'
  project.status = 'closed'
  await refresh()
  assert.equal(await entry.count(),0)
})

async function fixture(t,includeChild=true) {
  const dir = createUiTestDirectory(t)
  const config = installation(join(dir.path,'owner'),'embedded')
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const requests = [], receipts = []
  const call = async (action,input,token)=>{
    requests.push(action)
    if (action==='control.receipt') receipts.push(input)
    return cloud.call(action,input,token)
  }
  const client = new SyncClient({call,deviceId:config.deviceId,masterKey:config.master,
    openStore:key=>SqliteStore.forAccount(join(config.home,'accounts'),key)})
  const host = new Session(config,{...cloud,call})
  dir.defer(async()=>{await host.close();client.expire();db.close()})
  const owner = {username:'回单核对',password:randomUUID()}
  await client.register(owner.username,owner.password)
  const agent = await client.call('chat.createAgent',{requestId:randomUUID(),name:'小程',role:'核对',shared:false})
  const create = (title,parentId)=>client.call('chat.create',{requestId:randomUUID(),kind:parentId?'task':'project',
    title,memberIds:[],agentIds:[agent.id],...(parentId && {parentId})})
  const root = await create('年报')
  const child = await create('译文',root.id)
  async function release(group) {
    const projectId = group.id
    const state = await client.call('control.acquire',{projectId,confirmed:true,expectedFence:0,requestId:randomUUID()})
    const op = {
      projectId,expectedRevision:state.revision,fence:state.fence,actorDeviceId:config.deviceId,
      approvalId:randomUUID(),decisionId:'same-decision-in-each-group',operationId:randomUUID(),
      effectId:randomUUID(),attemptId:randomUUID(),expiresAt:Date.now()+180_000,
      confirmed:true,recoverable:true,objectId:'draft',action:'send',purpose:'report',
      recipientId:'接收方-'+group.title,endpointId:'模拟服务',inputVersion:'v4',
      contentHash:digest('本地模拟正文'+group.title),parametersHash:digest('本地模拟参数'),
    }
    await client.call('control.approve',op)
    await client.call('control.prepare',op)
    assert.equal((await client.call('control.release',op)).maySend,true)
    return op
  }
  const first = await release(root)
  const second = includeChild ? await release(child) : undefined
  await client.logout()
  await host.call('login',owner)
  await host.call('open',{conversationId:root.id})
  return {root,child,first,second,host,requests,receipts}
}

test('P37 · 浏览器通过实际工作台逐笔核对大群与小群回执，结项后仅保留核对入口', {timeout:120_000},async t=>{
  const {root,child,first,second,host,requests,receipts} = await fixture(t)
  const room = {conversationId:root.id}
  const project = async()=>(await host.call('state',{})).data.projects.find(p=>p.conversationId===root.id)
  assert.equal((await project()).control.pendingReceipts,2)
  const {page,calls,dialog,click,button,refresh,evidence,save,completed,rejected,consent,keyClosed} =
    await panel(t,(action,input)=>host.call(action,input))
  await click('整个项目的调度')
  assert.deepEqual(calls,[])
  await click('核对外部回执 · 2')
  const select = dialog.getByRole('combobox')
  const show = async(group,op)=>{
    await select.selectOption({index:(await select.locator('option').allTextContents()).findIndex(text=>text.includes(op.operationId))})
    for (const value of [group.title,op.operationId,op.decisionId,op.attemptId,op.recipientId,op.endpointId,op.inputVersion,op.contentHash]) {
      await dialog.getByText(value,{exact:true}).waitFor()
    }
  }
  await select.waitFor()
  await show(root,first)
  await dialog.getByText(/不会外发或重发/).waitFor()
  assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer,dl')].every(el=>el.scrollWidth<=el.clientWidth)))
  assert.equal(await evidence.getAttribute('maxlength'),'2000')
  await evidence.fill('   ')
  await completed.check()
  await consent.check()
  assert.ok(await save.isDisabled())
  await evidence.fill('模拟单号-A')
  assert.equal(await consent.isChecked(),false)
  await consent.check()
  assert.ok(await save.isEnabled())
  await show(child,second)
  assert.equal(await consent.isChecked(),false)
  assert.equal(await completed.isChecked(),false)
  assert.equal(await evidence.inputValue(),'')
  await evidence.fill('  模拟单号-B  ')
  await rejected.check()
  await consent.check()
  assert.ok(await save.isDisabled())
  await keyClosed.check()
  assert.ok(await save.isEnabled())
  await completed.check()
  await rejected.check()
  assert.equal(await keyClosed.isChecked(),false)
  assert.equal(await consent.isChecked(),false)
  await keyClosed.check()
  await consent.check()
  await save.click()
  await select.waitFor({state:'hidden'})
  await dialog.getByText(first.operationId,{exact:true}).waitFor()
  assert.equal(await evidence.inputValue(),'')
  assert.ok(await save.isDisabled())
  await click('稍后核对')
  await button('核对外部回执 · 1').waitFor()
  await click('关闭')
  const checklist = (await host.call('project.checklist',room)).result
  assert.equal(requests.filter(a=>a==='chat.send').length,0)
  // Only closing the project publishes its normal group notice. Neither receipt may send a message.
  const closed = await host.call('project.close',{...room,requestId:randomUUID(),checklist})
  assert.equal(requests.filter(a=>a==='chat.send').length,1)
  assert.ok(closed.data.messages.some(m=>m.text.includes('已结项，保留已交付版本和现有候选')))
  await refresh()
  assert.equal((await project()).status,'closed')
  assert.equal(await button('整个项目的调度').count(),0)
  assert.equal(await button('发布计划').count(),0)
  await page.setViewportSize({width:1200,height:800})
  await click('核对外部回执 · 1')
  await dialog.getByText(first.operationId,{exact:true}).waitFor()
  await evidence.fill('模拟单号-A')
  await completed.check()
  await consent.check()
  await save.click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await page.getByRole('button',{name:/核对外部回执/}).count(),0)
  assert.equal((await project()).status,'closed')
  assert.equal((await project()).control.pendingReceipts ?? 0,0)
  assert.deepEqual(calls.map(c=>c.action),['projectReceipt.list','projectReceipt.confirm','projectReceipt.list',
    'projectReceipt.list','projectReceipt.confirm','projectReceipt.list'])
  assert.deepEqual(calls.filter(c=>c.action==='projectReceipt.list').map(c=>c.input),[room,room,room,room])
  for (const [i,op,result,note] of [[0,second,'rejected','模拟单号-B'],[1,first,'completed','模拟单号-A']]) {
    const input = calls.filter(c=>c.action==='projectReceipt.confirm')[i].input
    assert.equal(input.conversationId,op.projectId)
    assert.equal(input.attemptId,op.attemptId)
    assert.equal(input.evidence,note)
    assert.equal(input.confirmed,true)
    assert.equal(input.result,result)
    assert.equal(input.keyClosed,result==='rejected'?true:undefined)
    assert.equal(receipts[i].evidenceHash,digest(note))
    assert.equal(receipts[i].attemptId,op.attemptId)
    assert.equal(JSON.stringify(receipts[i]).includes(note),false)
  }
  assert.equal(receipts.length,2)
  assert.equal(requests.filter(a=>a==='control.release').length,2)
  assert.equal(requests.filter(a=>a==='chat.send').length,1)
})

test('P37 · 登记成功后本机应答丢失，只重读清单，既不重交也不重发', {timeout:90_000},async t=>{
  const {host,first,requests,receipts} = await fixture(t,false)
  const {page,calls,dialog,click,completed,evidence,consent,save} = await panel(t,async(action,input)=>{
    const response = await host.call(action,input)
    if (action==='projectReceipt.confirm') throw new Error('模拟本机应答丢失')
    return response
  })
  await click('整个项目的调度')
  await click('核对外部回执 · 1')
  await evidence.fill('只读核对-1')
  await completed.check()
  await consent.check()
  await save.click()
  await dialog.getByRole('alert').filter({hasText:'模拟本机应答丢失'}).waitFor()
  await dialog.getByText(first.operationId,{exact:true}).waitFor()
  assert.equal(await save.count(),0)
  assert.deepEqual(await page.evaluate(()=>window.notices),[])
  await click('重新读取清单')
  await dialog.waitFor({state:'hidden'})
  assert.equal(await page.getByRole('button',{name:/核对外部回执/}).count(),0)
  assert.deepEqual(calls.map(c=>c.action),['projectReceipt.list','projectReceipt.confirm','projectReceipt.list'])
  assert.equal(receipts.length,1)
  assert.equal(requests.filter(a=>a==='control.release').length,1)
  assert.equal(requests.filter(a=>a==='chat.send').length,0)
})
