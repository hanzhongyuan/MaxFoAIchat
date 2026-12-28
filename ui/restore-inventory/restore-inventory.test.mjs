/** node --test ui/restore-inventory/restore-inventory.test.mjs · two temporary Sessions, full app, in-memory transport. */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { SyncClient } from '../../src/app/sync/index.ts'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Rooms } from '../../src/host/rooms.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const call = (session,action,input={}) => session.call(action,{requestId:randomUUID(),...input})
const button = (root,name) => root.getByRole('button',{name,exact:true})
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({headless:true,executablePath:process.env.MAXFO_TEST_BROWSER})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

let assets
async function setup(t) {
  const dir = createUiTestDirectory(t)
  let browser,db,author,peer
  dir.defer(async()=>{
    await browser?.close()
    await peer?.close()
    await author?.close()
    db?.close()
  })
  if (!assets) {
    const {output} = await build({configFile:resolve(import.meta.dirname,'../../vite.config.ts'),logLevel:'error',build:{write:false}})
    assets = new Map(output.map(file=>[file.fileName,file.code ?? file.source]))
  }
  db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'objects')}})
  const downloads = []
  let interrupt = false
  author = new Session(installation(join(dir.path,'author'),'embedded'),cloud)
  peer = new Session(installation(join(dir.path,'peer'),'embedded'),{...cloud,async call(action,input,token) {
    if (action==='files.get') {
      downloads.push(input.id)
      if (interrupt) {
        interrupt = false
        throw new Error('FILES_MISSING_CHUNK')
      }
    }
    return cloud.call(action,input,token)
  }})
  browser = await launch()
  const page = await browser.newPage({viewport:{width:340,height:650},locale:'zh-CN'})
  page.setDefaultTimeout(12_000)
  const errors = [], calls = []
  let nextReply
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',async route=>{
    const url = new URL(route.request().url())
    if (url.origin!=='http://localhost') {
      errors.push('Unexpected external request')
      return route.abort()
    }
    if (url.pathname==='/api') {
      const request = route.request().postDataJSON()
      calls.push(request)
      try {
        const json = await peer.call(request.action,request.input)
        if (request.action===nextReply?.action) {
          const {change} = nextReply
          nextReply = undefined
          json.result = await change(json.result)
        }
        return route.fulfill({json})
      } catch (error) {
        return route.fulfill({status:400,json:{error:error.message}})
      }
    }
    const body = assets.get(url.pathname==='/'?'index.html':url.pathname.slice(1))
    if (!body) return route.fulfill({status:204})
    const mime = url.pathname.endsWith('.js')?'text/javascript':url.pathname.endsWith('.css')?'text/css':'text/html'
    return route.fulfill({body,contentType:mime+'; charset=utf-8'})
  })
  return {author,peer,page,calls,errors,cloud,downloads,interruptOnce:()=>{interrupt=true},
    interceptOnce:(change,action='restore.inventory')=>{nextReply={action,change}}}
}

async function prepare(author) {
  const credentials = {username:'换机核对',password:randomUUID()}
  const {data,result} = await call(author,'register',credentials)
  const source = '内部原始明细.csv'
  const formula = '项目,计划,实际,差额\n甲,300,315,=C2-B2'
  writeFileSync(join(data.settings.workspace,source),formula)
  const actorId = (await call(author,'agent.create',{name:'小程',role:'核对'})).data.agents[0].id
  const conversationId = (await call(author,'create',{kind:'project',title:'双语报告',agentIds:[actorId]})).data.activeId
  const steps = [{id:'draft',title:'整理草稿',assigneeId:actorId},{id:'report',title:'核对中文稿',assigneeId:actorId}]
  await call(author,'project.plan',{conversationId,steps})
  const deadline = performance.now()+15_000
  let tasks
  do {
    assert.ok(performance.now()<deadline,'未收到两份候选稿')
    await delay(60)
    tasks = (await call(author,'state')).data.projects.find(p=>p.conversationId===conversationId).tasks
  } while (tasks.filter(t=>t.status==='submitted').length!==2)
  const scope = {conversationId,taskId:'report',actorId}
  const header = (await call(author,'temporary.capture',{...scope,path:source,from:1,to:1,confirmed:true})).result
  for (const task of tasks) {
    const op = {conversationId,taskId:task.id,version:task.version}
    await call(author,'project.accept',op)
    const backup = task.id==='report'
    await call(author,'project.deliver',{...op,filename:backup?'中文稿.md':'仅在原机.md',backup})
  }
  const chinese = readFileSync(join(data.settings.workspace,'中文稿.md'))
  const english = Buffer.from('Revenue 315, increase 15.')
  const attachment = {name:'英文稿.txt',base64:english.toString('base64')}
  await call(author,'send',{conversationId,text:'英文稿随消息发送',attachment})
  return {credentials,recoveryKey:result.recoveryKey,conversationId,header,chinese,english,source}
}

