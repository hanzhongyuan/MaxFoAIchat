// node scripts/scenarios/usability-check/run.mjs
// Browser actions only. Each size starts with a fresh embedded host and a fresh profile.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir, mkdtemp, realpath, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import vue from '@vitejs/plugin-vue'
import {chromium} from 'playwright-core'
import {build} from 'vite'
import {openApp} from '../../../src/host/main.ts'

const root = resolve(import.meta.dirname, '../../..')
const output = join(root,'artifacts','usability-check')
const sizes = [[420,740],[1024,640],[1366,768]]
const worker = '小满', project = '季度月报核对', subgroup = '数据复核'
const source = '我喜欢简洁的月报，先列结论和数据来源，再写三条需要跟进的事项，最后注明各自的负责人和截止日期。'
const revision = '月报改用表格，先列结论和数据来源。'
const button = (scope,name) => scope.getByRole('button',{name,exact:true})
const visible = locator => locator.waitFor({state:'visible'})
const hidden = locator => locator.waitFor({state:'hidden'})

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER})
  const failures=[]
  for (const channel of ['chrome','msedge',undefined]) {
    try {return await chromium.launch({channel})} catch(e){failures.push(e)}
  }
  throw new AggregateError(failures,'Chrome、Edge 或 MAXFO_TEST_BROWSER 不可用')
}

async function memoryFixture() {
  const calls=[]
  const server=createServer(async(req,res)=>{
    try {
      assert.equal(req.url,'/v1/chat/completions')
      assert.equal(req.method,'POST')
      const parts=[]
      for await(const part of req) parts.push(part)
      const data=JSON.parse(Buffer.concat(parts).toString())
      assert.equal(data.model,'memory-fixture')
      assert.equal(JSON.parse(data.messages.at(-1).content).original.text,source)
      calls.push(data.messages[0].content)
      const content=JSON.stringify({claims:[{quote:source,topic:'月报',kind:'preference'}]})
      res.writeHead(200,{'content-type':'application/json'})
      res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}))
    } catch {res.writeHead(400); res.end()}
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {calls,url:'http://127.0.0.1:'+server.address().port+'/v1',close:()=>new Promise(done=>server.close(done))}
}

// Record hit testing before Playwright can scroll an offscreen control into view.
async function measure(locator) {
  return locator.evaluate(el=>{
    const r=el.getBoundingClientRect()
    const centerHit=el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    let left=Math.max(0,r.left),right=Math.min(innerWidth,r.right)
    for (let parent=el.parentElement;parent;parent=parent.parentElement) {
      if(getComputedStyle(parent).overflowX==='visible') continue
      const clip=parent.getBoundingClientRect()
      left=Math.max(left,clip.left)
      right=Math.min(right,clip.right)
    }
    return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height),
      visibleWidth:Math.round(Math.max(0,right-left)),centerHit}
  })
}

async function checkNavigation(page,report,shot) {
  const nav=page.getByRole('navigation',{name:'设置分类'})
  const memory=button(nav,'长期记忆')
  const tabs=nav.getByRole('button')
  const sizes=report.width===420?[320,360,375,390,399,400,510,550,551,760,761,420]:[report.width]
  report.navigation=[]
  for(const width of sizes) {
    await page.setViewportSize({width,height:report.height})
    const metrics=await nav.evaluate(node=>{
      const buttons=[...node.querySelectorAll('button')]
      const bad=buttons.filter(b=>{
        const box=b.getBoundingClientRect()
        const hit=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)
        return !b.contains(hit)||box.x<0||box.right>innerWidth||b.scrollWidth>b.clientWidth
      }).map(b=>b.textContent.trim())
      return {width:innerWidth,tabs:buttons.length,clientWidth:node.clientWidth,scrollWidth:node.scrollWidth,bad}
    })
    report.navigation.push(metrics)
    assert.deepEqual(metrics.bad,[],'遮挡或溢出的设置分类，宽度 '+width)
    assert.equal(metrics.clientWidth,metrics.scrollWidth,'设置分类需要横滚，宽度 '+width)
    assert.ok((await measure(memory.locator('.mf-dot'))).centerHit)
    if(width===320||width===420) await shot('memory-nav-'+width)
  }
  // Follow the real tab order from the back button, then return to memory with Shift+Tab.
  await button(page,'返回聊天').focus()
  report.tabOrder=[]
  const count=await tabs.count()
  for(let i=0;i<count;i++){
    await page.keyboard.press('Tab')
    assert.ok(await tabs.nth(i).evaluate(b=>b===document.activeElement&&b.matches(':focus-visible')))
    report.tabOrder.push((await tabs.nth(i).innerText()).trim())
  }
  const index=report.tabOrder.indexOf('长期记忆')
  assert.ok(index>=0)
  for(let i=count-1;i>index;i--) await page.keyboard.press('Shift+Tab')
  assert.ok(await memory.evaluate(b=>b===document.activeElement))
  await page.keyboard.press('Enter')
  await visible(page.locator('.mf-body[aria-label="长期记忆"]'))
  assert.equal(await memory.getAttribute('aria-current'),'page')
  await shot('memory-keyboard')
  await button(nav,'通用设置').click()
  await visible(page.locator('.mf-body[aria-label="通用设置"]'))
  assert.ok((await measure(memory)).centerHit)
}

