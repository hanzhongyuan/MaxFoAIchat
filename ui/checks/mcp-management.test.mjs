/** node --test ui/checks/mcp-management.test.mjs — offline renderer and simulated host responses. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { McpMarket } from '../../src/host/mcp-market/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const entry = `
  import {createApp,h,nextTick} from 'vue'
  import Settings from '/ui/features/SettingsPanel.vue'
  import {useHost} from '/ui/host.ts'
  import '/ui/style.css'
  createApp({setup(){
    const host=useHost()
    window.refresh=async state=>{host.state.value=state;await nextTick()}
    return ()=>host.state.value && h(Settings,{state:host.state.value,command:host.command,initialSection:'mcp'})
  }}).mount('#app')
`

let browser,script,style
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'mcp-panel',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script=output.find(o=>o.type==='chunk').code
  style=output.find(o=>o.fileName.endsWith('.css')).source
  const executablePath=process.env.MAXFO_TEST_BROWSER
  const errors=[]
  for(const channel of executablePath?[undefined]:['chrome','msedge',undefined]){
    try{browser=await chromium.launch({executablePath,channel,headless:true});return}
    catch(error){errors.push(error)}
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(()=>browser?.close())

const unit={id:'unit-converter',name:'单位换算',version:'1.0.0',kind:'bundled',description:'换算长度、面积和速度。',
  source:'本机单位换算表',permission:'本机只读',tools:['unit_convert'],keywords:['长度'],installable:true,automatic:true}
const weather={...unit,id:'open-meteo',name:'天气预报',description:'按城市查询天气。',source:'Open-Meteo',
  permission:'联网查询需要单独授权',tools:['weather_forecast']}
const external={...unit,id:'registry-01',name:'第三方目录服务',kind:'registry',description:'<img src="https://example.invalid/1">',
  source:'https://example.invalid/'+'x'.repeat(180),installable:false,automatic:false,note:'需自行核实来源，手动接入。'}
const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const request={id:'request-1',status:'pending',conversationId:'room',actorId:'editor',actorName:'小满',
  createdAt:1,updatedAt:2,query:'需要换算距离',offers:[unit],recommended:unit.id,reason:'支持米和英尺。'}

async function panel(t,{intercept,agents,requests=[],clock=false}={}){
  const errors=[],calls=[]
  const page=await browser.newPage({offline:true,viewport:{width:1080,height:780},locale:'zh-CN'})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(6000)
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  const data={session:{accountId:'me',deviceId:'desk',username:'甲'},online:true,memories:[],devices:[],prompts:[],tools:[],
    agents:agents??[{id:'editor',name:'小满',role:'编辑',ownerId:'me'},{id:'reader',name:'小竹',role:'复核',ownerId:'me'},
      {id:'other',name:'其他人',role:'写作',ownerId:'someone'},{id:'group',name:'群管理员',role:'管理',ownerId:'me',manager:true}],
    mcpRequests:structuredClone(requests),mcpWeatherAccess:false}
  const market={available:[weather,unit],installed:[],requests:data.mcpRequests,automatic:true,onlineSearch:true,weatherAccess:false}
  function install(actorId,id){
    const offer=market.available.find(o=>o.id===id)
    const entry={offer,actorId,enabled:true,installedAt:1000,verifiedAt:2000}
    market.installed.push(entry)
    return entry
  }
  function respond(action,input){
    switch(action){
      case 'state':return {}
      case 'mcp.market.list':return {result:market}
      case 'mcp.market.search':return {result:{query:input.query,offers:[external,weather,unit],recommended:unit.id,
        reason:'单位换算可直接在本机执行，无需联网。',keyword:'length',notice:'仅比较可用权限。'}}
      case 'mcp.market.install':return {result:install(input.actorId,input.id)}
      case 'mcp.market.change':{
        const item=market.installed.find(i=>i.actorId===input.actorId&&i.offer.id===input.id)
        if(input.action==='refresh')item.verifiedAt=60_000
        else if(input.action==='remove')market.installed=market.installed.filter(i=>i!==item)
        else item.enabled=input.action==='enable'
        return {}
      }
      case 'mcp.market.respond':{
        const item=market.requests.find(r=>r.id===input.id)
        if(input.accept)install(item.actorId,input.offerId)
        item.status=input.accept?'installed':'rejected'
        item.updatedAt++
        return {result:item}
      }
      case 'mcp.market.settings':
        Object.assign(market,input)
        data.mcpWeatherAccess=market.weatherAccess
        data.mcpResearchAccess=market.researchAccess
        return {}
      case 'mcp.list':return {result:[]}
      default:throw new Error('意外命令 '+action)
    }
  }
  await page.route('**/*',async route=>{
    const req=route.request()
    if(req.url()==='http://localhost/')return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    if(req.url()!=='http://localhost/api'||req.method()!=='POST'){errors.push(req.url());return route.abort()}
    const {action,input}=req.postDataJSON()
    calls.push({action,input})
    try{
      const response=await intercept?.(action,input,market,data)??respond(action,input)
      await route.fulfill({status:response.error?400:200,json:{data,...response}})
    }catch(e){
      if(!page.isClosed())errors.push(e.message)
    }
  })
  if(clock)await page.clock.install()
  await page.goto('http://localhost/')
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.getByRole('group',{name:'MCP 功能'}).waitFor()
  const click=name=>button(page,name).click()
  const input=page.getByLabel('告诉工具管理员你的需求')
  const actor=page.getByRole('combobox',{name:'安装给'})
  const show=()=>page.evaluate(data=>window.refresh(data),data)
  const log=action=>calls.filter(c=>c.action===action).map(c=>c.input)
  async function fit(width){
    await page.setViewportSize({width,height:720})
    const overflow=await page.locator('.mf-content,.switcher,.mf-box,.mf-line,.mf-controls,.mf-row,.mcp-card,.mf-sheet').evaluateAll(
      nodes=>nodes.filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>[el.className,el.clientWidth,el.scrollWidth]))
    assert.deepEqual(overflow,[],width+'px')
  }
  return {page,click,input,actor,show,log,fit,calls,data,market}
}