async function deliverLocalRevision(session,conversationId) {
  const {result:revision} = await call(session,'project.revise',
    {conversationId,taskId:'report',version:'v1',text:'本机校订稿'})
  assert.equal(revision.version,'v2')
  const next = {conversationId,taskId:revision.taskId,version:revision.version}
  await call(session,'project.accept',next)
  const {data} = await call(session,'project.deliver',{...next,filename:'校订版.md',backup:false})
  assert.equal(readFileSync(join(data.settings.workspace,'校订版.md'),'utf8'),'本机校订稿')
  return data.settings.workspace
}

async function takeover(author,peer,conversationId) {
  await call(author,'open',{conversationId})
  const {expectedFence,headHash} = (await call(peer,'control.preview',{conversationId})).result
  await call(peer,'control.takeover',{conversationId,confirmed:true,expectedFence,headHash})
  // The original device must acknowledge the handoff before the new device sees the source references.
  await call(author,'open',{conversationId})
  const {data} = await call(peer,'open',{conversationId})
  assert.equal(data.projects.find(p=>p.conversationId===conversationId).control.canRun,true)
  return data
}

async function download(page,target,name,bytes) {
  // Capture the actual download link and Blob before handing anything to the OS.
  await page.evaluate(()=>{
    const create = URL.createObjectURL
    URL.createObjectURL = blob=>{
      const href = create(blob)
      URL.createObjectURL = create
      const capture = async event=>{
        if (event.target.href!==href) return
        event.preventDefault()
        document.removeEventListener('click',capture,true)
        window.saved = {name:event.target.download,bytes:[...new Uint8Array(await blob.arrayBuffer())]}
      }
      document.addEventListener('click',capture,true)
      return href
    }
  })
  await target.click()
  await page.waitForFunction(()=>!!window.saved)
  const file = await page.evaluate(()=>{ const saved = window.saved; delete window.saved; return saved })
  assert.equal(file.name,name)
  assert.deepEqual(Buffer.from(file.bytes),bytes)
}

async function refresh(page) {
  const response = page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='state')
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await (await response).finished()
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
}

