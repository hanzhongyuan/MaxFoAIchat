/** Full renderer with a local mock at the fetch boundary. Queue changes
 * arrive exclusively through app responses, just like a real reconnect. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

let browser, script, style
before(async () => {
  const root = resolve(import.meta.dirname, '..')
  const { output } = await build({
    root, configFile:false, logLevel:'error', plugins:[vue()],
    build:{write:false, cssCodeSplit:false, rollupOptions:{input:resolve(root,'main.ts'), output:{inlineDynamicImports:true}}},
  })
  script = output.find(o => o.type==='chunk').code
  style = output.find(o => o.fileName.endsWith('.css')).source
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const failures = []
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({executablePath,channel,headless:true}); return }
    catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(() => browser?.close())

function installHost({legacy,online,entries}) {
  const group = {id:'A',title:'工作群',kind:'group',ownerId:'me',memberIds:['me','member'],agentIds:[],
    viewKey:'group-seat',revision:7,archived:false,draft:'',unread:0,lastAt:1,lastText:'本月计划',announcement:'原公告'}
  const data = {interactiveDirectory:true,online,mode:'embedded',activeId:'A',conversations:[group],
    session:{accountId:'me',username:'小林',deviceId:'pc',locked:false},
    friends:[{accountId:'member',username:'小周'},{accountId:'friend',username:'阿乐'}],
    agents:[{id:'shared',name:'小禾',role:'校对',ownerId:'friend',ownerName:'阿乐',shared:true}],
    messages:[{id:'m1',conversationId:'A',senderId:'me',senderName:'小林',mine:true,text:'本月计划',createdAt:10,seq:1,status:'sent'}],
    devices:[],outbox:[],projects:[],todos:[],requests:[],links:[],collaborations:[],
    ...(!legacy && {directoryOutbox:entries ?? []})}
  window.host = {data, jobs:[], opens:[], cancels:[]}
  const reject = error => ({ok:false,status:400,json:async () => ({error})})
  window.fetch = async (url,{body}) => {
    const {action,input} = JSON.parse(body)
    let result
    if (action==='open') host.opens.push(input.conversationId)
    if (action==='agent.capabilities') result = []
    if (['agent.create','agent.copy','create','group.member','group.announce','archive'].includes(action)) {
      host.jobs.push({action,...input})
      if (legacy) return reject('离线时无法操作')
      data.online = false
      const id = 'queued-'+host.jobs.length
      const title = input.title || input.name || ({
        'group.member':input.remove?'移出小周':'邀请阿乐', 'group.announce':'设置工作群公告',
        archive:'归档工作群', create:'与阿乐私聊',
      })[action]
      data.directoryOutbox.push({id,title,action,conversationId:input.conversationId,status:'pending',canCancel:true})
      result = {queued:true,id}
    }
    if (action==='directory.cancel') {
      host.cancels.push(input.id)
      if (host.hold) await new Promise(resolve => { host.release=resolve })
      if (host.refuse) return reject('同步已经开始')
      data.directoryOutbox = data.directoryOutbox.filter(row => row.id!==input.id)
    }
    return {ok:true,status:200,json:async () => structuredClone({data,result})}
  }
}

const button = (scope,name) => scope.getByRole('button',{name,exact:true})
async function workspace(t,{legacy=false,online=false,entries,viewport={width:1260,height:820}}={}) {
  const page = await browser.newPage({offline:true,locale:'zh-CN',viewport})
  const errors = []
  page.on('pageerror',e => errors.push(e.message))
  t.after(async () => { await page.close(); assert.deepEqual(errors,[]) })
  page.setDefaultTimeout(9000)
  await page.route('**/*',route => route.request().url()==='http://localhost/'
    ? route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    : route.abort())
  await page.goto('http://localhost/')
  await page.evaluate(installHost,{legacy,online,entries})
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  await page.locator('.rail').waitFor()
  const panel = page.getByRole('region',{name:'本机更改'})
  const dialog = page.getByRole('dialog')
  const saved = async () => {
    await dialog.waitFor({state:'hidden'})
    const toast = page.locator('.toast')
    await toast.filter({hasText:'已存本机，待同步'}).waitFor()
    const text = await toast.innerText()
    assert.doesNotMatch(text,/已创建|已移出|已加入|已归档|已复制|已更新群公告|会话已就绪/)
    await button(toast,'关闭提示').click()
    return text
  }
  const create = async name => {
    await button(page,'新建').click()
    await button(page.locator('.menu'),name).click()
  }
  return {page,panel,dialog,saved,create}
}

