/** Real App and useHost, with directory responses held until the test releases them. */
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
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const failures = []
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { browser = await chromium.launch({executablePath,channel,headless:true}); return }
    catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures,'请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(() => browser?.close())

function installHost() {
  const rooms = ['甲群','乙群'].map((title,i) => ({id:i?'B':'A',title,kind:'group',ownerId:'me',memberIds:['me'],
    agentIds:[],viewKey:'group-'+i,revision:7,archived:false,draft:'',unread:0,lastAt:0,lastText:''}))
  window.host = {jobs:[],opens:[],data:{interactiveDirectory:true,online:true,activeId:'A',conversations:rooms,
    session:{accountId:'me',username:'小林',deviceId:'pc',locked:false},friends:[{accountId:'friend',username:'小周'}],
    agents:[{id:'shared',name:'小禾',role:'校对',ownerId:'friend',ownerName:'小周',shared:true}],
    devices:[],messages:[],outbox:[],projects:[],todos:[],requests:[],links:[],collaborations:[]}}
  window.fetch = async (url,{body}) => {
    const {action,input} = JSON.parse(body)
    const data = host.data
    if (action==='open') { host.opens.push(input.conversationId); data.activeId = input.conversationId }
    let result
    if (['agent.create','agent.copy','group.member'].includes(action)) {
      const activeId = data.activeId
      host.jobs.push({action,...input})
      const error = await new Promise(resolve => { host.finish = resolve })
      if (error) return {ok:false,status:400,json:async () => ({error})}
      if (action==='group.member') {
        const room = data.conversations.find(c => c.id===input.conversationId)
        room.memberIds.push(input.accountId)
        room.revision++
      } else {
        data.agents.push({id:'agent',ownerId:'me',ownerName:'小林',name:input.name,role:input.role,shared:false})
        data.conversations.push({...rooms[0],id:'private',viewKey:'private',kind:'ai',title:input.name,agentIds:['agent']})
        result = {conversationId:'private'}
      }
      // The delayed reply still names the original room. A new local view sees the latest click.
      return {ok:true,status:200,json:async () => structuredClone({data:{...data,activeId},result})}
    }
    return {ok:true,status:200,json:async () => structuredClone({data})}
  }
}

const button = (scope,name) => scope.getByRole('button',{name,exact:true})
async function workspace(t) {
  const page = await browser.newPage({offline:true,locale:'zh-CN',viewport:{width:1260,height:820}})
  const errors = []
  page.on('pageerror',e => errors.push(e.message))
  t.after(async () => { await page.close(); assert.deepEqual(errors,[]) })
  page.setDefaultTimeout(6000)
  await page.route('**/*',route => route.request().url()==='http://localhost/'
    ? route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><div id="app"></div>'})
    : route.abort())
  await page.goto('http://localhost/')
  await page.evaluate(installHost)
  await page.addStyleTag({content:style})
  await page.addScriptTag({type:'module',content:script})
  const dialog = page.getByRole('dialog')
  const input = page.getByRole('textbox',{name:'输入消息',exact:true})
  await input.waitFor()
  const create = async (profile) => {
    await button(page,'新建').click()
    await button(page.locator('.menu'),'创建智能体').click()
    await dialog.getByPlaceholder('为智能体取个名字').fill('小满')
    await dialog.getByPlaceholder('例如，产品分析师').fill('核对数据')
    if (profile) {
      await dialog.getByLabel('工作指令',{exact:true}).fill(profile.instructions)
      await dialog.getByLabel('本人项目岗位指令',{exact:true}).fill(profile.projectInstructions)
    }
    await button(dialog,'创建').click()
    assert.equal(await dialog.count(),0)
    assert.ok(await page.getByRole('status').filter({hasText:'正在创建「小满」'}).isVisible())
  }
  const finish = error => page.evaluate(error => host.finish(error),error)
  return {page,dialog,input,create,finish}
}

for (const gesture of ['切群','点击输入框','在原群打字']) test('创建立即收起，'+gesture+'后回执补上名片且不抢焦点', async t => {
  const {page,input,create,finish} = await workspace(t)
  await create()
  const card = page.locator('.list .item').filter({hasText:'小满'})
  assert.equal(await card.count(),0)
  if (gesture==='切群') await page.locator('.list .item').filter({hasText:'乙群'}).click()
  if (gesture==='点击输入框') await input.click()
  else await input.fill('继续')
  await finish()
  await page.keyboard.insertText('写')
  assert.ok(await card.isVisible())
  assert.equal(await page.locator('.heading h2').innerText(),gesture==='切群'?'乙群':'甲群')
  assert.equal(await input.inputValue(),gesture==='点击输入框'?'写':'继续写')
  assert.deepEqual(await page.evaluate(() => host.opens),gesture==='切群'?['B']:[])
})