test('P18 换机清单 · 锁定、交付版本、原件缺失、分开下载并核验本机缓存、切换账号', {timeout:120_000},async t=>{
  const {author,peer,page,calls,errors,interceptOnce} = await setup(t)
  const {credentials,recoveryKey,conversationId,chinese,english,source,header} = await prepare(author)
  const locked = await call(peer,'login',credentials)
  assert.equal(locked.data.session.locked,true)
  await page.goto('http://localhost/')
  const entry = button(page,'换机清单')
  const sheet = page.getByRole('dialog',{name:'换机文件清单'})
  const group = name=>sheet.getByRole('region',{name,exact:true})
  const hit = name=>button(page,name).click()
  const openBackups = async()=>{
    await hit('设置')
    await hit('成果备份')
  }
  const fit = async()=>assert.ok(await sheet.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer,article')]
    .every(e=>e.scrollWidth<=e.clientWidth)))
  const inventoryCalls = ()=>calls.filter(c=>c.action==='restore.inventory')
  await openBackups()
  await page.getByText('这台设备还未解锁').waitFor()
  assert.equal(await entry.count(),0)
  assert.equal(await button(page,'批量恢复').count(),0)
  await assert.rejects(peer.call('restore.inventory',{}),/解锁/)
  await call(peer,'unlock',{recoveryKey})
  await call(peer,'open',{conversationId})
  await refresh(page)
  await openBackups()
  await page.getByText('中文稿.md',{exact:true}).waitFor()
  assert.equal(inventoryCalls().length,0)
  await entry.click()
  await sheet.getByText(/部分记录尚未同步/).waitFor()
  assert.equal(await group('本地原件').count(),0)
  assert.equal(await sheet.getByText('可下载',{exact:true}).count(),2)
  await fit()
  const state = await takeover(author,peer,conversationId)
  await refresh(page)
  await sheet.waitFor({state:'hidden'})
  const [initial] = await Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='restore.inventory'),entry.click(),
  ])
  const {result,error} = await initial.json()
  assert.equal(error,undefined)
  assert.deepEqual(result.items.map(item=>item.kind).sort(),['attachment','backup','delivery','source'])
  await group('本地原件').getByText('需重新提供原件').waitFor()
  await group('本地原件').getByText('文字副本范围 第 1 行').waitFor()
  await group('本地原件').getByText('双语报告 · 核对中文稿').waitFor()
  await group('正式文件').getByText('仅有交付记录').waitFor()
  await group('正式文件').getByText('仅在原机.md').waitFor()
  await group('聊天附件').getByText('英文稿.txt').waitFor()
  await group('成果备份').getByText('中文稿.md').waitFor()
  await group('成果备份').getByText(/正式交付版本 v1/).waitFor()
  assert.equal(await sheet.getByText('可下载',{exact:true}).count(),2)
  assert.equal(await sheet.getByText('本机缓存已核验').count(),0)
  for (const summary of await sheet.locator('summary').all()) await summary.click()
  for (const version of [header.version,hash(chinese),hash(english)]) {
    await sheet.locator('code').filter({hasText:version}).first().waitFor()
  }
  const visible = await sheet.innerText()
  assert.match(visible,/原表和公式/)
  assert.doesNotMatch(visible,/全部恢复|恢复完成|=C2-B2|Revenue 315|项目,计划/)
  assert.ok(!visible.includes(source) && !visible.includes(state.settings.workspace))
  assert.deepEqual(inventoryCalls(),Array(2).fill({action:'restore.inventory',input:{}}))
  assert.equal(calls.filter(c=>c.action.endsWith('.download')).length,0)
  assert.deepEqual(readdirSync(state.settings.workspace),[])
  await fit()
  await button(sheet,'关闭').click()
  await page.setViewportSize({width:1280,height:820})
  await download(page,button(page,'下载副本'),'中文稿.md',chinese)
  await entry.click()
  await group('成果备份').getByText('本机缓存已核验').waitFor()
  await group('聊天附件').getByText('可下载').waitFor()
  await fit()
  await page.keyboard.press('Escape')
  await hit('返回聊天')
  await download(page,page.locator('button.file').filter({hasText:'英文稿.txt'}),'英文稿.txt',english)
  await openBackups()
  await entry.click()
  await group('聊天附件').getByText('本机缓存已核验').waitFor()
  await group('本地原件').getByText('需重新提供原件').waitFor()
  assert.equal(await sheet.getByText('本机缓存已核验').count(),2)
  assert.deepEqual(readdirSync(state.settings.workspace),[])
  assert.deepEqual(calls.filter(c=>c.action.endsWith('.download')).map(c=>c.action),
    ['backup.download','attachment.download'])
  // Replay a real inventory from the original device under the same account.
  const previous = (await author.call('restore.inventory',{})).result
  assert.notEqual(previous.deviceId,state.session.deviceId)
  interceptOnce(()=>previous)
  await button(sheet,'刷新清单').click()
  await sheet.getByRole('alert').waitFor()
  assert.equal(await sheet.locator('article').count(),0)
  // A delayed reply after disconnect must not overwrite a newly opened sheet.
  const ready = Promise.withResolvers(), release = Promise.withResolvers()
  interceptOnce(async()=>{ ready.resolve(); await release.promise; return previous })
  await button(sheet,'刷新清单').click()
  await ready.promise
  await page.evaluate(()=>window.dispatchEvent(new Event('offline')))
  await sheet.waitFor({state:'hidden'})
  await refresh(page)
  await entry.click()
  await group('本地原件').getByText('需重新提供原件').waitFor()
  const late = page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='restore.inventory')
  release.resolve()
  await (await late).finished()
  await refresh(page)
  assert.equal(await sheet.getByText('本机缓存已核验').count(),2)
  assert.equal(await sheet.getByRole('alert').count(),0)
  await call(peer,'logout')
  await call(peer,'register',{username:'全新账号',password:randomUUID()})
  await refresh(page)
  await sheet.waitFor({state:'hidden'})
  await openBackups()
  await entry.click()
  await sheet.getByText(/暂无可核对的文件记录/).waitFor()
  assert.doesNotMatch(await page.locator('body').textContent(),/中文稿|英文稿|双语报告/)
  await button(sheet,'关闭').click()
  // A repeated name in one thread must not merge versions or hide the next page.
  const actor = (await call(peer,'agent.create',{name:'文书',role:'整理'})).data.agents[0]
  const team = (await call(peer,'create',{kind:'project',title:'档案',agentIds:[actor.id]})).data.activeId
  const name = '同名附件的较长文件名用于核对每条消息中的版本.txt'
  for (let i=1;i<=13;i++) {
    const attachment = {name,base64:Buffer.from('第'+i+'版').toString('base64')}
    await call(peer,'send',{conversationId:team,text:'附件',attachment})
  }
  await refresh(page)
  await page.setViewportSize({width:340,height:650})
  await entry.click()
  const rows = group('聊天附件').locator('article')
  const more = button(sheet,'显示更多聊天附件')
  await more.waitFor()
  assert.equal(await rows.count(),12)
  await more.click()
  assert.equal(await rows.count(),13)
  const query = sheet.getByRole('searchbox',{name:'查找恢复记录'})
  await query.fill(hash('第3版'))
  assert.equal(await rows.count(),1)
  await rows.locator('summary').click()
  await rows.getByText(hash('第3版')).waitFor()
  await fit()
  await query.fill('旧账号中文稿')
  await sheet.getByText('没有匹配的记录。').waitFor()
  await query.clear()
  await more.waitFor()
  assert.equal(await rows.count(),12)
  assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0])
  assert.deepEqual(errors,[])
})