test('点击时在线，建卡回执转为排队。离线建群、创建私聊和复制都只显示本机记录', async t => {
  const {page,panel,dialog,saved,create} = await workspace(t,{online:true})
  assert.equal(await panel.count(),0)
  await create('创建智能体')
  await dialog.getByPlaceholder('为智能体取个名字').fill('分析员')
  await dialog.getByPlaceholder('例如，产品分析师').fill('数据分析')
  await button(dialog,'创建').click()
  await saved()
  assert.equal(await page.locator('.heading h2').innerText(),'工作群')
  await create('创建真人群')
  assert.match(await dialog.innerText(),/离线提交会先存本机/)
  await dialog.getByPlaceholder('输入群名称').fill('复盘群')
  await dialog.locator('input[type=checkbox][value=friend]').check()
  await button(dialog,'创建').click()
  await saved()
  assert.equal(await page.locator('.list .item').count(),1)
  await button(page,'通讯录').click()
  const directory = page.locator('.directory .line')
  await directory.filter({hasText:'阿乐'}).first().click()
  await button(page,'发消息').click()
  await saved()
  await directory.filter({hasText:'小禾'}).click()
  await button(page,'复制智能体').click()
  assert.match(await dialog.innerText(),/联网核对授权/)
  await dialog.getByLabel('副本名称').fill('待确认副本')
  await button(dialog,'创建副本').click()
  await saved()
  assert.equal(await directory.filter({hasText:'待确认副本'}).count(),0)
  const {jobs,opens} = await page.evaluate(() => ({jobs:host.jobs,opens:host.opens}))
  assert.deepEqual(jobs.map(job => job.action),['agent.create','create','create','agent.copy'])
  assert.ok(jobs.every(job => job.interactive && job.syncOnConnect && job.requestId))
  assert.deepEqual(opens,[])
  assert.match(await panel.innerText(),/4 项待同步/)
  await button(panel,'查看更改').click()
  assert.deepEqual(await panel.locator('strong').allTextContents(),['分析员','复盘群','与阿乐私聊','待确认副本'])
  await button(panel,'收起更改').click()
  assert.equal(await panel.locator('li').count(),0)
})

test('排队移出明确警告，公告与归档独立排队，收到服务器状态后才更新群资料', async t => {
  const {page,panel,dialog,saved} = await workspace(t)
  await button(page,'会话信息').click()
  const info = page.locator('.info')
  await button(info,'管理成员').click()
  await button(dialog,'移出成员').click()
  assert.match(await dialog.innerText(),/仍可能收到群消息/)
  await dialog.getByRole('combobox').selectOption('member')
  await button(dialog,'确认移出').click()
  assert.match(await saved(),/移出尚未生效.*核对接收人/)
  assert.match(await panel.innerText(),/核对接收人/)
  assert.ok(await button(info,'管理成员').isDisabled())
  assert.equal(await info.locator('.member').filter({hasText:'小周'}).count(),1)
  await button(info,'设置公告').click()
  await dialog.getByRole('combobox').selectOption('m1')
  await button(dialog,'设为群公告').click()
  await saved()
  assert.equal(await info.locator('.announcement').innerText(),'原公告')
  await button(info,'归档群聊').click()
  await saved()
  assert.ok(await button(info,'归档群聊').isDisabled())
  assert.equal(await page.locator('.list .item').count(),1)
  const jobs = await page.evaluate(() => host.jobs)
  assert.deepEqual(jobs.map(job => job.action),['group.member','group.announce','archive'])
  assert.ok(jobs.every(job => job.interactive && job.syncOnConnect && job.viewKey==='group-seat' && job.revision===7))
  assert.equal(jobs[0].remove,true)
  assert.equal(jobs[1].messageId,'m1')
  assert.equal(jobs[2].archived,true)
  await page.evaluate(() => {
    const data = host.data
    data.online = true
    data.directoryOutbox = []
    Object.assign(data.conversations[0],{memberIds:['me'],revision:8,announcement:'本月计划',archived:true})
    window.dispatchEvent(new Event('online'))
  })
  await panel.waitFor({state:'hidden'})
  assert.ok(await button(info,'管理成员').isEnabled())
  assert.equal(await info.locator('.member').filter({hasText:'小周'}).count(),0)
  assert.equal(await info.locator('.announcement').innerText(),'本月计划')
  assert.ok(await button(info,'移回进行中').isEnabled())
  assert.equal(await page.evaluate(() => host.jobs.length),3)
})

