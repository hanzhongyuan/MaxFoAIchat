/** node --test ui/temporary/temporary.test.mjs · full renderer, isolated Sessions, in-memory transport. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({headless:true,executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({headless:true,channel}) } catch (e) { errors.push(e) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

const call = (session,action,input={}) => session.call(action,{requestId:randomUUID(),...input})
async function render(browser,assets,session,viewport,errors) {
  const page = await browser.newPage({viewport})
  const calls = []
  let drop = false
  let held
  function delayRead() {
    held = {ready:Promise.withResolvers(),release:Promise.withResolvers()}
    return held
  }
  await page.clock.install()
  page.setDefaultTimeout(10_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',async route=>{
    const {origin,pathname} = new URL(route.request().url())
    if (origin!=='http://localhost') {
      errors.push('Unexpected external request')
      return route.abort()
    }
    if (pathname==='/api') {
      const {action,input} = route.request().postDataJSON()
      if (action.startsWith('temporary.')) calls.push({action,input})
      try {
        const json = await session.call(action,input)
        if (held && action==='temporary.read') {
          const wait = held
          held = undefined
          wait.ready.resolve()
          await wait.release.promise
        }
        if (drop && action==='temporary.capture') {
          drop = false
          return route.abort()
        }
        return route.fulfill({json})
      } catch (e) { return route.fulfill({status:400,json:{error:e.message}}) }
    }
    const asset = assets.get(pathname==='/'?'index.html':pathname.slice(1))
    if (!asset) return route.fulfill({status:204})
    const contentType = pathname.endsWith('.js')?'text/javascript':pathname.endsWith('.css')?'text/css':'text/html'
    return route.fulfill({body:asset,contentType:contentType+'; charset=utf-8'})
  })
  await page.goto('http://localhost/')
  if (viewport.width<760) await page.locator('.list .item').filter({hasText:'产量月报'}).first().click()
  await page.getByRole('button',{name:'任务',exact:true}).click()
  const dialog = page.locator('dialog[open]').last()
  const button = name=>dialog.getByRole('button',{name,exact:true})
  const hit = name=>button(name).last().click()
  const open = async title=>{
    await page.locator('button.task').filter({hasText:title}).click()
    await hit('临时副本')
    await button('刷新').waitFor({state:'visible'})
  }
  const fit = async ()=>assert.ok(await dialog.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer')]
    .every(el=>el.scrollWidth<=el.clientWidth)))
  const refresh = ()=>page.evaluate(()=>window.dispatchEvent(new Event('online')))
  const lines = async (from,to)=>{
    await dialog.getByRole('spinbutton',{name:'起始行'}).fill(String(from))
    await dialog.getByRole('spinbutton',{name:'结束行'}).fill(String(to))
  }
  const excerpt = dialog.locator('[aria-label="副本文字"]')
  const row = text=>dialog.locator('button.copy').filter({hasText:text})
  return {page,calls,dialog,button,hit,open,fit,refresh,lines,excerpt,row,delayRead,dropReply:()=>{drop=true}}
}

test('任务临时副本 · 确认、分段与缺口、分页、移交和账号隔离', {timeout:120_000},async t=>{
  const root = resolve(import.meta.dirname,'../..')
  const {output} = await build({configFile:join(root,'vite.config.ts'),logLevel:'error',build:{write:false}})
  const assets = new Map(output.map(asset=>[asset.fileName,asset.code ?? asset.source]))
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const start = name=>new Session(installation(join(dir.path,name),'embedded'),cloud)
  const desktop = start('desktop'), peer = start('peer')
  const errors = []
  let browser
  dir.defer(async ()=>{
    await browser?.close()
    await desktop.close()
    await peer.close()
    db.close()
  })
  browser = await launch()
  const credentials = {username:'副本验收',password:randomUUID()}
  const {data,result} = await call(desktop,'register',credentials)
  const filename = '内部核对表.txt'
  const content = ['未选表头 78601','华南 91723','华北 28418','华东 55673','未选结尾 21972','密码: 模拟值654321']
  writeFileSync(join(data.settings.workspace,filename),content.join('\r\n'))
  const actorId = (await call(desktop,'agent.create',{name:'小程',role:'核算'})).data.agents[0].id
  const conversationId = (await call(desktop,'create',{kind:'project',title:'产量月报',agentIds:[actorId]})).data.activeId
  const project = data=>data.projects.find(p=>p.conversationId===conversationId)
  await call(desktop,'project.plan',{conversationId,steps:[
    {id:'sales',title:'核对产量',assigneeId:actorId},{id:'income',title:'核对收入',assigneeId:actorId},
  ]})
  const deadline = performance.now()+12_000
  while (!project((await call(desktop,'state')).data).tasks.every(task=>task.status==='submitted')) {
    assert.ok(performance.now()<deadline,'未取得候选稿')
    await delay(60)
  }
  const first = await render(browser,assets,desktop,{width:340,height:650},errors)
  const {page,dialog,hit,button,lines,fit,excerpt,row} = first
  await first.open('核对产量')
  const days = dialog.getByRole('spinbutton',{name:'结束后保留天数'})
  await dialog.getByText('调整保留期',{exact:true}).click()
  assert.equal(await days.inputValue(),'7')
  await days.fill('0')
  assert.ok(await button('保存本任务设置').isDisabled())
  await dialog.getByRole('checkbox',{name:/确认将本任务/}).check()
  await days.fill('2')
  assert.ok(await button('保存本任务设置').isDisabled())
  await days.fill('14')
  await fit()
  await hit('保存本任务设置')
  await dialog.getByText(/任务结束后保留 14 天/).waitFor()
  await hit('从工作区添加')
  const path = dialog.getByRole('textbox',{name:'工作区相对路径'})
  const confirmed = dialog.getByRole('checkbox')
  await path.fill('../许可.txt')
  await lines(2,4)
  assert.ok(await confirmed.isDisabled())
  await path.fill(filename)
  await confirmed.check()
  await lines(3,2)
  assert.ok(!await confirmed.isChecked() && await button('保存副本').isDisabled())
  await lines(2,4)
  await confirmed.check()
  await path.fill('另一文件.md')
  assert.ok(!await confirmed.isChecked())
  await path.fill(filename)
  await confirmed.check()
  await fit()
  assert.equal(first.calls.filter(c=>c.action==='temporary.capture').length,0)
  first.dropReply()
  await hit('保存副本')
  await dialog.getByRole('alert').waitFor()
  await hit('保存副本')
  assert.equal(await excerpt.textContent(),content.slice(1,4).join('\n'))
  const captures = first.calls.filter(c=>c.action==='temporary.capture')
  assert.equal(captures.length,2)
  assert.deepEqual(captures[0],captures[1])
  const scope = {conversationId,taskId:'sales',actorId}
  assert.ok(captures[0].input.requestId)
  assert.deepEqual(captures[0].input,{...scope,path:filename,from:2,to:4,confirmed:true,requestId:captures[0].input.requestId})
  await fit()
  await lines(1,5)
  await hit('核对文字范围')
  await dialog.getByText(/第 1 行、第 5 行/).waitFor()
  await lines(2,4)
  assert.equal(await dialog.getByText(/第 1 行、第 5 行/).count(),0)
  await hit('核对文字范围')
  await dialog.getByText(/已覆盖第 2–4 行/).waitFor()
  await hit('核对原件')
  await dialog.getByText(/需另行提供匹配版本的原件/).waitFor()
  await hit('返回列表')
  const late = first.delayRead()
  await row('第 2–4 行').click()
  await late.ready.promise
  await hit('关闭')
  await hit('关闭')
  await first.open('核对收入')
  await row('任务输入').waitFor()
  const response = page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='temporary.read')
  late.release.resolve()
  await (await response).finished()
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  assert.equal(await row('工作区文字').count(),0)
  assert.ok(!(await page.locator('body').textContent()).includes(content[1]))
  await hit('关闭')
  await hit('关闭')
  // Host supplies the real retention deadline. Advance only this renderer, leaving the scheduler lease intact.
  const income = project((await call(desktop,'state')).data).tasks.find(t=>t.id==='income')
  const op = {conversationId,taskId:income.id,version:income.version}
  await call(desktop,'temporary.capture',{...scope,taskId:income.id,path:filename,confirmed:true,from:5,to:5})
  await call(desktop,'project.accept',op)
  await call(desktop,'project.deliver',{...op,filename:'正式收入.md',backup:false})
  await first.refresh()
  await page.locator('button.task').filter({hasText:'核对收入'}).getByText('已交付',{exact:true}).waitFor()
  await first.open('核对收入')
  await row('第 5 行').waitFor()
  assert.equal(await button('从工作区添加').count(),0)
  await dialog.getByText('提前清理',{exact:true}).click()
  assert.equal(await days.inputValue(),'7')
  await days.fill('8')
  assert.ok(await button('确认提前清理').isDisabled())
  await days.fill('0')
  await dialog.getByText(/保存后立即清理/).waitFor()
  await days.fill('3')
  assert.ok(await button('确认提前清理').isDisabled())
  await dialog.getByRole('checkbox',{name:/确认提前清理本任务/}).check()
  await fit()
  await hit('确认提前清理')
  await dialog.getByText('提前清理',{exact:true}).waitFor()
  assert.deepEqual(first.calls.filter(c=>c.action==='temporary.retention').map(c=>[c.input.taskId,c.input.days]),
    [['sales',14],['income',3]])
  await row('第 5 行').click()
  assert.equal(await excerpt.textContent(),content[4])
  await dialog.getByText(/到期/).waitFor()
  await page.clock.fastForward(3 * 86_400_000 + 5_000)
  await excerpt.waitFor({state:'hidden'})
  assert.ok(!(await page.locator('body').textContent()).includes(content[4]))
  await page.clock.setSystemTime(new Date())
  await hit('关闭')
  for (const from of [2,3,4,6]) {
    await call(desktop,'temporary.capture',{...scope,path:filename,confirmed:true,from,to:from})
  }
  await first.open('核对产量')
  await hit('下一页')
  await row('第 6 行').click()
  await dialog.getByText(/第 6 行部分内容已隐去/).waitFor()
  assert.ok(!(await page.locator('body').textContent()).includes('模拟值654321'))
  await hit('返回列表')
  await hit('上一页')
  await row('第 2–4 行').click()
  await excerpt.waitFor()
  await call(desktop,'open',{conversationId})
  await call(peer,'login',credentials)
  await call(peer,'unlock',{recoveryKey:result.recoveryKey})
  const preview = (await call(peer,'control.preview',{conversationId})).result
  await call(peer,'control.takeover',{conversationId,confirmed:true,expectedFence:preview.expectedFence,headHash:preview.headHash})
  await call(desktop,'open',{conversationId})
  const moved = project((await call(peer,'open',{conversationId})).data)
  assert.equal(moved.control.canRun,true)
  assert.equal(moved.control.canCaptureWorkspace,false)
  await first.refresh()
  await excerpt.waitFor({state:'hidden'})
  assert.equal(await button('临时副本').count(),0)
  assert.ok(!(await page.locator('body').textContent()).includes(content[1]))
  await assert.rejects(call(peer,'temporary.capture',{...scope,path:filename,confirmed:true,from:2,to:4}))
  await page.close()
  const next = await render(browser,assets,peer,{width:1330,height:840},errors)
  await next.open('核对产量')
  await next.dialog.getByText(/任务结束后保留 14 天/).waitFor()
  await next.row('第 2–4 行').click()
  assert.equal(await next.excerpt.textContent(),content.slice(1,4).join('\n'))
  await next.dialog.getByText(/已同步/).first().waitFor()
  await next.hit('返回列表')
  await next.row('第 2–4 行').waitFor()
  assert.equal(await next.button('从工作区添加').count(),0)
  await next.row('第 2–4 行').click()
  await next.excerpt.waitFor()
  await call(peer,'logout')
  await call(peer,'register',{username:'另一账号',password:randomUUID()})
  await next.refresh()
  await next.excerpt.waitFor({state:'hidden'})
  assert.ok(!(await next.page.locator('body').textContent()).includes(content[1]))
  assert.deepEqual(await next.page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0])
  assert.deepEqual(errors,[])
})
