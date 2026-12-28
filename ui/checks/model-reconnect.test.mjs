/** Render transient status in an offline browser, without a model or service. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

const entry = `
  import {createApp,h,shallowRef,nextTick} from 'vue'
  import ChatWindow from '/ui/components/ChatWindow.vue'
  import {key} from '/ui/desk.ts'
  import {Drafts} from '/ui/drafts.ts'
  import '/ui/style.css'
  const state = shallowRef()
  window.actions = []
  const command = async action => { if (action!=='draft') window.actions.push(action) }
  const app = createApp({render(){
    const chat = state.value.conversations.find(c=>c.id===state.value.activeId)
    return h(ChatWindow,{key:chat.id, chat, visible:true})
  }})
  app.provide(key,{state,me:'me',command,drafts:new Drafts(command),detail:shallowRef(true),notify:()=>{}})
  window.refresh = async data => {
    const initial = !state.value
    state.value = data
    if (initial) app.mount('#app')
    await nextTick()
  }
`

let browser, script, style
before(async()=>{
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'reconnect-ui',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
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

async function preview(page,file) {
  if (process.env.MAXFO_STATUS_PREVIEW) await page.screenshot({path:resolve(process.env.MAXFO_STATUS_PREVIEW,file+'.png')})
}

async function panel(t,kind) {
  const errors = []
  const page = await browser.newPage({offline:true,viewport:{width:880,height:680},locale:'zh-CN'})
  t.after(async()=>{
    const actions = await page.evaluate(()=>window.actions)
    await page.close()
    assert.deepEqual(errors,[])
    assert.deepEqual(actions,[])
  })
  page.on('pageerror',error=>errors.push(error.message))
  page.setDefaultTimeout(8000)
  await page.route('**/*',route=>route.request().url()==='http://localhost/'
    ?route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    :route.abort())
  await page.goto('http://localhost/')
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>typeof window.refresh==='function')
  const start = Date.now()
  await page.clock.install({time:start})
  await page.clock.pauseAt(start+10000)
  const room = {id:'room',kind,title:'年报',ownerId:'me',memberIds:['me'],agentIds:kind==='ai'?['writer']:['writer','reviewer'],unread:0}
  const agents = [{id:'writer',name:'小满',role:'写作',ownerId:'me'},{id:'reviewer',name:'小雨',role:'复核',ownerId:'me'}]
  const message = {id:'row',conversationId:room.id,seq:1,status:'sent',senderId:'me',senderName:'组长',text:'请核对年报',createdAt:Date.now(),mine:true}
  const data = {activeId:room.id,session:{accountId:'me',username:'组长',deviceId:'desktop'},online:true,
    conversations:[room],agents,friends:[],collaborations:[],projects:[],messages:[message]}
  const refresh = ()=>page.evaluate(input=>window.refresh(input),data)
  const tasks = ()=>page.getByRole('button',{name:'任务',exact:true}).click()
  return {page,room,message,data,refresh,tasks}
}

test('私聊只计时当前一轮工作，重连延续等待，状态不进入消息、搜索、复制或引用',async t=>{
  const {page,room,message,data,refresh} = await panel(t,'ai')
  const pending = {...message,id:'response1',seq:0,status:'generating',senderName:'小满',agentId:'writer',mine:false,
    text:'临时生成内容不应投影到页面',createdAt:Date.now()-50000}
  data.messages.push(pending)
  await refresh()
  const feed = page.getByRole('log')
  const activity = page.locator('.private-answer')
  const status = activity.getByRole('status')
  const timer = activity.getByRole('timer')
  assert.equal(await status.innerText(),'小满正在工作中…')
  assert.equal(await timer.innerText(),'已等待 0 秒')
  await page.clock.fastForward(7000)
  await refresh()
  assert.equal(await timer.innerText(),'已等待 7 秒')
  await preview(page,'status-private')
  pending.reconnecting={}
  await refresh()
  assert.equal(await status.innerText(),'小满正在重新连接模型…')
  pending.reconnecting={attempt:1,total:4}
  await refresh()
  assert.equal(await status.innerText(),'小满正在重新连接模型… 第 1/4 次')
  assert.equal(await timer.innerText(),'已等待 7 秒')
  await page.clock.fastForward(56000)
  assert.equal(await timer.innerText(),'已等待 1 分 3 秒')
  await preview(page,'status-private-reconnect')
  assert.equal(await feed.getByRole('article').count(),1)
  assert.doesNotMatch(await feed.innerText(),/工作中|生成中|重新连接模型|已等待/)
  assert.doesNotMatch(await page.locator('body').innerText(),/临时生成内容/)
  assert.equal(await activity.getByRole('button').count(),0)
  await page.getByRole('button',{name:'查找消息'}).click()
  await page.getByRole('textbox',{name:'消息关键词'}).fill('临时生成内容')
  assert.match(await page.locator('.find').innerText(),/0\/0/)
  await page.getByRole('button',{name:'关闭查找'}).click()
  delete pending.reconnecting
  await refresh()
  assert.equal(await status.innerText(),'小满正在工作中…')
  assert.equal(await timer.innerText(),'已等待 1 分 3 秒')
  pending.id='response2'
  await refresh()
  assert.equal(await timer.innerText(),'已等待 0 秒')
  room.viewerMembershipStale = true
  await refresh()
  assert.equal(await activity.count(),0)
  delete room.viewerMembershipStale
  await refresh()
  assert.equal(await status.count(),1)
  data.messages.push({...pending,id:'reply',seq:2,status:'sent',text:'年报已核对。'})
  await refresh()
  assert.equal(await activity.count(),0)
  assert.equal(await feed.locator('.bubble p').last().innerText(),'年报已核对。')
  assert.equal(await feed.locator('[aria-label="复制正文"]').count(),2)
  data.messages=[message]
  await refresh()
  assert.equal(await status.count(),0)
})

