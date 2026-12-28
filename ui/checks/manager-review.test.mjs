/** Offline Chromium, the real Workspace and deterministic snapshots for review transitions. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const entry = `
  import {createApp,h,nextTick,shallowRef} from 'vue'
  import Workspace from '/ui/Workspace.vue'
  import '/ui/style.css'
  import '/ui/features/features.css'
  const state=shallowRef()
  window.notices=[]
  const notify=(text,kind)=>window.notices.push({text,kind})
  const command=async(action,input={})=>{
    const {data,result,error}=await window.dispatch(action,input)
    if(error)throw new Error(error)
    if(data)state.value=data
    await nextTick()
    return result
  }
  window.refresh=()=>command('state')
  window.refresh().then(()=>createApp({render:()=>h(Workspace,{state:state.value,command,notify})}).mount('#app'))
`

let script,style,browser
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'manager-review',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script=output.find(o=>o.type==='chunk').code
  style=output.find(o=>o.fileName.endsWith('.css')).source
  const errors=[],executablePath=process.env.MAXFO_TEST_BROWSER
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try{browser=await chromium.launch({executablePath,channel,headless:true});return}
    catch(e){errors.push(e)}
  }
  throw new AggregateError(errors,'请安装 Chrome 或 Edge，或用 MAXFO_TEST_BROWSER 指定 Chromium')
})
after(()=>browser?.close())

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const click=(scope,name)=>button(scope,name).click()
async function render(t,dispatch,width=1260){
  const page=await browser.newPage({offline:true,locale:'zh-CN',viewport:{width,height:780}})
  const errors=[]
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.setDefaultTimeout(12_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    if(route.request().url()==='http://localhost/')return route.fulfill({contentType:'text/html',
      body:'<!doctype html><meta charset="UTF-8"><div id="app" class="m-col"></div>'})
    if(new URL(route.request().url()).origin!=='http://localhost')errors.push('外部请求')
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatch',dispatch)
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  const refresh=()=>page.evaluate(()=>window.refresh())
  const notices=()=>page.evaluate(()=>window.notices)
  const modal=page.locator('dialog[open]').last()
  const fits=async()=>assert.ok(await modal.evaluate(dialog=>[dialog,...dialog.querySelectorAll('.sheet-body,.sheet-footer')]
    .every(el=>el.scrollWidth<=el.clientWidth+1)))
  await page.locator('.list .item').first().click()
  await click(page,'任务')
  return {page,refresh,notices,modal,fits,row:page.locator('button.task').first()}
}
async function panel(t,{width,dispatch,group='project'}={}){
  const chat={id:'room',kind:group,title:'季报',ownerId:'me',memberIds:['me'],agentIds:['writer','manager'],
    managerId:'manager',revision:1,unread:0,draft:'',lastText:'',lastAt:Date.now()}
  const review={state:'pending',managerId:'manager',version:'v1',attempt:0}
  const task={id:'work',title:'核对收入',assigneeId:'writer',dependsOn:[],status:'submitted',version:'v1',
    text:'本季收入 50 元。',managerReview:review}
  const project={conversationId:chat.id,status:'active',managerReview:true,tasks:[task],goal:'收入核对',events:[],
    control:{canRun:true,holderId:'dev',paused:false,canCaptureWorkspace:true}}
  const data={activeId:chat.id,session:{accountId:'me',username:'主编',deviceId:'dev'},online:true,
    settings:{workspace:'C:\\报表',model:{provider:'demo',model:'local',roles:['chat']}},
    conversations:[chat],projects:[project],messages:[],requests:[],outbox:[],todos:[],collaborations:[],friends:[],links:[],devices:[],
    agents:[{id:'manager',name:'季报管理员',role:'管理员',manager:true,ownerId:'me'},
      {id:'writer',name:'小月',role:'会计',ownerId:'me'}]}
  const calls=[]
  const ui=await render(t,async(action,input)=>{
    if(['state','draft','read','open'].includes(action))return {data}
    calls.push({action,input})
    const response=await dispatch?.({action,input,task,review,project,data})
    return {data,...response}
  },width)
  return {...ui,calls,chat,task,project,review,data}
}

test('项目群 · 逐版显示管理员验收、补做和追问，只有缺少信息时才要求回复',async t=>{
  const {page,modal,row,task,review,calls,refresh}=await panel(t,{dispatch:({task})=>{
    Object.assign(task,{status:'assigned',text:undefined,version:undefined,managerReview:undefined})
    return {result:{taskId:task.id}}
  }})
  const header=page.locator('.heading .line')
  await row.getByText('等待 AI 管理员验收').waitFor()
  assert.match(await header.innerText(),/待处理 0.*进行中 1/s)
  assert.equal(await button(page,'待我处理').count(),0)
  await row.click()
  const record=modal.getByLabel('AI 管理员验收记录')
  assert.match(await record.innerText(),/季报管理员/)
  assert.equal(await modal.getByRole('textbox',{name:'任务回复'}).count(),0)
  assert.doesNotMatch(await modal.innerText(),/待验收|验收通过|正式交付|验收并交付|确认交付/)
  Object.assign(review,{state:'reviewing',attempt:1})
  await refresh()
  await modal.getByText('AI 管理员验收中',{exact:true}).waitFor()
  assert.match(await record.innerText(),/第 1 次验收/)
  Object.assign(task,{status:'waiting',version:undefined,text:undefined})
  Object.assign(review,{state:'revising',reason:'遗漏东区，请重新汇总。'})
  await refresh()
  await row.getByText('已退回补做').waitFor()
  assert.match(await record.innerText(),/遗漏东区.*v1/s)
  assert.match(await header.innerText(),/待处理 0.*进行中 1/s)
  assert.equal(await modal.getByLabel('候选稿正文').count(),0)
  Object.assign(task,{status:'awaitingReply',version:'q2',text:'请补充东区的收入金额。'})
  Object.assign(review,{state:'awaitingReply',version:'v2',attempt:2,reason:task.text})
  await refresh()
  await modal.getByText('AI 管理员需要你补充信息').waitFor()
  assert.equal(await modal.getByText(task.text,{exact:true}).count(),1)
  assert.match(await header.innerText(),/待处理 1/)
  const reply=modal.getByRole('textbox',{name:'任务回复'})
  await reply.click()
  await reply.fill('东区 10 元。')
  await click(modal,'发送回复')
  await modal.getByText(/回复已发送/).waitFor()
  assert.deepEqual(calls.map(c=>c.action),['project.reply'])
  assert.equal(calls[0].input.version,'q2')
  assert.equal(calls[0].input.expectedAssigneeId,'writer')
})

test('任务小群 · 验收受阻只能让管理员重试当前版本，回执前防重，失败可同号重试',async t=>{
  const hold=Promise.withResolvers()
  let count=0
  const {page,modal,review,task,data,calls,refresh,row,fits}=await panel(t,{width:320,group:'task',dispatch:async({review})=>{
    if(!count++){await hold.promise;return {error:'连接中断'}}
    Object.assign(review,{state:'reviewing',retryable:undefined,attempt:2,reason:undefined})
  }})
  await row.click()
  Object.assign(review,{state:'blocked',version:'v0',retryable:true,reason:'旧版错误'})
  await refresh()
  const retry=button(modal,'重新验收')
  assert.equal(await retry.count(),0)
  assert.doesNotMatch(await modal.innerText(),/旧版错误/)
  Object.assign(review,{version:'v1',retryable:undefined,attempt:1,reason:'管理员未返回有效的审核决定。'})
  await refresh()
  await modal.getByText('验收受阻',{exact:true}).waitFor()
  assert.match(await page.locator('.heading .line').textContent(),/待处理 0.*验收受阻 1/s)
  assert.ok(await page.locator('.heading .line .alert').evaluate(el=>
    el.getBoundingClientRect().right <= el.parentElement.getBoundingClientRect().right+1))
  assert.equal(await retry.count(),0)
  review.retryable=true
  data.online=false
  await refresh()
  assert.ok(await retry.isDisabled())
  data.online=true
  await refresh()
  await fits()
  await retry.click()
  assert.ok(await retry.isDisabled())
  assert.ok(await button(modal,'关闭').last().isDisabled())
  hold.resolve()
  await modal.getByRole('alert').waitFor()
  await retry.click()
  await modal.getByText('AI 管理员验收中',{exact:true}).waitFor()
  assert.doesNotMatch(await page.locator('.heading .line').textContent(),/验收受阻/)
  assert.ok(calls[0].input.requestId)
  assert.deepEqual(calls[0],{action:'project.retryReview',input:{conversationId:'room',taskId:task.id,version:'v1',requestId:calls[0].input.requestId}})
  assert.deepEqual(calls,[calls[0],calls[0]])
  assert.equal(await retry.count(),0)
  assert.equal(await modal.getByLabel('候选稿正文').innerText(),task.text)
})

test('最新交付一键查看当前群的实际成果，重名、同文和新候选不会串项，撤权后关闭',async t=>{
  const {page,modal,chat,project,task,review,data,refresh,calls}=await panel(t)
  await click(page,'收起侧栏')
  const view=button(page.locator('.heading .line'),'查看成果')
  assert.equal(await view.count(),0)
  review.state='delivered'
  Object.assign(task,{status:'delivered',updatedAt:10})
  const next={...task,id:'next',updatedAt:20,text:'第二份已交付的收入核对结果。'}
  project.tasks.push(next,{...task,id:'pending',status:'submitted',updatedAt:40,text:'审核中的新候选。'})
  data.projects.push({...project,conversationId:'elsewhere',tasks:[{...task,id:'newer',updatedAt:50,text:'另一个群。'}]})
  chat.memberIds.push('another-person')
  data.messages.push({id:'unrelated',conversationId:chat.id,seq:1,senderId:'another-person',senderName:'另一位成员',
    status:'sent',createdAt:Date.now(),mine:false,text:'「核对收入」v1 已由 AI 管理员审核通过并交付，成果见任务详情。'})
  await refresh()
  assert.equal(await button(page.getByRole('log'),'查看成果').count(),0)
  await view.click()
  assert.equal(await modal.getByLabel('任务成果正文').innerText(),next.text)
  task.updatedAt=30
  await refresh()
  assert.equal(await modal.getByLabel('任务成果正文').innerText(),next.text)
  await button(modal,'关闭').last().click()
  await view.click()
  assert.equal(await modal.getByLabel('任务成果正文').innerText(),task.text)
  for(const [record,key,value] of [[chat,'ownerId','another-person'],[chat,'asAgentId','writer'],
    [chat,'memberIds',['another-person']],[chat,'viewerMembershipStale',true],[project,'progressPending',true]]) {
    const old=record[key]
    record[key]=value
    await refresh()
    assert.equal(await view.count(),0,key)
    assert.equal(await modal.count(),0,key)
    record[key]=old
    await refresh()
    assert.equal(await modal.count(),0,'恢复资格不重开旧成果')
  }
  assert.deepEqual(calls,[])
})

test('窄屏小群可直接点开最新交付，不需要先展开任务列表',async t=>{
  const {page,task,review,refresh,modal,fits}=await panel(t,{width:320,group:'task'})
  await click(page.locator('.panel-head'),'收起侧栏')
  Object.assign(task,{status:'delivered',path:'正式文件'.repeat(45)+'.md'})
  review.state='delivered'
  await refresh()
  const header=page.locator('.window .header')
  const view=button(header,'查看成果')
  assert.match(await view.innerText(),/查看成果/)
  assert.ok(await header.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await view.click()
  assert.equal(await modal.getByLabel('任务成果正文').innerText(),task.text)
  await fits()
})

test('成果已交付仍可不写文件，另存核对路径与回执，有文件后才可备份',async t=>{
  let attempts=0
  const {page,task,review,data,modal,row,refresh,calls,notices,fits}=await panel(t,{width:320,dispatch:({action,input,task})=>{
    if(action==='project.backup'){task.reason='备份已核验';return}
    if(action==='project.deliver'){
      if(!attempts++)return {result:{version:'v1',taskId:task.id}}
      task.path=input.filename
      return {result:{taskId:task.id,version:task.version,path:task.path,deliveryId:'receipt',backup:'local'}}
    }
  }})
  Object.assign(review,{state:'delivered',reason:'合计值与核对依据一致。',attempt:1})
  task.status='delivered'
  await refresh()
  await row.getByText('查看成果 v1').waitFor()
  assert.match(await page.locator('.heading .line').textContent(),/最新交付 核对收入/)
  await row.click()
  await modal.getByText('已交付',{exact:true}).waitFor()
  assert.equal(await modal.getByLabel('任务成果正文').innerText(),task.text)
  assert.match(await modal.innerText(),/合计值与核对依据一致.*尚无工作区文件记录/s)
  assert.doesNotMatch(await modal.innerText(),/单独备份|正式交付|确认交付|验收通过|工作区文件 ·/)
  await fits()
  const save=()=>click(modal,'另存到工作区')
  await save()
  const file=modal.getByLabel('新文件名')
  assert.equal(await file.inputValue(),'核对收入-v1.md')
  assert.equal(await modal.getByRole('checkbox').count(),0)
  data.settings.workspace='C:\\另一目录'
  await refresh()
  assert.ok(await button(modal,'确认写入').isDisabled())
  await click(modal,'取消')
  assert.equal(calls.length,0)
  for(let i=0;i<2;i++){
    await save()
    await file.click()
    await file.fill('收入.txt')
    await click(modal,'确认写入')
    await modal.getByRole('heading',{name:'任务详情',exact:true}).waitFor()
    if(!i){
      assert.equal(await button(modal,'单独备份').count(),0)
      assert.equal((await notices()).at(-1).kind,'error')
    }
  }
  assert.equal((await notices()).at(-1).text,'已另存到工作区')
  assert.match(await modal.innerText(),/工作区文件 · 收入.txt/)
  assert.equal(await button(modal,'另存到工作区').count(),0)
  await click(modal,'单独备份')
  delete task.path
  await refresh()
  assert.ok(await button(modal,'确认备份').isDisabled())
  await click(modal,'取消')
  task.path='收入.txt'
  await refresh()
  await click(modal,'单独备份')
  await click(modal,'确认备份')
  await modal.getByText('备份已核验',{exact:true}).waitFor()
  assert.deepEqual(calls.map(c=>c.action),['project.deliver','project.deliver','project.backup'])
  assert.ok(calls.slice(0,2).every(c=>c.input.backup===false))
})

test('写入中断 · 保留验收依据，仅核对本次文件，放弃后成果仍可查看',async t=>{
  const {task,review,modal,row,refresh,calls}=await panel(t,{dispatch:({action,task})=>{
    if(action==='project.reconcile')return {error:'写入结果仍未核实'}
    if(action==='project.abandonCreate'){
      Object.assign(task,{status:'delivered',pendingCreate:undefined,reason:undefined})
      return {result:{status:'abandoned'}}
    }
  }})
  Object.assign(review,{state:'delivered',reason:'金额一致。',attempt:1})
  Object.assign(task,{status:'accepted',reason:'原交付待核对',pendingCreate:{operationId:'write',path:'金额.txt'}})
  await refresh()
  await row.getByText('文件待核对').waitFor()
  await row.click()
  assert.equal(await modal.getByLabel('任务成果正文').innerText(),task.text)
  assert.match(await modal.getByLabel('AI 管理员验收记录').innerText(),/金额一致/)
  assert.doesNotMatch(await modal.innerText(),/另存到工作区|工作区文件 ·|单独备份|放弃原交付/)
  await click(modal,'核对文件写入')
  await modal.getByRole('alert').waitFor()
  await click(modal,'放弃本次写入')
  await modal.getByLabel('核对依据').click()
  await modal.getByLabel('核对依据').fill('已查看原操作号和目标路径')
  await modal.getByRole('checkbox').check()
  await click(modal,'确认放弃本次写入')
  await modal.getByText(/已放弃本次文件写入，结果未知/).waitFor()
  assert.ok(await button(modal,'另存到工作区').isVisible())
  assert.equal(await button(modal,'单独备份').count(),0)
  assert.deepEqual(calls.map(c=>c.action),['project.reconcile','project.abandonCreate'])
})

test('旧版已验收成果可另存，不补造 AI 意见，主动修订后由管理员审核新版本',async t=>{
  const {task,modal,row,refresh,calls}=await panel(t,{dispatch:({input,task})=>{
    Object.assign(task,{status:'submitted',version:'v2',text:input.text,
      managerReview:{state:'pending',managerId:'manager',version:'v2',attempt:0}})
    return {result:{taskId:task.id}}
  }})
  Object.assign(task,{status:'delivered',managerReview:undefined})
  await refresh()
  await row.click()
  assert.ok(await button(modal,'另存到工作区').isVisible())
  assert.equal(await modal.getByLabel('AI 管理员验收记录').count(),0)
  await click(modal,'修订')
  const editor=modal.getByLabel('新版本正文')
  await editor.click()
  await editor.fill('本季收入 50 元，已核实。')
  await click(modal,'保存修订稿')
  await modal.getByText('等待 AI 管理员验收').waitFor()
  assert.equal(await modal.getByLabel('候选稿正文').innerText(),task.text)
  assert.doesNotMatch(await modal.innerText(),/另存到工作区|单独备份|确认交付|验收通过/)
  assert.deepEqual(calls.map(c=>c.action),['project.revise'])
  assert.equal(calls[0].input.version,'v1')
})

test('调度冲突摘要和本机保留记录不提示人工验收或确认交付',async t=>{
  const snapshot={id:'work',conversationId:'room',title:'核对',version:'v1',group:'季报',status:'submitted'}
  const {page,modal,refresh,project,calls}=await panel(t,{dispatch:({action})=>{
    if(action==='control.preview')return {result:{pending:1,expectedFence:1,headHash:null,schedules:[],tasks:[snapshot],
      conflict:{token:'t',canAdopt:true,localTasks:[snapshot]}}}
    if(action==='control.savedProgress')return {result:[{savedAt:Date.now(),tasks:[snapshot]}]}
  }})
  Object.assign(project.control,{canRun:false,reviewRecovery:true,hasSavedProgress:true})
  await refresh()
  await click(page,'整个项目的调度')
  await click(modal,'核对两端进度')
  await modal.getByText(/自动保存文件仍需本机授权/).waitFor()
  assert.equal(await modal.getByText('已提交',{exact:true}).count(),2)
  assert.doesNotMatch(await modal.innerText(),/待验收|正式交付/)
  await click(modal,'取消')
  await click(modal,'查看本机保留记录')
  await modal.locator('summary').filter({hasText:'已提交'}).waitFor()
  assert.doesNotMatch(await modal.innerText(),/待验收/)
  assert.deepEqual(calls.map(c=>c.action),['control.preview','control.savedProgress'])
})
