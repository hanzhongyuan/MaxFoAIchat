/** Real workspace and capability catalogue, offline Chromium and isolated command receipts. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { capabilityGroups, parseCapabilities } from '../../src/host/agent-capabilities.ts'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from './test-directory.mjs'

const entry=`
  import {createApp,h,shallowRef,nextTick} from 'vue'
  import Workspace from '/ui/Workspace.vue'
  import '/ui/style.css'
  const state=shallowRef()
  const command=async(action,input={})=>{
    if(action==='draft'||action==='read')return
    const {data,error,result}=await window.dispatch(action,input)
    if(error)throw new Error(error)
    if(data)await window.refresh(data)
    return result
  }
  const app=createApp({render:()=>h(Workspace,{state:state.value,command,notify:()=>{}})})
  window.refresh=async data=>{
    const first=!state.value
    state.value=data
    if(first)app.mount('#app')
    await nextTick()
  }
`
let browser,script,style
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'agent-capabilities',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script=output.find(o=>o.type==='chunk').code
  style=output.find(o=>o.fileName.endsWith('.css')).source
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const failures=[]
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try{browser=await chromium.launch({executablePath,channel,headless:true});return}
    catch(error){failures.push(error)}
  }
  throw new AggregateError(failures,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(()=>browser?.close())

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
async function preview(page,file){
  if(process.env.MAXFO_CAPABILITIES_PREVIEW)await page.screenshot({
    path:resolve(process.env.MAXFO_CAPABILITIES_PREVIEW,'capabilities-'+file+'.png'),animations:'disabled'})
}
async function render(t,width,data,dispatch){
  const errors=[]
  const page=await browser.newPage({offline:true,viewport:{width,height:width<600?620:800},locale:'zh-CN'})
  page.setDefaultTimeout(7000)
  page.on('pageerror',e=>errors.push(e.message))
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatch',dispatch)
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>typeof window.refresh==='function')
  await page.evaluate(data=>window.refresh(data),data)
  return page
}
async function workspace(t,{activeId='private',width=1200,intercept}={}){
  const calls=[]
  const writer={id:'writer',name:'小满',role:'项目助手',ownerId:'me',ownerName:'小林',shared:false}
  const manager={...writer,id:'manager',name:'AI 管理员',role:'项目管理',manager:true}
  const direct={id:'private',title:'小满',kind:'ai',ownerId:'me',memberIds:['me'],agentIds:['writer'],draft:'',
    revision:1,lastAt:Date.now(),lastText:'',unread:0,archived:false}
  const main={...direct,id:'group',title:'文旅项目',kind:'project',agentIds:['writer','manager'],managerId:'manager',
    managerGeneration:1,members:[{accountId:'me',username:'小林'}]}
  const task={...main,id:'task',title:'行程调研',kind:'task',parentId:'group',agentIds:['writer','task-manager'],managerId:'task-manager'}
  const data={session:{accountId:'me',username:'小林',deviceId:'pc'},online:true,activeId,devices:[],
    conversations:[direct,main,task],messages:[],outbox:[],requests:[],links:[],collaborations:[],todos:[],friends:[],memories:[],
    projects:[main,task].map(c=>({conversationId:c.id,status:'active',control:{canRun:true},tasks:[],events:[]})),
    agents:[writer,manager,{...manager,id:'task-manager'},{...writer,id:'external',ownerId:'other',shared:true,name:'好友的助手'}],
    agentProfiles:{writer:{revision:'w1',instructions:'先核对项目进度。',capabilities:{memory:false}},
      manager:{revision:'m1',capabilities:{delegate:false}}},
    settings:{model:{roles:['chat'],provider:'codex',model:'codex-default',effort:'default'}},
    modelCatalog:{revision:'model1',profiles:[{id:'my-model',name:'常用模型',provider:'codex',effort:'low'}]},
    templates:[{id:'t1',name:'小禾',role:'策划',instructions:'你是小禾，负责策划。先确认目标。'}],templateRevision:'t1',
    skills:[{id:'weekly',name:'整理周报',description:'归纳项目进度',agentId:'writer',scopeId:'group',activeRevision:1},
      {id:'hidden',name:'其他人的技能',description:'不可见',agentId:'external',scopeId:'other',activeRevision:1}]}
  const inventory={skills:data.skills,offers:[{id:'weather',name:'天气示例',description:'按城市查看天气。',tools:['forecast'],
    permission:'需单独授权天气数据。'}],installed:[],local:[],scopeName:id=>data.conversations.find(c=>c.id===id)?.title??'个人'}
  const groups=id=>capabilityGroups(data.agents.find(a=>a.id===id),inventory)
  const page=await render(t,width,data,async(action,input)=>{
    calls.push({action,input})
    const handled=await intercept?.({action,input,calls,data,groups})
    if(handled)return handled
    const id=input.agentId
    if(action==='agent.capabilities')return {result:groups(id)}
    if(action==='agent.create'){
      const profile=input.profile??{}
      const capabilities=parseCapabilities(profile.capabilities??{},groups())
      data.agents.push({...writer,id:'new',name:input.name,role:input.role})
      data.conversations.push({...direct,id:'new-chat',title:input.name,agentIds:['new']})
      data.activeId='new-chat'
      data.agentProfiles.new={...profile,capabilities,revision:'n1'}
      return {data}
    }
    if(action==='agent.configure'||action==='agent.capabilities.save'){
      const current=data.agentProfiles[id]
      if(input.revision!==(current?.revision??''))return {error:'设置已更新，请重新打开'}
      const profile=input.profile??{capabilities:input.capabilities}
      const capabilities=parseCapabilities(profile.capabilities??{},groups(id),current?.capabilities)
      data.agentProfiles[id]={...profile,capabilities,revision:input.revision+'-next'}
      return {data}
    }
    return {error:'意外命令 '+action}
  })
  const refresh=()=>page.evaluate(data=>window.refresh(data),data)
  const dialog=page.getByRole('dialog')
  const tab=name=>dialog.getByRole('tab',{name,exact:true})
  const check=name=>dialog.getByRole('checkbox',{name,exact:true})
  const open=()=>button(dialog,'能力设置').click()
  async function settings(){
    await button(page.getByRole('navigation',{name:'主要功能'}),'设置').click()
    await button(page.getByRole('navigation',{name:'设置分类'}),'智能体').click()
  }
  return {page,dialog,open,tab,check,settings,calls,data,refresh,main,task,manager}
}

test('从零创建保留指令和模型草稿，分类懒加载、键盘切换，只提交非默认项',async t=>{
  const {page,dialog,calls,open,tab,check,data}=await workspace(t)
  await button(page,'新建').click()
  await button(page.locator('.menu'),'创建智能体').click()
  await dialog.getByPlaceholder('为智能体取个名字').fill('青禾')
  await dialog.getByPlaceholder('例如，产品分析师').fill('工程核查')
  await dialog.getByLabel('工作指令',{exact:true}).fill('优先核对数据。')
  const project=dialog.getByLabel('本人项目岗位指令',{exact:true})
  assert.equal(await project.inputValue(),'')
  await project.fill('  核对验收标准。  ')
  await dialog.getByLabel('个人对话模型',{exact:true}).selectOption('my-model')
  assert.deepEqual(calls,[])
  await open()
  await tab('基础能力').waitFor()
  assert.deepEqual(calls,[{action:'agent.capabilities',input:{}}])
  assert.equal(await tab('我的技能').count(),0)
  await check('使用记忆').uncheck()
  await tab('基础能力').press('ArrowRight')
  assert.equal(await tab('内置工具').getAttribute('aria-selected'),'true')
  await check('表格汇总').uncheck()
  await tab('内置工具').press('End')
  assert.equal(await tab('精选技能').getAttribute('aria-selected'),'true')
  await tab('精选技能').press('Home')
  await check('使用工具').uncheck()
  await tab('MCP 服务').click()
  assert.ok(await check('天气示例').isDisabled())
  assert.ok(await check('天气示例').isChecked())
  await dialog.getByText(/需先开启「使用工具」/).waitFor()
  await tab('基础能力').click()
  await check('使用工具').check()
  await tab('内置工具').click()
  assert.equal(await check('表格汇总').isChecked(),false)
  await button(dialog,'指令与模型').click()
  assert.equal(await dialog.getByLabel('工作指令',{exact:true}).inputValue(),'优先核对数据。')
  await button(dialog,'使用模板').click()
  await dialog.getByLabel('岗位模板',{exact:true}).selectOption('t1')
  assert.equal(await project.inputValue(),'')
  await project.fill('核对策划目标。')
  await button(dialog,'从零创建').click()
  assert.equal(await project.inputValue(),'  核对验收标准。  ')
  await open()
  await tab('基础能力').click()
  assert.equal(await check('使用记忆').isChecked(),false)
  assert.equal(calls.length,1)
  await button(dialog,'创建').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(calls.at(-1).input.profile,{instructions:'优先核对数据。',projectInstructions:'核对验收标准。',profileId:'my-model',
    capabilities:{memory:false,'tool:csv_summary':false}})
  assert.equal(data.agentProfiles.new.capabilities.memory,false)
})

test('本人项目岗位指令独立编辑和清空，取消保留原版本，私聊工作指令不变',async t=>{
  const {page,dialog,calls,data,settings}=await workspace(t,{width:390})
  await settings()
  const project=dialog.getByLabel('本人项目岗位指令',{exact:true})
  const personal=dialog.getByLabel('工作指令',{exact:true})
  const edit=()=>button(page,'编辑智能体').click()
  const save=async()=>{
    await button(dialog,'保存').click()
    await dialog.waitFor({state:'hidden'})
    assert.equal(calls.at(-1).input.profile.instructions,'先核对项目进度。')
  }
  await edit()
  assert.equal(await project.inputValue(),'')
  assert.equal(await project.getAttribute('maxlength'),'8000')
  await project.fill('  核对项目合同范围。  ')
  await save()
  assert.equal(data.agentProfiles.writer.projectInstructions,'核对项目合同范围。')
  await edit()
  assert.equal(await project.inputValue(),'核对项目合同范围。')
  await project.fill('临时内容')
  await button(dialog,'取消').click()
  await edit()
  assert.equal(await project.inputValue(),'核对项目合同范围。')
  assert.equal(await personal.inputValue(),'先核对项目进度。')
  await project.fill(' ')
  await save()
  assert.equal(Object.hasOwn(data.agentProfiles.writer,'projectInstructions'),false)
})

test('私聊编辑按实际智能体列出获准的技能和服务，取消不写入，恢复默认显式清空覆盖',async t=>{
  const {page,dialog,calls,data,open,tab,check}=await workspace(t)
  await button(page,'编辑智能体').click()
  assert.equal(await dialog.getByLabel('工作指令',{exact:true}).inputValue(),'先核对项目进度。')
  assert.deepEqual(calls,[])
  await open()
  await check('使用记忆').waitFor()
  assert.equal(await check('使用记忆').isChecked(),false)
  await preview(page,'personal')
  await tab('我的技能').click()
  assert.match(await dialog.getByRole('tabpanel').innerText(),/文旅项目.*使用第 1 版/)
  assert.equal(await check('其他人的技能').count(),0)
  await check('整理周报').uncheck()
  await tab('基础能力').click()
  await check('使用技能').uncheck()
  assert.ok(await check('自动提炼技能').isDisabled())
  await tab('内置工具').click()
  assert.ok(await check('联网查找技能').isDisabled())
  await tab('我的技能').click()
  assert.ok(await check('整理周报').isDisabled())
  await button(dialog,'取消').click()
  assert.deepEqual(calls,[{action:'agent.capabilities',input:{agentId:'writer'}}])
  await button(page,'编辑智能体').click()
  await open()
  await tab('我的技能').click()
  assert.ok(await check('整理周报').isChecked())
  await check('整理周报').uncheck()
  await button(dialog,'保存').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(calls.at(-1).action,'agent.configure')
  assert.equal(calls.at(-1).input.revision,'w1')
  assert.deepEqual(data.agentProfiles.writer.capabilities,{memory:false,'skill:weekly':false})
  assert.equal(data.agentProfiles.writer.instructions,'先核对项目进度。')
  await button(page,'编辑智能体').click()
  await open()
  await tab('基础能力').waitFor()
  await button(dialog,'恢复默认').click()
  assert.ok(await check('使用记忆').isChecked())
  await button(dialog,'保存').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(calls.at(-1).input.profile,{capabilities:{}})
})

test('群信息只编辑本群管理员能力，默认由成员执行，重建或失去权限后关闭旧编辑器',async t=>{
  const {page,dialog,calls,data,tab,check,main,manager,refresh}=await workspace(t,{activeId:'group'})
  const edit=button(page,'本群管理员能力设置')
  await edit.waitFor()
  await preview(page,'room')
  await edit.click()
  await check('安排群内工作').waitFor()
  assert.deepEqual(calls,[{action:'agent.capabilities',input:{agentId:'manager'}}])
  assert.equal(await dialog.getByRole('textbox').count(),0)
  assert.equal(await dialog.getByRole('combobox').count(),0)
  assert.equal(await tab('我的技能').count(),0)
  assert.equal(await tab('精选技能').count(),0)
  assert.equal(await check('安排群内工作').isChecked(),false)
  assert.equal(await check('亲自使用只读工具').isChecked(),false)
  assert.ok(await check('缺工具时申请安装').isDisabled())
  await button(dialog,'恢复默认').click()
  assert.ok(await check('安排群内工作').isChecked())
  await preview(page,'manager')
  await check('亲自使用只读工具').check()
  await tab('MCP 服务').click()
  await check('天气示例').uncheck()
  await button(dialog,'保存').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(calls.at(-1),{action:'agent.capabilities.save',input:{agentId:'manager',revision:'m1',
    capabilities:{useTools:true,'mcp:weather:forecast':false}}})
  await edit.click()
  await check('亲自使用只读工具').waitFor()
  main.managerId='next'
  main.agentIds=['writer','next']
  data.agents.push({...manager,id:'next'})
  await refresh()
  await dialog.waitFor({state:'hidden'})
  await edit.click()
  await check('安排群内工作').waitFor()
  assert.equal(calls.at(-1).input.agentId,'next')
  main.viewerMembershipStale=true
  await refresh()
  assert.equal(await dialog.count(),0)
  assert.equal(await edit.count(),0)
  assert.equal(calls.filter(c=>c.action==='agent.capabilities.save').length,1)
})

test('320 像素设置页按群名区分管理员，从个人卡可直达能力设置，切换长列表不溢出',async t=>{
  const {page,dialog,settings,check,tab,calls,data,main,manager,refresh}=await workspace(t,{width:320})
  await settings()
  const admins=page.getByRole('region',{name:'群管理员'})
  await admins.waitFor()
  assert.equal(await admins.getByRole('button',{name:/的管理员能力设置$/}).count(),2)
  assert.equal(await admins.getByRole('button',{name:/的管理员任务记录$/}).count(),2)
  assert.ok(await admins.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  assert.deepEqual(calls,[])
  await preview(page,'phone-list')
  await button(admins,'文旅项目 / 行程调研的管理员能力设置').click()
  await check('安排群内工作').waitFor()
  assert.ok(await check('安排群内工作').isChecked())
  assert.deepEqual(calls.at(-1).input,{agentId:'task-manager'})
  await check('安排群内工作').uncheck()
  await button(dialog,'保存').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(calls.at(-1),{action:'agent.capabilities.save',input:{agentId:'task-manager',revision:'',capabilities:{delegate:false}}})
  assert.equal(data.agentProfiles.manager.revision,'m1')
  await button(page,'小满的能力设置').click()
  await tab('基础能力').waitFor()
  await preview(page,'phone-personal')
  for(const name of ['基础能力','内置工具','MCP 服务','精选技能','我的技能']){
    await tab(name).click()
    assert.equal(await tab(name).getAttribute('aria-selected'),'true')
    assert.ok(await dialog.evaluate(el=>[el,...el.querySelectorAll('.sheet-body,.sheet-footer,.categories,[role=tabpanel]')]
      .every(node=>node.scrollWidth<=node.clientWidth+1)))
  }
  await tab('内置工具').click()
  await check('联网查找技能').scrollIntoViewIfNeeded()
  await tab('精选技能').click()
  const first=dialog.getByRole('tabpanel').getByRole('checkbox').first()
  const tabs=await dialog.getByRole('tablist').boundingBox()
  assert.ok((await first.boundingBox()).y>=tabs.y+tabs.height,'换分类时第一项应在选项卡下方')
  await tab('我的技能').click()
  await check('整理周报').uncheck()
  await button(dialog,'恢复能力默认值').click()
  assert.ok(await check('整理周报').isChecked())
  await button(dialog,'指令与模型').click()
  assert.equal(await dialog.getByLabel('工作指令',{exact:true}).inputValue(),'先核对项目进度。')
  await button(dialog,'取消').click()
  assert.equal(await button(page,'好友的助手的能力设置').count(),0)
  manager.shared=true
  await refresh()
  assert.equal(await button(admins,'文旅项目的管理员能力设置').count(),0)
  manager.shared=false
  for (const patch of [{asAgentId:'writer'},{viewerMembershipStale:true},{ownerId:'other'},{agentIds:['writer']}]){
    data.conversations[1]={...main,...patch}
    await refresh()
    assert.equal(await button(admins,'文旅项目的管理员能力设置').count(),0)
  }
})

test('列表失败可重试，保存冲突保留草稿及原版本，隐藏或关闭后不重放写入',async t=>{
  let reads=0
  const {page,dialog,calls,open,check,data,refresh}=await workspace(t,{intercept({action}){
    if(action==='agent.capabilities' && !reads++)return {error:'能力读取暂时失败'}
  }})
  await button(page,'编辑智能体').click()
  await open()
  await dialog.getByRole('alert').filter({hasText:'能力读取暂时失败'}).waitFor()
  await button(dialog,'重新读取能力').click()
  await check('检索知识库').uncheck()
  data.agentProfiles.writer.revision='w2'
  await refresh()
  await button(dialog,'保存').click()
  await dialog.getByText('设置已更新，请重新打开').waitFor()
  assert.equal(calls.at(-1).input.revision,'w1')
  assert.equal(await check('检索知识库').isChecked(),false)
  await button(dialog,'取消').click()
  assert.deepEqual(calls.map(c=>c.action),['agent.capabilities','agent.capabilities','agent.configure'])
})

test('实际本机会话可以创建带限制的普通智能体，独立修改执行者与本群管理员的能力',async t=>{
  const dir=createUiTestDirectory(t)
  const db=new SqliteStore()
  dir.defer(()=>db.close())
  const config=installation(dir.path,'embedded')
  dir.defer(()=>config.master.fill(0))
  const session=new Session(config,createCloud(db))
  dir.defer(()=>session.close())
  const call=async(action,input={})=>(await session.call(action,input)).data
  const initial=await call('register',{username:'能力验证',password:randomUUID(),requestId:randomUUID()})
  // This fixture mounts Workspace without useHost. Mirror its interactive writes and local open.
  let view=initial
  const page=await render(t,1200,initial,async(action,input)=>{
    if(['agent.create','agent.configure','agent.capabilities.save'].includes(action))input={...input,interactive:true}
    if(action==='open')input={...input,localOnly:true,viewKey:view.conversations.find(c=>c.id===input.conversationId).viewKey}
    if(action==='agent.capabilities')return {result:(await session.call(action,{...input,resultOnly:true})).result}
    const response=await session.call(action,input)
    view=response.data
    return response
  })
  const dialog=page.getByRole('dialog')
  const check=name=>dialog.getByRole('checkbox',{name,exact:true})
  await button(page,'新建').click()
  await button(page.locator('.menu'),'创建智能体').click()
  await dialog.getByPlaceholder('为智能体取个名字').fill('青禾')
  await dialog.getByPlaceholder('例如，产品分析师').fill('校对')
  await button(dialog,'能力设置').click()
  await check('使用记忆').uncheck()
  await button(dialog,'创建').click()
  await dialog.waitFor({state:'hidden'})
  await page.locator('.heading h2').filter({hasText:'青禾'}).waitFor()
  const created=await call('state')
  const id=created.agents.find(a=>a.name==='青禾').id
  assert.deepEqual(created.agentProfiles[id].capabilities,{memory:false})
  await button(page,'编辑智能体').click()
  await button(dialog,'能力设置').click()
  await check('使用记忆').waitFor()
  assert.equal(await check('使用记忆').isChecked(),false)
  await check('接受管理员派工').uncheck()
  await button(dialog,'保存').click()
  await dialog.waitFor({state:'hidden'})
  const project=await call('create',{kind:'project',title:'周报核对',agentIds:[id],memoryHistory:true,requestId:randomUUID()})
  const manager=project.conversations.find(c=>c.id===project.activeId).managerId
  await button(page.getByRole('navigation',{name:'主要功能'}),'最近').click()
  await page.evaluate(data=>window.refresh(data),project)
  await button(page,'本群管理员能力设置').click()
  await check('安排群内工作').waitFor()
  assert.ok(await check('安排群内工作').isChecked())
  assert.equal(await check('亲自使用只读工具').isChecked(),false)
  await check('亲自使用只读工具').check()
  await button(dialog,'保存').click()
  await dialog.waitFor({state:'hidden'})
  const saved=await call('state')
  assert.deepEqual(saved.agentProfiles[id].capabilities,{memory:false,acceptDelegation:false})
  assert.deepEqual(saved.agentProfiles[manager].capabilities,{useTools:true})
})