test('管理员状态跟随当前请求和权限，重连不叠加，结束或停止后清空',async t=>{
  const {page,room,message,data,refresh} = await panel(t,'project')
  message.text='@管理员 年报进度怎么样了？'
  room.managerId='lead'
  room.agentIds.push('lead')
  data.agents.push({id:'lead',manager:true,name:'小齐',role:'管理员',ownerId:'me'})
  const control={canRun:true,paused:false}
  const reply={requestId:'question1'}
  const project={conversationId:room.id,status:'active',goal:'汇总年报',tasks:[],events:[],managerReply:reply,control}
  data.projects=[project]
  const activity=page.locator('.manager-answer')
  await refresh()
  assert.equal(await activity.getByRole('status').innerText(),'小齐正在工作中…')
  await page.clock.fastForward(6000)
  reply.reconnecting={attempt:2,total:4}
  await refresh()
  assert.equal(await activity.getByRole('status').innerText(),'小齐正在重新连接模型… 第 2/4 次')
  assert.equal(await activity.getByRole('timer').innerText(),'已等待 6 秒')
  assert.equal(await page.getByRole('log').getByRole('article').count(),1)
  assert.equal(await activity.getByRole('button').count(),0)
  await preview(page,'status-manager')
  delete reply.reconnecting
  reply.requestId='question2'
  await refresh()
  assert.equal(await activity.getByRole('timer').innerText(),'已等待 0 秒')
  for (const [item,key,value] of [[room,'managerId','writer'],[room,'ownerId','peer'],[room,'viewerMembershipStale',true],
    [project,'progressPending',true],[control,'canRun',false],[control,'paused',true],[data.session,'locked',true]]) {
    const prior=item[key]
    item[key]=value
    await refresh()
    assert.equal(await activity.count(),0,key)
    item[key]=prior
  }
  await refresh()
  assert.equal(await activity.count(),1)
  delete project.managerReply
  await refresh()
  assert.equal(await activity.count(),0)
})