test('本群管理员的已装工具按群名区分，可停用，外群或未绑定的管理员不能被选中',async t=>{
  const {data,market,show,click,actor,page,log}=await panel(t)
  const root={id:'room',kind:'project',title:'年报',managerId:'group',agentIds:['group'],ownerId:'me',memberIds:['me']}
  data.conversations=[root,{...root,id:'child',kind:'task',parentId:'room',title:'翻译',managerId:'child-mgr',agentIds:['child-mgr']},
    {...root,id:'other',ownerId:'other',managerId:'other-mgr',agentIds:['other-mgr']}]
  const manager=data.agents.find(a=>a.manager)
  for(const id of ['other-mgr','child-mgr','retired'])data.agents.push({...manager,id})
  await show()
  assert.deepEqual((await actor.locator('option').allTextContents()).slice(3),
    ['群管理员（年报） · 管理','群管理员（年报 / 翻译） · 管理'])
  await actor.selectOption('child-mgr')
  await click('安装 单位换算')
  await page.getByText(/已为群管理员（年报 \/ 翻译）安装并验证/).waitFor()
  assert.equal(market.installed[0].actorId,'child-mgr')
  await click('已安装')
  await page.getByText(/群管理员（年报 \/ 翻译） · 本机只读/).waitFor()
  await click('停用')
  await page.getByText('已停用',{exact:true}).waitFor()
  assert.deepEqual(log('mcp.market.change'),[{id:unit.id,actorId:'child-mgr',action:'disable'}])
})