async function journey(page,fixture,report) {
  const {width,height}=report
  const dialog=page.locator('dialog[open]').last()
  const say=page.getByRole('textbox',{name:'输入消息',exact:true})
  const hit=(name,scope=page)=>button(scope,name).click()
  const step=name=>{report.stage=name;console.log(width,name)}
  const heading=name=>visible(page.locator('.heading h2').filter({hasText:name}))
  const toolbar=page.locator('.right .panel-head')
  const back=async()=>{if(await button(page,'返回会话列表').isVisible()) await hit('返回会话列表')}
  const info=async()=>{if(!await page.locator('.info').isVisible())await hit(width<=1110?'小群':'会话信息')}
  const shot=async label=>{
    assert.equal(await page.locator('.secret,.mf-secret,input[type=password]:not(:placeholder-shown)').count(),0)
    const file=width+'x'+height+'-'+label+'.png'
    const mask=label.startsWith('memory-')?[page.locator('.mf-content .mf-row').filter({hasText:'尾号'})]:[]
    await page.screenshot({path:join(output,file),animations:'disabled',mask,maskColor:'#edf2f2'})
    report.screens.push(file)
  }
  const send=async text=>{
    await say.fill(text)
    await hit('发送')
    await visible(page.locator('article.mine').getByText(text,{exact:true}))
  }
  const refresh=()=>page.evaluate(()=>window.dispatchEvent(new Event('online')))
  const newItem=async name=>{await hit('新建');await hit(name,page.locator('.menu'))}
  const createGroup=async title=>{
    await dialog.getByPlaceholder('输入群名称').fill(title)
    await dialog.locator('label').filter({hasText:worker}).locator('input').check()
    await dialog.getByRole('checkbox',{name:/允许加入者/}).check()
    await hit('创建',dialog)
    await hidden(dialog)
    await heading(title)
  }
  step('注册与创建智能体')
  await hit('注册账号')
  await page.locator('[name=username]').fill('试用'+width)
  await page.locator('[name=password]').fill(randomUUID())
  await hit('注册并登录')
  await hit('进入协作台',dialog)
  await newItem('创建智能体')
  await dialog.getByPlaceholder('为智能体取个名字').fill(worker)
  await dialog.getByPlaceholder('例如，产品分析师').fill('通用助手')
  await hit('创建',dialog)
  await heading(worker)
  const start=Date.now()
  const pollTimes=[]
  const trace=req=>{
    if(req.url().endsWith('/api')&&req.postDataJSON().action==='state') pollTimes.push(Date.now()-start)
  }
  page.on('request',trace)
  await send(source)
  const mineMs=Date.now()-start
  const reply=page.locator('article:not(.mine)').getByText(/本地演示/)
  const firstRead={mineMs,pollTimes}
  report.firstRead=firstRead
  await reply.waitFor({timeout:4000}).catch(async error=>{
    if(error.name!=='TimeoutError') throw error
    firstRead.after4s=await page.locator('.window').innerText()
    await shot('first-reply')
  })
  await reply.waitFor({timeout:20000})
  firstRead.replyMs=Date.now()-start
  page.off('request',trace)
  await back()
  step('项目群与管理员')
  await newItem('新建项目群')
  await createGroup(project)
  await send('@管理员 请告诉我本群的工作安排。')
  await info()
  await visible(page.locator('.info .member').filter({hasText:'管理员'}))
  report.manager=await measure(button(page,'重建本群 AI 管理员'))
  await shot('manager')
  await hit('重建本群 AI 管理员')
  assert.ok(await button(dialog,'确认重建').isDisabled())
  await dialog.getByRole('checkbox').check()
  assert.ok(await button(dialog,'确认重建').isEnabled())
  await hit('取消',dialog)
  await hidden(dialog)
  step('大小群切换与草稿')
  await hit('新建任务小群')
  await createGroup(subgroup)
  await say.fill('小群草稿')
  await hit('大群')
  await heading(project)
  assert.equal(await say.inputValue(),'')
  await info()
  await page.locator('.info .entry').filter({hasText:subgroup}).click()
  await heading(subgroup)
  assert.equal(await say.inputValue(),'小群草稿')
  await hit('大群')
  await heading(project)
  step('发布计划与查看候选稿')
  await hit('任务',page.locator('.header'))
  await hit('发布计划',page.locator('.right'))
  await dialog.getByLabel('任务 1 的工作要求').fill('整理本月三项交付数据和统计口径')
  await hit('发布计划',dialog)
  await hidden(dialog)
  await refresh()
  const task=page.locator('button.task').filter({hasText:'待验收'}).first()
  await visible(task)
  report.task=await measure(task)
  await hidden(page.locator('.toast'))
  await shot('tasks')
  await task.click()
  await visible(dialog.getByLabel('候选稿正文'))
  await button(dialog,'关闭').last().click()
  await hidden(dialog)
  await hit('收起侧栏',toolbar)
  await back()
  await hit('AI',page.locator('.rail'))
  await page.locator('.list .item').filter({hasText:worker}).first().click()
  await heading(worker)
  await back()
  step('本机模型设置弹窗')
  await hit('设置',page.locator('.rail'))
  await hit('模型与岗位')
  await page.locator('.mf-choice').filter({hasText:'本机模型'}).click()
  await page.getByLabel('本机服务地址').fill(fixture.url)
  await page.getByLabel('默认模型').fill('memory-fixture')
  await hit('保存模型设置')
  await visible(button(dialog,'确认保存'))
  report.settings=await measure(button(dialog,'确认保存'))
  await shot('settings')
  await hit('确认保存',dialog)
  await hidden(dialog)
  await hit('返回聊天')
  if(width<=760) await page.locator('.list .item').filter({hasText:worker}).first().click()
  await heading(worker)
  step('长消息工具栏')
  const post=page.locator('article.mine').filter({hasText:source})
  await post.hover()
  const extract=button(post,'提炼候选记忆')
  await visible(extract)
  report.tools={}
  for (const name of ['提炼候选记忆','转发摘要','复制正文','回复']) report.tools[name]=await measure(button(post,name))
  await shot('tools')
  try {
    await extract.click({timeout:1600})
    await visible(button(dialog,'确认提炼'))
    report.extraction='pointer'
  } catch(error) {
    if(error.name!=='TimeoutError'||await dialog.isVisible()) throw error
    report.pointerError=error.message.split('\n').filter(s=>/outside|intercepts|timeout/i.test(s)).slice(0,3)
    // Continue independently by tabbing from the message log, never by forcing a click.
    await page.locator('[role=log]').focus()
    for(let n=0;n<12&&!await extract.evaluate(el=>document.activeElement===el);n++) await page.keyboard.press('Tab')
    assert.ok(await extract.evaluate(el=>document.activeElement===el))
    await page.keyboard.press('Enter')
    await visible(button(dialog,'确认提炼'))
    report.extraction='keyboard-only'
  }
  await hit('确认提炼',dialog)
  await hidden(dialog)
  assert.equal(fixture.calls.length,2)
  assert.notEqual(fixture.calls[0],fixture.calls[1])
  step('候选记忆确认与修改')
  await back()
  await hit('设置',page.locator('.rail'))
  await visible(button(page,'长期记忆'))
  await hidden(page.locator('.toast'))
  report.memoryTab=await measure(button(page,'长期记忆'))
  if (process.argv.includes('--require-nav')) await checkNavigation(page,report,shot)
  if(!report.memoryTab.centerHit) {
    const nav=page.getByRole('navigation',{name:'设置分类'})
    const current=()=>nav.evaluate(el=>({clientWidth:el.clientWidth,scrollWidth:el.scrollWidth,scrollLeft:el.scrollLeft}))
    await shot('memory-before-scroll')
    const scroll=report.scroll={initial:await current()}
    await nav.hover()
    await page.mouse.wheel(0,420)
    await page.waitForTimeout(300)
    scroll.verticalWheel=await current()
    await page.mouse.wheel(315,0)
    await page.waitForTimeout(300)
    scroll.horizontalWheel=await current()
    scroll.after=await measure(button(page,'长期记忆'))
    await shot('memory-after-scroll')
    assert.ok(scroll.after.centerHit)
  }
  await hit('长期记忆')
  await visible(page.locator('.mf-chip').filter({hasText:'待确认'}))
  await hit('确认')
  await hit('确认生效',dialog)
  await hidden(dialog)
  await hit('编辑')
  await dialog.locator('textarea').fill(revision)
  report.memorySubmit=await measure(button(dialog,'确认生效'))
  await shot('memory')
  await hit('确认生效',dialog)
  await hidden(dialog)
  await visible(page.locator('.mf-text').filter({hasText:revision}))
  await hit('修订记录')
  for(const text of [source,revision]) await visible(dialog.getByText(text,{exact:true}))
  await hit('完成',dialog)
  await hidden(dialog)
  step('完成')
}