test('取消待同步、仅放弃可取消的受阻记录，失败保留原因，小屏仍能核对', async t => {
  const entries = [
    {id:'a',action:'create',title:'新群',status:'pending',canCancel:true},
    {id:'b',action:'archive',title:'归档中',status:'syncing',canCancel:false},
    {id:'c',action:'group.member',title:'调整成员',status:'blocked',canCancel:true,issue:'成员资格已变化'},
    {id:'d',action:'agent.copy',title:'很长的名称'.repeat(12),status:'blocked',canCancel:false,issue:'请先核对结果'},
    {id:'e',action:'create',title:'待核对会话',status:'pending',canCancel:false},
  ]
  const {page,panel} = await workspace(t,{entries,viewport:{width:340,height:640}})
  assert.match(await panel.innerText(),/2 项待同步.*1 项同步中.*2 项受阻/)
  await button(panel,'查看更改').click()
  const waiting = panel.locator('li').filter({hasText:'新群'})
  const blocked = panel.locator('li').filter({hasText:'成员资格已变化'})
  assert.equal(await panel.locator('li button').count(),2)
  assert.match(await panel.innerText(),/核对服务器回执，暂时无法取消/)
  assert.match(await panel.innerText(),/已生效的更改会保留/)
  assert.ok(await panel.evaluate(el => el.scrollWidth<=el.clientWidth && el.querySelector('ul').scrollWidth<=el.querySelector('ul').clientWidth))
  await page.evaluate(() => { host.hold = true })
  await button(waiting,'取消同步').click()
  assert.ok(await button(waiting,'处理中…').isDisabled())
  await page.evaluate(() => { host.hold = false; host.release() })
  await waiting.waitFor({state:'hidden'})
  await button(page,'关闭提示').click()
  await page.evaluate(() => { host.refuse = true })
  await button(blocked,'放弃记录').click()
  await blocked.getByText('同步已经开始').waitFor()
  await button(page,'关闭提示').click()
  await page.evaluate(() => { host.refuse = false })
  await button(blocked,'放弃记录').click()
  await blocked.waitFor({state:'hidden'})
  assert.deepEqual(await page.evaluate(() => host.cancels),['a','c','c'])
  assert.equal(await panel.locator('li').count(),3)
})

test('未声明离线队列能力时保持旧回执行为', async t => {
  const {page,panel,dialog,create} = await workspace(t,{legacy:true})
  await create('创建智能体')
  assert.doesNotMatch(await dialog.innerText(),/离线提交会先存本机/)
  await dialog.getByPlaceholder('为智能体取个名字').fill('离线助手')
  await dialog.getByPlaceholder('例如，产品分析师').fill('核对')
  await button(dialog,'创建').click()
  await page.locator('.directory-jobs [role=alert]').filter({hasText:'离线时无法操作'}).waitFor()
  assert.equal(await panel.count(),0)
  assert.equal(await page.evaluate(() => 'syncOnConnect' in host.jobs[0]),false)
})
