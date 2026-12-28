/** node --test ui/checks/model-message.test.mjs — no host, model or external network. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { checkReply, waitForPeerReply } from '../../scripts/scenarios/model-reply.mjs'
import { modelBlocks, modelSpans } from '../components/model-message.ts'

test('表格支持省略外框、转义竖线和代码内竖线，超出列数时保留完整的原文',()=>{
  const extra = '| 研发 | 100 | 请核实 | 额外 5 |'
  assert.deepEqual(modelBlocks('部门 | 分钟 | 注释\r\n:--- | ---: | :---:\r\n研发\\|测试 | 95 | `A|B`\r\n'+extra),[
    {kind:'table',header:['部门','分钟','注释'],align:['left','right','center'],rows:[['研发|测试','95','`A|B`']]},
    {kind:'paragraph',text:extra}
  ])
  for (const text of ['部门 | 分钟\n---|---|---','A | B\n1 | 2','| 还在输入']) {
    assert.deepEqual(modelBlocks(text),[{kind:'paragraph',text}])
  }
})

test('未闭合的代码块仍保留换行和标点，超长候选稿按原文显示',()=>{
  const content = '**原文**\n# 标题\n```\n  缩进'
  assert.deepEqual(modelBlocks('````md\n'+content),[{kind:'code',language:'md',text:content}])
  assert.deepEqual(modelSpans('**先核对 `A|B`** 及 ``a`b``'),[
    {kind:'strong',content:['先核对 ',{kind:'code',text:'A|B'}]},' 及 ',{kind:'code',text:'a`b'}
  ])
  for (const text of ['# 标题\n'+'长'.repeat(300_000),'**a**\n'.repeat(5000)]) {
    assert.deepEqual(modelBlocks(text),[{kind:'literal',text}])
  }
})

const entry = `
  import {createApp,h,shallowRef,nextTick} from 'vue'
  import ChatWindow from '/ui/components/ChatWindow.vue'
  import TaskDetail from '/ui/components/TaskDetail.vue'
  import {key} from '/ui/desk.ts'
  import {Drafts} from '/ui/drafts.ts'
  import '/ui/style.css'
  const state = shallowRef()
  window.actions = []
  const command = async action => {if(action!=='draft') window.actions.push(action)}
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})
  const app = createApp({render(){
    const {conversations:[chat],projects:[project]} = state.value
    if(project) return h(TaskDetail,{chat,project,task:project.tasks[0],heading:'核对工时',runnable:true})
    return h(ChatWindow,{chat,visible:true})
  }})
  app.provide(key,{state,me:'me',command,drafts:new Drafts(command),detail:shallowRef(true),notify:()=>{}})
  window.refresh = async ({view,text,mine=false,forwarded=false})=>{
    const first = !state.value
    const chat = {id:'room',kind:view==='task'?'project':'ai',title:'工时汇总',ownerId:'me',memberIds:['me'],agentIds:['writer'],unread:0}
    const task = {id:'item',title:'核对工时',assigneeId:'writer',status:'submitted',version:'v1',text,dependsOn:[]}
    const project = {conversationId:chat.id,tasks:[task],events:[],status:'active',control:{canRun:true}}
    const message = {id:'message',conversationId:chat.id,seq:1,status:'sent',senderId:mine?'me':'writer',
      senderName:mine?'组长':'小雨',agentId:mine?undefined:'writer',text,createdAt:Date.now(),mine,forwarded}
    state.value={activeId:chat.id,session:{accountId:'me',username:'组长',deviceId:'desktop'},online:true,
      conversations:[chat],friends:[],collaborations:[],projects:view==='task'?[project]:[],messages:[message],
      agents:[{id:'writer',name:'小雨',role:'复核',ownerId:'me'}]}
    if(first) app.mount('#app')
    await nextTick()
  }
`

let browser, script, style
before(async()=>{
  const {output} = await build({
    root:resolve(import.meta.dirname,'../..'),configFile:false,publicDir:false,logLevel:'error',
    plugins:[vue(),{name:'message-ui',resolveId(id){if(id==='fixture')return id},load(id){if(id==='fixture')return entry}}],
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

async function panel(t, data) {
  const errors = []
  const page = await browser.newPage({offline:true,viewport:{width:320,height:720},locale:'zh-CN'})
  t.after(async()=>{
    const actions = await page.evaluate(()=>window.actions)
    await page.close()
    assert.deepEqual(errors,[])
    assert.deepEqual(actions,[])
  })
  page.on('pageerror',error=>errors.push(error.message))
  page.setDefaultTimeout(5000)
  await page.route('**/*',route=>{
    if(route.request().url()==='http://localhost/') return route.fulfill({
      contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app" class="m-col"></div>'})
    errors.push(route.request().url())
    return route.abort()
  })
  await page.goto('http://localhost/')
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.waitForFunction(()=>typeof window.refresh==='function')
  await page.evaluate(input=>window.refresh(input),data)
  return page
}

const line = '    const label = "'+'release-'.repeat(25)+'"'
const original = [
  '# 工时核对','合计 **1505 分钟**\n去重后 `12` 条。','',
  '## 更正记录','- 按部门区分','- 仅保留最新更正','3. 复核','4. 交付','',
  '| 业务部门 | 员工编号 | 原始时长 | 复核时长 | 有效分钟数 | 更正记录 |',
  '| :--- | :---: | ---: | ---: | ---: | --- |',
  '| 研发 | `R01` | 1h | 1h 35m | **95** | 重新核对录入时间 |','',
  '```js',line,'```'
].join('\n')