test('创建失败可修改或用同一请求号重试，未离开时成功后打开新会话', async t => {
  const {page,dialog,create,finish} = await workspace(t)
  const profile = {instructions:'私聊请先写概要。',projectInstructions:'项目请核对验收标准。'}
  await create(profile)
  const alert = page.getByRole('alert')
  await finish('创建未完成')
  assert.ok(await button(alert,'关闭').isVisible())
  const notice=await alert.innerText()
  assert.ok(!Object.values(profile).some(text=>notice.includes(text)))
  await button(alert,'修改').click()
  assert.equal(await dialog.getByPlaceholder('为智能体取个名字').inputValue(),'小满')
  assert.equal(await dialog.getByPlaceholder('例如，产品分析师').inputValue(),'核对数据')
  assert.equal(await dialog.getByLabel('工作指令',{exact:true}).inputValue(),profile.instructions)
  assert.equal(await dialog.getByLabel('本人项目岗位指令',{exact:true}).inputValue(),profile.projectInstructions)
  await button(dialog,'创建').click()
  await finish('请重试')
  await button(alert,'重试').click()
  const jobs = await page.evaluate(() => host.jobs)
  assert.equal(jobs.length,3)
  assert.ok(jobs[0].requestId && jobs[0].interactive && jobs[0].action==='agent.create')
  assert.deepEqual(jobs[0].profile,profile)
  assert.deepEqual(jobs,[jobs[0],jobs[0],jobs[0]])
  await finish()
  assert.deepEqual(await page.evaluate(() => host.opens),['private'])
  assert.equal(await page.locator('.heading h2').innerText(),'小满')
})

test('加群成员立即释放输入框，确认前不展示成员，按原入群资格和版本提交', async t => {
  const {page,input,dialog,finish} = await workspace(t)
  await button(page,'会话信息').click()
  await button(page,'管理成员').click()
  await dialog.getByRole('combobox').selectOption('friend')
  await button(dialog,'确认添加').click()
  assert.equal(await dialog.count(),0)
  assert.ok(await page.getByRole('status').filter({hasText:'正在添加「小周」'}).isVisible())
  const members = page.locator('.info .member').filter({hasText:'小周'})
  assert.equal(await members.count(),0)
  const [{action,interactive,conversationId,viewKey,revision,accountId}] = await page.evaluate(() => host.jobs)
  assert.deepEqual([action,interactive,conversationId,viewKey,revision,accountId],['group.member',true,'A','group-0',7,'friend'])
  await input.fill('还在输入')
  await finish()
  assert.ok(await members.isVisible())
  assert.equal(await input.inputValue(),'还在输入')
})

test('复制名片后切换账号，旧回执不能在新账号打开会话或显示提示', async t => {
  const {page,dialog,finish} = await workspace(t)
  await button(page,'通讯录').click()
  await page.locator('.directory .line').filter({hasText:'小禾'}).click()
  await button(page,'复制智能体').click()
  await dialog.getByLabel('副本名称').fill('旧账号副本')
  await button(dialog,'创建副本').click()
  assert.equal(await dialog.count(),0)
  assert.ok(await page.getByRole('status').filter({hasText:'旧账号副本'}).isVisible())
  const [job] = await page.evaluate(() => host.jobs)
  assert.deepEqual([job.action,job.agentId,job.interactive],['agent.copy','shared',true])
  await page.evaluate(() => {
    host.data = structuredClone(host.data)
    host.data.session = {...host.data.session,accountId:'new',username:'新账号'}
    window.dispatchEvent(new Event('online'))
  })
  await finish()
  assert.equal(await page.locator('.self').getAttribute('title'),'新账号')
  assert.equal(await page.getByText(/旧账号副本/).count(),0)
  assert.deepEqual(await page.evaluate(() => host.opens),[])
})

test('复制名片默认仅自己可见，断线后重开重置选项，重试仍使用原可见范围和请求号', async t => {
  const {page,dialog,finish} = await workspace(t)
  await page.evaluate(() => {
    const send = window.fetch
    host.copies = []
    window.fetch = async (url,init) => {
      const {action,input} = JSON.parse(init.body)
      if (action === 'agent.copy') {
        host.copies.push(input)
        if (host.copies.length === 1) throw new TypeError('Failed to fetch')
      }
      return send(url,init)
    }
  })
  await button(page,'通讯录').click()
  await page.locator('.directory .line').filter({hasText:'小禾'}).click()
  await button(page,'复制智能体').click()
  const shared = dialog.getByRole('checkbox',{name:'允许真人好友查看副本名片'})
  assert.equal(await shared.isChecked(),false)
  assert.match(await dialog.innerText(),/不继承原授权/)
  await dialog.getByLabel('副本名称').fill('共享校对员')
  await shared.check()
  assert.match(await dialog.innerText(),/私聊、复制和协作仍需另行授权/)
  await button(dialog,'创建副本').click()
  const failure = page.locator('.directory-jobs [role=alert]')
  await failure.waitFor()
  await button(page,'复制智能体').click()
  assert.equal(await shared.isChecked(),false)
  await button(dialog,'取消').click()
  await button(failure,'重试').click()
  const attempts = await page.evaluate(() => host.copies)
  assert.equal(attempts.length,2)
  assert.deepEqual(attempts[0],attempts[1])
  const { requestId } = attempts[0]
  assert.ok(requestId)
  assert.deepEqual(attempts[0],{agentId:'shared',name:'共享校对员',shared:true,requestId,interactive:true})
  await finish()
  await page.locator('.heading h2').filter({hasText:'共享校对员'}).waitFor()
})
