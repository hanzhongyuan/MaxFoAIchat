/** node --test ui/delegated-room/delegated-room.test.mjs · Vue + three temporary embedded sessions. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createCloud } from '../../src/cloud/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { listenHost, UserError } from '../../src/host/http.ts'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER,headless:true})
  const errors = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors,'请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

async function setup(t) {
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'files')}})
  const sessions = ['owner','inside','outside'].map(name => new Session(installation(join(dir.path,name),'embedded'),cloud))
  const [owner,...others] = sessions
  let browser, host
  dir.defer(async () => {
    await browser?.close()
    await host?.close()
    for (const s of sessions) await s.close()
    db.close()
  })
  const call = async (action,input={}) => (await owner.call(action,{requestId:randomUUID(),...input})).data
  const me = (await call('register',{username:'组长',password:randomUUID()})).session.accountId
  const friends = []
  for (const [index,s] of others.entries()) {
    const username = ['项目成员','群外好友'][index]
    const friend = await s.call('register',{username,password:randomUUID()})
    friends.push(friend.data.session.accountId)
    await call('friend.request',{username})
    const request = (await s.call('state',{})).data.requests[0]
    await s.call('friend.respond',{requestId:request.id,accept:true})
  }
  const ids = []
  for (const name of ['小程','小林','群外助手']) {
    const data = await call('agent.create',{name,role:'校对'})
    ids.push(data.agents.find(a=>a.name===name).id)
  }
  const data = await call('create',{kind:'project',title:'双语年报',memberIds:[friends[0]],agentIds:ids.slice(0,2),memoryHistory:true})
  const parent = data.conversations.find(c=>c.id===data.activeId)
  const webRoot = join(dir.path,'web')
  await build({
    root:fileURLToPath(new URL('../',import.meta.url)),configFile:false,logLevel:'error',base:'./',plugins:[vue()],
    build:{outDir:webRoot,target:'es2023'}
  })
  const errors = [], calls = [], receipts = []
  const secret = randomUUID()
  let loseReply = true, proxy
  host = await listenHost({secret,webRoot,open:()=>({
    close(){}, // setup owns and closes all three sessions.
    async call(action,input) {
      if (action==='create') calls.push(input)
      const result = await owner.call(action,input)
      if (action==='create') receipts.push(result.result?.conversationId)
      if (action==='create' && input.creatorAgentId && loseReply) {
        loseReply = false
        throw new UserError('测试回执丢失')
      }
      if (proxy) {
        const room = result.data.conversations.find(c=>c.id===parent.id)
        if (proxy==='viewer') room.asAgentId = 'proxy'
        else room.members.find(m=>m.accountId===friends[0]).asAgentId = 'proxy'
      }
      return result
    }
  })})
  browser = await launch()
  const page = await browser.newPage({viewport:{width:1380,height:850},locale:'zh-CN'})
  page.setDefaultTimeout(15_000)
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
    const request = route.request()
    if (new URL(request.url()).origin===host.url) {
      return route.continue({headers:{...request.headers(),'x-maxfo-secret':secret}})
    }
    errors.push('unexpected browser request')
    return route.abort()
  })
  await page.goto(host.url)
  const refresh = async asProxy=>{
    proxy = asProxy
    const pending = page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='state')
    await page.evaluate(()=>window.dispatchEvent(new Event('online')))
    await pending
  }
  const visibleToFriends = title=>Promise.all(others.map(async session=>{
    const {data} = await session.call('state',{})
    return data.conversations.filter(c=>c.title===title).map(c=>c.id)
  }))
  t.after(()=>assert.deepEqual(errors,[]))
  return {page,call,calls,receipts,parent,me,ids,friends,refresh,visibleToFriends}
}

test('P07 · 真人默认发起、群内智能体代建、邀请边界、独立管理员和重复回执', {timeout:120_000}, async t=>{
  const {page,call,calls,receipts,parent,me,ids:[cheng,lin],friends:[inside],refresh,visibleToFriends} = await setup(t)
  const dialog = page.locator('dialog[open]')
  const hit = name=>page.getByRole('button',{name,exact:true}).click()
  const begin = async title=>{
    await hit('新建任务小群')
    await dialog.getByPlaceholder('输入群名称').fill(title)
  }
  const button = name=>dialog.getByRole('button',{name,exact:true})
  const check = name=>dialog.getByRole('checkbox',{name})
  const creator = dialog.getByRole('combobox',{name:'发起方式'})
  const disclosure = check(/允许加入者/)
  const done = ()=>dialog.waitFor({state:'hidden'})
  const opened = name=>page.getByRole('heading',{name,exact:true,level:2}).waitFor()

  await begin('本人建群')
  assert.equal(await creator.inputValue(),'')
  assert.equal(await creator.locator('option:checked').textContent(),'本人发起')
  await dialog.getByText(/沿用项目群的真人群主，另设独立 AI 管理员/).waitFor()
  await button('创建').click()
  await done()
  await opened('本人建群')
  assert.equal(calls.length,1)
  for (const field of ['creatorAgentId','creatorConfirmed','parentRevision']) assert.ok(!(field in calls[0]))
  const personal = (await call('state')).conversations.find(c=>c.title==='本人建群')
  assert.deepEqual(receipts,[personal.id])
  assert.equal(personal.ownerId,me)
  assert.ok(personal.managerId && personal.managerId!==parent.managerId)
  assert.equal(personal.creatorAgentId,undefined)

  await hit('大群')
  await begin('代建校对')
  await check(/群外好友/).check()
  await check(/群外助手/).check()
  await disclosure.check()
  const options = await creator.locator('option').evaluateAll(rows=>rows.map(row=>row.value))
  assert.deepEqual(options.sort(),['',cheng,lin].sort())
  await creator.selectOption(cheng)
  assert.equal(await check(/群外/).count(),0)
  assert.ok(await check(/小程/).isChecked() && await check(/小程/).isDisabled())
  assert.ok(!await disclosure.isChecked() && await button('确认代建').isDisabled())
  await disclosure.check()
  await check(/项目成员/).check()
  assert.ok(!await disclosure.isChecked())
  await disclosure.check()
  await creator.selectOption(lin)
  assert.ok(!await check(/小程/).isChecked() && !await disclosure.isChecked())
  await creator.selectOption(cheng)

  // A proxy may be present in a projection, but cannot be invited as its human owner.
  await disclosure.check()
  await refresh('member')
  await check(/项目成员/).waitFor({state:'detached'})
  assert.ok(!await disclosure.isChecked())
  await refresh()
  assert.ok(!await check(/项目成员/).isChecked())
  await check(/项目成员/).check()
  await disclosure.check()
  await page.setViewportSize({width:390,height:760})
  assert.ok(await dialog.locator('.sheet-body').evaluate(node=>node.scrollWidth<=node.clientWidth))
  await button('确认代建').click()
  await done()
  // The form closes on submission. Only the failed directory job retries the original request.
  const failed = page.getByRole('alert').filter({hasText:'代建校对'}).filter({hasText:'测试回执丢失'})
  await failed.waitFor()
  assert.equal(calls.length,2)
  const input = calls[1]
  assert.equal(input.interactive,true)
  assert.ok(input.requestId && input.creatorConfirmed===true && input.memoryHistory===true)
  assert.equal(input.creatorAgentId,cheng)
  assert.equal(input.parentRevision,parent.revision)
  assert.deepEqual(input.agentIds,[cheng])
  assert.deepEqual(input.memberIds,[inside])
  const delegated = async ()=>{
    const created = (await call('state')).conversations.filter(c=>c.title==='代建校对')
    assert.equal(created.length,1)
    const [child] = created
    assert.equal(child.creatorAgentId,cheng)
    assert.equal(child.parentId,parent.id)
    assert.equal(child.ownerId,me)
    assert.ok(child.viewKey && !child.asAgentId && !child.viewerMembershipStale)
    assert.ok(child.managerId && ![parent.managerId,personal.managerId,cheng].includes(child.managerId))
    assert.deepEqual(child.agentIds.toSorted(),[cheng,child.managerId].sort())
    assert.deepEqual(child.memberIds.toSorted(),[inside,me].sort())
    assert.deepEqual(await visibleToFriends(child.title),[[child.id],[]])
    return child
  }
  const first = await delegated()
  assert.deepEqual(receipts,[personal.id,first.id])
  await failed.getByRole('button',{name:'重试',exact:true}).click()
  await opened('代建校对')
  await failed.waitFor({state:'hidden'})
  assert.equal(calls.length,3)
  assert.deepEqual(calls[1],calls[2])
  assert.deepEqual(receipts,[personal.id,first.id,first.id])
  const child = await delegated()
  assert.equal(child.id,first.id)
  assert.equal(child.managerId,first.managerId)
  assert.equal(child.revision,first.revision)
  assert.equal(child.viewKey,first.viewKey)

  await page.setViewportSize({width:1380,height:850})
  await hit('指派')
  await page.locator('.people button').filter({hasText:'小程'}).click()
  await page.getByRole('textbox',{name:'输入消息'}).fill('请核对年报的中英文数字。')
  await hit('发送并派工')
  await page.locator('.assigned').filter({hasText:'小程'}).waitFor()
  await hit('任务')
  await page.locator('button.task').getByText('待验收').waitFor()
  const project = (await call('state')).projects.find(p=>p.conversationId===child.id)
  assert.deepEqual(project.tasks.map(task=>task.assigneeId),[cheng])
  await hit('大群')
  await begin('成员变化')
  await refresh('viewer')
  await dialog.getByRole('alert').filter({hasText:'项目群身份已变化'}).waitFor()
  assert.equal(await creator.count(),0)
  assert.ok(await button('创建').isDisabled())
  await refresh()
  await creator.selectOption(cheng)
  await disclosure.check()
  await call('group.member',{conversationId:parent.id,agentId:cheng,remove:true})
  await refresh()
  await dialog.getByRole('alert').filter({hasText:'重新选择发起方式'}).waitFor()
  assert.equal(await disclosure.count(),0)
  assert.ok(await button('确认代建').isDisabled())
  await creator.selectOption('')
  assert.equal(await disclosure.count(),0)
  assert.ok(await button('创建').isEnabled())
  await button('取消').click()
  await done()
  assert.equal(calls.length,3)
})
