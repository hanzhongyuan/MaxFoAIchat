/** The real useHost and task sheets, with an in-memory browser host and no network. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

let browser, script, style
before(async () => {
  const root = resolve(import.meta.dirname,'..')
  const {output} = await build({root,configFile:false,logLevel:'error',plugins:[vue()],
    build:{write:false,cssCodeSplit:false,rollupOptions:{input:resolve(root,'main.ts'),output:{inlineDynamicImports:true}}}})
  script = output.find(o => o.type==='chunk').code
  style = output.find(o => o.fileName.endsWith('.css')).source
  const errors = [], executablePath = process.env.MAXFO_TEST_BROWSER
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({executablePath,channel,headless:true}); return }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(() => browser?.close())

function installHost({running,empty,member,planned}) {
  const base = Date.now()-20_000
  const chat = {id:'room',kind:'project',title:'季报',ownerId:member?'other':'me',memberIds:member?['me','other']:['me'],
    agentIds:['writer','manager'],managerId:'manager',revision:1,viewKey:'seat',unread:0,draft:'',lastText:'',lastAt:base}
  const task = {id:'work',title:'核对收入',assigneeId:'writer',dependsOn:[],status:running?'running':'delivered',
    ...(!running && {version:'v2',text:'本季收入 50 元。',managerReview:{state:'delivered',managerId:'manager',version:'v2',attempt:2}})}
  const project = {conversationId:chat.id,status:'active',managerReview:true,tasks:[task],goal:'收入核对',events:[],
    control:{canRun:!member,holderId:'dev',paused:false,canCaptureWorkspace:true}}
  const data = {activeId:chat.id,session:{accountId:'me',username:'主编',deviceId:'dev',locked:false},online:true,standalone:!member,
    settings:{model:{provider:'demo',model:'local',roles:['chat']}},
    conversations:[chat],projects:[project],messages:[],requests:[],outbox:[],todos:[],collaborations:[],friends:[],links:[],
    devices:[{id:'dev',current:true,trusted:true,revoked:false}],
    agents:[{id:'manager',name:'季报管理员',role:'管理员',manager:true,ownerId:'me'},
      {id:'writer',name:'小满',role:'会计',ownerId:'me'}]}
  if (planned) {
    chat.agentIds.push('reader')
    data.agents.push({id:'reader',name:'林青',role:'统计',ownerId:'me'})
    project.goalVersion = 2
    project.goal = '核对含税收入'
    const plan = {id:'q1',title:'季度收入核对',status:'published',publishedAt:base,goalVersion:1,size:5,attempt:1,changes:[]}
    const step = (id,title,position,status,dependsOn=[]) =>
      ({id,title,assigneeId:'reader',dependsOn,status,plan:{...plan,position}})
    task.status = 'waiting'
    task.dependsOn = ['sales','tax']
    task.blockers = ['等待前置成果']
    task.plan = {...plan,position:3,attempt:2,changes:[
      {kind:'reassign',at:base+2000,text:'更换执行者',from:'reader',to:'writer'},
      {kind:'goal',at:base+3000,text:'目标从核对收入改为核对含税收入'},
    ]}
    project.tasks.push(step('sales','整理销售明细',1,'delivered'),step('tax','核对税额',2,'running'),
      step('table','生成收入表',4,'waiting',['work']),step('letter','起草说明',5,'waiting',['work']))
  }
  const step = (id,kind,title,start,end,extra) => ({id,kind,title,startedAt:base+start,
    ...(end==null?{status:'running'}:{endedAt:base+end,status:'succeeded'}),...extra})
  const model = {role:'chat',model:'本地模型',effort:'high',detail:true}
  const nodes = [
    step('assign','assignment','初次派工',0,0,{instant:true}),
    step('first','run','首次执行',100,4100,{actor:'小满'}),
    step('context','context','准备材料',110,900,{parentId:'first'}),
    step('a','model','初稿计算',1000,4000,{parentId:'first',...model}),
    step('tool','tool','读取两份资料',1100,3400,{parentId:'a'}),
    step('net1','network','读取第一份',1200,2200,{parentId:'tool'}),
    step('net2','network','读取第二份',1700,3200,{parentId:'tool'}),
    step('review','review','审核初稿',4200,4800,{actor:'季报管理员',status:'revising',note:'请补充依据'}),
    step('second','run','退回后复做',5000,running?null:10100,{actor:'小满'}),
    step('b','model','复核计算',5100,9900,{parentId:'second',...model}),
  ]
  if (!running) nodes.push(step('done','delivery','完成交付',11000,11000,{instant:true}))
  window.host = {calls:[],data,view:{conversationId:chat.id,taskId:task.id,revision:'v1',now:base+12000,nodes:empty?[]:nodes},
    details:{a:{id:'a',demand:'计算季报收入',response:'初稿总额 50'},b:{id:'b',demand:'补充核对依据',response:'复核 20 + 30 = 50'}}}
  window.fetch = async (url,{body}) => {
    const {action,input} = JSON.parse(body)
    if (['state','open','read','draft'].includes(action)) return Response.json({data})
    host.calls.push({action,input})
    // Local reads return a result only. Applying this empty snapshot would close the workspace.
    if (action==='task.flow') return Response.json({data:{},result:host.view})
    if (action==='task.flow.detail' || action==='task.flow.context') {
      const result = host.details[input.id]
      if (host.hold===input.id) {
        host.hold = undefined
        await new Promise(resolve => { host.release = resolve })
      }
      return Response.json({data:{},result})
    }
    return Response.json({error:'意外操作 '+action},{status:400})
  }
}

const button = (scope,name) => scope.getByRole('button',{name,exact:true})
async function taskPage(t,{width=1260,...options}={}) {
  const page = await browser.newPage({offline:true,locale:'zh-CN',viewport:{width,height:780}})
  const errors = []
  page.on('pageerror',error => errors.push(error.message))
  t.after(async () => {
    const calls = await page.evaluate(() => host.calls)
    await page.close()
    assert.deepEqual(errors,[])
    for (const {action,input} of calls) {
      assert.ok(['task.flow','task.flow.detail','task.flow.context'].includes(action),'只允许读取执行记录，收到 '+action)
      assert.deepEqual(input,{conversationId:'room',taskId:'work',...(action!=='task.flow' && {id:input.id})})
    }
  })
  page.setDefaultTimeout(8000)
  await page.route('**/*',route => route.request().url()==='http://localhost/'
    ? route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    : route.abort())
  await page.goto('http://localhost/')
  await page.clock.install()
  await page.evaluate(installHost,options)
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.locator('.list .item').first().click()
  await button(page,'任务').click()
  await page.locator('button.task').first().click()
  const task = page.getByRole('dialog',{name:'任务详情',exact:true})
  await task.waitFor()
  const open = () => button(task,'执行流程').click()
  const flow = page.getByRole('dialog',{name:'执行流程',exact:true})
  const inspector = flow.getByLabel('步骤详情',{exact:true})
  const node = id => flow.locator('[data-flow-id="'+id+'"]')
  const reads = () => page.evaluate(() => host.calls.map(c => c.input.id || c.action))
  return {page,task,flow,inspector,node,open,reads}
}