test('项目工作状态在群聊历史外按执行者分别显示，重连优先，各任务和打开的详情独立更新',async t=>{
  const {page,room,data,refresh,tasks} = await panel(t,'project')
  const first = {id:'a',assigneeId:'writer',title:'核对甲报告\n这行正文不应在提示中出现',dependsOn:[],status:'running'}
  const second = {id:'b',assigneeId:'reviewer',title:'复核乙报告',dependsOn:[],status:'running'}
  data.projects = [{conversationId:room.id,status:'active',goal:'汇总年报',tasks:[first,second],events:[]}]
  const summary = page.locator('.main > .task-progress')
  const feed = page.getByRole('log')
  await refresh()
  assert.equal(await page.locator('.task-progress').count(),0)
  first.thinking = true
  await refresh()
  await page.clock.fastForward(4000)
  second.thinking = true
  await refresh()
  assert.match(await summary.innerText(),/小满正在工作中…/)
  assert.match(await summary.innerText(),/小雨正在工作中…/)
  assert.deepEqual(await summary.getByRole('timer').allInnerTexts(),['已等待 4 秒','已等待 0 秒'])
  await page.clock.fastForward(3000)
  first.reconnecting = {attempt:1,total:4}
  await refresh()
  assert.equal(await page.locator('aside.right').count(),0)
  assert.match(await summary.innerText(),/小满正在重新连接模型… 第 1\/4 次/)
  assert.match(await summary.innerText(),/核对甲报告/)
  assert.doesNotMatch(await summary.innerText(),/小满正在工作中/)
  assert.match(await summary.innerText(),/小雨正在工作中…/)
  assert.doesNotMatch(await summary.innerText(),/正文/)
  await preview(page,'status-project')
  second.reconnecting = {attempt:3}
  await refresh()
  assert.equal(await summary.locator('.task-reconnect').count(),2)
  assert.match(await summary.innerText(),/小雨正在重新连接模型… 第 3 次/)
  assert.equal(await feed.getByRole('article').count(),1)
  assert.doesNotMatch(await feed.innerText(),/重新连接模型/)
  await tasks()
  const rows = page.locator('.tasks button.task')
  assert.match(await rows.nth(0).innerText(),/重新连接模型… 第 1\/4 次/)
  assert.match(await rows.nth(1).innerText(),/重新连接模型… 第 3 次/)
  assert.deepEqual(await rows.getByRole('timer').allInnerTexts(),['已等待 7 秒','已等待 3 秒'])
  await rows.first().click()
  const dialog = page.getByRole('dialog',{name:'任务详情'})
  first.reconnecting.attempt = 2
  await refresh()
  assert.match(await dialog.locator('.task-reconnect').innerText(),/2\/4/)
  assert.equal(await dialog.getByRole('timer').innerText(),'已等待 7 秒')
  delete first.reconnecting
  await refresh()
  assert.equal(await dialog.locator('.task-reconnect').count(),0)
  assert.equal(await dialog.locator('.task-working .indicator').innerText(),'小满正在工作中…')
  await dialog.locator('.sheet-title [aria-label="关闭"]').click()
  assert.match(await summary.innerText(),/复核乙报告/)
  assert.match(await rows.first().innerText(),/小满正在工作中…/)
  delete first.thinking
  await refresh()
  assert.doesNotMatch(await summary.innerText(),/小满/)
  assert.equal(await rows.first().locator('.task-progress').count(),0)
  second.status = 'awaitingReply'
  second.text = '需要核对哪一年的报告？'
  await refresh()
  assert.equal(await page.locator('.task-progress').count(),0)
  assert.match(await rows.nth(1).innerText(),/等你补充/)
  second.status = 'failed'
  await refresh()
  assert.equal(await page.locator('.task-progress').count(),0)
  assert.match(await rows.nth(1).innerText(),/需处理/)
})

test('任务小群仅展示本人当前可查看的运行状态，窄屏不溢出，私聊任务栏同步恢复',async t=>{
  const {page,room,data,refresh,tasks} = await panel(t,'task')
  await page.setViewportSize({width:320,height:620})
  const task = {id:'a',assigneeId:'writer',title:'年度总结'.repeat(80),dependsOn:[],status:'running',reconnecting:{}}
  const project = {conversationId:room.id,status:'active',goal:'年度总结',tasks:[task],events:[]}
  data.projects = [project]
  await refresh()
  const summary = page.locator('.main > .task-progress')
  assert.equal(await summary.locator('.indicator').innerText(),'小满正在重新连接模型…')
  task.reconnecting={attempt:3,total:4}
  await refresh()
  await page.clock.fastForward(62000)
  assert.ok(await summary.evaluate(el=>el.scrollWidth<=el.clientWidth))
  await preview(page,'status-task-phone')
  for (const [item,key,value] of [[project,'progressPending',true],[room,'ownerId','peer'],[room,'asAgentId','writer'],
    [room,'viewerMembershipStale',true],[room,'agentIds',[]],[project,'status','closed'],[data.session,'locked',true]]) {
    const prior = item[key]
    item[key] = value
    await refresh()
    assert.equal(await summary.count(),0,key)
    item[key] = prior
  }
  data.conversations.push({...room,id:'private',kind:'ai',agentIds:['writer']})
  data.activeId = 'private'
  await refresh()
  assert.equal(await summary.count(),0)
  await tasks()
  const item = page.locator('.private-tasks .task-reconnect')
  assert.equal(await item.locator('.indicator').innerText(),'小满正在重新连接模型… 第 3/4 次')
  delete task.reconnecting
  task.thinking = true
  await refresh()
  assert.equal(await item.count(),0)
  assert.equal(await page.locator('.private-tasks .task-working .indicator').innerText(),'小满正在工作中…')
  delete task.thinking
  await refresh()
  assert.equal(await page.locator('.private-tasks .task-progress').count(),0)
})