test('P17 批量恢复 · 仅补缺项，保留新版与同版，撤回、冲突改名和应答丢失后复核', {timeout:120_000},async t=>{
  const {peer,page,calls,errors,cloud,downloads,interceptOnce} = await setup(t)
  // A verified local revision supersedes the backed-up first delivery.
  const {credentials,recoveryKey,conversationId} = await prepare(peer)
  const workspace = await deliverLocalRevision(peer,conversationId)
  const directory = join(workspace,'换机恢复')
  const path = name=>join(directory,name)
  mkdirSync(directory)
  writeFileSync(path('相同.md'),'原文')
  writeFileSync(path('甲.md'),'本机甲')
  writeFileSync(path('乙.md'),'本机乙')

  // Another temporary device publishes and then withdraws one private backup.
  const key = randomBytes(32)
  const source = new SyncClient({deviceId:randomUUID(),masterKey:key,call:cloud.call,openStore:()=>new SqliteStore()})
  t.after(()=>source.expire())
  await source.login(credentials.username,credentials.password)
  await source.unlockHistory(recoveryKey)
  const rooms = new Rooms(source,await source.refresh(),key)
  const backup = (filename,text,version=hash(text))=>rooms.backup({filename,conversationId,taskId:randomUUID(),
    deliveryId:randomUUID(),version,bytes:Buffer.from(text)})
  const a = await backup('甲.md','备份甲')
  const b = await backup('乙.md','备份乙')
  const missing = await backup('补齐.md','正式稿')
  const withdrawn = await backup('撤回.md','已撤回')
  await backup('相同.md','原文','校对稿')
  downloads.length = 0
  await page.goto('http://localhost/')
  await button(page,'设置').click()
  await button(page,'成果备份').click()
  await page.getByText('补齐.md',{exact:true}).waitFor()
  const sheet = page.getByRole('dialog',{name:'批量恢复成果备份'})
  const group = name=>sheet.getByRole('region',{name,exact:true})
  const nameFor = name=>sheet.getByRole('textbox',{name:name+' 的新文件名',exact:true})
  const confirm = n=>button(sheet,'确认恢复 '+n+' 项')
  const applies = ()=>calls.filter(c=>c.action==='restore.apply')
  const fit = async()=>assert.ok(await sheet.evaluate(d=>[d,...d.querySelectorAll('.sheet-body,.sheet-footer,article')]
    .every(e=>e.scrollWidth<=e.clientWidth)))
  // Never display a plan returned for a different device.
  interceptOnce(r=>({...r,deviceId:'另一台设备'}),'restore.preview')
  await button(page,'批量恢复').click()
  await sheet.getByRole('alert').waitFor()
  assert.equal(await sheet.locator('article').count(),0)
  await button(sheet,'重新预览').click()
  await sheet.getByText(directory,{exact:true}).waitFor()
  await group('已保留本机新版').getByText('中文稿.md').waitFor()
  await group('本机已有同版').getByText('相同.md').waitFor()
  await group('本机已有同版').getByText(/备份版本 校对稿/).waitFor()
  await group('待补齐').getByText('撤回.md').waitFor()
  assert.equal(await group('文件冲突').locator('article').count(),2)
  assert.doesNotMatch(await sheet.innerText(),/英文稿|仅在原机|原始明细|备份甲|本机甲/)
  assert.deepEqual(downloads,[])
  assert.equal(applies().length,0)
  await fit()
  await rooms.files.revoke(withdrawn.id)
  await confirm(2).click()
  await group('已恢复到本机').getByText('补齐.md').waitFor()
  await sheet.getByText(/已撤回或无权访问/).waitFor()
  assert.equal(await sheet.getByText('撤回.md').count(),0)
  assert.deepEqual(downloads,[missing.id])
  assert.deepEqual(readdirSync(directory).sort(),['甲.md','乙.md','相同.md','补齐.md'].sort())
  assert.equal(readFileSync(path('补齐.md'),'utf8'),'正式稿')
  assert.equal(readFileSync(join(workspace,'校订版.md'),'utf8'),'本机校订稿')
  assert.deepEqual(applies()[0].input,{planId:applies()[0].input.planId,confirmed:true,renames:[]})

  const first = nameFor('甲.md'), second = nameFor('乙.md')
  for (const invalid of ['../另存.md','不符.txt','相同.md']) {
    await first.fill(invalid)
    await sheet.getByRole('alert').waitFor()
    assert.equal(await first.getAttribute('aria-invalid'),'true')
  }
  await first.fill('甲副本.md')
  await second.fill('甲副本.MD')
  assert.ok(await confirm(1).isDisabled())
  await second.fill('乙副本.md')
  writeFileSync(path('乙副本.md'),'刚写入的文件')
  await confirm(2).click()
  await group('已恢复到本机').getByText('甲副本.md').waitFor()
  await sheet.getByText(/请核对引用原文件名的链接/).waitFor()
  await group('文件冲突').getByText(/未能另存为 乙副本.md/).waitFor()
  assert.deepEqual(applies()[1].input.renames.map(r=>r.id).sort(),[a.id,b.id].sort())
  assert.equal(await group('文件冲突').locator('article').count(),1)
  assert.equal(await second.inputValue(),'')
  assert.deepEqual(downloads,[missing.id,a.id])
  assert.equal(readFileSync(path('甲副本.md'),'utf8'),'备份甲')
  await fit()
  // If the response is lost after a real write, re-read the directory without repeating the write.
  await page.setViewportSize({width:1280,height:820})
  await second.fill('乙另存.md')
  interceptOnce(()=>undefined,'restore.apply')
  await confirm(1).click()
  await sheet.getByRole('alert').filter({hasText:/未能核实写入结果/}).waitFor()
  assert.equal(await sheet.locator('article').count(),0)
  assert.equal(readFileSync(path('乙另存.md'),'utf8'),'备份乙')
  await button(sheet,'重新预览').click()
  await group('本机已有同版').getByText('乙另存.md').waitFor()
  assert.equal(await group('本机已有同版').locator('article').count(),4)
  assert.equal(await sheet.getByRole('textbox').count(),0)
  assert.equal(readFileSync(path('乙副本.md'),'utf8'),'刚写入的文件')
  assert.equal(readFileSync(path('甲.md'),'utf8'),'本机甲')
  assert.equal(readFileSync(path('乙.md'),'utf8'),'本机乙')
  assert.equal(readFileSync(path('相同.md'),'utf8'),'原文')
  assert.equal(applies().length,3)
  assert.deepEqual(downloads,[missing.id,a.id,b.id])
  assert.ok(calls.every(c=>!/^control\.|^project\.|^restore\.inventory$|\.download$/.test(c.action)))
  await fit()
  await button(sheet,'返回成果备份').click()
  await sheet.waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0])
  assert.deepEqual(errors,[])
})

