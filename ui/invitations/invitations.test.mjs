/** node --test ui/invitations/invitations.test.mjs · full Vue UI and two isolated accounts. */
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
import { listenHost } from '../../src/host/http.ts'
import { Session } from '../../src/host/session.ts'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({executablePath:process.env.MAXFO_TEST_BROWSER})
  const failures = []
  for (const channel of ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel,headless:true}) }
    catch (e) { failures.push(e) }
  }
  throw new AggregateError(failures,'请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

const button = (scope,name)=>scope.getByRole('button',{name,exact:true})
const click = (scope,name)=>button(scope,name).click()
const refresh = page=>page.evaluate(()=>window.dispatchEvent(new Event('online')))

async function setup(t) {
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  const cloud = createCloud(db,{files:{objectRoot:join(dir.path,'files')}})
  let browser, host, offline=false, invalidate
  const owner = new Session(installation(join(dir.path,'owner'),'embedded'),{
    ...cloud,
    subscribe(listener) {
      invalidate = () => listener([ownerId])
      return cloud.subscribe(listener)
    },
    async call(...args) {
      if (offline) throw new Error('CLOUD_UNAVAILABLE')
      return cloud.call(...args)
    }
  })
  const partner = new Session(installation(join(dir.path,'partner'),'embedded'),cloud)
  dir.defer(async()=>{
    offline=false
    await browser?.close()
    await host?.close()
    await owner.close()
    await partner.close()
    db.close()
  })
  const call = async (session,action,input={})=>(await session.call(action,{requestId:randomUUID(),...input})).data
  const ownerId = (await call(owner,'register',{username:'组长',password:randomUUID()})).session.accountId
  await call(partner,'register',{username:'陈悦',password:randomUUID()})
  await call(partner,'agent.create',{name:'晓衡',role:'校对',shared:true})
  await call(owner,'friend.request',{username:'陈悦'})
  const request = (await call(partner,'state')).requests[0]
  await call(partner,'friend.respond',{requestId:request.id,accept:true})
  const parentId = (await call(owner,'create',{kind:'project',title:'双语年报',goal:'交付年报'})).activeId
  const conversationId = (await call(owner,'create',{kind:'task',title:'摘要复核',goal:'核对资料',parentId})).activeId
  const webRoot = join(dir.path,'web')
  await build({root:fileURLToPath(new URL('../',import.meta.url)),configFile:false,logLevel:'error',
    base:'./',plugins:[vue()],build:{outDir:webRoot,target:'es2023'}})
  const secret = randomUUID()
  const accounts = [owner,partner]
  host = await listenHost({webRoot,secret,open:()=>accounts.shift()})
  browser = await launch()
  const calls = [], errors = []
  t.after(()=>assert.deepEqual(errors,[]))
  const open = async()=>{
    const page = await browser.newPage({viewport:{width:1380,height:860},locale:'zh-CN'})
    page.setDefaultTimeout(15_000)
    page.on('pageerror',e=>errors.push(e.message))
    await page.route('**/*',route=>{
      const req = route.request()
      if (new URL(req.url()).origin!==host.url) {
        errors.push('unexpected browser request')
        return route.abort()
      }
      if (req.url().endsWith('/api') && req.postDataJSON().action.startsWith('invitation.')) calls.push(req.postDataJSON())
      return route.continue({headers:{...req.headers(),'x-maxfo-secret':secret}})
    })
    await page.goto(host.url)
    return page
  }
  const page = await open()
  const dialog = page.getByRole('dialog')
  const see = text=>dialog.getByText(text).first().waitFor()
  const setOffline = async value=>{
    offline=value
    invalidate()
    await refresh(page)
  }
  await click(page,'任务')
  await click(page,'共享协作')
  await click(dialog,'发起申请')
  await dialog.getByRole('combobox',{name:'智能体',exact:true}).selectOption({label:'晓衡@陈悦 · 校对'})
  await dialog.getByLabel('协作任务编号').fill('摘要-01')
  await dialog.getByLabel('资料及版本').fill('内部资料-v1')
  assert.deepEqual(await dialog.locator('.application :invalid').evaluateAll(fields=>
    fields.map(field=>field.labels[0].firstChild.textContent.trim())),[], '存在未通过校验的申请项')
  const [receipt] = await Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/api') && r.request().postDataJSON().action==='collaboration.request'),
    click(dialog,'提交申请')
  ])
  assert.equal(receipt.status(),200,receipt.ok() ? undefined : (await receipt.json()).error)
  await dialog.getByRole('article').filter({hasText:'摘要-01'}).getByText('待确认',{exact:true}).waitFor()
  await click(dialog,'发布推荐')
  await see(/摘要复核.*晓衡.*摘要-01/)
  const consent = dialog.getByRole('checkbox',{name:/10 分钟.*五项授权.*群消息复核.*自动邀请/})
  const approveOwner = async()=>{
    const checks = dialog.locator('.checks input')
    assert.equal(await checks.count(),4)
    for (const checkbox of await checks.all()) await checkbox.check()
    await click(dialog,'确认所选授权')
    await checks.first().waitFor({state:'hidden'})
  }
  return {page,dialog,see,consent,open,owner,partner,call,calls,conversationId,setOffline,approveOwner}
}

