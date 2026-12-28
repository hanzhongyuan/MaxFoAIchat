/** Real Workspace, offline Chromium, in-memory Vite output and simulated role receipts. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { coreAgents, projectTurnRules } from '../../src/shared/system-agents.ts'
import { systemRoleIds } from '../../src/shared/system-roles.ts'

const entry = [
  "import {createApp,h,shallowRef,nextTick} from 'vue'",
  "import Workspace from '/ui/Workspace.vue'",
  "import '/ui/style.css'",
  'const state=shallowRef()',
  'const command=async(action,input={})=>{',
  '  const {error,result}=await window.dispatch(action,input)',
  '  if(error)throw new Error(error)',
  '  return result',
  '}',
  'window.notices=[]',
  'const notify=text=>window.notices.push(text)',
  "const app=createApp({render:()=>h(Workspace,{state:state.value,command,notify})})",
  'window.refresh=async data=>{',
  '  const first=!state.value',
  '  state.value=data',
  "  if(first)app.mount('#app')",
  '  await nextTick()',
  '}',
].join('\n')
let script,style,browser
before(async()=>{
  const {output}=await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'system-friends',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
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

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
function call(role,id,operation,options={}) {
  const startedAt=Date.now()-300000
  return {id,role,operation,startedAt,endedAt:startedAt+2300,version:1,status:'succeeded',kind:'model',
    model:'codex-default',effort:'medium',...options}
}
async function preview(page,file) {
  if(process.env.MAXFO_SYSTEM_PREVIEW)await page.screenshot({path:resolve(process.env.MAXFO_SYSTEM_PREVIEW,file+'.png'),animations:'disabled'})
}
async function workspace(t,{intercept,viewport={width:1120,height:760},outbox=[]}={}) {
  const errors=[],calls=[]
  const page=await browser.newPage({offline:true,viewport,locale:'zh-CN'})
  t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(8000)
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  const data={session:{accountId:'me',username:'小林',deviceId:'here'},online:true,
    conversations:[],projects:[],messages:[],friends:[],collaborations:[],links:[],requests:[],todos:[],devices:[],
    agents:[{id:'writer',name:'普通写作助手',role:'写作',ownerId:'me'}],memories:[],records:[],tools:[],outbox,
    settings:{model:{roles:['chat','planning'],provider:'codex',model:'codex-default',effort:'default'}}}
  const profiles=Object.fromEntries(systemRoleIds.map(id=>[id,{id,version:1,instructions:coreAgents[id].instructions,customized:false}]))
  const versions=Object.fromEntries(systemRoleIds.map(id=>[id,{1:profiles[id]}]))
  function change(role,instructions) {
    const version=profiles[role].version+1
    const updated={id:role,version,instructions,customized:instructions!==coreAgents[role].instructions,updatedAt:Date.now()}
    profiles[role]=versions[role][version]=updated
    return updated
  }
  const entries={manager:[
    call('manager','first','回应群内提问',{status:'running',endedAt:undefined,startedAt:Date.now()}),
    call('manager','second','核对项目进度',{kind:'local',model:undefined,effort:undefined}),
    call('manager','third','判断待补充信息',{status:'failed',startedAt:Date.now()-660000,endedAt:Date.now()-658500})
  ]}
  const bodies={}
  const feedback={enabled:false,pending:0,available:true}
  await page.exposeFunction('dispatch',async(action,input)=>{
    const role=input.role
    calls.push({action,input})
    const intercepted=await intercept?.({action,input,change,profiles,calls,entries})
    if(intercepted)return intercepted
    if(action==='system.list')return {result:Object.values(profiles)}
    if(action==='system.history')return {result:{profile:profiles[role],entries:entries[role]??[]}}
    if(action==='system.detail'){
      const entry=entries[role]?.find(row=>row.id===input.id)
      return entry ? {result:{entry,...bodies[input.id]}} : {error:'本机调用记录已失效'}
    }
    if(action==='system.feedback.status')return {result:feedback}
    if(action==='system.feedback.set'){
      feedback.enabled=input.enabled
      if(!feedback.enabled)feedback.pending=0
      return {result:feedback}
    }
    if(action==='system.version')return {result:versions[role][input.version]}
    if(action==='system.save'||action==='system.reset'){
      if(input.expectedVersion!==profiles[role].version)return {error:'系统好友职责已更新，请刷新后重新核对'}
      return {result:change(role,action==='system.reset'?coreAgents[role].instructions:input.instructions)}
    }
    if(action==='records.list')return {result:{rows:[],total:0}}
    if(action==='mcp.market.list')return {result:{available:[],installed:[],requests:[],automatic:true,onlineSearch:false,weatherAccess:false}}
    return {error:'意外命令 '+action}
  })
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>typeof window.refresh==='function')
  const refresh=()=>page.evaluate(data=>window.refresh(data),data)
  await refresh()
  const nav=page.getByRole('navigation',{name:'主要功能'})
  await button(nav,'系统好友').click()
  const list=page.getByRole('complementary',{name:'系统好友列表'})
  const detail=page.locator('section.role-detail')
  const history=detail.getByRole('region',{name:'调用历史'})
  const dialog=page.getByRole('dialog')
  const edit=()=>button(detail,'编辑工作指令').click()
  const editor=dialog.getByRole('textbox',{name:'工作指令'})
  const invocation=history.getByRole('region',{name:'调用详情',exact:true})
  const inspect=operation=>button(history,'查看调用详情 · '+operation).click()
  return {page,calls,data,profiles,change,entries,bodies,feedback,refresh,nav,list,detail,history,invocation,inspect,dialog,edit,editor}
}

test('系统好友独立显示所有岗位，使用实际模型路由，通讯录仍可进入工作记录',async t=>{
  const {page,nav,list,detail,history,calls,data,refresh}=await workspace(t)
  await button(detail,'编辑工作指令').waitFor()
  assert.equal(await button(nav,'系统好友').getAttribute('aria-current'),'page')
  assert.equal(await list.locator('button.friend').count(),systemRoleIds.length)
  assert.equal(await list.locator('.friend .badge svg').count(),systemRoleIds.length)
  assert.equal(new Set(await list.locator('.friend .badge').evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).backgroundColor))).size,systemRoleIds.length)
  assert.match(await page.locator('.profile header').first().innerText(),/沿用日常对话 · 本机 Codex/)
  assert.match(await history.innerText(),/进行中/)
  assert.match(await history.innerText(),/本机处理/)
  assert.match(await history.innerText(),/失败/)
  assert.equal(await page.locator('.compose,.feed,.list,.contacts').count(),0)
  assert.doesNotMatch(await list.innerText(),/普通写作助手/)
  await preview(page,'system-friends')
  for(const id of systemRoleIds) {
    const name=coreAgents[id].name
    await button(list,name).click()
    await detail.getByText(coreAgents[id].instructions,{exact:true}).waitFor()
    assert.equal(await detail.getAttribute('aria-label'),name+'岗位详情')
    assert.equal(await page.locator('[aria-label="输入消息"],[aria-label="新建"]').count(),0)
    assert.equal(await button(detail,'找工具 / 管理 MCP').count(),id==='tools'?1:0)
    if(id==='chat'){
      await detail.getByText('岗位说明',{exact:true}).click()
      await detail.getByText(projectTurnRules,{exact:true}).waitFor()
    }
  }
  await button(list,coreAgents.experience.name).click()
  await history.getByText('还没有调用记录').waitFor()
  assert.match(await history.innerText(),/还没有调用记录/)
  assert.match(await page.locator('.profile header').first().innerText(),/沿用任务规划/)
  data.settings.model.roles.push('experience')
  data.settings.model.overrides={experience:{model:'专用模型',effort:'high'}}
  await refresh()
  assert.match(await page.locator('.profile header').first().innerText(),/当前模型 · 专用模型/)
  assert.ok(calls.every(c=>['system.list','system.history'].includes(c.action)))
  await button(nav,'通讯录').click()
  assert.equal(await page.locator('.contacts').getByText('普通写作助手',{exact:true}).count(),1)
  await button(page,'工作记录').click()
  await page.getByLabel('筛选工作记录').waitFor()
})

test('工作指令显式保存和恢复默认，调用时版本始终只读，权限范围保留',async t=>{
  const {page,list,detail,history,dialog,edit,editor,calls,profiles}=await workspace(t)
  await edit()
  assert.equal(await editor.inputValue(),coreAgents.manager.instructions)
  assert.equal(await editor.getAttribute('maxlength'),'8000')
  assert.ok(await button(dialog,'保存指令').isDisabled())
  await editor.fill('   ')
  assert.ok(await button(dialog,'保存指令').isDisabled())
  const next='先简要概括进度。\n优先列出需要我决定的事项。'
  await editor.fill(next)
  await preview(page,'system-friends-edit')
  await button(dialog,'保存指令').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(profiles.manager.version,2)
  assert.equal(profiles.manager.instructions,next)
  assert.match(await button(list,'AI 管理员').innerText(),/已自定义/)
  assert.match(await detail.innerText(),/第 2 版/)
  const save=calls.find(c=>c.action==='system.save')
  const {requestId,...input}=save.input
  assert.match(requestId,/^[0-9a-f-]{36}$/)
  assert.deepEqual(input,{role:'manager',expectedVersion:1,instructions:next})
  await button(history,'查看第 1 版指令').first().click()
  await dialog.getByText(coreAgents.manager.instructions,{exact:true}).waitFor()
  assert.equal(await dialog.getByRole('textbox').count(),0)
  assert.deepEqual(calls.at(-1),{action:'system.version',input:{role:'manager',version:1}})
  await preview(page,'system-friends-history')
  await button(dialog,'关闭').click()
  assert.equal(await detail.locator('.copy').innerText(),next)
  await button(detail,'恢复默认').click()
  assert.equal(calls.filter(c=>c.action==='system.reset').length,0)
  await button(dialog,'确认恢复默认').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(profiles.manager.version,3)
  assert.equal(profiles.manager.instructions,coreAgents.manager.instructions)
  assert.deepEqual(Object.keys(calls.at(-1).input).sort(),['expectedVersion','requestId','role'])
  assert.equal(calls.at(-1).input.expectedVersion,2)
  assert.doesNotMatch(await button(list,'AI 管理员').innerText(),/已自定义/)
})

test('并发更新保留草稿，核对新版本后再提交，失败重试沿用请求编号',async t=>{
  let writes=0
  const {page,edit,editor,dialog,detail,profiles,calls}=await workspace(t,{intercept({action,change}){
    if(action!=='system.save')return
    writes++
    if(writes===1)change('manager','另一个窗口保存的指令')
    if(writes===2)return {error:'此次保存暂未完成'}
  }})
  await edit()
  await editor.fill('我正在编辑的指令')
  const save=button(dialog,'保存指令')
  await save.click()
  await dialog.getByText('另一个窗口保存的指令',{exact:true}).waitFor()
  assert.ok(await save.isDisabled())
  assert.equal(await editor.inputValue(),'我正在编辑的指令')
  assert.equal(profiles.manager.version,2)
  await preview(page,'system-friends-conflict')
  await button(dialog,'已核对，保留我的草稿').click()
  await save.click()
  await dialog.getByRole('alert').filter({hasText:'此次保存暂未完成'}).waitFor()
  assert.equal(await editor.inputValue(),'我正在编辑的指令')
  await save.click()
  await dialog.waitFor({state:'hidden'})
  const inputs=calls.filter(c=>c.action==='system.save').map(c=>c.input)
  assert.deepEqual(inputs.map(i=>i.expectedVersion),[1,2,2])
  assert.notEqual(inputs[0].requestId,inputs[1].requestId)
  assert.deepEqual(inputs[1],inputs[2])
  assert.match(await detail.innerText(),/第 3 版/)
  assert.equal(await detail.locator('.copy').innerText(),'我正在编辑的指令')
  await edit()
  await editor.fill('暂时不保存')
  await page.keyboard.press('Escape')
  await button(dialog,'继续编辑').click()
  assert.equal(await editor.inputValue(),'暂时不保存')
  await button(dialog,'取消').click()
  await button(dialog,'放弃修改').click()
  assert.equal(writes,3)
})

test('历史向前翻页按游标加载并去重，刷新回到最新记录，读取版本失败可重试',async t=>{
  let failed=false,initial=true
  const {history,dialog,calls}=await workspace(t,{intercept({action,input,profiles}){
    if(action==='system.version' && !failed){
      failed=true
      return {error:'当前读取未完成'}
    }
    if(action!=='system.history')return
    const profile=profiles.manager
    const row=call('manager','middle','上一次调用',{status:'cancelled'})
    if(input.cursor)return {result:{profile,entries:[row,call('manager','old','更早调用',{status:'interrupted',endedAt:undefined})]}}
    if(initial){
      initial=false
      return {result:{profile,entries:[row],next:'cursor1'}}
    }
    return {result:{profile,entries:[call('manager','new','最新调用')]}}
  }})
  await button(history,'加载更多').click()
  await history.getByText('更早调用',{exact:true}).waitFor()
  assert.equal(await history.getByRole('listitem').count(),2)
  assert.equal(await button(history,'加载更多').count(),0)
  assert.match(await history.innerText(),/已取消/)
  assert.match(await history.innerText(),/已中断/)
  assert.deepEqual(calls.at(-1),{action:'system.history',input:{role:'manager',cursor:'cursor1'}})
  await button(history,'刷新调用历史').click()
  await history.getByText('最新调用',{exact:true}).waitFor()
  assert.equal(await history.getByRole('listitem').count(),1)
  assert.deepEqual(calls.at(-1),{action:'system.history',input:{role:'manager'}})
  await button(history,'查看第 1 版指令').click()
  await dialog.getByText('当前读取未完成',{exact:true}).waitFor()
  await button(dialog,'重新读取版本').click()
  await dialog.getByText(coreAgents.manager.instructions,{exact:true}).waitFor()
})

test('调用详情按需单条读取，原文安全换行、分开复制，模型、用时和指令版本仍可核对',async t=>{
  const {page,calls,bodies,history,invocation,inspect,dialog}=await workspace(t)
  const demand='核对下周一的项目进度。\n列出需要负责人确认的事项。'
  const response='已完成 2 项。\n  请确认汇报时间与场地。\n原文标记 <b>待确认</b> [资料](https://example.org)'
  bodies.second={demand,response}
  await page.evaluate(()=>{
    window.copies=[]
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copies.push(text)}})
  })
  await history.getByText('核对项目进度',{exact:true}).waitFor()
  assert.match(await history.innerText(),/只显示本机记录.*换机.*不会从服务器拉取.*不会补录/)
  assert.equal(await invocation.count(),0)
  assert.equal(calls.filter(c=>c.action==='system.detail').length,0)
  await inspect('核对项目进度')
  await button(invocation,'复制需求').waitFor()
  assert.deepEqual(calls.filter(c=>c.action==='system.detail'),[{action:'system.detail',input:{role:'manager',id:'second'}}])
  assert.deepEqual(await invocation.locator('p.text').allTextContents(),[demand,response])
  assert.equal(await invocation.locator('b,a,img,script').count(),0)
  assert.equal(await invocation.locator('p.text').first().evaluate(el=>getComputedStyle(el).whiteSpace),'pre-wrap')
  const row=history.getByRole('listitem').filter({hasText:'核对项目进度'})
  assert.match(await row.innerText(),/本机处理/)
  assert.match(await row.innerText(),/用时 2.3 秒/)
  await preview(page,'system-friends-invocation')
  await button(invocation,'复制需求').click()
  await button(invocation,'复制返回内容').click()
  assert.deepEqual(await page.evaluate(()=>window.copies),[demand,response])
  await button(row,'查看第 1 版指令').click()
  await dialog.getByText(coreAgents.manager.instructions,{exact:true}).waitFor()
  await button(dialog,'关闭').click()
  await button(history,'收起调用详情 · 核对项目进度').click()
  assert.equal(await invocation.count(),0)
  assert.doesNotMatch(await history.innerText(),/汇报时间与场地/)
  assert.equal(calls.filter(c=>c.action==='system.detail').length,1)
})

test('进行中单独刷新状态和结果，缺正文的旧记录和未完成调用给出说明',async t=>{
  const {history,calls,entries,bodies,invocation,inspect}=await workspace(t)
  bodies.first={demand:'下一步要做什么？'}
  await inspect('回应群内提问')
  await invocation.getByText(/调用仍在进行/).waitFor()
  assert.equal(await button(invocation,'复制返回内容').count(),0)
  const first=entries.manager[0]
  Object.assign(first,{status:'succeeded',endedAt:first.startedAt+1100})
  bodies.first.response='先确认交付时间。'
  await button(invocation,'刷新本次调用').click()
  await invocation.getByText('先确认交付时间。').waitFor()
  const row=history.getByRole('listitem').filter({hasText:'回应群内提问'})
  assert.match(await row.innerText(),/已完成/)
  assert.match(await row.innerText(),/用时 1.1 秒/)
  assert.equal(await button(invocation,'刷新本次调用').count(),0)
  await inspect('核对项目进度')
  await invocation.getByText('本条记录未保存需求。').waitFor()
  assert.match(await invocation.innerText(),/本条记录未保存返回内容/)
  assert.equal(await invocation.getByRole('button',{name:/复制/}).count(),0)
  assert.doesNotMatch(await history.innerText(),/先确认交付时间/)
  await inspect('判断待补充信息')
  await invocation.getByText(/调用失败，.*返回内容/).waitFor()
  assert.deepEqual(calls.filter(c=>c.action==='system.detail').map(c=>c.input.id),['first','first','second','third'])
  assert.equal(calls.filter(c=>c.action==='system.history').length,1)
})

test('切换条目或岗位、锁定、换号时舍弃详情和延迟返回，刷新历史不保留已失效的正文',async t=>{
  const first=Promise.withResolvers(),third=Promise.withResolvers()
  const {page,history,data,entries,bodies,refresh,list,invocation,inspect}=await workspace(t,{intercept({action,input}){
    if(action==='system.detail' && input.id==='first')return first.promise
    if(action==='system.detail' && input.id==='third')return third.promise
  }})
  bodies.second={demand:'此账号的本机需求',response:'此账号的本机结果'}
  await inspect('回应群内提问')
  try{
    await invocation.getByText(/正在读取本机记录/).waitFor()
    await inspect('核对项目进度')
    await invocation.getByText('此账号的本机结果').waitFor()
  }finally{first.resolve({result:{entry:entries.manager[0],demand:'第一条延迟需求'}})}
  await refresh()
  assert.equal(await invocation.count(),1)
  assert.doesNotMatch(await history.innerText(),/第一条延迟需求/)
  await inspect('判断待补充信息')
  try{
    await invocation.getByText(/正在读取本机记录/).waitFor()
    assert.doesNotMatch(await history.innerText(),/此账号的本机/)
    await button(list,'日常对话').click()
    await history.getByText('还没有调用记录').waitFor()
  }finally{third.resolve({result:{entry:entries.manager[2],response:'上个岗位的延迟返回'}})}
  await refresh()
  assert.equal(await invocation.count(),0)
  await button(list,'AI 管理员').click()
  await inspect('核对项目进度')
  await invocation.getByText('此账号的本机结果').waitFor()
  data.session.accountId='another'
  await refresh()
  assert.equal(await invocation.count(),0)
  assert.doesNotMatch(await page.locator('body').innerText(),/此账号的本机|上个岗位的延迟返回/)
  data.session.accountId='me'
  await refresh()
  await inspect('核对项目进度')
  await invocation.getByText('此账号的本机结果').waitFor()
  entries.manager=[]
  await button(history,'刷新调用历史').click()
  await history.getByText('还没有调用记录').waitFor()
  assert.equal(await invocation.count(),0)
  data.session.locked=true
  await refresh()
  assert.equal(await history.count(),0)
})

test('拒绝错位回执，重新读取仅请求原记录，失效时不会保留旧正文',async t=>{
  let reads=0
  const {history,invocation,inspect,calls}=await workspace(t,{intercept({action,entries}){
    if(action!=='system.detail')return
    if(++reads===1)return {result:{entry:entries.manager[1],demand:'不匹配的记录正文'}}
    if(reads===2)return {result:{entry:entries.manager[0],demand:'之前可见的需求'}}
    return {error:'记录已失效'}
  }})
  await inspect('回应群内提问')
  await invocation.getByRole('alert').filter({hasText:'不匹配'}).waitFor()
  assert.doesNotMatch(await history.innerText(),/不匹配的记录正文/)
  await button(invocation,'重新读取详情').click()
  await invocation.getByText('之前可见的需求').waitFor()
  await button(invocation,'刷新本次调用').click()
  await invocation.getByText('记录已失效').waitFor()
  assert.doesNotMatch(await history.innerText(),/之前可见的需求/)
  assert.deepEqual(calls.filter(c=>c.action==='system.detail').map(c=>c.input.id),['first','first','first'])
})

test('320 像素可查看长需求与返回，复制失败可选取原文，不出现横向溢出',async t=>{
  const {page,list,bodies,history,invocation,inspect}=await workspace(t,{viewport:{width:320,height:620}})
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw new Error('denied')}}}))
  await button(list,'AI 管理员').click()
  bodies.second={demand:'请检查下面列出的任务。\n'+'进度明细\n'.repeat(120),response:'请核对这段连续文本。\n'+'ABC'.repeat(4000)}
  await inspect('核对项目进度')
  await button(invocation,'复制返回内容').waitFor()
  assert.deepEqual(await invocation.locator('p.text').allTextContents(),[bodies.second.demand,bodies.second.response])
  assert.ok(await history.evaluate(el=>[el,...el.querySelectorAll('li,.invocation-detail,.text')].every(x=>x.clientWidth>=x.scrollWidth)))
  assert.ok(await invocation.locator('p.text').evaluateAll(nodes=>nodes.every(el=>el.scrollHeight>el.clientHeight)))
  await preview(page,'system-friends-invocation-phone')
  await button(invocation,'复制返回内容').click()
  await invocation.getByRole('alert').filter({hasText:'手动复制'}).waitFor()
  assert.equal(await invocation.locator('p.text').last().textContent(),bodies.second.response)
})

test('使用改进仅点开读取本机状态，必须本人勾选才开启，换岗共用设置并能随时关闭',async t=>{
  const {page,calls,feedback,list,history,dialog,refresh}=await workspace(t)
  const entry=button(history,'参与使用改进')
  const consent=dialog.getByRole('checkbox',{name:'我已了解上述内容，同意参与使用改进'})
  const requests=()=>calls.filter(c=>c.action.startsWith('system.feedback'))
  await entry.waitFor()
  assert.deepEqual(requests(),[])
  await entry.click()
  await consent.waitFor()
  assert.equal(await consent.isChecked(),false)
  const text=await dialog.innerText()
  assert.match(text,/默认关闭，未经本人同意不会上传.*本机当前账号的所有系统好友/)
  assert.match(text,/需求和返回正文经敏感信息过滤后单向上传到当前服务器，不补传已有记录/)
  assert.match(text,/岗位、操作、调用类型、指令版本、状态、耗时和随机反馈编号/)
  assert.match(text,/可能包含业务信息.*服务器维护者可查看并分析.*仅用于改进产品/)
  assert.match(text,/随时取消勾选.*清除尚未发送的记录.*不会撤回.*不会从服务器拉取/)
  await preview(page,'system-friends-feedback')
  await button(dialog,'关闭').click()
  await button(list,'日常对话').click()
  await history.getByText('还没有调用记录').waitFor()
  await refresh()
  assert.deepEqual(requests(),[{action:'system.feedback.status',input:{}}])
  await entry.click()
  await consent.check()
  await dialog.getByText('已开启',{exact:true}).waitFor()
  assert.equal(feedback.enabled,true)
  await button(dialog,'关闭').click()
  feedback.pending=3
  await button(list,'工具管理员').click()
  await entry.click()
  await dialog.getByText('待上传 3 条').waitFor()
  assert.ok(await consent.isChecked())
  await consent.uncheck()
  await dialog.getByText('已关闭',{exact:true}).waitFor()
  assert.equal(feedback.pending,0)
  assert.deepEqual(requests().filter(c=>c.action==='system.feedback.set').map(c=>c.input),[{enabled:true},{enabled:false}])
  assert.equal(calls.filter(c=>c.action==='system.detail').length,0)
})

test('使用改进在 320 像素单机模式不能开启，已有授权仍可关闭',async t=>{
  const {page,list,history,dialog,calls,feedback}=await workspace(t,{viewport:{width:320,height:620}})
  feedback.available=false
  await button(list,'AI 管理员').click()
  await button(history,'参与使用改进').click()
  await dialog.getByText(/单机模式/).waitFor()
  const consent=dialog.getByRole('checkbox')
  assert.ok(await consent.isDisabled())
  assert.equal(await consent.isChecked(),false)
  assert.ok(await dialog.evaluate(el=>[el,...el.querySelectorAll('.sheet-body,.feedback')].every(node=>node.scrollWidth<=node.clientWidth)))
  assert.equal(calls.filter(c=>c.action==='system.feedback.set').length,0)
  Object.assign(feedback,{enabled:true,pending:2})
  await button(dialog,'刷新使用改进状态').click()
  await dialog.getByText('待上传 2 条').waitFor()
  assert.ok(await consent.isChecked())
  assert.ok(await consent.isEnabled())
  await preview(page,'system-friends-feedback-phone')
  await consent.uncheck()
  await dialog.getByText('已关闭',{exact:true}).waitFor()
  assert.ok(await consent.isDisabled())
  assert.deepEqual(calls.at(-1),{action:'system.feedback.set',input:{enabled:false}})
})

test('使用改进丢弃已关闭页面的迟到授权，异常或保存失败时不假报成功也不重试写入',async t=>{
  const delayed=Promise.withResolvers()
  let reads=0
  const {history,dialog,refresh,calls,data}=await workspace(t,{intercept({action}){
    if(action==='system.feedback.status'){
      if(++reads===1)return delayed.promise
      if(reads===2)return {result:{enabled:'true',available:true,pending:0}}
    }
    if(action==='system.feedback.set')return {error:'授权未保存'}
  }})
  try{
    await button(history,'参与使用改进').click()
    await dialog.getByText(/正在读取本机状态/).waitFor()
    await button(dialog,'关闭').click()
    await button(history,'参与使用改进').click()
    await dialog.getByRole('alert').waitFor()
    assert.equal(await dialog.getByRole('checkbox').count(),0)
    await button(dialog,'重新读取本机状态').click()
    await dialog.getByText('已关闭',{exact:true}).waitFor()
  }finally{delayed.resolve({result:{enabled:true,available:true,pending:17}})}
  await refresh()
  assert.equal(await dialog.getByRole('checkbox').isChecked(),false)
  await dialog.getByRole('checkbox').click()
  await dialog.getByRole('alert').filter({hasText:'授权未保存'}).waitFor()
  assert.doesNotMatch(await dialog.innerText(),/已开启|待上传 17 条/)
  await button(dialog,'重新读取本机状态').click()
  await dialog.getByText('已关闭',{exact:true}).waitFor()
  assert.equal(calls.filter(c=>c.action==='system.feedback.set').length,1)
  data.session.accountId='other'
  await refresh()
  assert.equal(await dialog.count(),0)
})

test('加载失败可恢复，切换岗位后的过期记录和错位响应不会展示，锁定时关闭编辑器',async t=>{
  const delayed=Promise.withResolvers()
  let attempts=0,lists=0
  const {page,list,detail,history,dialog,edit,data,refresh,profiles}=await workspace(t,{intercept({action,input,profiles}){
    if(action==='system.list' && !lists++)return {error:'清单暂不可用'}
    if(action!=='system.history')return
    if(input.role==='chat')return delayed.promise
    if(input.role==='manager' && !attempts++)return {error:'读取暂时失败'}
    if(input.role==='review')return {result:{profile:profiles.review,entries:[call('manager','wrong','不匹配记录')]}}
  }})
  await list.getByText(/清单暂不可用/).waitFor()
  await button(list,'重新加载岗位').click()
  await list.getByRole('alert').waitFor({state:'hidden'})
  await detail.getByText('读取暂时失败',{exact:true}).waitFor()
  await button(detail,'重新加载').click()
  await history.getByText('回应群内提问').waitFor()
  await button(list,'日常对话').click()
  try{
    await detail.getByText('正在读取岗位…').waitFor()
    await button(list,'任务规划').click()
    await history.getByText('还没有调用记录').waitFor()
  }finally{delayed.resolve({result:{profile:profiles.chat,entries:[call('chat','past','已经切走的岗位')]}})}
  await refresh()
  assert.doesNotMatch(await detail.innerText(),/已经切走的岗位/)
  assert.match(await detail.innerText(),/还没有调用记录/)
  await button(list,'任务审查').click()
  await detail.getByRole('alert').waitFor()
  assert.doesNotMatch(await detail.innerText(),/不匹配记录/)
  await button(list,'任务规划').click()
  await edit()
  data.session.locked=true
  await refresh()
  assert.equal(await dialog.count(),0)
  assert.equal(await page.locator('section.role-detail,.system-friends').count(),0)
})

test('320 像素手机可从底栏滚动选择末尾岗位，查看和编辑长指令，返回列表',async t=>{
  const {page,calls,nav,list,detail,edit,editor,dialog,history}=await workspace(t,{viewport:{width:320,height:620},outbox:[{id:'queued'}]})
  assert.equal(await detail.count(),0)
  assert.equal(calls.filter(c=>c.action==='system.history').length,0)
  assert.ok(await nav.evaluate(el=>[el,...el.querySelectorAll('.rail-links')].every(node=>node.scrollWidth<=node.clientWidth)))
  await preview(page,'system-friends-phone')
  await page.setViewportSize({width:320,height:540})
  const last=coreAgents[systemRoleIds.at(-1)].name
  await button(list,last).scrollIntoViewIfNeeded()
  assert.ok(await list.evaluate(el=>el.querySelector('.friend:last-child').getBoundingClientRect().bottom<=el.getBoundingClientRect().bottom+1))
  await button(list,last).click()
  await history.getByText('还没有调用记录').waitFor()
  assert.equal(await nav.isVisible(),false)
  assert.ok(await detail.evaluate(el=>el.scrollWidth<=el.clientWidth))
  await preview(page,'system-friends-phone-detail')
  await edit()
  await editor.fill('经验'.repeat(4000))
  assert.ok(await dialog.evaluate(el=>[el,...el.querySelectorAll('.sheet-body,.sheet-footer')].every(node=>node.scrollWidth<=node.clientWidth)))
  await button(dialog,'保存指令').click()
  await dialog.waitFor({state:'hidden'})
  assert.equal(await detail.locator('.copy').innerText(),'经验'.repeat(4000))
  await button(page,'返回系统好友列表').click()
  assert.ok(await button(list,last).isVisible())
  assert.match(await button(list,last).innerText(),/已自定义/)
  assert.equal(await nav.isVisible(),true)
  assert.deepEqual(calls.map(c=>c.action),['system.list','system.history','system.save'])
})

for (const viewport of [{width:1120,height:760},{width:320,height:620}]) {
  test('工具管理员独立保存指令、查看原版本并按需前往 MCP 管理，再返回原岗位 · '+viewport.width,async t=>{
    const {page,calls,list,detail,history,dialog,edit,editor,profiles,entries,data,refresh}=await workspace(t,{viewport})
    entries.tools=[call('tools','search','核对工具候选')]
    await button(list,'工具管理员').click()
    await history.getByText('核对工具候选').waitFor()
    assert.match(await page.locator('.profile header').first().innerText(),/沿用日常对话 · 本机 Codex/)
    const open=button(detail,'找工具 / 管理 MCP')
    assert.ok(await open.evaluate(el=>el.getBoundingClientRect().bottom<=window.innerHeight))
    assert.ok(await detail.evaluate(el=>el.scrollWidth<=el.clientWidth))
    await preview(page,'system-friends-tools-'+viewport.width)
    data.settings.model.roles.push('tools')
    data.settings.model.overrides={tools:{model:'工具推荐专用',effort:'high'}}
    await refresh()
    assert.match(await page.locator('.profile header').first().innerText(),/当前模型 · 工具推荐专用/)
    await edit()
    const instructions='优先比较工具需要的数据范围和接入条件。'
    await editor.fill(instructions)
    await button(dialog,'保存指令').click()
    await dialog.waitFor({state:'hidden'})
    assert.equal(profiles.tools.instructions,instructions)
    assert.equal(profiles.manager.instructions,coreAgents.manager.instructions)
    await button(history,'查看第 1 版指令').click()
    await dialog.getByText(coreAgents.tools.instructions,{exact:true}).waitFor()
    await button(dialog,'关闭').click()
    assert.ok(calls.every(c=>c.action.startsWith('system.')))
    await open.click()
    const settings=page.getByRole('navigation',{name:'设置分类'})
    const mcp=page.getByRole('region',{name:'MCP 管理',exact:true})
    await mcp.getByLabel('告诉工具管理员你的需求').waitFor()
    assert.equal(await button(settings,'MCP 管理').getAttribute('aria-current'),'page')
    await preview(page,'system-friends-mcp-'+viewport.width)
    assert.deepEqual(calls.filter(c=>!c.action.startsWith('system.')),[{action:'mcp.market.list',input:{}}])
    if(viewport.width>760){
      const base={provider:'codex',endpoint:'http://127.0.0.1:0/codex/v1',effort:'medium'}
      data.modelCatalog={revision:'one',profiles:[
        {...base,id:'main',name:'常用模型',model:'codex-default'},
        {...base,id:'tools',name:'工具推荐',model:'工具推荐专用'}
      ],assignments:{chat:{profileId:'main'},planning:{profileId:'main'},tools:{profileId:'tools',effort:'high'}}}
      await refresh()
      await button(settings,'岗位').click()
      await button(page,'工具管理员工作指令与记录').click()
      await detail.getByText(instructions,{exact:true}).waitFor()
      await button(history,'参与使用改进').click()
      await dialog.getByRole('checkbox').waitFor()
      assert.deepEqual(calls.at(-1),{action:'system.feedback.status',input:{}})
      await button(dialog,'关闭').click()
      await open.click()
      await mcp.getByLabel('告诉工具管理员你的需求').waitFor()
      assert.deepEqual(calls.filter(c=>!c.action.startsWith('system.')).map(c=>c.action),['mcp.market.list','mcp.market.list'])
    }
    await button(page,'返回聊天').click()
    await detail.getByText(instructions,{exact:true}).waitFor()
    assert.equal(await detail.getAttribute('aria-label'),'工具管理员岗位详情')
    assert.ok(await open.isVisible())
    if(viewport.width===320){
      await button(page,'返回系统好友列表').click()
      assert.equal(await button(list,'工具管理员').getAttribute('aria-current'),'true')
    }
  })
}