test('群里允许直接安装后，管理员和本群历史申请不再要求个人权限，其他项目与全局设置保持独立',async t=>{
  const research={...unit,id:'market-index',name:'上交所指数收盘行情',permission:'查询公开指数。'}
  const row={...request,actorId:'group',actorName:'管理员',query:'查指数',offers:[research],recommended:research.id}
  const {page,data,show,click,actor,log,market,fit}=await panel(t,{requests:[row],intercept:(action,input,market)=>{
    if(action==='mcp.market.list')market.available=[weather,research]
  }})
  const main={id:'room',kind:'project',title:'调研项目',managerId:'group',agentIds:['group'],ownerId:'me',memberIds:['me'],directInstall:true}
  data.conversations=[main,{...main,id:'another',title:'其他项目',agentIds:['editor'],managerId:undefined,directInstall:false}]
  data.projects=data.conversations.map(room=>({conversationId:room.id,status:'active'}))
  data.mcpResearchAccess=market.researchAccess=false
  await show()
  await actor.selectOption('group')
  assert.equal(await page.getByRole('button',{name:/查看天气权限|查看调研权限/}).count(),0)
  await click('安装 上交所指数收盘行情')
  await page.getByText(/已为群管理员.*安装并验证/).waitFor()
  await click('已安装')
  assert.equal(await button(page,'个人调研查询未授权，查看权限').count(),0)
  await click('申请记录')
  const card=page.getByRole('region',{name:'MCP 安装申请'})
  await card.getByText('工具管理员正在核验').waitFor()
  assert.equal(await card.getByRole('checkbox').count(),0)
  assert.equal(await button(card,'同意安装').count(),0)
  assert.equal(await button(page,'MCP 管理').getAttribute('aria-description'),null)
  Object.assign(data.mcpRequests[0],{status:'installed',selected:research.id,decision:'scope',updatedAt:3})
  await show()
  await card.getByText('已按项目授权安装并验证').waitFor()
  assert.equal(await button(card,'查看调研权限').count(),0)
  await click('权限')
  assert.ok(!await page.getByRole('switch',{name:'调研数据授权'}).isChecked())
  assert.ok(!await page.getByRole('switch',{name:'天气数据授权'}).isChecked())
  assert.match(await page.locator('.mcp-management').innerText(),/核验通过即可安装、启用并查询天气和调研数据.*私聊仍需单独授权/)
  await click('找工具')
  await actor.selectOption('editor')
  await button(page,'查看调研权限').waitFor()
  await button(page,'查看天气权限').waitFor()
  await click('项目配置')
  await page.getByText(/在群信息中开启「允许直接安装工具和技能」/).waitFor()
  assert.equal(await page.getByRole('switch').count(),0)
  await fit(320)
  assert.equal(data.conversations[1].directInstall,false)
  assert.deepEqual(log('mcp.market.settings'),[])
  assert.deepEqual(log('mcp.market.respond'),[])
  assert.deepEqual(log('mcp.market.scope'),[])
})

test('切换安装对象会清除原对象的错误，失去授权后迟到的错误不会显示给新对象',async t=>{
  const held=Promise.withResolvers()
  const {page,actor,click,input,data,show,log}=await panel(t,{intercept:async(action,params)=>{
    if(action==='mcp.market.install'&&params.actorId==='group')return {error:'管理员未启用工具'}
    if(action==='mcp.market.search')return held.promise
  }})
  data.conversations=[{id:'room',kind:'project',title:'年报',managerId:'group',agentIds:['group'],ownerId:'me',memberIds:['me']}]
  await show()
  const warning=page.locator('.mcp-management [role=alert]')
  await actor.selectOption('group')
  await click('安装 单位换算')
  await warning.getByText('管理员未启用工具').waitFor()
  await actor.selectOption('editor')
  assert.equal(await warning.count(),0)
  await input.fill('查询天气')
  await click('查找并比较')
  await page.getByText(/正在查找和比较/).waitFor()
  data.agents.find(a=>a.id==='editor').ownerId='elsewhere'
  data.conversations=[]
  await show()
  held.resolve({error:'原智能体无权查询'})
  await button(page,'查找并比较').waitFor()
  assert.equal(await actor.inputValue(),'reader')
  assert.equal(await warning.count(),0)
  await click('安装 单位换算')
  await page.getByText('已为小竹安装并验证「单位换算」').waitFor()
  assert.deepEqual(log('mcp.market.install').map(r=>r.actorId),['group','reader'])
})