test('P11 · 群内推荐单独确认，离线暂缓和拒绝后五项授权齐备才可手动邀请', {timeout:120_000}, async t=>{
  const {page,dialog,see,consent,open,owner,call,calls,conversationId,setOffline,approveOwner} = await setup(t)
  assert.equal(await consent.isChecked(),false)
  assert.ok(await button(dialog,'确认发布').isDisabled())
  await consent.check()
  await click(dialog,'取消')
  await click(dialog,'关闭')
  await page.setViewportSize({width:360,height:720})
  await click(page,'待我处理')
  await click(dialog,'发布推荐')
  assert.ok(await button(dialog,'确认发布').isDisabled())
  assert.deepEqual(calls,[])
  await consent.check()
  const fits = async()=>assert.ok(await dialog.locator('.sheet-body').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await fits()
  await click(dialog,'确认发布')
  await see('已发布推荐')
  const published = await call(owner,'state')
  const {id,approvals} = published.collaborations[0]
  const recommendation = published.projects.find(p=>p.conversationId===conversationId).invitations[0]
  assert.equal(recommendation.id,id)
  assert.equal(recommendation.dueAt-recommendation.publishedAt,600_000)
  assert.equal(Object.values(approvals).some(Boolean),false)
  assert.deepEqual(calls,[{action:'invitation.recommend',input:{conversationId,id,confirmed:true,autoInvite:true}}])
  assert.equal(await button(dialog,'发布推荐').count(),0)
  await fits()
  await page.setViewportSize({width:1380,height:860})
  await click(dialog,'关闭')
  const message = page.locator('.feed article').filter({hasText:'摘要-01'})
  await message.waitFor()
  assert.match(await message.innerText(),/晓衡/)
  assert.doesNotMatch(await message.innerText(),/内部资料-v1/)
  await click(page,'任务')
  await click(page,'共享协作')
  await setOffline(true)
  await see(/当前离线/)
  await click(dialog,'暂缓邀请')
  await see('已暂缓自动邀请')
  await click(dialog,'拒绝自动邀请')
  await see('已拒绝自动邀请')
  assert.deepEqual(calls.slice(1),['hold','reject'].map(a=>({action:'invitation.'+a,input:{conversationId,id}})))
  assert.equal(await button(dialog,'邀请加入小群').count(),0)
  await setOffline(false)
  await page.locator('.offline-bar').waitFor({state:'hidden'})
  await see('已拒绝自动邀请')
  assert.equal(await button(dialog,'发布推荐').count(),0)
  await approveOwner()
  assert.equal(await button(dialog,'邀请加入小群').count(),0)
  const other = await open()
  await click(other,'AI')
  await click(other,'待我处理')
  const inbox = other.getByRole('dialog')
  await inbox.getByRole('checkbox',{name:/允许智能体处理本次工作/}).check()
  assert.equal(await button(inbox,'发布推荐').count(),0)
  await click(inbox,'确认所选授权')
  await inbox.getByText('已确认所选授权').waitFor()
  await refresh(page)
  await click(dialog,'邀请加入小群')
  await see('协作中')
  const final = await call(owner,'state')
  assert.equal(final.collaborations[0].status,'active')
  assert.equal(final.projects.find(p=>p.conversationId===conversationId).tasks.length,0)
  assert.equal(final.messages.filter(m=>m.text.includes('摘要-01')).length,1)
})

test('P11 · 十分钟后展示缺项，补齐协作授权仅加入推荐小群，不自动派工', {timeout:120_000}, async t=>{
  // Only the isolated host and cloud clock advances. No synthetic view or join response.
  let now = Date.now()
  t.mock.method(Date,'now',()=>now)
  const {page,dialog,see,consent,owner,partner,call,conversationId,approveOwner} = await setup(t)
  await consent.check()
  await click(dialog,'确认发布')
  await see('已发布推荐')
  await approveOwner()
  now+=600_000
  await refresh(page)
  await see(/等待授权.*任务协作/)
  const pending = (await call(partner,'state')).collaborations[0]
  assert.equal(pending.status,'pending')
  await call(partner,'collaboration.authorize',{id:pending.id,approvals:{cooperate:true}})
  await refresh(page)
  await see('已邀请入群')
  await see('协作中')
  for (const name of ['发布推荐','暂缓邀请','拒绝自动邀请','邀请加入小群']) {
    assert.equal(await button(dialog,name).count(),0)
  }
  const groups = (await call(partner,'state')).conversations.filter(c=>c.kind==='project'||c.kind==='task')
  assert.deepEqual(groups.map(c=>[c.id,c.asAgentId]),[[conversationId,pending.agentId]])
  const project = (await call(owner,'state')).projects.find(p=>p.conversationId===conversationId)
  assert.equal(project.invitations[0].status,'joined')
  assert.equal(project.tasks.length,0)
})