test('P17 批量恢复 · 新机只能取回已备份的 v1，丢弃迟到预览，传输失败经确认重试，换号清空', {timeout:120_000},async t=>{
  const {author,peer,page,calls,errors,downloads,interceptOnce,interruptOnce} = await setup(t)
  const {credentials,recoveryKey,chinese,conversationId} = await prepare(author)
  const original = await deliverLocalRevision(author,conversationId)
  const revised = hash(readFileSync(join(original,'校订版.md')))
  assert.notEqual(revised,hash(chinese))
  await call(peer,'login',credentials)
  const {data} = await call(peer,'unlock',{recoveryKey})
  const workspace = data.settings.workspace
  await page.goto('http://localhost/')
  await button(page,'设置').click()
  await button(page,'成果备份').click()
  const entry = button(page,'批量恢复')
  const sheet = page.getByRole('dialog',{name:'批量恢复成果备份'})
  const confirm = button(sheet,'确认恢复 1 项')
  const received = Promise.withResolvers(), release = Promise.withResolvers()
  interceptOnce(async result=>{
    received.resolve()
    await release.promise
    return {...result,directory:'早前的目标目录'}
  },'restore.preview')
  await entry.click()
  await received.promise
  await page.evaluate(()=>window.dispatchEvent(new Event('offline')))
  await sheet.waitFor({state:'hidden'})
  await refresh(page)
  await entry.click()
  await confirm.waitFor()
  const late = page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='restore.preview')
  release.resolve()
  await (await late).finished()
  await refresh(page)
  // The new device has only a SHA-256 backup version. It cannot infer which delivery came last.
  const warning = sheet.getByText('最新交付可能尚未备份',{exact:true})
  await warning.waitFor()
  assert.equal(await sheet.locator('article').count(),1)
  await sheet.locator('summary').filter({hasText:/SHA-256/}).click()
  assert.equal(await sheet.locator('code').innerText(),hash(chinese))
  const displayed = await sheet.innerText()
  assert.doesNotMatch(displayed,/早前的目标目录|校订版|本机校订稿|最新版本|备份版本 v[12]/)
  assert.ok(!displayed.includes(revised))
  assert.deepEqual(readdirSync(workspace),[])
  assert.deepEqual(downloads,[])
  interruptOnce()
  await confirm.click()
  await sheet.getByRole('region',{name:'未能恢复'}).getByText('中文稿.md').waitFor()
  await refresh(page)
  assert.deepEqual(readdirSync(join(workspace,'换机恢复')),[])
  assert.equal(downloads.length,1)
  await confirm.click()
  await sheet.getByRole('region',{name:'已恢复到本机'}).getByText('中文稿.md').waitFor()
  await warning.waitFor()
  assert.deepEqual(readdirSync(join(workspace,'换机恢复')),['中文稿.md'])
  assert.deepEqual(readFileSync(join(workspace,'换机恢复','中文稿.md')),chinese)
  assert.deepEqual(downloads,[downloads[0],downloads[0]])
  await call(peer,'logout')
  await call(peer,'register',{username:'另一账号',password:randomUUID()})
  await refresh(page)
  await sheet.waitFor({state:'hidden'})
  await button(page,'设置').click()
  await button(page,'成果备份').click()
  await entry.click()
  await sheet.getByText('暂无可恢复的成果备份。').waitFor()
  assert.doesNotMatch(await page.locator('body').textContent(),/中文稿|英文稿|双语报告/)
  assert.equal(calls.filter(c=>c.action==='restore.apply').length,2)
  assert.deepEqual(errors,[])
})