test('一句话比较工具，选中的本人智能体独立安装，刷新验证、启停与确认移除',async t=>{
  const {page,click,input,actor,log,fit,calls,market}=await panel(t)
  await input.waitFor()
  assert.deepEqual(calls.map(c=>c.action),['state','mcp.market.list'])
  assert.deepEqual(await actor.locator('option').allTextContents(),['选择智能体','小满 · 编辑','小竹 · 复核'])
  assert.ok(await button(page,'安装 单位换算').isDisabled())
  await actor.click()
  await actor.press('Escape')
  await actor.selectOption('reader')
  await input.click()
  await input.fill('  帮我换算英尺和米  ')
  await click('查找并比较')
  await page.getByText('推荐 单位换算',{exact:true}).waitFor()
  assert.deepEqual(log('mcp.market.search'),[{query:'帮我换算英尺和米',actorId:'reader'}])
  assert.match(await page.locator('.comparison').innerText(),/无需联网。[\s\S]*length[\s\S]*仅比较可用权限/)
  assert.equal(await page.locator('article').first().getAttribute('aria-label'),unit.name)
  const registry=page.getByRole('article',{name:external.name})
  assert.equal(await registry.locator('img,a,button').count(),0)
  await registry.locator('summary').click()
  assert.ok((await registry.innerText()).includes(external.source))
  for (const width of [320,390,560,761,1080]) await fit(width)
  await click('安装 单位换算')
  await page.getByText(/已为小竹安装并验证/).waitFor()
  assert.deepEqual(log('mcp.market.install'),[{actorId:'reader',id:unit.id}])
  await click('查看 单位换算 的安装状态')
  await click('刷新列表')
  await page.getByText(/小竹 · 本机只读/).waitFor()
  await click('找工具')
  await actor.selectOption('editor')
  assert.ok(await button(page,'安装 单位换算').isEnabled())
  await click('已安装')
  await page.getByText(/小竹 · 本机只读/).waitFor()
  await fit(320)
  await click('验证并刷新')
  await page.getByText(/已验证并刷新/).waitFor()
  await click('停用')
  await page.getByText('已停用',{exact:true}).waitFor()
  await click('启用')
  await page.getByText('已启用',{exact:true}).waitFor()
  await click('移除')
  await click('取消')
  assert.equal(market.installed.length,1)
  await click('移除')
  await fit(320)
  await click('确认移除')
  await page.getByText('还没有为智能体安装精选工具。').waitFor()
  assert.deepEqual(log('mcp.market.change'),['refresh','disable','enable','remove'].map(action=>({id:unit.id,actorId:'reader',action})))
  await click('查看精选')
  await input.waitFor()
})

test('新申请使用自定义等待时间，修改等待时间不改变权限开关或原有授权',async t=>{
  const {page,data,show,click,log}=await panel(t)
  data.settings={customization:{mcpWaitMinutes:3}}
  await show()
  const panelRoot=page.locator('.mcp-management')
  await panelRoot.getByText(/新申请等待 3 分钟/).waitFor()
  await click('调整权限')
  const toggle=minutes=>page.getByRole('switch',{name:minutes+' 分钟后自动安装',exact:true})
  assert.ok(await toggle(3).isChecked())
  assert.match(await panelRoot.innerText(),/任务提前结束或授权失效时不会自动安装/)
  data.settings.customization.mcpWaitMinutes=15
  await show()
  assert.equal(await toggle(3).count(),0)
  assert.ok(await toggle(15).isChecked())
  assert.deepEqual(log('mcp.market.settings'),[])
  await toggle(15).click()
  await page.getByText('权限已更新').waitFor()
  assert.deepEqual(log('mcp.market.settings'),[{automatic:false,onlineSearch:true,weatherAccess:false}])
})