test('任务规划图 · 切换分支、核对改派与目标变更，沿用项目刷新显示等待、执行和交付',async t => {
  const {page,task,reads,open,flow} = await taskPage(t,{planned:true,running:true})
  await button(task,'任务规划图').click()
  const plan = page.getByRole('dialog',{name:'任务规划图',exact:true})
  const progress = plan.getByLabel('任务进度',{exact:true})
  const changes = plan.getByLabel('规划变更',{exact:true})
  const branch = id => plan.locator('[data-plan-id="'+id+'"]')
  await progress.waitFor()
  assert.match(await progress.innerText(),/等待|待派/)
  for (const id of ['sales','tax','table','letter']) await branch(id).waitFor()
  for (const text of ['林青','小满','目标从核对收入改为核对含税收入']) assert.ok((await changes.innerText()).includes(text))
  await branch('tax').click()
  await branch('work').waitFor()
  assert.equal(await branch('letter').count(),0)
  await branch('work').click()
  await branch('table').click()
  await branch('work').click()
  await branch('sales').waitFor()
  await page.evaluate(() => {
    const tasks = host.data.projects[0].tasks
    tasks.find(t => t.id==='tax').status = 'delivered'
    Object.assign(tasks[0],{status:'running',blockers:[]})
    window.dispatchEvent(new Event('online'))
  })
  await progress.filter({hasText:/执行中|进行中/}).waitFor()
  await page.evaluate(() => {
    const task = host.data.projects[0].tasks[0]
    Object.assign(task,{status:'delivered',version:'v1',managerReview:{state:'delivered',managerId:'manager',version:'v1',attempt:1}})
    window.dispatchEvent(new Event('online'))
  })
  await progress.filter({hasText:/已交付|已完成/,hasNotText:/执行中|进行中/}).waitFor()
  assert.doesNotMatch(await progress.innerText(),/执行中|进行中/)
  await button(plan,'关闭').click()
  assert.deepEqual(await reads(),[])
  await open()
  await flow.waitFor()
  assert.deepEqual(await reads(),['task.flow'])
})

