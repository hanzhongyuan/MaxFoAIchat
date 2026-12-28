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
  await page.exposeFunction('dispatch',async(action,input)=>{
    const role=input.role
    calls.push({action,input})
    const intercepted=await intercept?.({action,input,change,profiles,calls,entries})
    if(intercepted)return intercepted
    if(action==='system.list')return {result:Object.values(profiles)}
    if(action==='system.history')return {result:{profile:profiles[role],entries:entries[role]??[]}}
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
  return {page,calls,data,profiles,change,entries,refresh,nav,list,detail,history,dialog,edit,editor}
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