test('在线目录、超时自动安装、天气取数分别授权，其他窗口更改时停止并重新核对',async t=>{
  const {page,click,actor,market,log,fit}=await panel(t)
  await actor.selectOption('editor')
  await click('安装 天气预报')
  await page.getByText(/已为小满安装并验证/).waitFor()
  assert.deepEqual(log('mcp.market.settings'),[])
  await click('查看天气权限')
  const toggle=name=>page.getByRole('switch',{name})
  const weatherAccess=toggle('天气数据授权')
  const automatic=toggle('10 分钟后自动安装')
  const onlineSearch=toggle('自动搜索在线目录')
  assert.ok(await automatic.isChecked() && await onlineSearch.isChecked() && !await weatherAccess.isChecked())
  assert.match(await page.locator('.mcp-management').innerText(),/Open-Meteo.*城市或坐标.*非商业/)
  await fit(320)
  await automatic.click()
  await page.getByText('权限已更新').waitFor()
  assert.ok(!await automatic.isChecked())
  await weatherAccess.click()
  await page.getByText('权限已更新').waitFor()
  assert.ok(await weatherAccess.isChecked())
  market.weatherAccess=false
  await onlineSearch.click()
  await page.getByText(/权限已在其他位置更新/).waitFor()
  assert.ok(!await weatherAccess.isChecked())
  assert.ok(await onlineSearch.isChecked())
  await onlineSearch.click()
  await page.getByText('权限已更新').waitFor()
  assert.deepEqual(log('mcp.market.settings'),[
    {automatic:false,onlineSearch:true,weatherAccess:false},
    {automatic:false,onlineSearch:true,weatherAccess:true},
    {automatic:false,onlineSearch:false,weatherAccess:false},
  ])
})

test('旧账号调研权限默认关闭，开关相互独立，跨窗口撤销时不会被其他设置覆盖',async t=>{
  const {page,click,market,log,fit}=await panel(t)
  await click('搜索设置')
  await page.getByLabel('查找设置项').fill('调研数据授权 Codex')
  await page.getByRole('button',{name:/自动安装与联网权限/}).click()
  assert.equal(await button(page,'权限').getAttribute('aria-pressed'),'true')
  const access=page.getByRole('switch',{name:'调研数据授权'})
  const weatherAccess=page.getByRole('switch',{name:'天气数据授权'})
  assert.ok(!await access.isChecked())
  assert.match(await access.evaluate(el=>document.getElementById(el.getAttribute('aria-describedby')).textContent),
    /上交所.*公开指数代码.*GitHub.*预设开源主题.*本机 Codex.*公开网页.*去敏后的公开关键词.*不发送聊天记录或项目文件/)
  assert.deepEqual(log('mcp.market.settings'),[])
  await fit(320)
  await access.click()
  await page.getByText('权限已更新').waitFor()
  assert.ok(await access.isChecked() && !await weatherAccess.isChecked())
  await weatherAccess.click()
  await page.getByText('权限已更新').waitFor()
  assert.ok(await weatherAccess.isChecked() && await access.isChecked())
  market.researchAccess=false
  await weatherAccess.click()
  await page.getByText(/权限已在其他位置更新/).waitFor()
  assert.ok(!await access.isChecked() && await weatherAccess.isChecked())
  assert.deepEqual(log('mcp.market.settings'),[
    {automatic:true,onlineSearch:true,weatherAccess:false,researchAccess:true},
    {automatic:true,onlineSearch:true,weatherAccess:true,researchAccess:true},
  ])
})

