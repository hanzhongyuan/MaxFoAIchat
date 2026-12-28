/** Real chat and task detail, offline Chrome, isolated host projections. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const entry = `
  import {createApp,h,shallowRef,nextTick} from 'vue'
  import ChatWindow from '/ui/components/ChatWindow.vue'
  import Workspace from '/ui/Workspace.vue'
  import {key} from '/ui/desk.ts'
  import {Drafts} from '/ui/drafts.ts'
  import '/ui/style.css'
  const state=shallowRef()
  const command=async (action,input)=>{
    if(action==='draft') return
    const {data,result,error}=await window.dispatch(action,input)
    if (error) throw new Error(error)
    await window.refresh(data)
    return result
  }
  const app=createApp({render(){
    if(window.useWorkspace)return h(Workspace,{state:state.value,command,notify:()=>{}})
    const chat=state.value.conversations.find(c=>c.id===state.value.activeId)
    return h(ChatWindow,{key:chat.id,chat,visible:true})
  }})
  app.provide(key,{state,me:'me',command,drafts:new Drafts(command),detail:shallowRef(true),notify:()=>{},
    settings(id,permission){window.destination=id;window.permission=permission}})
  window.refresh=async data=>{
    const initial=!state.value
    state.value=data
    if (initial) app.mount('#app')
    await nextTick()
  }
`
let script,style,browser
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'mcp-card',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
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
const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const cardOf=scope=>scope.getByRole('region',{name:'MCP 安装申请'})
async function preview(page,file){
  if(process.env.MAXFO_MCP_CARD_PREVIEW)await page.screenshot({
    path:resolve(process.env.MAXFO_MCP_CARD_PREVIEW,file+'.png'),animations:'disabled'})
}
async function chat(t,{kind='ai',viewport={width:920,height:770},intercept,workspace=false}={}) {
  const page=await browser.newPage({offline:true,viewport,locale:'zh-CN'})
  const errors=[],calls=[]
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(8000)
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>typeof window.refresh==='function')
  if(workspace)await page.evaluate(()=>{window.useWorkspace=true})
  const now=Date.now()+5000
  await page.clock.install({time:now-5000})
  await page.clock.pauseAt(now)
  const offer={id:'open-meteo',name:'Open-Meteo 天气预报',version:'1.0',description:'按城市查询天气预报。',source:'Open-Meteo',
    tools:['daily_weather'],permission:'安装仅在本机校验。查询时向 Open-Meteo 发送城市名和可选国家代码，预报请求发送经纬度。不会读取设备定位。',
    keywords:['天气'],kind:'bundled',installable:true,automatic:true}
  const other={...offer,id:'demo',name:'本地样例',permission:'无需联网',description:'读取本地样例用于演练。',source:'应用内置'}
  const remote={...other,id:'registry',name:'外部目录示例',kind:'registry',installable:false,automatic:false,
    source:'https://example.org/'+'x'.repeat(160),description:'<b>外部软件包</b>'}
  const room={id:'here',title:'出行准备',kind,ownerId:'me',memberIds:['me'],agentIds:['writer'],unread:0,directInstall:false}
  const request={id:'req',conversationId:'here',actorId:'writer',actorName:'小满',status:'pending',query:'天气预报',
    offers:[offer,other,remote],recommended:offer.id,reason:'按城市查询，能给出明天的降雨预报。',createdAt:now,updatedAt:now,deadline:now+600000,autoInstall:true}
  const message={id:'question',conversationId:'here',seq:1,status:'sent',senderId:'me',senderName:'林晓',
    text:'帮我看看广州明天会下雨吗？',createdAt:now-3000,mine:true}
  const task={id:'task',assigneeId:'writer',title:'查广州明天天气',dependsOn:[],status:'running',thinking:true}
  const project={conversationId:'here',goal:'了解天气后安排行程',status:'active',control:{canRun:true,holderId:'pc'},tasks:[task],events:[]}
  const data={session:{accountId:'me',username:'林晓',deviceId:'pc'},online:true,activeId:'here',conversations:[room,{...room,id:'elsewhere'}],
    links:[],requests:[],todos:[],devices:[],memories:[],records:[],tools:[],outbox:[],
    agents:[{id:'writer',name:'小满',role:'通用助手',ownerId:'me'}],messages:[message],projects:[],friends:[],collaborations:[],mcpRequests:[request]}
  if(kind!=='ai'){
    request.taskId=task.id
    data.projects.push(project)
  }
  await page.exposeFunction('dispatch',async(action,input)=>{
    calls.push({action,input})
    const response=await intercept?.(calls)
    if(response) return response
    if(action==='mcp.market.list')return {data,result:{available:[],installed:[],requests:data.mcpRequests,
      automatic:true,onlineSearch:true,weatherAccess:!!data.mcpWeatherAccess,researchAccess:data.mcpResearchAccess}}
    const row=data.mcpRequests.find(r=>r.id===input.id)
    if(action!=='mcp.market.respond'||!row)return {error:'未知操作'}
    Object.assign(row,{status:input.accept?'installed':'rejected',selected:input.offerId,decision:'manual'})
    if(input.weatherAccess)data.mcpWeatherAccess=true
    if(input.researchAccess)data.mcpResearchAccess=true
    if(input.always)room.directInstall=true
    return {data,result:row}
  })
  const refresh=()=>page.evaluate(input=>window.refresh(input),data)
  await refresh()
  return {page,card:cardOf(page.getByRole('log')),calls,refresh,data,request,room,project,task}
}

test('未确认的申请按宿主期限倒计时，切换会话后续计，到时只显示核对中，不在前端发起安装',async t=>{
  const {page,card,calls,refresh,data,request}=await chat(t)
  data.messages.push({...data.messages[0],id:'draft',status:'generating',seq:0,mine:false,agentId:'writer'})
  await refresh()
  assert.equal(await page.locator('.private-answer').count(),0)
  assert.equal(await card.getByRole('timer').innerText(),'10:00')
  assert.equal(await page.getByRole('log').getByRole('article').count(),1)
  await preview(page,'mcp-chat-approval')
  data.activeId='elsewhere'
  await refresh()
  assert.equal(await card.count(),0)
  await page.clock.fastForward(551000)
  data.activeId='here'
  await refresh()
  assert.equal(await card.getByRole('timer').innerText(),'00:49')
  await page.clock.fastForward(49000)
  assert.match(await card.innerText(),/已到时，正在核对安装状态/)
  assert.deepEqual(calls,[])
  Object.assign(request,{status:'installed',selected:'open-meteo',decision:'timeout'})
  await refresh()
  assert.match(await card.innerText(),/已自动安装并验证/)
  assert.match(await card.innerText(),/仅安装不会开启联网查询/)
  assert.equal(await card.getByRole('checkbox').count(),0)
  assert.equal(await page.locator('.private-answer').count(),1)
  await button(page,'查看天气权限').click()
  assert.equal(await page.evaluate(()=>window.destination),'mcp')
  assert.equal(await page.evaluate(()=>window.permission),'weatherAccess')
})

function researchOffers(request){
  const index={...request.offers[1],id:'market-index',name:'上交所指数收盘行情',permission:'发送公开指数代码。'}
  const github={...index,id:'github-projects',name:'GitHub 开源项目检索',permission:'发送预设主题。'}
  Object.assign(request,{query:'公开数据',offers:[index,github,request.offers[0]],recommended:index.id,reason:'可查询上证指数。'})
  return {index,github}
}

test('调研勾选按所选服务重置，仅明确同意后发送调研授权，不带出天气权限',async t=>{
  const {card,calls,request,refresh,data}=await chat(t,{viewport:{width:320,height:680}})
  const {index,github}=researchOffers(request)
  await refresh()
  const grant=card.getByRole('checkbox',{name:'同时开启本机调研数据授权'})
  assert.ok(!await grant.isChecked())
  assert.match(await card.innerText(),/上交所.*公开指数代码.*GitHub.*预设开源主题.*本机 Codex.*公开网页.*去敏后的公开关键词.*不发送聊天记录或项目文件/)
  assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth))
  await grant.check()
  await button(card,'比较 3 个候选').click()
  await button(card,'选择 '+github.name).click()
  assert.ok(!await grant.isChecked())
  await grant.check()
  await button(card,'选择 Open-Meteo 天气预报').click()
  assert.equal(await grant.count(),0)
  const weather=card.getByRole('checkbox',{name:/允许天气工具/})
  assert.ok(!await weather.isChecked())
  await weather.check()
  await button(card,'选择 '+index.name).click()
  assert.ok(!await grant.isChecked())
  await grant.check()
  data.mcpResearchAccess=true
  await refresh()
  assert.equal(await card.getByRole('checkbox').count(),0)
  data.mcpResearchAccess=false
  await refresh()
  assert.ok(!await grant.isChecked())
  await button(card,'选择 '+github.name).click()
  await grant.check()
  await button(card,'同意安装「'+github.name+'」').click()
  await card.getByText('已安装并验证').waitFor()
  assert.deepEqual(calls,[{action:'mcp.market.respond',input:{id:'req',accept:true,offerId:github.id,researchAccess:true}}])
  assert.equal(data.mcpWeatherAccess,undefined)
  assert.equal(await button(card,'查看调研权限').count(),0)
})

test('已授权天气不含调研，拒绝或本次对话一直允许均不隐式开启调研',async t=>{
  const {card,calls,request,refresh,data}=await chat(t)
  data.mcpWeatherAccess=true
  researchOffers(request)
  await refresh()
  await card.getByRole('checkbox').check()
  await button(card,'拒绝').click()
  await card.getByText('已拒绝').waitFor()
  Object.assign(request,{id:'new',status:'pending'})
  await refresh()
  assert.ok(!await card.getByRole('checkbox').isChecked())
  await button(card,'本次对话一直允许').click()
  await card.getByText('已安装并验证').waitFor()
  assert.deepEqual(calls,[
    {action:'mcp.market.respond',input:{id:'req',accept:false}},
    {action:'mcp.market.respond',input:{id:'new',accept:true,offerId:'market-index',always:true}},
  ])
  assert.equal(data.mcpResearchAccess,undefined)
  assert.match(await card.innerText(),/调研数据尚未授权/)
})

test('本项目一直允许涵盖天气和调研，无需二次确认，不改个人权限',async t=>{
  const {card,calls,request,refresh,room,data}=await chat(t,{kind:'task'})
  const {index,github}=researchOffers(request)
  const weather=request.offers[2]
  data.mcpWeatherAccess=data.mcpResearchAccess=false
  await refresh()
  await card.getByText(/本项目及其小群核验后/).click()
  assert.match(await card.innerText(),/大群和所有任务小群共用此设置/)
  assert.match(await card.innerText(),/本机 Codex.*公开网页/)
  assert.match(await card.innerText(),/Open-Meteo.*城市或坐标/)
  assert.match(await card.innerText(),/本项目一直允许」无需勾选/)
  await card.getByRole('checkbox').check()
  await button(card,'本项目一直允许').click()
  await card.getByText('已安装并验证').waitFor()
  assert.equal(room.directInstall,true)
  assert.equal(data.mcpResearchAccess,false)
  assert.equal(data.mcpWeatherAccess,false)
  assert.match(await card.innerText(),/直接安装并启用.*天气和调研数据/)
  for(const offer of [weather,index,github]){
    Object.assign(request,{status:'pending',id:'scope-'+offer.id,selected:undefined,recommended:offer.id})
    await refresh()
    assert.match(await card.innerText(),/工具管理员正在核验/)
    assert.equal(await card.getByRole('timer').count(),0)
    assert.equal(await card.getByRole('checkbox').count(),0)
    assert.equal(await card.getByRole('button',{name:/同意安装|允许|拒绝/}).count(),0)
    Object.assign(request,{status:'installed',decision:'scope',selected:offer.id})
    await refresh()
    assert.match(await card.innerText(),/已按项目授权安装并验证/)
    assert.doesNotMatch(await card.innerText(),/尚未授权|查看天气权限|查看调研权限|仅安装不会/)
  }
  room.directInstall=false
  await refresh()
  await button(card,'查看调研权限').waitFor()
  assert.deepEqual(calls,[{action:'mcp.market.respond',input:{id:'req',accept:true,offerId:index.id,always:true}}])
})

test('真实工作台从超时安装卡片直达调研开关，旧账号未授权，打开页面不更改权限',async t=>{
  const {page,card,calls,request,refresh}=await chat(t,{workspace:true,viewport:{width:1080,height:740}})
  const {index}=researchOffers(request)
  Object.assign(request,{status:'installed',selected:index.id,decision:'timeout'})
  await refresh()
  await button(card,'查看调研权限').click()
  const toggle=page.getByRole('switch',{name:'调研数据授权'})
  await toggle.waitFor()
  await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='调研数据授权')
  assert.ok(!await toggle.isChecked())
  assert.equal(await button(page,'权限').getAttribute('aria-pressed'),'true')
  assert.deepEqual(calls.map(c=>c.action),['mcp.market.list'])
})

test('申请卡片遵循宿主提供的期限，不会因修改默认等待时间重计',async t=>{
  const {page,card,calls,refresh,data,request}=await chat(t)
  request.deadline=request.createdAt+60_000
  data.settings={customization:{mcpWaitMinutes:1}}
  await refresh()
  assert.equal(await card.getByRole('timer').innerText(),'01:00')
  assert.match(await card.innerText(),/任务提前结束或授权失效时不会自动安装/)
  await page.clock.fastForward(15_000)
  data.settings.customization.mcpWaitMinutes=15
  await refresh()
  assert.equal(await card.getByRole('timer').innerText(),'00:45')
  await page.clock.fastForward(45_000)
  assert.match(await card.innerText(),/已到时，正在核对安装状态/)
  assert.deepEqual(calls,[])
})

test('比较候选不执行外部内容，手动改选后只提交选中工具，天气勾选不跨工具带出',async t=>{
  const {card,calls,refresh}=await chat(t)
  await card.getByRole('checkbox').check()
  await button(card,'比较 3 个候选').click()
  assert.equal(await card.getByText('<b>外部软件包</b>').count(),1)
  assert.equal(await card.getByRole('link').count(),0)
  assert.equal(await button(card,'选择 外部目录示例').count(),0)
  await button(card,'选择 本地样例').click()
  await refresh()
  assert.equal(await card.getByRole('checkbox').count(),0)
  assert.match(await card.innerText(),/将自动安装「Open-Meteo 天气预报」/)
  await button(card,'同意安装「本地样例」').click()
  await card.getByText('已安装并验证').waitFor()
  assert.match(await card.innerText(),/本地样例/)
  assert.deepEqual(calls,[{action:'mcp.market.respond',input:{id:'req',accept:true,offerId:'demo'}}])
})

test('关闭自动后仍显示本申请剩余时间，无推荐时需先选候选，拒绝或到期不会误报安装',async t=>{
  const {card,calls,refresh,request}=await chat(t)
  request.autoInstall=false
  await refresh()
  assert.match(await card.innerText(),/超时取消，不会自动安装/)
  assert.equal(await card.getByRole('timer').innerText(),'10:00')
  request.id='manual'
  delete request.recommended
  await refresh()
  assert.equal(await button(card,'同意安装').isEnabled(),false)
  await button(card,'选择 本地样例').click()
  assert.equal(await button(card,'同意安装「本地样例」').isEnabled(),true)
  request.status='cancelled'
  request.message='等待确认已超时，未自动安装。'
  await refresh()
  assert.match(await card.innerText(),/等待确认已超时，未自动安装/)
  assert.equal(await card.getByRole('timer').count(),0)
  assert.deepEqual(calls,[])
})

test('无需创建任务即可在群聊处理当前管理员的申请，换管理员后旧卡片消失',async t=>{
  const {page,card,calls,data,refresh,request,room,project}=await chat(t,{kind:'project'})
  room.managerId='manager'
  room.agentIds=[room.managerId]
  data.agents=[{id:room.managerId,name:'AI 管理员',role:'管理员',ownerId:'me',manager:true}]
  project.tasks=[]
  project.managerReply={requestId:'question'}
  delete request.taskId
  Object.assign(request,{actorId:room.managerId,actorName:'AI 管理员'})
  await refresh()
  assert.match(await card.innerText(),/AI 管理员.*天气预报/)
  assert.equal(await page.locator('.manager-answer').count(),0)
  assert.equal(await card.getByRole('timer').innerText(),'10:00')
  await button(card,'拒绝').click()
  await card.getByText('已拒绝').waitFor()
  assert.deepEqual(calls,[{action:'mcp.market.respond',input:{id:'req',accept:false}}])
  assert.equal(await page.locator('.manager-answer').count(),1)
  room.managerId='new-manager'
  await refresh()
  assert.equal(await card.count(),0)
  assert.equal(await page.locator('.manager-answer').count(),0)
})

test('群内交付后安装卡片让出聊天区，多项安装回执可在任务详情逐条查看',async t=>{
  const {page,card,calls,data,room,project,task,request,refresh}=await chat(t,{kind:'project'})
  room.directInstall=true
  project.managerReview=true
  Object.assign(request,{status:'installed',decision:'scope',selected:'open-meteo'})
  data.mcpRequests.push({...request,id:'second',query:'世界时钟',updatedAt:request.updatedAt+15},
    {...request,id:'third',query:'日期推算',updatedAt:request.updatedAt+30},
    {...request,id:'outside',taskId:'unrelated',query:'其他任务',updatedAt:request.updatedAt+40})
  await refresh()
  assert.match(await card.innerText(),/日期推算/)
  Object.assign(task,{status:'delivered',thinking:false,text:'明日预报与时区说明',version:1})
  await refresh()
  await card.waitFor({state:'hidden'})
  await button(page,'任务').click()
  await page.locator('button.task').filter({hasText:'查广州明天天气'}).click()
  const dialog=page.getByRole('dialog',{name:'任务详情'})
  assert.equal(await dialog.locator('[aria-label="任务成果正文"]').innerText(),task.text)
  const history=dialog.locator('details.install-history')
  assert.equal(await history.locator('summary').innerText(),'工具与技能安装记录 · 3 项')
  assert.equal(await history.getAttribute('open'),null)
  await history.locator('summary').click()
  const select=history.getByRole('combobox')
  assert.deepEqual(await select.locator('option').allTextContents(),['小满 · 日期推算','小满 · 世界时钟','小满 · 天气预报'])
  for(const [id,name] of [['req','天气预报'],['second','世界时钟'],['third','日期推算']]){
    await select.selectOption(id)
    assert.ok((await cardOf(history).innerText()).includes(name))
  }
  assert.equal(await history.getByRole('button',{name:'同意安装'}).count(),0)
  assert.deepEqual(calls,[])
})

test('项目详情只显示原执行者当前任务的申请，明确勾选后才同时提交天气授权',async t=>{
  const {page,calls,card,request,data,project,refresh}=await chat(t,{kind:'project'})
  await page.setViewportSize({width:320,height:680})
  data.mcpRequests.push({...request,id:'later',taskId:'other',query:'另一项任务',deadline:request.deadline+1000})
  project.tasks.push({...project.tasks[0],id:'other',title:'另一项任务'})
  await refresh()
  assert.equal(await page.locator('.task-progress').count(),0)
  const requests=page.getByRole('combobox')
  await requests.click()
  await requests.press('Escape')
  await requests.selectOption('later')
  assert.match(await card.innerText(),/另一项任务/)
  await button(page,'任务').click()
  await page.locator('button.task').filter({hasText:'查广州明天天气'}).click()
  const dialog=page.getByRole('dialog',{name:'任务详情'})
  const detail=cardOf(dialog)
  await detail.waitFor()
  assert.doesNotMatch(await detail.innerText(),/另一项任务/)
  assert.equal(await detail.getByRole('checkbox').isChecked(),false)
  await preview(page,'mcp-task-phone')
  assert.ok(await detail.evaluate(el=>el.querySelector('.decide').getBoundingClientRect().bottom<=
    el.closest('dialog').querySelector('.sheet-footer').getBoundingClientRect().top))
  await button(detail,'比较 3 个候选').click()
  assert.ok(await detail.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth))
  await detail.getByRole('checkbox').check()
  await button(detail,'同意安装').click()
  await detail.getByText('已安装并验证').waitFor()
  assert.deepEqual(calls,[{action:'mcp.market.respond',input:{id:'req',accept:true,offerId:'open-meteo',weatherAccess:true}}])
})

test('拒绝、错误重试和历史收拢，不在线索预览中泄漏其他会话或用户申请',async t=>{
  const {page,calls,card,data,room,request,refresh}=await chat(t,{intercept:rows=>rows.length===1 && {error:'服务未响应'}})
  delete request.deadline
  data.mcpRequests.push({...request,id:'foreign',actorId:'other',query:'他人申请'},
    {...request,id:'another',conversationId:'elsewhere',query:'其他会话'})
  await refresh()
  assert.equal(await page.getByRole('combobox').count(),0)
  assert.equal(await card.getByRole('timer').count(),0)
  await card.getByRole('checkbox').check()
  await button(card,'拒绝').click()
  assert.equal(await card.getByRole('alert').innerText(),'服务未响应')
  await button(card,'拒绝').click()
  await card.getByText('已拒绝').waitFor()
  assert.deepEqual(calls,[1,2].map(()=>({action:'mcp.market.respond',input:{id:'req',accept:false}})))
  data.mcpRequests.push(...Array.from({length:24},(_,i)=>({...request,id:'old'+i,query:'过往申请',updatedAt:request.updatedAt-1})))
  await refresh()
  assert.equal(await card.count(),1)
  assert.doesNotMatch(await page.locator('body').innerText(),/他人申请|过往申请|其他会话/)
  room.viewerMembershipStale=true
  await refresh()
  assert.equal(await card.count(),0)
  room.viewerMembershipStale=false
  data.messages[0].createdAt=request.updatedAt+500
  await refresh()
  assert.equal(await card.count(),0)
})

test('转移、暂停、改派或锁定后隐藏安装控件，已获准天气联网时不再请求授权',async t=>{
  const {card,calls,data,refresh,project,task}=await chat(t,{kind:'task'})
  for(const [target,key,next] of [[project.control,'holderId','laptop'],[task,'assigneeId','else'],[task,'status','paused'],
    [data.session,'locked',true],[project,'progressPending',true],[data.agents[0],'ownerId','other']]){
    const saved=target[key]
    target[key]=next
    await refresh()
    assert.equal(await card.count(),0,key)
    target[key]=saved
  }
  data.mcpWeatherAccess=true
  await refresh()
  assert.equal(await card.getByRole('checkbox').count(),0)
  await button(card,'同意安装').click()
  await card.getByText('已安装并验证').waitFor()
  assert.deepEqual(calls,[{action:'mcp.market.respond',input:{id:'req',accept:true,offerId:'open-meteo'}}])
})

test('个人对话允许后续直接安装，未勾选天气授权时只表达安装决定',async t=>{
  const {card,data,request,calls,refresh}=await chat(t)
  assert.match(await card.innerText(),/本机将在本次对话立即安装符合条件的工具和技能，含待确认项/)
  assert.equal(await button(card,'本项目一直允许').count(),0)
  await button(card,'本次对话一直允许').click()
  await card.getByText('已安装并验证').waitFor()
  assert.deepEqual(calls,[{action:'mcp.market.respond',input:{id:'req',accept:true,offerId:'open-meteo',always:true}}])
  assert.equal(data.mcpWeatherAccess,undefined)
  assert.match(await card.innerText(),/本机已允许本次对话直接安装.*可在会话设置中关闭/)
  assert.match(await card.innerText(),/天气数据尚未授权/)
  await button(card,'查看天气权限').waitFor()
  Object.assign(request,{decision:'scope',id:'future'})
  await refresh()
  assert.match(await card.innerText(),/已按对话授权安装并验证/)
  assert.equal(await button(card,'同意安装').count(),0)
})

test('小群技能申请显示项目范围、来源和试跑结果，与 MCP 申请区分，失败可直接去技能管理',async t=>{
  const {page,calls,refresh,request}=await chat(t,{kind:'task'})
  const skill={...request.offers[1],id:'writing',kind:'skill',name:'会议纪要',description:'按记录提取待办。',
    permission:'只安装文字说明，使用前试跑。',tools:[]}
  Object.assign(request,{offers:[skill],query:'整理会议纪要',recommended:skill.id,reason:'可按会议记录提取待办。'})
  await refresh()
  const card=page.getByRole('region',{name:'技能安装申请',exact:true})
  assert.match(await card.innerText(),/本项目及其小群核验后直接安装启用/)
  assert.doesNotMatch(await card.innerText(),/MCP|本次对话一直允许/)
  await button(card,'查看技能详情').click()
  assert.match(await card.innerText(),/精选文本技能/)
  assert.equal(await card.getByRole('checkbox').count(),0)
  await button(card,'本项目一直允许').click()
  await card.getByText('已安装并验证').waitFor()
  assert.deepEqual(calls,[{action:'mcp.market.respond',input:{id:'req',accept:true,offerId:'writing',always:true}}])
  assert.match(await card.innerText(),/本机已允许本项目及其小群直接安装/)
  Object.assign(request,{decision:'scope',id:'future',message:'技能已安装并通过试跑。'})
  await refresh()
  assert.match(await card.innerText(),/已按项目授权安装并验证/)
  assert.match(await card.innerText(),/通过试跑/)
  Object.assign(request,{status:'failed',message:'技能未通过试跑。'})
  await refresh()
  await button(page,'前往技能管理').click()
  assert.equal(await page.evaluate(()=>window.destination),'skills')
})

test('搜索中、安装中和不可用都不显示重复许可按钮，登录状态不受影响',async t=>{
  const {page,calls,data,room,refresh,request}=await chat(t)
  const available=request.offers
  Object.assign(request,{status:'searching',offers:[],reason:''})
  await refresh()
  const region=page.getByRole('log').getByRole('region')
  assert.match(await region.innerText(),/正在搜索并比较/)
  assert.equal(await region.getByRole('button').count(),0)
  Object.assign(request,{status:'unavailable',message:'没有符合要求的候选。'})
  await refresh()
  assert.match(await region.innerText(),/没有符合要求的候选/)
  assert.equal(await region.getByRole('timer').count(),0)
  await button(page,'前往工具目录').click()
  assert.equal(await page.evaluate(()=>window.destination),'tools')
  Object.assign(request,{status:'failed',offers:available,message:'验证失败。'})
  await refresh()
  await button(page,'前往 MCP 管理').click()
  assert.equal(await page.evaluate(()=>window.destination),'mcp')
  assert.equal(await page.evaluate(()=>window.permission),undefined)
  Object.assign(request,{status:'pending',offers:available,message:'',autoInstall:false})
  delete room.directInstall
  await refresh()
  assert.equal(await button(region,'本次对话一直允许').count(),0)
  assert.equal(await button(region,'同意安装').count(),1)
  room.directInstall=true
  await refresh()
  assert.equal(await button(region,'本次对话一直允许').count(),0)
  assert.equal(await button(region,'同意安装').count(),1)
  Object.assign(request,{status:'installing',selected:'open-meteo'})
  await refresh()
  assert.equal(await button(region,'同意安装').count(),0)
  assert.match(await region.innerText(),/正在安装并验证/)
  assert.deepEqual(calls,[])
  assert.equal(data.session.accountId,'me')
})
