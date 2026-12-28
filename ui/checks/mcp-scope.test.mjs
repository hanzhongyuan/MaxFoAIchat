/** The host projects this device's effective install permission onto each room. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { McpMarket } from '../../src/host/mcp-market/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const entry = `
  import {createApp,h,shallowRef,nextTick} from 'vue'
  import ChatWindow from '/ui/components/ChatWindow.vue'
  import {key} from '/ui/desk.ts'
  import {Drafts} from '/ui/drafts.ts'
  import '/ui/style.css'
  const state=shallowRef()
  async function command(action,input) {
    if (action==='draft') return
    const {data,error}=await window.dispatch(action,input)
    if (error) throw new Error(error)
    await window.refresh(data)
  }
  const app=createApp({render(){
    const chat=state.value.conversations.find(c=>c.id===state.value.activeId)
    return h(ChatWindow,{key:chat.id,chat,visible:true})
  }})
  app.provide(key,{state,me:'me',command,drafts:new Drafts(command),detail:shallowRef(true),notify:()=>{},
    open:async id=>window.refresh(await window.navigate(id))})
  window.refresh=async data=>{
    const first=!state.value
    state.value=data
    if (first) app.mount('#app')
    await nextTick()
  }
`
let browser,script,style
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'mcp-scope',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script=output.find(o=>o.type==='chunk').code
  style=output.find(o=>o.fileName.endsWith('.css')).source
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const errors=[]
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try {browser=await chromium.launch({executablePath,channel,headless:true});return}
    catch(error){errors.push(error)}
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(()=>browser?.close())
const button=(page,name)=>page.getByRole('button',{name,exact:true})
async function preview(page,file){
  if(process.env.MAXFO_SCOPE_PREVIEW)await page.screenshot({
    path:resolve(process.env.MAXFO_SCOPE_PREVIEW,'mcp-scope-'+file+'.png'),animations:'disabled'})
}
async function room(t,{activeId='private',width=1200,intercept}={}){
  const page=await browser.newPage({offline:true,locale:'zh-CN',viewport:{width,height:680}})
  const calls=[],errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.setDefaultTimeout(8000)
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>typeof window.refresh==='function')
  const personal={kind:'ai',id:'private',ownerId:'me',memberIds:['me'],agentIds:['writer'],unread:0,title:'小满',directInstall:false}
  const main={...personal,kind:'project',id:'main',title:'出行准备'}
  const task={...main,kind:'task',id:'task',parentId:'main',title:'行程调研'}
  const data={session:{accountId:'me',username:'林晓',deviceId:'pc'},online:true,activeId,
    conversations:[personal,main,task,{...personal,id:'other'}],messages:[],friends:[],collaborations:[],
    agents:[{id:'writer',ownerId:'me',name:'小满',role:'通用助手'}],
    projects:[main,task].map(c=>({conversationId:c.id,status:'active',tasks:[],events:[],control:{canRun:true}}))}
  await page.exposeFunction('navigate',id=>{data.activeId=id;return data})
  await page.exposeFunction('dispatch',async(action,input)=>{
    calls.push({action,input})
    const response=await intercept?.(calls)
    if(response)return response
    if(action!=='mcp.market.scope'||input.conversationId!==data.activeId)return {error:'意外命令'}
    const room=data.conversations.find(c=>c.id===input.conversationId)
    for(const row of data.conversations)if((row.parentId||row.id)===(room.parentId||room.id))row.directInstall=input.allow
    return {data}
  })
  const refresh=()=>page.evaluate(data=>window.refresh(data),data)
  await refresh()
  const info=page.locator('.right .info')
  const toggle=info.getByRole('switch',{name:'允许直接安装工具和技能',exact:true})
  const check=async on=>info.locator('[role=switch][aria-checked="'+on+'"]:enabled').waitFor()
  return {page,calls,data,personal,main,task,info,toggle,refresh,check}
}

test('本机项目大群和小群共用原开关，核验后可直接安装启用和查询，修改只发送当前会话编号和选择',async t=>{
  const {page,info,toggle,check,calls,personal,data}=await room(t,{activeId:'main'})
  await check(false)
  assert.match(await info.innerText(),/仅在本机生效。项目运行期间，大群和所有任务小群共用此设置/)
  assert.match(await info.innerText(),/工具管理员核验通过.*跳过等待.*自动安装并启用.*待确认项.*天气和调研数据.*无需再次授权/)
  assert.match(await info.innerText(),/遵守智能体能力设置和停用选择.*其他项目、私聊和全局权限不变/)
  assert.doesNotMatch(await info.innerText(),/不会授予额外的数据访问权限/)
  await info.getByText('天气和调研的查询范围').click()
  assert.match(await info.innerText(),/Open-Meteo.*城市或坐标.*非商业用途/)
  assert.match(await info.innerText(),/本机 Codex.*检索公开网页.*去敏后的公开关键词.*不发送聊天记录或项目文件/)
  await toggle.click()
  await check(true)
  assert.equal(data.mcpWeatherAccess,undefined)
  assert.equal(data.mcpResearchAccess,undefined)
  await preview(page,'project')
  await info.locator('button.entry').filter({hasText:'行程调研'}).click()
  await button(page,'小群').click()
  await check(true)
  await toggle.press('Space')
  await check(false)
  await button(page,'大群').click()
  await check(false)
  assert.equal(personal.directInstall,false)
  assert.deepEqual(calls,['main','task'].map((conversationId,i)=>({action:'mcp.market.scope',input:{conversationId,allow:!i}})))
})

test('群信息原开关接入本机市场，小群核验后直接安装启用并执行查询，撤销后同一工具不再取数',async t=>{
  const store=new SqliteStore()
  const lookups=[],comparisons=[]
  const model={provider:'local',model:'offline-review',endpoint:'http://127.0.0.1:11434/v1',effort:'default',roles:['chat']}
  const market=new McpMarket(store,{
    accountId:'me',deviceId:'pc',online:()=>true,settings:()=>({model,retryCount:0}),
    agents:()=>[{id:'writer',ownerId:'me',name:'小满',role:'通用助手'}],
    scope:id=>['main','task'].includes(id)?JSON.stringify(['project','main','membership']):undefined,
    modelPort:{fetch:async(url,init)=>{
      const {offers}=JSON.parse(JSON.parse(String(init.body)).messages.at(-1).content)
      const item=offers.find(o=>o.id==='github-projects'&&o.installable)
      comparisons.push(item?.id)
      const content=JSON.stringify({recommended:item?.id??null,reason:'支持检索预设开源主题。'})
      return Response.json({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]})
    }},
    // Only model and GitHub transport are synthetic. No external connections.
    fetch:async url=>{
      lookups.push(new URL(String(url)).hostname)
      return Response.json({total_count:1,incomplete_results:false,items:[{
        full_name:'sample/group-chat',html_url:'https://github.com/sample/group-chat',private:false,
        updated_at:'2026-06-02T00:00:00Z',stargazers_count:42,license:{spdx_id:'MIT'},
      }]})
    },
  })
  t.after(()=>{market.close();store.close()})
  await market.command('mcp.market.settings',{automatic:false,onlineSearch:false,weatherAccess:false,researchAccess:false})
  const {page,data,info,toggle,check,calls,refresh}=await room(t,{activeId:'main',intercept:async rows=>{
    const {action,input}=rows.at(-1)
    if(action!=='mcp.market.scope')return {error:'意外命令'}
    await market.command(action,input)
    for(const c of data.conversations)if(['main','task'].includes(c.id))c.directInstall=market.directInstall(c.id)
    return {data}
  }})
  await toggle.click()
  await check(true)
  const context={actorId:'writer',requestId:'first',conversationId:'task',taskId:'work'}
  const approved=await market.missing(context,'GitHub 开源项目检索',()=>true,AbortSignal.timeout(5000))
  assert.deepEqual(comparisons,['github-projects'])
  assert.equal(approved.service,'maxfo-addon-github-projects',approved.notice)
  assert.equal(market.researchAccess,false)
  assert.equal(market.weatherAccess,false)
  assert.equal(market.installedFor('writer')[0].enabled,true)
  data.mcpRequests=market.list()
  assert.deepEqual(data.mcpRequests.map(r=>[r.status,r.decision,r.deadline]),[['installed','scope',undefined]])
  data.projects[1].tasks=[{id:'work',title:'查找开源项目',assigneeId:'writer',status:'running',dependsOn:[]}]
  await refresh()
  await info.locator('button.entry').filter({hasText:'行程调研'}).click()
  await button(page,'小群').click()
  const card=page.getByRole('region',{name:'MCP 安装申请'})
  await card.getByText('已按项目授权安装并验证').waitFor()
  assert.equal(await card.getByRole('checkbox').count(),0)
  assert.equal(await button(card,'查看调研权限').count(),0)
  const ctx={actorId:'writer',taskId:'work',runId:'first',main:true}
  const tools=market.turnTools(ctx.actorId,ctx.taskId,()=>true)
  market.bind(tools,ctx,()=>true,context)
  const [summary]=tools.search(ctx,'',{name:'search_projects'})
  const execute=id=>tools.execute(ctx,{id,ref:summary.ref,args:{topic:'ai-chat'}})
  const result=await execute('initial')
  assert.equal(result.status,'succeeded',JSON.stringify(result))
  assert.equal(result.output.structuredContent.projects[0].fullName,'sample/group-chat')
  await toggle.click()
  await check(false)
  await button(card,'查看调研权限').waitFor()
  assert.equal((await execute('after-revoke')).reason,'MCP_NETWORK_DENIED')
  assert.deepEqual(lookups,['api.github.com'])
  assert.deepEqual(calls.map(c=>c.action),['mcp.market.scope','mcp.market.scope'])
})

test('个人智能体会话设置仅影响本次私聊，离线时可查看，失败保留原值并可重试',async t=>{
  const pending=Promise.withResolvers()
  const {page,calls,info,toggle,check,refresh,data,main}=await room(t,{intercept:calls=>calls.length===1?pending.promise:undefined})
  await button(page,'会话设置').click()
  await check(false)
  assert.match(await info.innerText(),/仅在本机的当前私聊中生效/)
  assert.match(await info.innerText(),/已推荐且符合条件.*立即安装，包括待确认项.*关闭后恢复逐次询问.*不会授予额外的数据访问权限/)
  assert.doesNotMatch(await info.innerText(),/大群|任务小群/)
  await preview(page,'private')
  await toggle.click()
  try {
    await info.getByText('正在保存…').waitFor()
    assert.equal(await toggle.isEnabled(),false)
    assert.equal(await toggle.getAttribute('aria-checked'),'false')
  }finally{pending.resolve({error:'设置未保存，请重试'})}
  await info.getByRole('alert').waitFor()
  await check(false)
  await toggle.click()
  await check(true)
  assert.equal(await info.getByRole('alert').count(),0)
  data.online=false
  await refresh()
  assert.equal(await toggle.isEnabled(),false)
  assert.equal(await toggle.getAttribute('aria-checked'),'true')
  data.online=true
  await refresh()
  await check(true)
  assert.equal(main.directInstall,false)
  assert.deepEqual(calls,Array(2).fill({action:'mcp.market.scope',input:{conversationId:'private',allow:true}}))
  data.activeId='other'
  await refresh()
  await button(page,'会话设置').click()
  await check(false)
  // A decision on an installation card can update the same permission.
  data.conversations.find(c=>c.id==='other').directInstall=true
  await refresh()
  await check(true)
  assert.equal(calls.length,2)
})

test('无授权字段、真人会话、共享智能体、非本人项目和失效成员资格均隐藏开关',async t=>{
  const {page,calls,info,toggle,personal,data,refresh}=await room(t)
  await button(page,'会话设置').click()
  const original={...personal}
  for(const patch of [{directInstall:undefined},{directInstall:'true'},{kind:'direct'},{kind:'group'},{kind:'agent'},
    {kind:'project',ownerId:'other'},{kind:'task',ownerId:'other'},{memberIds:['me','other']},
    {asAgentId:'writer'},{viewerMembershipStale:true},{kind:'project',memberIds:['other']}]){
    data.conversations[0]={...original,...patch}
    await refresh()
    assert.ok(await info.isVisible())
    assert.equal(await info.getByRole('switch').count(),0)
    assert.equal(await button(page,'会话设置').count(),0)
  }
  data.conversations[0]=original
  data.agents[0].ownerId='other'
  await refresh()
  assert.equal(await toggle.count(),0)
  assert.ok(await button(page,'会话信息').isVisible())
  assert.deepEqual(calls,[])
})

test('320 像素手机从会话设置或小群进入，无水平溢出',async t=>{
  const {page,data,refresh,toggle,info,check}=await room(t,{width:320})
  for(const id of ['private','main','task']){
    data.activeId=id
    await refresh()
    const header=page.locator('.header')
    assert.ok(await header.evaluate(el=>el.scrollWidth<=el.clientWidth))
    if(id==='private')await preview(page,'phone-header')
    await button(header,id==='private'?'会话设置':'小群').click()
    await check(false)
    if(id!=='private')await info.getByText('天气和调研的查询范围').click()
    assert.ok(await info.evaluate(el=>[el,...el.querySelectorAll('.switch,.install')].every(node=>node.scrollWidth<=node.clientWidth)))
    assert.ok(await toggle.evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight))
    await preview(page,'phone-'+id)
  }
})