function offlineMarket(t,scope){
  const store=new SqliteStore()
  const agents=[{id:'editor',name:'小满',role:'编辑',ownerId:'me'}]
  let network=0
  const backend=new McpMarket(store,{
    accountId:'me',deviceId:'desk',agents:()=>agents,online:()=>true,scope,
    settings:()=>({model:{provider:'demo',roles:[]}}),
    fetch:async()=>{network++;throw new Error('此测试禁止外部连接')},
  })
  t.after(()=>{backend.close();store.close();assert.equal(network,0)})
  const intercept=async(action,input,market,data)=>{
    if(!action.startsWith('mcp.market.'))return
    const result=await backend.command(action,input)
    data.mcpRequests=backend.list()
    data.mcpWeatherAccess=backend.weatherAccess
    data.mcpResearchAccess=backend.researchAccess
    return {result}
  }
  return {backend,agents,intercept}
}

test('真实本机申请点本项目一直允许后，首个任务就获得可用服务，其他项目和个人权限不变',async t=>{
  const scope=id=>JSON.stringify(['project',id==='child'?'main':id,'member'])
  const {backend,agents,intercept}=offlineMarket(t,scope)
  await backend.command('mcp.market.settings',{automatic:false,onlineSearch:false,weatherAccess:false,researchAccess:false})
  const context={actorId:'editor',requestId:'current',conversationId:'child',taskId:'work'}
  const pending=backend.missing(context,'GitHub 开源项目检索',()=>true,new AbortController().signal)
  await new Promise(resolve=>setImmediate(resolve))
  const [row]=backend.list()
  assert.equal(row.status,'pending')
  const {page,click,log}=await panel(t,{agents,intercept:async(action,input,market,data)=>{
    const response=await intercept(action,input,market,data)
    const main={id:'main',kind:'project',title:'调研项目',ownerId:'me',memberIds:['me'],agentIds:['editor']}
    data.conversations=[{...main,directInstall:backend.directInstall('main')},
      {...main,id:'child',kind:'task',parentId:'main',title:'产品调研',directInstall:backend.directInstall('child')}]
    return response
  }})
  await click('申请记录')
  if(!row.recommended)await click('选择 GitHub 开源项目检索')
  const grant=page.getByRole('checkbox',{name:'同时开启本机调研数据授权'})
  assert.ok(!await grant.isChecked())
  await click('本项目一直允许')
  await page.getByText('已安装并验证',{exact:true}).waitFor()
  assert.deepEqual(log('mcp.market.respond'),[{id:row.id,accept:true,offerId:'github-projects',always:true}])
  assert.deepEqual(log('mcp.market.settings'),[])
  assert.equal(await button(page,'查看调研权限').count(),0)
  assert.equal(backend.researchAccess,false)
  assert.equal(backend.weatherAccess,false)
  assert.equal(backend.researchAllowed(context),true)
  assert.equal(backend.researchAllowed({...context,conversationId:'main'}),true)
  assert.equal(backend.researchAllowed({...context,conversationId:'other'}),false)
  const first=await pending
  assert.equal(first.service,'maxfo-addon-github-projects',first.notice)
})

test('真实本机申请记录中的调研勾选独立生效，另处撤销后历史申请可直达权限',async t=>{
  const {backend,agents,intercept}=offlineMarket(t)
  const grants={automatic:true,onlineSearch:false,weatherAccess:false,researchAccess:false}
  await backend.command('mcp.market.settings',grants)
  const pending=backend.missing({requestId:'research',actorId:'editor',conversationId:'room'},
    'GitHub 开源项目检索',()=>true,new AbortController().signal)
  await new Promise(resolve=>setImmediate(resolve))
  const [row]=backend.list()
  assert.equal(row.status,'pending')
  const {page,click,log,data,show,fit}=await panel(t,{agents,intercept})
  await click('查看 1 项申请')
  await click('刷新申请')
  if(!row.recommended)await click('选择 GitHub 开源项目检索')
  const grant=page.getByRole('checkbox',{name:'同时开启本机调研数据授权'})
  assert.ok(!await grant.isChecked())
  await fit(320)
  await grant.check()
  await page.getByRole('button',{name:/^同意安装/}).click()
  await page.getByText('已安装并验证',{exact:true}).waitFor()
  assert.deepEqual(log('mcp.market.respond'),[{id:row.id,accept:true,offerId:'github-projects',researchAccess:true}])
  assert.equal((await pending).service,'maxfo-addon-github-projects')
  assert.equal(backend.researchAccess,true)
  assert.equal(backend.weatherAccess,false)
  assert.equal(await button(page,'查看调研权限').count(),0)
  await backend.command('mcp.market.settings',grants)
  data.mcpResearchAccess=backend.researchAccess
  await show()
  await click('查看调研权限')
  const access=page.getByRole('switch',{name:'调研数据授权'})
  assert.ok(!await access.isChecked())
  assert.ok(await access.evaluate(el=>document.activeElement===el))
  assert.deepEqual(log('mcp.market.settings'),[])
})

