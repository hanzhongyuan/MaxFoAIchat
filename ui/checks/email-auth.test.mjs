/** node --test ui/checks/email-auth.test.mjs
 * Fresh device stores and browser contexts, a loopback server and an in-memory mailbox.
 * No SMTP, Codex or model provider is needed. */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud, listenCloud } from '../../src/cloud/index.ts'
import { openApp } from '../../src/host/main.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from './test-directory.mjs'

const button = (scope, name) => scope.getByRole('button', {name, exact:true})
const visible = loc => loc.waitFor({state:'visible'})
const gone = loc => loc.waitFor({state:'detached'})
const secret = () => randomBytes(32).toString('base64')
const account = username => ({ username, password:randomUUID(), email:randomUUID()+'@example.test' })

// Playwright's default timeout message includes the literal value passed to fill().
async function fillPrivate(field, value) {
  try { await field.fill(value) }
  catch { throw new Error('无法填写 ' + field.toString()) }
}

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  for (const channel of executablePath ? [undefined] : ['chrome','msedge',undefined]) {
    try { return await chromium.launch({channel, executablePath, headless:true}) }
    catch (e) { errors.push(e) }
  }
  throw new AggregateError(errors, '请安装 Chrome、Edge 或指定 MAXFO_TEST_BROWSER')
}

async function state(page) {
  return page.evaluate(async () => {
    const response = await fetch('/api', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'state', input:{}})})
    const { data } = await response.json()
    return { user:data.session?.username, email:data.session?.email, locked:data.session?.locked,
      setup:!!data.modelSetupRequired, model:data.settings?.model?.model, messages:data.messages.length,
      conversations:data.conversations.length, agents:data.agents.length }
  })
}

async function credentials(page, user) {
  await page.locator('input[name=username]').fill(user.username)
  await fillPrivate(page.locator('input[name=password]'),user.password)
}

async function configure(page) {
  const setup = page.locator('.model-onboarding')
  await visible(setup)
  assert.equal(await page.locator('.workspace, dialog[open], .secret').count(), 0)
  assert.equal((await state(page)).setup, true)
  await button(setup, '使用 API').click()
  await setup.getByLabel('接口地址', {exact:true}).fill('http://127.0.0.1:11434/v1')
  await setup.getByLabel('模型名称', {exact:true}).fill('local-fixture')
  await button(setup, '保存并进入').click()
  await visible(page.locator('.workspace'))
  assert.equal((await state(page)).model, 'local-fixture')
}

async function logout(page) {
  if (!await page.locator('.mf-settings').isVisible()) await button(page, '设置').click()
  await button(page, '退出登录').click()
  await button(page.locator('dialog[open]').last(), '退出登录').click()
  await visible(button(page, '登录'))
}