for(const view of ['chat','task']) test((view==='chat'?'模型回复':'候选稿')+' · 窄屏仅表格与代码内滚，复制和修订保留原文',async t=>{
  const page = await panel(t,{view,text:original})
  const model = view==='task'?page.getByLabel('候选稿正文'):page.locator('.bubble .model-message')
  assert.equal(await model.getByRole('heading',{level:1}).innerText(),'工时核对')
  assert.equal(await model.getByRole('heading',{level:2}).innerText(),'更正记录')
  assert.equal(await model.locator('p').innerText(),'合计 1505 分钟\n去重后 12 条。')
  assert.equal(await model.locator('p strong').innerText(),'1505 分钟')
  assert.equal(await model.locator('p code').innerText(),'12')
  assert.deepEqual(await model.locator('ul li').allTextContents(),['按部门区分','仅保留最新更正'])
  assert.equal(await model.locator('ol').getAttribute('start'),'3')
  assert.deepEqual(await model.locator('ol li').allTextContents(),['复核','交付'])
  const table = model.getByRole('table')
  assert.equal(await table.getByRole('columnheader').count(),6)
  assert.deepEqual(await table.getByRole('cell').allTextContents(),['研发','R01','1h','1h 35m','95','重新核对录入时间'])
  assert.deepEqual(await table.locator('td').evaluateAll(cells=>cells.map(c=>getComputedStyle(c).textAlign)),['left','center','right','right','right','left'])
  assert.equal(await model.locator('pre code').textContent(),line)
  for (const selector of ['.table-scroll','pre']) {
    assert.equal(await model.locator(selector).evaluate(el=>{el.scrollLeft=50;return el.scrollLeft>0}),true,selector)
  }
  for (const width of [320,1024]) {
    await page.setViewportSize({width,height:720})
    // The existing copy/reply toolbar intentionally sits just outside the bubble.
    const overflow = await page.locator('.model-message,.feed,dialog').evaluateAll(
      nodes=>nodes.filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>[el.className,el.scrollWidth,el.clientWidth]))
    assert.deepEqual(overflow,[],width+'px')
    assert.equal(await model.evaluate(el=>{
      const rect=el.getBoundingClientRect()
      const outer=el.parentElement.getBoundingClientRect()
      return rect.left>=Math.max(0,outer.left) && rect.right<=Math.min(innerWidth,outer.right)
    }),true)
  }
  if(view==='chat') {
    await checkReply(page.locator('article'),original)
    await waitForPeerReply(page,original)
    await page.locator('.bubble').hover()
    await page.getByRole('button',{name:'复制正文'}).click()
    assert.equal(await page.evaluate(()=>window.copied),original)
  } else {
    await page.getByRole('button',{name:'修订',exact:true}).click()
    assert.equal(await page.getByLabel('新版本正文').inputValue(),original)
  }
})

test('模型消息不解析 HTML、图片、链接或远程资源，转发和本人消息保持原样',async t=>{
  const text = '<em>标题</em> &amp; <img src="https://example.invalid/a">\n![说明](https://example.invalid/b) [链接](https://example.invalid/)'
  const page = await panel(t,{view:'chat',text})
  const model = page.locator('.bubble .model-message')
  assert.equal(await model.innerText(),text)
  assert.equal(await model.locator('em,a,img,iframe,script,style').count(),0)
  for(const flags of [{mine:true},{forwarded:true}]) {
    await page.evaluate(input=>window.refresh(input),{view:'chat',text:original,...flags})
    assert.equal(await model.count(),0)
    assert.equal(await page.locator('.bubble p').textContent(),original)
    if (flags.mine) await waitForPeerReply(page,original)
  }
})

test('三千行表格和代码可以滚到末尾，密集标记回退后可继续显示普通消息',async t=>{
  const rows = Array.from({length:3000},(_,i)=>'| 研发 | '+(i+1)+' |')
  const page = await panel(t,{view:'chat',text:['|部门|分钟|','|---|---:|',...rows].join('\r\n')})
  const model = page.locator('.bubble .model-message')
  const table = model.locator('.table-scroll')
  assert.equal(await table.locator('tbody tr').count(),3000)
  assert.equal(await table.locator('tbody td').last().textContent(),'3000')
  assert.equal(await table.evaluate(el=>{
    el.scrollTop=el.scrollHeight
    const header=el.querySelector('th').getBoundingClientRect()
    return el.scrollTop>0 && Math.abs(header.top-el.getBoundingClientRect().top)<=2
  }),true)
  const refresh = text=>page.evaluate(text=>window.refresh({view:'chat',text}),text)
  const code = '  console.log("工时")\n'.repeat(3000)
  await refresh('~~~js\n'+code+'~~~')
  assert.equal(await model.locator('pre').evaluate(el=>el.scrollHeight>el.clientHeight),true)
  assert.equal(await model.locator('pre code').textContent(),code.trimEnd())
  const dense = '**重点** '.repeat(5000)
  await refresh(dense)
  assert.equal(await model.locator('strong').count(),0)
  assert.equal(await model.textContent(),dense)
  await refresh('本次合计 **95** 分钟')
  assert.equal(await model.locator('strong').textContent(),'95')
})