test('申请卡片确认后同步已安装，变化的状态只刷新列表，保留工具目录与手动接入',async t=>{
  const {page,click,show,log,data,market,fit}=await panel(t,{requests:[request]})
  data.conversations=[{id:'main',title:'月报项目',kind:'project'},{id:'room',parentId:'main',title:'统计组',kind:'task',directInstall:false}]
  await show()
  await click('申请记录')
  await page.getByText('等你确认安装').waitFor()
  await page.getByText('月报项目 / 统计组').waitFor()
  assert.equal(await button(page,'本项目一直允许').count(),1)
  await fit(320)
  await click('同意安装')
  await page.getByText('已安装并验证',{exact:true}).waitFor()
  assert.deepEqual(log('mcp.market.respond'),[{id:request.id,accept:true,offerId:unit.id}])
  await click('已安装')
  await page.getByText(/小满 · 本机只读/).waitFor()
  market.requests=data.mcpRequests=[{...request,id:'new-request',updatedAt:20}]
  await show()
  await click('申请记录')
  await page.getByText('等你确认安装').waitFor()
  await click('手动接入')
  assert.deepEqual(log('mcp.list'),[])
  await page.getByText('本机只读 MCP 服务',{exact:true}).click()
  await button(page,'新增服务').waitFor()
  await fit(320)
  await click('工具目录')
  await click('在线 MCP 目录')
  await click('前往 MCP 管理')
  await page.getByLabel('告诉工具管理员你的需求').waitFor()
  assert.deepEqual(log('mcp.list'),[{}])
})

test('无智能体也能搜索，四分钟比较不中断、不重复请求，失败可重试，断线后清理旧内容',async t=>{
  const held=Promise.withResolvers()
  let first=true
  const {page,click,input,log,data,show}=await panel(t,{agents:[],clock:true,intercept:async action=>{
    if(action==='mcp.market.search'&&first){first=false;return held.promise}
  }})
  await input.fill('时区换算')
  await click('查找并比较')
  await page.getByText(/正在查找和比较/).waitFor()
  await page.clock.fastForward(240_000)
  assert.ok(await button(page,'比较中…').isDisabled())
  assert.equal(log('state').length,1)
  assert.deepEqual(log('mcp.market.search'),[{query:'时区换算'}])
  held.resolve({error:'比较失败，请检查模型'})
  await page.getByRole('alert').getByText('比较失败，请检查模型').waitFor()
  await click('查找并比较')
  await page.getByText('推荐 单位换算',{exact:true}).waitFor()
  assert.ok(await button(page,'安装 单位换算').isDisabled())
  data.online=false
  await show()
  assert.equal(await page.locator('article').count(),0)
  data.online=true
  await show()
  await page.getByText('精选 MCP').waitFor()
  assert.equal(await page.locator('.comparison').count(),0)
  assert.deepEqual(log('mcp.market.install'),[])
})