test('任务规划图 · 窄屏可见所有分支，未记录规划的历史任务不虚构变更',async t => {
  const {page,task,reads} = await taskPage(t,{planned:true,running:true,width:360})
  await button(task,'任务规划图').click()
  const plan = page.getByRole('dialog',{name:'任务规划图',exact:true})
  await plan.locator('[data-plan-id="letter"]').waitFor()
  assert.ok(await plan.evaluate(dialog => [dialog,...dialog.querySelectorAll('.sheet-body,[aria-label="任务进度"],[aria-label="规划变更"]')]
    .every(el => el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth+1)))
  await page.evaluate(() => {
    delete host.data.projects[0].tasks[0].plan
    window.dispatchEvent(new Event('online'))
  })
  await plan.filter({hasText:/未记录|缺少/}).waitFor()
  assert.doesNotMatch(await plan.innerText(),/目标从核对收入改为核对含税收入/)
  assert.deepEqual(await reads(),[])
})

test('执行流程 · 逐层展开两次执行，查看退回和复做详情，重复点选不会再派工',async t => {
  const {flow,inspector,node,open,reads} = await taskPage(t)
  await open()
  await button(flow,'全部收起').click()
  assert.equal(await node('a').isVisible(),false)
  assert.equal(await node('b').isVisible(),false)
  await button(flow,'展开 首次执行').click()
  await node('context').waitFor()
  await node('a').waitFor()
  assert.equal(await node('b').isVisible(),false)
  await button(flow,'收起 首次执行').click()
  assert.equal(await node('a').isVisible(),false)
  await node('review').click()
  assert.match(await inspector.innerText(),/退回修改.*请补充依据/s)
  assert.deepEqual(await reads(),['task.flow'])
  await button(flow,'全部展开').click()
  await node('net2').waitFor()
  // Parallel 1.0 s and 1.5 s reads overlap for 0.5 s, even inside a model span.
  assert.match(await flow.locator('.summary').innerText(),/模型 2 次\s*7\.80 秒.*工具联网 2 次\s*2\.00 秒/s)
  await node('a').click()
  await inspector.getByText('初稿总额 50').waitFor()
  assert.match(await inspector.innerText(),/小满.*本地模型.*推理强度 高.*3\.00 秒.*计算季报收入/s)
  const left = await node('a').boundingBox(), right = await inspector.boundingBox()
  assert.ok(right.x>=left.x+left.width-1)
  await node('b').click()
  await inspector.getByText('复核 20 + 30 = 50').waitFor()
  assert.doesNotMatch(await inspector.innerText(),/初稿总额/)
  await node('b').click()
  await inspector.waitFor({state:'detached'})
  assert.deepEqual(await reads(),['task.flow','a','b'])
  await node('done').click()
  assert.match(await inspector.innerText(),/完成交付.*已完成/s)
})

test('执行流程 · 重连和退出耗时可以分别定位，模型总时长保持不变',async t => {
  const {page,flow,inspector,node,open} = await taskPage(t)
  await page.evaluate(()=>{
    const at=window.host.view.nodes[0].startedAt
    window.host.view.nodes.push(
      {id:'recover',parentId:'b',kind:'retry',title:'重新连接模型',status:'succeeded',startedAt:at+5400,endedAt:at+7300},
      {id:'finish',parentId:'b',kind:'result',title:'等待 Codex 退出并核对回复',status:'succeeded',startedAt:at+9300,endedAt:at+9900})
  })
  await open()
  await button(flow,'全部收起').click()
  assert.match(await flow.locator('.summary').innerText(),/模型 2 次\s*7\.80 秒/)
  await flow.getByRole('button',{name:/等待模型重连.*1\.90 秒/}).click()
  assert.equal(await node('recover').getAttribute('aria-pressed'),'true')
  await node('recover').click()
  await flow.locator('.guide').getByRole('button',{name:/退出并核对回复.*600 毫秒/}).click()
  assert.match(await inspector.innerText(),/等待 Codex 退出并核对回复/)
})