test('邮箱注册、换机登录、找回密码和旧账号绑定 · 邮箱只证明账号，设备仍需独立解锁', {timeout:150_000}, async t => {
  const dir = createUiTestDirectory(t)
  const webRoot = join(dir.path,'web')
  await build({root:resolve(import.meta.dirname,'..'),base:'./',configFile:false,plugins:[vue()],
    logLevel:'error',build:{outDir:webRoot,target:'es2023'}})
  const db = new SqliteStore()
  dir.defer(() => db.close())
  const mailbox = []
  const delivery = {secret:secret(),deliver:async mail => {mailbox.push(mail)}}
  let now = Date.now(), enabled = false
  const auth = {now:() => now, get email(){ return enabled ? delivery : undefined }}
  const server = await listenCloud(createCloud(db, {auth}), {host:'127.0.0.1',port:0})
  dir.defer(() => server.close())
  const browser = await launch()
  dir.defer(() => browser.close())
  const replies = []
  const problems = new Set()
  const transport = globalThis.fetch
  t.mock.method(globalThis,'fetch', async (url, init) => {
    if (new URL(url).origin !== server.url) { problems.add('unexpected host connection'); throw Error('Not a fixture') }
    return transport(url, init)
  })
  async function open(name, vaultKey = secret()) {
    const app = await openApp({home:join(dir.path,name),webRoot,vaultKey,cloudUrl:server.url,requireModelSetup:true})
    dir.defer(() => app.close())
    const page = await browser.newPage({viewport:{width:390,height:524}, locale:'zh-CN', serviceWorkers:'block'})
    dir.defer(() => page.context().close())
    page.setDefaultTimeout(12_000)
    page.on('pageerror', () => problems.add('page error'))
    page.on('response', r => {
      if (r.url() !== app.url+'/api' || !enabled) return
      replies.push(r.json().then(body => {
        if (/"(emailTicket|challengeId|recoveryKey|recoveryCode|code|password|token)"\s*:/.test(JSON.stringify(body)))
          problems.add('confidential response')
      }, () => {}))
    })
    await page.route('**/*', route => {
      const request = route.request(), url = new URL(request.url())
      if (url.origin !== app.url) { problems.add('unexpected browser connection'); return route.abort() }
      if (url.pathname === '/api' && request.postDataJSON().action === 'model.codexStatus') {
        // Do not inspect the actual machine's Codex installation.
        return route.continue({postData:JSON.stringify({action:'state', input:{}})})
      }
      return route.continue()
    })
    await page.goto(app.url)
    await visible(button(page, '登录'))
    return page
  }
  async function requestCode(form, user, purpose) {
    const start = mailbox.length
    await fillPrivate(form.locator('input[name=email]'),user.email)
    await button(form, purpose==='reset'?'发送恢复码':'发送验证码').click()
    const retry = form.getByRole('button',{name:/秒后重发/})
    await visible(retry)
    assert.ok(await retry.isDisabled())
    assert.equal(mailbox.length,start+1)
    const sent = mailbox.at(-1)
    assert.ok(sent.email===user.email && sent.purpose===purpose && /^\d{6}$/.test(sent.code))
    assert.ok(!await form.locator('input[name=code]').inputValue())
    return sent.code
  }
  async function loginByEmail(page, user) {
    await button(page,'邮箱登录').click()
    assert.equal(await page.locator('input[name=password]').count(),0)
    const code = await requestCode(page,user,'login')
    await fillPrivate(page.locator('input[name=code]'),code)
    await button(page,'登录').click()
    await visible(page.locator('.workspace'))
  }
  const old = account('早期用户')
  const oldVault = secret()
  const legacy = await open('legacy',oldVault)
  await button(legacy, '注册账号').click()
  await credentials(legacy,old)
  await button(legacy, '注册并登录').click()
  const recovery = legacy.locator('dialog[open]')
  await visible(recovery.getByText('账号恢复码',{exact:true}))
  await button(recovery,'继续配置模型').click()
  await legacy.setViewportSize({width:1080,height:760})
  await configure(legacy)
  await logout(legacy)
  await legacy.context().close()
  assert.equal(mailbox.length,0)

  enabled = true
  const user = account('邮箱用户')
  const page = await open('primary')
  await visible(button(page,'邮箱登录'))
  await button(page,'注册账号').click()
  await credentials(page,user)
  const registration = await requestCode(page,user,'register')
  const digits = page.locator('input[name=code]')
  await digits.fill(registration === '000000' ? '000001' : '000000')
  await button(page,'注册并登录').click()
  await visible(page.getByText(/验证码不正确|验证码错误/))
  assert.equal((await state(page)).user,undefined)
  await fillPrivate(digits,registration)
  await button(page,'注册并登录').click()
  await page.setViewportSize({width:1080,height:760})
  await configure(page)
  assert.ok((await state(page)).email===user.email)
  // Seed a record on the unlocked device, independently of the current template catalog.
  const hasAgent = await page.evaluate(async () => {
    const response = await fetch('/api', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({action:'agent.create',input:{name:'邮箱测试助手',role:'校对'}})})
    const {data} = await response.json()
    return data?.agents.some(agent => agent.name==='邮箱测试助手')
  })
  assert.ok(hasAgent)
  await logout(page)
  await loginByEmail(page,user)
  assert.equal((await state(page)).locked,false)
  assert.equal((await state(page)).model,'local-fixture')
  await logout(page)
  await page.setViewportSize({width:390,height:524})
  await button(page,'忘记密码？').click()
  const reset = page.getByRole('dialog',{name:'找回密码'})
  const code = await requestCode(reset,user,'reset')
  const newPassword = randomUUID()
  await fillPrivate(reset.locator('input[name=code]'),code)
  await fillPrivate(reset.getByLabel('新密码',{exact:true}),newPassword)
  await fillPrivate(reset.getByLabel('确认新密码',{exact:true}),newPassword)
  await button(reset,'重置密码').click()
  await gone(reset)
  assert.equal((await state(page)).user,undefined)
  await credentials(page,user)
  await button(page,'登录').click()
  await visible(page.getByText(/用户名或密码不正确/))
  await credentials(page,{...user,password:newPassword})
  await button(page,'登录').click()
  await page.setViewportSize({width:1080,height:760})
  await visible(page.locator('.workspace'))
  assert.ok((await state(page)).agents>0)

  now += 61_000
  const second = await open('second')
  await credentials(second,{...user,password:newPassword})
  await button(second,'登录').click()
  await visible(second.getByText(/新设备请选择|使用邮箱验证码/))
  assert.equal((await state(second)).user,undefined)
  await loginByEmail(second,user)
  assert.deepEqual(await state(second),{user:user.username,email:undefined,locked:true,setup:false,
    model:undefined,messages:0,conversations:0,agents:0})
  await second.setViewportSize({width:1080,height:760})
  await button(second,'前往账号与设备').click()
  await visible(button(second, '输入历史恢复密钥'))
  assert.equal(await button(second, '绑定邮箱').count(),0)

  const migrated = await open('legacy',oldVault)
  await credentials(migrated,old)
  await button(migrated,'登录').click()
  await migrated.setViewportSize({width:1080,height:760})
  await button(migrated,'设置').click()
  await button(migrated,'绑定邮箱').click()
  const bind = migrated.getByRole('dialog',{name:'绑定邮箱'})
  const binding = await requestCode(bind,old,'bind')
  await fillPrivate(bind.locator('input[name=code]'),binding)
  await fillPrivate(bind.getByLabel('当前密码',{exact:true}),old.password)
  await button(bind,'确认绑定').click()
  await gone(bind)
  assert.ok((await state(migrated)).email===old.email)
  assert.equal(await button(migrated,'绑定邮箱').count(),0)
  await logout(migrated)
  await loginByEmail(migrated,old)
  assert.equal((await state(migrated)).user,old.username)
  assert.deepEqual(mailbox.map(m=>m.purpose),['register','login','reset','login','bind','login'])
  for (const view of [page,second,migrated]) {
    const storage = await view.evaluate(() => JSON.stringify([localStorage,sessionStorage]))
    assert.ok(![newPassword,user.password,old.password,...mailbox.map(m=>m.code)].some(value=>storage.includes(value)))
  }
  await Promise.all(replies)
  assert.deepEqual([...problems],[])
})