test('真实本机 MCP 目录 · 关闭在线搜索后可比较、安装和验证本机服务，已审核远程服务提示联网',async t=>{
  const {backend,agents,intercept}=offlineMarket(t)
  const {page,click,input,actor,log,fit}=await panel(t,{agents,intercept})
  await input.waitFor()
  assert.equal(await actor.inputValue(),'editor')
  const remote=page.getByRole('article',{name:'微软技术文档'})
  assert.ok(await button(remote,'安装 微软技术文档').isEnabled())
  assert.match(await remote.innerText(),/安装时联网验证/)
  await fit(320)
  await click('权限')
  await page.getByRole('switch',{name:'自动搜索在线目录'}).click()
  await page.getByText('权限已更新').waitFor()
  await click('找工具')
  await input.fill('想找能查天气预报的工具')
  await click('查找并比较')
  await page.locator('.comparison').waitFor()
  await fit(320)
  assert.match(await page.locator('.comparison').innerText(),/本机目录/)
  await click('安装 Open-Meteo 天气预报')
  await page.getByText(/已为小满安装并验证/).waitFor()
  await click('已安装')
  await click('验证并刷新')
  await page.getByText(/已验证并刷新/).waitFor()
  const actual=await backend.command('mcp.market.list',{})
  assert.equal(actual.installed.length,1)
  assert.equal(actual.installed[0].offer.id,weather.id)
  assert.equal(actual.installed[0].actorId,'editor')
  assert.ok(actual.installed[0].verifiedAt>0)
  assert.equal(actual.weatherAccess,false)
  assert.deepEqual(log('mcp.market.install'),[{id:weather.id,actorId:'editor'}])
  assert.equal(actual.researchAccess,false)
  await click('找工具')
  await click('查看精选')
  const index=page.getByRole('article',{name:'上交所指数收盘行情'})
  await button(index,'查看调研权限').click()
  const access=page.getByRole('switch',{name:'调研数据授权'})
  assert.ok(!await access.isChecked() && await access.evaluate(el=>document.activeElement===el))
  await click('找工具')
  await click('安装 GitHub 开源项目检索')
  await page.getByText(/已为小满安装并验证/).waitFor()
  assert.equal(backend.researchAccess,false)
  await click('已安装')
  await page.getByText(/这里显示个人查询权限。.*群内查询无需再开个人权限/).waitFor()
  await click('个人调研查询未授权，查看权限')
  assert.ok(!await access.isChecked())
  await access.click()
  await page.getByText('权限已更新').waitFor()
  assert.equal(backend.researchAccess,true)
  await click('已安装')
  assert.equal(await button(page,'个人调研查询未授权，查看权限').count(),0)
  await click('个人天气查询未授权，查看权限')
  assert.ok(!await page.getByRole('switch',{name:'天气数据授权'}).isChecked())
  await access.click()
  await page.getByText('权限已更新').waitFor()
  const after=await backend.command('mcp.market.list',{})
  assert.equal(after.researchAccess,false)
  assert.equal(after.weatherAccess,false)
  assert.equal(after.onlineSearch,false)
  assert.deepEqual(after.installed.map(i=>i.offer.id).sort(),['github-projects','open-meteo'])
})

test('读取失败可以重试，比较期间原智能体失去授权不沿用结果，不自动发起安装',async t=>{
  const held=Promise.withResolvers()
  let fail=true
  const {page,actor,click,input,data,show,log}=await panel(t,{intercept:async action=>{
    if(action==='mcp.market.list'&&fail){fail=false;return {error:'目录暂不可用'}}
    if(action==='mcp.market.search')return held.promise
  }})
  await page.getByText('目录暂不可用').waitFor()
  await click('权限')
  await click('找工具')
  await click('重新读取')
  await actor.selectOption('reader')
  await input.fill('比较天气工具')
  await click('查找并比较')
  await page.getByText(/正在查找和比较/).waitFor()
  data.agents.find(a=>a.id==='reader').ownerId='elsewhere'
  await show()
  held.resolve({result:{query:'比较天气工具',recommended:weather.id,offers:[weather],reason:'旧智能体的比较结果'}})
  await button(page,'查找并比较').waitFor()
  assert.equal(await actor.inputValue(),'editor')
  assert.equal(await page.locator('.comparison').count(),0)
  assert.deepEqual(log('mcp.market.install'),[])
  assert.equal(log('mcp.market.search').length,1)
})
