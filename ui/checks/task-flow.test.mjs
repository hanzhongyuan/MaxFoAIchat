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

function installHost({running,empty,member}) {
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
    if (action==='task.flow.detail') {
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
      assert.ok(['task.flow','task.flow.detail'].includes(action),'只允许读取执行记录，收到 '+action)
      assert.deepEqual(input,{conversationId:'room',taskId:'work',...(action==='task.flow.detail' && {id:input.id})})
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