test('执行流程 · 概览可直接定位折叠的步骤，刷新返回其他任务时清空内容并允许重试',async t => {
  const {page,flow,inspector,node,open,reads} = await taskPage(t)
  await open()
  await button(flow,'全部收起').click()
  await flow.getByRole('button',{name:/退回修改.*审核初稿/}).click()
  await inspector.getByText('请补充依据').waitFor()
  await node('review').click()
  await flow.getByRole('button',{name:/耗时最长的模型调用/}).click()
  assert.equal(await node('b').getAttribute('aria-pressed'),'true')
  await inspector.getByText('复核 20 + 30 = 50').waitFor()
  await page.evaluate(() => { host.view.taskId = 'another-task' })
  await button(flow,'刷新本机记录').click()
  await flow.getByRole('alert').waitFor()
  assert.equal(await flow.locator('[data-flow-id]').count(),0)
  assert.doesNotMatch(await flow.innerText(),/复核 20 \+ 30 = 50/)
  await page.evaluate(() => { host.view.taskId = 'work' })
  await button(flow,'重试').click()
  await node('first').waitFor()
  assert.deepEqual(await reads(),['task.flow','b','task.flow','task.flow'])
})

test('执行流程 · 运行中刷新，关闭即停止，重开后丢弃上次窗口的迟到详情',async t => {
  const {page,task,flow,inspector,node,open,reads} = await taskPage(t,{running:true})
  await open()
  await node('second').waitFor()
  await page.evaluate(() => {
    const view = host.view
    view.revision = 'v2'
    view.nodes.push({id:'latest',kind:'review',title:'再次审核',status:'running',startedAt:view.now})
  })
  await page.clock.fastForward(8000)
  await node('latest').waitFor()
  assert.ok((await reads()).filter(read => read==='task.flow').length>=2)
  await button(flow,'全部展开').click()
  await page.evaluate(() => { host.hold = 'a' })
  await node('a').click()
  await inspector.getByRole('status').waitFor()
  await button(flow,'关闭').click()
  await task.waitFor()
  const before = await reads()
  await page.clock.fastForward(30_000)
  assert.deepEqual(await reads(),before)
  await open()
  await button(flow,'全部展开').click()
  await node('b').click()
  await inspector.getByText('复核 20 + 30 = 50').waitFor()
  await page.evaluate(() => { host.release() })
  await page.clock.runFor(50)
  assert.match(await inspector.innerText(),/复核 20 \+ 30 = 50/)
  assert.doesNotMatch(await flow.innerText(),/初稿总额/)
})

test('执行流程 · 旧任务无记录时不展示推测步骤',async t => {
  const {flow,open,reads} = await taskPage(t,{empty:true})
  await open()
  await flow.getByRole('status').filter({hasText:'本机暂无这项任务的执行记录'}).waitFor()
  assert.equal(await flow.locator('[data-flow-id]').count(),0)
  await button(flow,'智能体与上下文').click()
  await flow.getByRole('status').filter({hasText:'旧记录无法还原当时的提示词'}).waitFor()
  assert.deepEqual(await reads(),['task.flow'])
})

test('执行流程 · 普通群成员没有查看群主本机步骤的入口',async t => {
  const {task,reads} = await taskPage(t,{running:true,member:true})
  assert.equal(await button(task,'执行流程').count(),0)
  assert.deepEqual(await reads(),[])
})

test('执行流程 · 快速切换步骤忽略先前请求，成员资格失效后收起详情',async t => {
  const {page,flow,task,inspector,node,open} = await taskPage(t,{running:true})
  await page.evaluate(() => { host.hold = 'a' })
  await open()
  await button(flow,'全部展开').click()
  await node('a').click()
  await inspector.getByRole('status').waitFor()
  await node('b').click()
  await inspector.getByText('复核 20 + 30 = 50').waitFor()
  await page.evaluate(() => { host.release() })
  await page.clock.runFor(50)
  assert.match(await inspector.innerText(),/复核 20 \+ 30 = 50/)
  assert.doesNotMatch(await inspector.innerText(),/初稿总额/)
  await page.evaluate(() => {
    host.data.conversations[0].viewerMembershipStale = true
    window.dispatchEvent(new Event('online'))
  })
  await flow.waitFor({state:'detached'})
  assert.equal(await button(task,'执行流程').count(),0)
  assert.doesNotMatch(await page.locator('body').innerText(),/复核 20 \+ 30 = 50/)
})

