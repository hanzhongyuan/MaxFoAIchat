/** Real Workspace, in-memory Vite output, explicit host projections. No service or user profile is used. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const entry = `
  import {createApp,h,shallowRef,nextTick} from 'vue'
  import Workspace from '/ui/Workspace.vue'
  import '/ui/style.css'
  import '/ui/features/features.css'
  const state = shallowRef()
  window.notices = []
  const notify = text=>window.notices.push(text)
  const command = async (action,input={})=>{
    if (action==='draft') return
    const {data,result,error} = await window.dispatch(action,input)
    if (error) throw new Error(error)
    state.value = data
    await nextTick()
    return result
  }
  window.refresh = ()=>command('state')
  window.refresh().then(()=>createApp({render:()=>h(Workspace,{state:state.value,command,notify})}).mount('#app'))
`

let script,style,browser
before(async()=>{
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'task-reply',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:'fixture',output:{inlineDynamicImports:true}}}
  })
  script = output.find(o=>o.type==='chunk').code
  style = output.find(o=>o.fileName.endsWith('.css')).source
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({executablePath,channel,headless:true}); return }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(()=>browser?.close())

const button = (scope,name)=>scope.getByRole('button',{name,exact:true})
async function preview(page,file) {
  if (process.env.MAXFO_STATUS_PREVIEW) await page.screenshot({path:resolve(process.env.MAXFO_STATUS_PREVIEW,file+'.png'),animations:'disabled'})
}
async function detail(t,{pending=false,question=false,supplement=false,codex=false,fromFeed=false,dispatch,viewport={width:1024,height:740}}={}) {
  const room = {id:'project',title:question?'出行安排':'年报',kind:pending?'task':'project',ownerId:'me',memberIds:['me'],revision:1,
    agentIds:['writer','editor'],draft:'群聊中的独立草稿',lastText:'',unread:0,archived:false,lastAt:Date.now()}
  const personal = {...room,id:'private',title:'小程',kind:'ai',agentIds:['writer'],draft:''}
  const task = {id:'answer',assigneeId:'writer',title:'核对年报',status:'submitted',version:'v1',text:'初稿采用上年度口径。',dependsOn:[]}
  const other = {...task,id:'other',assigneeId:'editor',title:'校对摘要',text:'摘要已校对'}
  if (question) Object.assign(task,{title:'查明天天气',status:'awaitingReply',version:'q1',
    text:'请问要查询哪个城市？',sourceMessageId:'assignment',questionMessageId:'question'})
  if (supplement) Object.assign(task,{status:'failed',text:undefined,version:undefined,
    canSupplement:true,pauseId:'pause-1',reason:'缺少本年度的公开年报，请补充相关数据。'})
  const project = {conversationId:room.id,status:'active',goal:question?'安排明日行程':'整理年报',tasks:[other,task],events:[],
    control:{canRun:true,paused:false,holderId:'device'}}
  const data = {session:{accountId:'me',username:'组长',deviceId:'device'},online:true,activeId:pending?personal.id:room.id,
    conversations:[personal,room],projects:[project],messages:[],friends:[],collaborations:[],outbox:[],links:[],requests:[],
    todos:[{id:'pending',conversationId:room.id,taskId:task.id,title:task.title}],
    agents:[{id:'writer',name:'小程',role:'写作',ownerId:'me'},{id:'editor',name:'小雨',role:'复核',ownerId:'me'}]}
  if (codex) data.settings={model:{provider:'api',model:'example',roles:['chat'],
    routes:{chat:{provider:'codex',profileId:'local',endpoint:'http://127.0.0.1:0/codex/v1'}}}}
  if (question) {
    const source = {id:'assignment',conversationId:room.id,seq:1,status:'sent',senderId:'me',senderName:'组长',mine:true,createdAt:Date.now()}
    data.messages = [{...source,assigneeId:'writer',text:task.title},
      {...source,id:'question',seq:2,agentId:'writer',senderName:'小程',mine:false,text:task.text,replyTo:source.id}]
  }
  const calls = [],errors = []
  const page = await browser.newPage({offline:true,viewport,locale:'zh-CN'})
  t.after(async()=>{ await page.close(); assert.deepEqual(errors,[]) })
  page.setDefaultTimeout(8000)
  page.on('pageerror',error=>errors.push(error.message))
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatch',async(action,input)=>{
    if (action==='state') return {data}
    if (action==='open') { data.activeId=input.conversationId; return {data} }
    calls.push({action,input})
    const response=await dispatch?.({action,input,task,project,data,calls})
    return {data,...response}
  })
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  if (pending) {
    await button(page,'待我处理').click()
    const inbox = page.getByRole('dialog',{name:'待我处理'})
    if (question) {
      await inbox.getByText('等你补充').waitFor()
      assert.ok((await inbox.innerText()).includes(task.text))
    }
    if (supplement) {
      await inbox.getByText('受阻待补充').waitFor()
      assert.ok((await inbox.innerText()).includes(task.reason))
    }
    await inbox.locator('button.entry').filter({hasText:task.title}).click()
  } else {
    await page.locator('.list .item').filter({hasText:room.title}).click()
    if (!fromFeed) {
      await button(page,'任务').click()
      await page.locator('button.task').filter({hasText:task.title}).click()
    }
  }
  const dialog = page.getByRole('dialog',{name:'任务详情'})
  if (!fromFeed) await dialog.getByLabel(question?'待补充问题':supplement?'受阻原因':'候选稿正文').waitFor()
  const reply = dialog.getByRole('textbox',{name:'任务回复',exact:true})
  const submit = button(dialog,'发送回复')
  const refresh = ()=>page.evaluate(()=>window.refresh())
  return {page,dialog,reply,submit,refresh,calls,data,room,task,project}
}

test('天气追问从待我处理进入时只需回答，补充后仍是原任务，首份完整结果才显示为候选稿',async t=>{
  const {dialog,reply,submit,task,refresh,calls,page} = await detail(t,{pending:true,question:true,dispatch:({task})=>{
    task.status='running'
    delete task.questionMessageId
    delete task.text
    delete task.version
    return {result:{taskId:task.id}}
  }})
  assert.equal(await dialog.getByLabel('待补充问题').innerText(),'请问要查询哪个城市？')
  assert.match(await dialog.innerText(),/等你补充/)
  assert.match(await dialog.innerText(),/仅交给 小程 继续处理/)
  assert.doesNotMatch(await dialog.innerText(),/候选稿|验收|交付|修订|暂停|恢复|q1/)
  assert.equal(await dialog.getByLabel('候选稿正文').count(),0)
  assert.ok(await reply.evaluate(el=>el===document.activeElement && el.maxLength===8000))
  assert.equal(await dialog.getByText('联网查资料').count(),0)
  const row = page.locator('button.task').filter({hasText:'查明天天气'})
  assert.match(await row.innerText(),/等你补充/)
  assert.doesNotMatch(await row.innerText(),/待验收|候选稿|q1/)
  await reply.fill('佛山')
  await preview(page,'task-question-detail')
  await submit.click()
  await dialog.getByText(/回复已发送/).waitFor()
  assert.equal(calls.length,1)
  assert.equal(calls[0].action,'project.reply')
  assert.deepEqual({...calls[0].input,requestId:undefined},
    {conversationId:'project',taskId:'answer',expectedAssigneeId:'writer',version:'q1',text:'佛山',requestId:undefined})
  Object.assign(task,{status:'submitted',text:'模拟天气结果',version:'v1'})
  await refresh()
  await button(dialog,'验收通过').waitFor()
  assert.equal(await dialog.getByLabel('候选稿正文').innerText(),'模拟天气结果')
  assert.match(await dialog.innerText(),/v1/)
})

test('私聊在途任务直达追问，调度权变化时保留查看入口，避免误报可回复',async t=>{
  const {page,dialog,reply,submit,project,task,refresh,calls} = await detail(t,{question:true,fromFeed:true})
  await page.locator('.list .item').filter({hasText:'小程'}).click()
  await button(page,'任务').click()
  const sidebar = page.locator('.private-tasks')
  await sidebar.getByText('等你补充').waitFor()
  assert.equal(await button(sidebar,'暂停本项').count(),0)
  project.control.canRun=false
  await refresh()
  assert.equal(await button(sidebar,'查看问题并回复').count(),0)
  assert.equal(await button(sidebar,'查看问题').count(),1)
  project.control.canRun=true
  await refresh()
  await button(sidebar,'查看问题并回复').click()
  await dialog.getByLabel('待补充问题').waitFor()
  await reply.fill('佛山')
  task.version='q2'
  task.text='要看早上还是下午？'
  await refresh()
  assert.ok(await submit.isDisabled())
  assert.match(await dialog.innerText(),/要看早上还是下午？/)
  assert.doesNotMatch(await dialog.innerText(),/q2|待验收|候选稿/)
  await button(dialog,'关闭').last().click()
  await button(dialog,'放弃回复').click()
  assert.deepEqual(calls,[])
})

test('群内点回复会引用真实提问并清除旧指派，查看任务另有入口，未关联的相同正文不会触发任务',async t=>{
  const {page,dialog,data,refresh,task,calls} = await detail(t,{question:true,fromFeed:true,dispatch:({task})=>{
    task.status='running'
    delete task.questionMessageId
    return {}
  }})
  const feed = page.getByRole('log')
  const composer = page.locator('.compose')
  const editor = composer.getByRole('textbox',{name:'输入消息'})
  const question = feed.locator('article').nth(1)
  await preview(page,'task-question-chat')
  await button(question,'查看任务').click()
  await dialog.getByLabel('待补充问题').waitFor()
  await button(dialog,'关闭').last().click()
  await page.locator('.panel-head [aria-label="收起侧栏"]').click()
  data.messages.push({...data.messages[1],id:'unrelated',seq:3})
  data.autoSyncMessages=true
  await refresh()
  assert.equal(await feed.locator('.question-actions').count(),1)
  assert.equal(await button(question,'回复').count(),1)
  await question.locator('.quote').click()
  assert.ok(await feed.locator('article').first().evaluate(el=>el.classList.contains('highlight')))
  await button(composer,'指派').click()
  await composer.locator('.people button').filter({hasText:'小雨'}).click()
  await button(composer,'发送并派工').waitFor()
  await button(question,'回复').click()
  assert.ok(await editor.evaluate(el=>el===document.activeElement))
  assert.equal(await editor.inputValue(),'群聊中的独立草稿')
  assert.ok((await composer.locator('.reference').innerText()).includes(task.text))
  assert.match(await composer.innerText(),/回复和处理结果在群内可见/)
  assert.equal(await composer.locator('.assign').count(),0)
  assert.ok(await button(composer,'添加附件').isDisabled())
  await editor.fill('佛山市')
  await button(composer,'发送').click()
  await page.waitForFunction(()=>document.querySelector('.compose textarea')?.value==='')
  assert.equal(calls.length,1)
  assert.equal(calls[0].action,'send')
  const {input} = calls[0]
  assert.equal(input.conversationId,'project')
  assert.equal(input.questionTaskId,'answer')
  assert.equal(input.syncOnConnect,undefined)
  assert.equal(input.replyTo,'question')
  assert.equal(input.text,'佛山市')
  assert.equal(input.agentId,undefined)
  assert.equal(input.attachment,undefined)
  assert.equal(await feed.locator('.question-actions').count(),0)
  assert.equal(await composer.locator('.reference').count(),0)
  assert.ok(await button(composer,'指派').isEnabled())
})

test('群内提问被处理后，原引用草稿保留且不会变成普通消息或意外派工',async t=>{
  const {page,task,calls,refresh} = await detail(t,{question:true,fromFeed:true})
  const composer = page.locator('.compose')
  const editor = composer.getByRole('textbox',{name:'输入消息'})
  await button(page.locator('.question-actions'),'回复').click()
  await editor.fill('')
  await editor.pressSequentially('@小程 佛山市')
  assert.ok(await button(composer,'发送').isEnabled())
  task.status='running'
  await refresh()
  assert.ok(await button(composer,'发送').isDisabled())
  assert.match(await composer.innerText(),/提问或权限已变化/)
  await editor.press('Enter')
  assert.deepEqual(calls,[])
  assert.equal(await editor.inputValue(),'@小程 佛山市')
  await button(composer,'取消回复').click()
  assert.ok(await button(composer,'发送').isEnabled())
})

async function liveQuestions(t) {
  const sent=Promise.withResolvers()
  const view=await detail(t,{question:true,fromFeed:true,dispatch:({action,input})=>{
    if(action==='send') sent.resolve(input)
  }})
  const {room,task,data,page,refresh}=view
  // Open a membership-bound view with a question already present in history.
  Object.assign(room,{viewKey:'membership',lastSeq:2,draft:''})
  data.agents[0].name='小满'
  data.autoSyncMessages=true
  await refresh()
  const composer=page.locator('.compose')
  const editor=composer.getByRole('textbox',{name:'输入消息'})
  const quote=composer.locator('.reference')
  assert.equal(await editor.inputValue(),'')
  assert.equal(await quote.count(),0)
  async function arrive(message={},change={}) {
    const seq=++room.lastSeq
    const post={...data.messages[1],id:'question-'+seq,seq,senderName:'小满',text:'查哪个市场？',...message}
    data.messages.push(post)
    Object.assign(task,{version:'q'+seq,text:post.text,questionMessageId:post.id,...change})
    await refresh()
    return post
  }
  return {...view,composer,editor,quote,arrive,sent:sent.promise}
}

test('只有刚到达的唯一群内执行者提问自动引用，输入 A股 后按原编号接续任务', {timeout:30_000},async t=>{
  const {room,task,composer,editor,quote,arrive,sent,refresh}=await liveQuestions(t)
  const assign=button(composer,'指派')
  await assign.focus()
  const question=await arrive()
  assert.match(await quote.innerText(),/正在回复\s*小满 · 查哪个市场/)
  assert.ok(await assign.evaluate(node=>node===document.activeElement))
  assert.match(await composer.innerText(),/回复和处理结果在群内可见/)
  await refresh()
  await editor.fill('A股')
  await editor.press('Enter')
  const input=await sent
  assert.deepEqual([input.text,input.replyTo,input.questionTaskId,input.conversationId,input.viewKey,input.revision],
    ['A股',question.id,task.id,room.id,room.viewKey,room.revision])
  assert.ok(input.background && !input.agentId && !input.syncOnConnect && !input.attachment)
  assert.equal(await quote.count(),0)
})

test('旧稿、输入法和新指派优先，取消后轮询不重绑，手工按钮保留', {timeout:30_000},async t=>{
  const {page,composer,editor,quote,arrive,sent,refresh}=await liveQuestions(t)
  await editor.fill('已有新话题')
  await arrive()
  assert.equal(await editor.inputValue(),'已有新话题')
  await editor.fill('')
  await refresh()
  assert.equal(await quote.count(),0)
  await editor.dispatchEvent('compositionstart')
  await arrive()
  await editor.dispatchEvent('compositionend')
  assert.equal(await quote.count(),0)
  await arrive()
  await button(composer,'取消回复').click()
  await refresh()
  assert.equal(await quote.count(),0)
  await button(page.locator('.question-actions'),'回复').click()
  assert.equal(await quote.count(),1)
  assert.equal(await composer.locator('.assign').count(),0)
  await button(composer,'取消回复').click()
  await arrive()
  await button(composer,'指派').click()
  await composer.locator('.people button').filter({hasText:'小雨'}).click()
  await arrive()
  assert.equal(await quote.count(),0)
  await button(composer,'取消指派').click()
  await arrive()
  await editor.pressSequentially('@小雨 新任务')
  assert.equal(await quote.count(),0)
  await editor.press('Enter')
  const input=await sent
  assert.equal(input.agentId,'editor')
  assert.ok(!input.replyTo && !input.questionTaskId)
})

test('多人、多个待答、管理员、私密补充和断线均不自动引用，权限变化不把回答转成普通群发',async t=>{
  const {page,task,room,data,project,composer,editor,quote,calls,arrive,refresh}=await liveQuestions(t)
  const skip=async (...args)=>{
    await arrive(...args)
    assert.equal(await quote.count(),0)
  }
  await skip({forwarded:true})
  await skip({senderId:'someone'})
  await skip({manager:true})
  await skip({},{questionMessageId:undefined})
  await skip({},{canSupplement:true})
  delete task.canSupplement
  await skip({},{managerReview:{state:'awaitingReply'}})
  delete task.managerReview
  project.tasks[0].status='awaitingReply'
  await skip()
  project.tasks[0].status='submitted'
  room.memberIds.push('other')
  await refresh()
  await skip()
  room.memberIds.pop()
  data.online=false
  await skip()
  data.online=true
  await refresh()
  assert.equal(await quote.count(),0)
  room.revision++
  await skip()
  await arrive()
  assert.equal(await quote.count(),1)
  await page.locator('.list .item').filter({hasText:'小满'}).click()
  await page.locator('.list .item').filter({hasText:room.title}).click()
  assert.equal(await quote.count(),0)
  await arrive()
  await editor.fill('A股')
  project.control.canRun=false
  await refresh()
  assert.ok(await button(composer,'发送').isDisabled())
  await editor.press('Enter')
  assert.equal(await editor.inputValue(),'A股')
  assert.equal(calls.filter(c=>c.action==='send').length,0)
})

test('Codex 查询结果只展示当前结果最近一次复制的反馈',async t=>{
  const {page,dialog} = await detail(t,{pending:true,supplement:true,codex:true,dispatch:({input})=>({
    result:{status:'done',value:{text:input.query,searches:1}}
  })})
  await page.evaluate(()=>{
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{
      if(window.clipMode==='denied') throw new Error('denied')
      if(window.clipMode==='pending') {
        window.waiting=Promise.withResolvers()
        await window.waiting.promise
      }
      window.copiedText=text
    }}})
  })
  const mode = value=>page.evaluate(value=>{window.clipMode=value},value)
  await dialog.getByText('联网查资料',{exact:true}).click()
  const query = dialog.getByRole('textbox',{name:'公开信息查询'})
  const search = button(dialog,'用 Codex 搜索')
  const copy = button(dialog,'复制结果')
  const copied = button(dialog,'已复制')
  const warning = dialog.getByText('请选中查询结果手动复制',{exact:true})
  await query.fill('第一份模拟结果')
  await search.click()
  await mode('denied')
  await copy.click()
  await warning.waitFor()
  await mode('allowed')
  await copy.click()
  await copied.waitFor()
  assert.equal(await warning.count(),0)
  assert.equal(await page.evaluate(()=>window.copiedText),'第一份模拟结果')
  await mode('denied')
  await copied.click()
  await warning.waitFor()
  assert.equal(await copied.count(),0)

  // A late clipboard result must not replace the newer retry or a different answer.
  await mode('pending')
  await copy.click()
  await mode('allowed')
  await copy.click()
  await copied.waitFor()
  await page.evaluate(()=>window.waiting.reject(new Error('late failure')))
  assert.equal(await warning.count(),0)
  assert.equal(await copied.count(),1)
  await mode('pending')
  await copied.click()
  await query.fill('第二份模拟结果')
  await search.click()
  await copy.waitFor()
  await page.evaluate(()=>window.waiting.resolve())
  assert.equal(await copied.count(),0)
  assert.equal(await warning.count(),0)
})

test('受阻任务可选择本机 Codex 搜索，查询只含本人输入，填入不覆盖草稿，确认发送才继续',async t=>{
  const result='公开年报摘要（测试数据），请核对来源。'
  const {page,dialog,reply,submit,calls,task,refresh} = await detail(t,{pending:true,supplement:true,codex:true,dispatch:({action,task})=>{
    if (action==='featured.web') return {result:{status:'done',value:{text:result,searches:2}}}
    task.status='running'
    return {result:{taskId:task.id}}
  }})
  assert.equal(await dialog.getByLabel('受阻原因').innerText(),task.reason)
  assert.doesNotMatch(await dialog.innerText(),/候选稿|待验收|pause-1/)
  await preview(page,'task-supplement-detail')
  const retry = button(dialog,'重试')
  assert.ok(await retry.isEnabled())
  await reply.fill('我先提供一份资料。')
  assert.ok(await retry.isDisabled())
  await dialog.getByText('联网查资料',{exact:true}).click()
  const query = dialog.getByRole('textbox',{name:'公开信息查询'})
  const search = button(dialog,'用 Codex 搜索')
  const fill = button(dialog,'填入任务回复')
  assert.equal(await query.inputValue(),'')
  assert.ok(await search.isDisabled())
  await query.fill('公开年报查询示例')
  assert.deepEqual(calls,[])
  await search.click()
  await fill.waitFor()
  assert.equal(calls.length,1)
  assert.equal(calls[0].action,'featured.web')
  const {requestId,...input}=calls[0].input
  assert.ok(requestId)
  assert.deepEqual(input,{query:'公开年报查询示例',confirmed:true})
  assert.equal(await reply.inputValue(),'我先提供一份资料。')
  await fill.scrollIntoViewIfNeeded()
  await preview(page,'task-supplement-search')
  await fill.click()
  assert.equal(calls.length,1)
  assert.equal(await reply.inputValue(),'我先提供一份资料。\n'+result)
  assert.ok(await reply.evaluate(el=>el===document.activeElement))
  task.pauseId='pause-2'
  await refresh()
  assert.ok(await submit.isDisabled())
  assert.ok(await retry.isDisabled())
  await button(dialog,'确认用于当前版本').click()
  await submit.click()
  await dialog.getByText(/回复已发送/).waitFor()
  assert.equal(calls.length,2)
  assert.equal(calls[1].action,'project.reply')
  assert.deepEqual({...calls[1].input,requestId:undefined},{conversationId:'project',taskId:task.id,expectedAssigneeId:'writer',
    version:'pause-2',text:'我先提供一份资料。\n'+result,requestId:undefined})
  assert.equal(await retry.count(),0)
  assert.equal(await dialog.getByText('联网查资料').count(),0)
})

test('普通失败保留重试，缺少暂停标识或补充授权时不开放回复和联网查询',async t=>{
  const {dialog,reply,task,refresh,calls} = await detail(t,{supplement:true,codex:true,dispatch:({task})=>{
    task.status='running'
    return {result:{taskId:task.id}}
  }})
  delete task.pauseId
  await refresh()
  assert.equal(await reply.count(),0)
  task.pauseId='manual'
  delete task.canSupplement
  task.reason='网络错误，请重试'
  await refresh()
  assert.equal(await reply.count(),0)
  assert.equal(await dialog.getByText('联网查资料').count(),0)
  await button(dialog,'重试').click()
  await button(dialog,'暂停').waitFor()
  assert.deepEqual(calls.map(c=>c.action),['project.retry'])
  assert.equal(calls[0].input.pauseId,'manual')
})

test('追问中查询结果过长不截断，问题更新后清除旧查询，切换模型后收起入口',async t=>{
  const {dialog,reply,calls,data,task,refresh} = await detail(t,{question:true,codex:true,viewport:{width:320,height:620},
    dispatch:()=>({result:{status:'done',value:{text:'甲'.repeat(8000),searches:1}}})})
  const open = dialog.getByText('联网查资料',{exact:true})
  await reply.fill('佛山')
  await open.click()
  await dialog.getByRole('textbox',{name:'公开信息查询'}).fill('佛山天气')
  await button(dialog,'用 Codex 搜索').click()
  await dialog.getByText(/超过 8000 字/).waitFor()
  assert.equal(await button(dialog,'填入任务回复').count(),0)
  assert.equal(await reply.inputValue(),'佛山')
  assert.ok(await dialog.evaluate(d=>d.querySelector('.sheet-body').scrollWidth<=d.querySelector('.sheet-body').clientWidth))
  task.version='q2'
  await refresh()
  assert.equal(await dialog.getByText(/超过 8000 字/).count(),0)
  await button(dialog,'确认用于当前版本').click()
  await open.click()
  assert.equal(await dialog.getByRole('textbox',{name:'公开信息查询'}).inputValue(),'')
  delete data.settings.model.routes
  await refresh()
  assert.equal(await open.count(),0)
  assert.deepEqual(calls.map(c=>c.action),['featured.web'])
})

test('查询期间问题更新会停止原查询，即使迟来的结果成功也不会出现在新问题中',async t=>{
  const receipt=Promise.withResolvers()
  const {dialog,reply,task,calls,refresh} = await detail(t,{question:true,codex:true,dispatch:({action})=>
    action==='featured.web'?receipt.promise:{result:{status:'done'}}})
  const open = dialog.getByText('联网查资料',{exact:true})
  await open.click()
  const query = dialog.getByRole('textbox',{name:'公开信息查询'})
  await query.fill('佛山天气')
  await button(dialog,'用 Codex 搜索').click()
  try {
    await button(dialog,'停止查询').waitFor()
    task.version='q2'
    task.text='请再确认要查询的具体日期。'
    await refresh()
    await open.click()
    assert.equal(await query.inputValue(),'')
    assert.deepEqual(calls.map(c=>c.action),['featured.web','featured.cancel'])
    assert.equal(calls[0].input.requestId,calls[1].input.requestId)
  } finally { receipt.resolve({result:{status:'done',value:{text:'过时的天气查询结果',searches:1}}}) }
  await refresh()
  assert.doesNotMatch(await dialog.innerText(),/过时的天气查询结果/)
  assert.equal(await button(dialog,'填入任务回复').count(),0)
  assert.equal(await reply.inputValue(),'')
})

test('待我处理跨群打开对应候选稿，失败保留回复，重试不重复派工，原执行者继续处理',async t=>{
  const receipt = Promise.withResolvers()
  const {page,dialog,reply,submit,calls,data,task,refresh} = await detail(t,{pending:true,dispatch:async({task,calls,data})=>{
    if (calls.length===1) return receipt.promise
    task.status='running'
    data.todos=[]
    return {result:{taskId:task.id}}
  }})
  assert.equal(data.activeId,'project')
  assert.match(await dialog.innerText(),/交给 小程 继续处理/)
  assert.ok(await submit.isDisabled())
  await reply.fill('   ')
  assert.ok(await submit.isDisabled())
  await reply.fill('采用 2026 年的数据。')
  await reply.press('Enter')
  await reply.pressSequentially('请保留对照表。')
  const text = '采用 2026 年的数据。\n请保留对照表。'
  assert.equal(await reply.inputValue(),text)
  assert.equal(calls.length,0)
  assert.ok(await button(dialog,'验收通过').isDisabled())
  try {
    await submit.evaluate(node=>{node.click();node.click()})
    await button(dialog,'发送中…').waitFor()
    assert.ok(await reply.isDisabled())
  } finally { receipt.resolve({error:'未收到回执，请核对后重试'}) }
  await dialog.getByRole('alert').filter({hasText:'未收到回执'}).waitFor()
  assert.equal(calls.length,1)
  assert.equal(await reply.inputValue(),text)
  assert.equal(await dialog.getByLabel('候选稿正文').innerText(),task.text)
  const {requestId,...input} = calls[0].input
  assert.equal(calls[0].action,'project.reply')
  assert.match(requestId,/^[a-f0-9-]{36}$/)
  assert.deepEqual(input,{conversationId:'project',taskId:'answer',expectedAssigneeId:'writer',version:'v1',text})
  await submit.click()
  await dialog.getByRole('status').filter({hasText:'回复已发送'}).waitFor()
  assert.deepEqual(calls,[calls[0],calls[0]])
  assert.match(await dialog.innerText(),/进行中/)
  assert.equal(await reply.count(),0)
  Object.assign(task,{status:'submitted',version:'v2',text:'已按 2026 年口径修订。'})
  await refresh()
  assert.equal(await dialog.getByLabel('候选稿正文').innerText(),task.text)
  assert.equal(await reply.inputValue(),'')
  assert.ok(await button(dialog,'验收通过').isEnabled())
  await button(dialog,'关闭').last().click()
  assert.equal(await page.getByRole('textbox',{name:'输入消息'}).inputValue(),'群聊中的独立草稿')
})

test('跨过侧栏收起宽度时，任务回复草稿和群公告选择均保留，空闲侧栏仍可自动收起',async t=>{
  const wide={width:1280,height:800}
  const {page,reply,dialog,calls} = await detail(t,{question:true,viewport:wide})
  const resize=async width=>{
    await page.setViewportSize({width,height:760})
    await page.waitForFunction(narrow=>!!document.querySelector('.actions button[title="小群与会话信息"]')===narrow,width<=1110)
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))))
  }
  const text='这段回复还在填写'
  await reply.fill(text)
  for(const width of [1110,390,1111]){
    await resize(width)
    assert.ok(await dialog.isVisible())
    assert.equal(await reply.inputValue(),text)
  }
  await button(dialog,'关闭').last().click()
  await button(dialog,'放弃回复').click()
  await button(page,'会话信息').click()
  await button(page,'设置公告').click()
  const announcement=page.getByRole('dialog',{name:'设置群公告'})
  const selected=announcement.getByRole('combobox')
  await selected.selectOption('assignment')
  await resize(850)
  assert.ok(await announcement.isVisible())
  assert.equal(await selected.inputValue(),'assignment')
  await button(announcement,'取消').click()
  await resize(wide.width)
  await resize(1109)
  assert.equal(await page.locator('aside.right').count(),0)
  assert.deepEqual(calls,[])
})

test('任务列表进入详情，版本或执行者改变需核对，长稿窄屏可见，关闭时保护未发送的回复',async t=>{
  const {dialog,reply,submit,task,refresh,calls} = await detail(t,{
    viewport:{width:320,height:540},dispatch:({task})=>({result:{taskId:task.id}})
  })
  await reply.fill('补充原始来源')
  await refresh()
  assert.ok(await submit.isEnabled())
  task.version='v2'
  task.text='新的候选内容\n'.repeat(120)
  await refresh()
  assert.ok(await submit.isDisabled())
  await button(dialog,'确认用于当前版本').click()
  assert.ok(await submit.isEnabled())
  task.assigneeId='editor'
  await refresh()
  assert.ok(await submit.isDisabled())
  assert.equal(await reply.inputValue(),'补充原始来源')
  await button(dialog,'确认用于当前版本').click()
  assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer')].every(el=>el.scrollWidth<=el.clientWidth)))
  for (const el of [reply,submit]) assert.ok(await el.evaluate(node=>{
    const box=node.getBoundingClientRect()
    return box.top>=0 && box.bottom<=window.innerHeight && box.width>0
  }))
  await button(dialog,'关闭').last().click()
  assert.equal(await button(dialog,'放弃回复').count(),1)
  await button(dialog,'继续编辑').click()
  assert.equal(await reply.inputValue(),'补充原始来源')
  await submit.click()
  await dialog.getByRole('status').filter({hasText:'回复已发送'}).waitFor()
  assert.equal(calls.length,1)
  assert.equal(calls[0].input.version,'v2')
  assert.equal(calls[0].input.expectedAssigneeId,'editor')
  assert.equal(await submit.count(),0)
  assert.ok(await button(dialog,'验收通过').isDisabled())
})

test('只读、历史、外部协作及需重新核对的候选不出现回复入口，保留原修订与验收操作',async t=>{
  const {page,dialog,reply,submit,data,room,task,project,refresh,calls} = await detail(t,{dispatch:({action,input,task})=>{
    if (action==='project.revise') Object.assign(task,{version:'v2',text:input.text})
    if (action==='project.accept') task.status='accepted'
    return {result:{taskId:task.id}}
  }})
  await reply.fill('草稿')
  data.online=false
  await refresh()
  assert.ok(await submit.isDisabled())
  data.online=true
  for (const [item,key,value] of [[room,'asAgentId','writer'],[room,'viewerMembershipStale',true],[room,'ownerId','other'],
    [project,'progressPending',true],[project.control,'canRun',false],[project.control,'holderId','other'],
    [project,'status','closed'],[task,'reason','已关联修订任务'],[task,'reason','外部协作候选，请核实授权后验收'],
    [task,'reason','项目记忆已变化，请核对并修订'],[task,'blockers',['目标待裁定']],[task,'status','delivered'],
    [task,'status','accepted'],[task,'status','paused'],[task,'status','failed'],[task,'version',undefined],
    [data.agents[0],'ownerId','other'],[data.agents[0],'manager',true]]) {
    const prior=item[key]
    item[key]=value
    await refresh()
    assert.equal(await submit.count(),0,key)
    item[key]=prior
  }
  await refresh()
  assert.equal(await reply.inputValue(),'草稿')
  assert.equal(calls.length,0)
  await reply.fill('')
  await button(dialog,'修订').click()
  const revise = page.getByRole('dialog',{name:'编辑修订稿'})
  assert.equal(await revise.getByRole('textbox').count(),1)
  await revise.getByLabel('新版本正文').fill('本人修订稿')
  await button(revise,'保存修订稿').click()
  await dialog.getByText('本人修订稿').waitFor()
  await button(dialog,'验收通过').click()
  await button(dialog,'正式交付').waitFor()
  assert.deepEqual(calls.map(c=>c.action),['project.revise','project.accept'])
  assert.equal(await submit.count(),0)
})