await mkdir(output,{recursive:true})
const temp=await mkdtemp(join(await realpath(tmpdir()),'mf-u-'))
const webRoot=join(temp,'web')
let browser
try {
  await build({configFile:false,root:join(root,'ui'),base:'./',cacheDir:join(temp,'cache'),plugins:[vue()],
    logLevel:'error',build:{outDir:webRoot,emptyOutDir:false,target:'es2023'}})
  browser=await launch()
  const results={browser:browser.version(),runs:[]}
  for(const [width,height] of sizes) {
    const report={width,height,stage:'启动',screens:[],errors:[],blocked:[]}
    results.runs.push(report)
    let host,fixture,page
    try {
      host=await openApp({home:join(temp,'u'+width),webRoot})
      fixture=await memoryFixture()
      page=await browser.newPage({viewport:{width,height},locale:'zh-CN',reducedMotion:'reduce'})
      page.on('pageerror',e=>report.errors.push(e.message.slice(0,120)))
      page.setDefaultTimeout(12_000)
      await page.route('**/*',route=>{
        const url=new URL(route.request().url())
        if(url.origin===host.url||['blob:','data:'].includes(url.protocol)) return route.continue()
        report.blocked.push(url.origin)
        return route.abort()
      })
      await page.goto(host.url)
      await journey(page,fixture,report)
      assert.deepEqual(report.errors,[])
      assert.deepEqual(report.blocked,[])
      if(report.extraction!=='pointer') process.exitCode=1
    } catch(error) {
      console.error(error)
      if(page&&await page.locator('.workspace').isVisible()&&!await page.locator('.secret,.mf-secret,[type=password]').count()) {
        console.error((await page.locator('.workspace').innerText()).slice(-500))
      }
      report.failure=error.message.split('\n')[0]
      process.exitCode=1
    } finally {
      await page?.close()
      await fixture?.close()
      await host?.close()
      await writeFile(join(output,'results.json'),JSON.stringify(results,null,2)+'\n')
    }
  }
} finally {
  await browser?.close()
  assert.equal(await realpath(temp),temp)
  await rm(temp,{recursive:true,maxRetries:3,retryDelay:150})
}