test('执行流程 · 回执编号不符时不展示其他步骤的正文，重试只读原步骤',async t => {
  const {page,flow,inspector,node,open,reads} = await taskPage(t)
  await page.evaluate(() => { host.details.b = host.details.a })
  await open()
  await button(flow,'全部展开').click()
  await node('b').click()
  await inspector.getByRole('alert').waitFor()
  assert.doesNotMatch(await inspector.innerText(),/初稿总额|计算季报收入/)
  await page.evaluate(() => { host.details.b = {id:'b',response:'复核无误'} })
  await button(inspector,'重试').click()
  await inspector.getByText('复核无误').waitFor()
  assert.deepEqual(await reads(),['task.flow','b','b'])
})

test('执行流程 · 360 像素宽的步骤详情纵向排列，长文本可读且不撑宽弹窗',async t => {
  const {page,flow,inspector,node,open} = await taskPage(t,{width:360})
  await page.evaluate(() => { host.details.b.response = 'long-result-'.repeat(48) })
  await open()
  await button(flow,'全部展开').click()
  await node('b').click()
  await inspector.getByText(/long-result-/).waitFor()
  const row = await node('b').boundingBox(), below = await inspector.boundingBox()
  assert.ok(below.y>=row.y+row.height-1)
  assert.ok(await flow.evaluate(dialog => [dialog,...dialog.querySelectorAll('.sheet-body,[aria-label="步骤详情"],.copy')]
    .every(el => el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth+1)))
})

function installContexts() {
  const call = (id,parentId,actorId,attempt) => {
    const startedAt = host.view.nodes.find(n => n.id===parentId).startedAt
    return {id,parentId,actorId,attempt,model:'本地模型',status:'ok',startedAt,endedAt:startedAt+100}
  }
  const calls = [call('c1','a','writer','initial'),call('c2','review','manager','initial'),call('c3','b','writer','continue')]
  host.view.calls = calls
  for (const c of calls) host.details[c.id] = {...c,workId:'work',requestId:'req-'+c.id,
    submitted:c.id==='c2'?{kind:'chat',text:'{"model":"审核器"}'}:{kind:'codex',text:'最终传入-'+c.id},
    messages:[{role:'system',content:'已拼装提示词-'+c.id},{role:'user',content:'核对收入'},
      {role:'assistant',content:'',calls:[{id:'one',ref:'read',args:{path:'old.txt'}}]},
      {role:'tool',callId:'one',content:'收入 50 元'}],
    tools:[{ref:'read',name:'read',description:'读取收据',inputSchema:{type:'object'}}],
    reply:'复核完成-'+c.id,proposals:[{id:'two',ref:'read',args:{path:'new.txt'}}],usage:{input:500,output:22,total:522}}
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async text => {host.copied = text}}})
}

test('智能体上下文 · 按需读取、展开最终提示词和工具，切换智能体时丢弃迟到的正文',async t => {
  const {page,flow,open,inspector,reads} = await taskPage(t)
  await page.evaluate(installContexts)
  await open()
  await flow.locator('[data-flow-id]').first().waitFor()
  assert.deepEqual(await reads(),['task.flow'])
  await button(flow,'智能体与上下文').click()
  const context = flow.getByLabel('完整上下文',{exact:true})
  const agent = flow.getByLabel('执行智能体',{exact:true})
  const show = heading => context.locator('summary').filter({hasText:heading}).click()
  await context.getByText('已拼装提示词-c3').waitFor()
  assert.deepEqual(await reads(),['task.flow','c3'])
  assert.match(await context.innerText(),/系统提示词.*用户消息.*核对收入.*助手消息.*old.txt.*工具结果.*收入 50 元.*复核完成-c3.*new.txt/s)
  await show('最终提交的 Codex 提示词')
  await context.getByText('最终传入-c3').waitFor()
  await button(context,'复制原文').click()
  assert.equal(await page.evaluate(() => host.copied),'最终传入-c3')
  await show('工具定义')
  await context.getByText(/读取收据/).waitFor()
  await show('调用信息与用量')
  await context.getByText(/总计 522/).waitFor()
  await button(context,'复制完整上下文').click()
  assert.deepEqual(...await page.evaluate(() => [JSON.parse(host.copied),host.details.c3]))
  await agent.selectOption('writer')
  assert.equal(await flow.locator('[data-call-id]').count(),2)
  await page.evaluate(() => {host.hold = 'c1'})
  await flow.locator('[data-call-id="c1"]').click()
  await context.getByRole('status').waitFor()
  await agent.selectOption('manager')
  await context.getByText('已拼装提示词-c2').waitFor()
  await show('实际提交的请求正文')
  await context.getByText(/审核器/).waitFor()
  await page.evaluate(() => host.release())
  await page.clock.runFor(50)
  assert.match(await context.innerText(),/复核完成-c2/)
  assert.doesNotMatch(await context.innerText(),/已拼装提示词-c[13]/)
  await button(context,'定位执行步骤').click()
  await inspector.getByText('审核初稿').waitFor()
  assert.deepEqual(await reads(),['task.flow','c3','c1','c2'])
})

test('智能体上下文 · 从步骤定位具体轮次，在窄屏切换并拒绝不匹配的正文',async t => {
  const {page,flow,open,inspector,node} = await taskPage(t,{width:360})
  await page.evaluate(installContexts)
  await page.evaluate(() => {
    host.details.c1.messages[0].content = 'long-context-'.repeat(65)
    host.details.c3.actorId = 'manager'
  })
  await open()
  await button(flow,'全部展开').click()
  await node('a').click()
  await button(inspector,'查看完整上下文').click()
  const context = flow.getByLabel('完整上下文',{exact:true})
  await context.getByText(/long-context-/).waitFor()
  assert.equal(await flow.getByLabel('执行智能体',{exact:true}).inputValue(),'writer')
  assert.equal(await flow.locator('[data-call-id][aria-pressed=true]').getAttribute('data-call-id'),'c1')
  assert.ok(await flow.evaluate(dialog => [dialog,...dialog.querySelectorAll('.sheet-body,[aria-label="完整上下文"],.message,pre')]
    .every(el => el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().right<=innerWidth+1)))
  await flow.locator('[data-call-id="c3"]').click()
  await context.getByRole('alert').waitFor()
  assert.doesNotMatch(await context.innerText(),/long-context-|已拼装提示词-c3/)
  await page.evaluate(() => {host.details.c3.actorId = 'writer'})
  await button(context,'重试').click()
  await context.getByText('已拼装提示词-c3').waitFor()
})

test('智能体上下文 · 自动定位最新一轮，运行结束后更新回复，浏览旧轮次时保留选中项',async t => {
  const {page,flow,open,reads} = await taskPage(t,{width:360,running:true})
  await page.evaluate(installContexts)
  await page.evaluate(() => {
    for (const c of [host.view.calls[2],host.details.c3]) {
      c.status = 'running'
      delete c.endedAt
      delete c.reply
      delete c.proposals
    }
  })
  await open()
  await button(flow,'智能体与上下文').click()
  const context = flow.getByLabel('完整上下文',{exact:true})
  await context.getByText('等待模型返回…').waitFor()
  const selected = flow.locator('[data-call-id][aria-pressed=true]')
  assert.ok(await selected.evaluate(el => el.getBoundingClientRect().right<=el.parentElement.getBoundingClientRect().right+1))
  await page.evaluate(() => {
    host.view.revision = 'finished'
    for (const c of [host.view.calls[2],host.details.c3]) {
      c.status = 'ok'
      c.endedAt = host.view.now
    }
    host.details.c3.reply = '本轮执行完成'
  })
  await page.clock.fastForward(2500)
  await context.getByText('本轮执行完成').waitFor()
  await flow.locator('[data-call-id="c1"]').click()
  await context.getByText('复核完成-c1').waitFor()
  await page.evaluate(() => {
    host.view.revision = 'running-again'
    host.view.calls.push({...host.view.calls[2],id:'c4',startedAt:host.view.now,status:'running'})
  })
  await page.clock.fastForward(2500)
  await flow.locator('[data-call-id="c4"]').waitFor()
  assert.equal(await selected.getAttribute('data-call-id'),'c1')
  assert.match(await context.innerText(),/复核完成-c1/)
  assert.deepEqual((await reads()).filter(read => read!=='task.flow'),['c3','c3','c1'])
})
