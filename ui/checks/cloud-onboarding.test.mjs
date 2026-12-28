/** node --test ui/checks/cloud-onboarding.test.mjs
 * Disposable browser profiles, local HTTP and WebSocket services, no provider calls. */
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud, listenCloud } from '../../src/cloud/index.ts'
import { openApp } from '../../src/host/main.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { allModelRoles, optionalModelRoles } from '../../src/shared/api.ts'
import { coreAgents } from '../../src/shared/system-agents.ts'
import { createUiTestDirectory } from './test-directory.mjs'

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, executablePath, headless: true }) }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '请安装本机 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

const button = (view, name) => view.getByRole('button', { name, exact: true })
const visible = locator => locator.waitFor({ state: 'visible' })
const absent = locator => locator.waitFor({ state: 'detached' })

async function command(page, action) {
  return page.evaluate(async ({action,optionalRoles}) => {
    const response = await fetch('/api', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input: {} }),
    })
    const {data, error} = await response.json()
    const model = data?.settings?.model
    return { error, setup: !!data?.modelSetupRequired, provider: model?.provider,
      model: model?.model, effort: model?.effort, roles: model?.roles,
      planning: model?.overrides?.planning?.model, username: data?.session?.username,
      optional: Object.fromEntries(optionalRoles.filter(id => model?.overrides?.[id]).map(id => [id,model.overrides[id]])) }
  }, {action,optionalRoles:optionalModelRoles})
}

async function signIn(page, {username, password}, register = false) {
  if (register) await button(page, '注册账号').click()
  await page.locator('[name=username]').fill(username)
  await page.locator('[name=password]').fill(password)
  await button(page, register ? '注册并登录' : '登录').click()
  if (!register) return
  const recovery = page.locator('dialog[open]')
  await visible(recovery.getByText('账号恢复码', {exact: true}))
  await visible(recovery.getByText('历史恢复密钥', {exact: true}))
  assert.equal(await page.locator('.workspace').count(), 0)
  await button(recovery, '继续配置模型').click()
  await absent(recovery)
}

async function logout(page) {
  await button(page, '设置').click()
  await button(page, '退出登录').click()
  await button(page.locator('dialog[open]').last(), '退出登录').click()
  await visible(button(page, '登录'))
}

test('云端首次模型设置 · 必须完成配置，回包不带密钥，重启后按本机账号识别', { timeout: 120_000 }, async t => {
  const dir = createUiTestDirectory(t)
  const webRoot = join(dir.path, 'web')
  const home = join(dir.path, 'device')
  await build({ root: resolve(import.meta.dirname, '..'), base: './', configFile: false,
    plugins: [vue()], logLevel: 'error', build: { outDir: webRoot, target: 'es2023' } })
  const db = new SqliteStore()
  dir.defer(() => db.close())
  const cloud = await listenCloud(createCloud(db), { host: '127.0.0.1', port: 0 })
  dir.defer(() => cloud.close())
  const browser = await launch()
  const vaultKey = randomBytes(32).toString('base64')
  const key = 'fixture-' + randomBytes(24).toString('hex')
  const first = { username: '演示账号', password: randomUUID() }
  const second = { username: '模型乙', password: randomUUID() }
  const endpoint = 'https://models.invalid/v1'
  const model = 'fixture-model'
  const leaks = new Set()
  const replies = []
  const saves = []
  let app, blocked = 0, errors = 0, cloudCalls = 0
  const inspect = (where, text) => { if (text.includes(key)) leaks.add(where) }
  // Only the local model.configure request should contain this synthetic value.
  const transport = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (new URL(url).origin !== cloud.url) {
      blocked++
      throw new Error('配置模型时不应访问外部服务')
    }
    cloudCalls++
    inspect('cloud', JSON.stringify([url, init?.headers, init?.body]))
    return transport(url, init)
  })
  dir.defer(async () => app?.close())
  dir.defer(() => browser.close())
  async function start() {
    app = await openApp({ home, webRoot, cloudUrl: cloud.url, vaultKey, requireModelSetup: true })
    const page = await browser.newPage({ viewport: { width: 1080, height: 760 }, locale: 'zh-CN' })
    page.setDefaultTimeout(15_000)
    page.on('pageerror', () => { errors++ })
    page.on('console', message => inspect('browser log', message.text()))
    page.on('response', response => {
      if (response.url() === app.url + '/api') {
        replies.push(response.text().then(text => inspect('host response', text), () => { errors++ }))
      }
    })
    await page.route('**/*', route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== app.url) { blocked++; return route.abort() }
      inspect('request URL', request.url())
      if (url.pathname === '/api') {
        const {action, input} = request.postDataJSON()
        if (action === 'model.configure') {
          saves.push({ provider: input.model.provider, hasKey: input.apiKey === key })
          if (saves.length === 1) return route.fulfill({status: 503, json: {error: '模拟保存失败'}})
        } else inspect('other host commands', request.postData() || '')
      }
      return route.continue()
    })
    await page.goto(app.url)
    await visible(button(page, '登录'))
    return page
  }
  async function inspectBrowser(page) {
    inspect('browser storage', await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])))
    inspect('visible text', await page.locator('body').innerText())
    await Promise.all(replies)
  }
  async function stop(page) {
    await inspectBrowser(page)
    await page.context().close()
    await app.close()
  }
  async function onboarding(page) {
    const form = page.locator('.model-onboarding')
    await visible(form)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+k')
    await visible(form)
    assert.equal(await page.locator('.workspace').count(), 0)
    assert.equal(await form.getByText(/跳过|稍后设置/).count(), 0)
    assert.equal((await command(page, 'state')).setup, true)
    assert.match((await command(page, 'records.list')).error, /请先保存模型配置/)
    await visible(button(form, '本机 Codex'))
    await button(form, '使用 API').click()
    return { form, address: form.getByLabel(/接口地址/), name: form.getByLabel(/模型名称/),
      secret: form.locator('input[type=password]'), save: button(form, '保存并进入') }
  }
  const page = await start()
  await signIn(page, first, true)
  const { form, address, name, secret, save } = await onboarding(page)
  if (process.env.MAXFO_ONBOARDING_SCREENSHOTS === '1') {
    const out = resolve(import.meta.dirname, '../../artifacts/cloud-maintenance')
    await mkdir(out, { recursive: true })
    await page.setViewportSize({ width: 1140, height: 880 })
    for (const [mode, title] of [['api', '使用 API'], ['codex', '本机 Codex']]) {
      await button(form, title).click()
      await page.mouse.move(2, 2)
      await page.evaluate(() => document.activeElement?.blur())
      assert.equal(await page.locator('dialog[open], .secret, .toast, .transport, .workspace').count(), 0)
      assert.ok(await form.locator('input:not([type=checkbox])').evaluateAll(fields => fields.every(f => !f.value)))
      await page.screenshot({ path: join(out, `cloud-onboarding-${mode}.png`), animations: 'disabled' })
    }
    await button(form, '使用 API').click()
    await page.setViewportSize({ width: 1080, height: 760 })
  }
  await secret.fill(key)
  await name.fill(model)
  assert.equal(await save.isEnabled(), false)
  await address.fill(endpoint)
  await name.fill('')
  assert.equal(await save.isEnabled(), false)
  await button(form, '本机 Codex').click()
  assert.equal(await secret.isVisible(), false)
  await button(form, '使用 API').click()
  await address.fill(endpoint)
  await name.fill(model)
  await visible(secret)
  assert.ok(await secret.inputValue() === '', '主动切换服务后不应带回密钥')
  assert.equal(await save.isEnabled(), false)
  await secret.fill(key)
  await address.fill('https://changed.example.test/other/v1')
  assert.equal(await save.isEnabled(),false)
  await visible(form.getByText(/接口地址已改变/))
  await address.fill(endpoint)
  assert.equal(await save.isEnabled(),true)
  await form.getByRole('combobox', {name: '推理强度'}).selectOption('high')
  const role = form.getByRole('checkbox', {name: '任务规划', exact: true})
  await role.check()
  await button(form, '按岗位单独设置').click()
  await form.getByRole('checkbox', {name: '任务规划单独指定', exact: true}).check()
  const override = form.getByLabel('planning 的模型', {exact: true})
  await override.fill('fixture-planner')
  const experience = form.getByRole('checkbox',{name:coreAgents.experience.name+'单独指定',exact:true})
  await experience.check()
  assert.equal(await form.getByLabel('experience 的模型',{exact:true}).inputValue(),'fixture-planner')
  await experience.uncheck()
  await absent(form.getByLabel('experience 的模型',{exact:true}))
  await save.click()
  await visible(form.getByRole('alert').filter({hasText: '模拟保存失败'}))
  assert.equal(await page.locator('.toast, .transport').count(), 0)
  assert.equal(await address.inputValue(), endpoint)
  assert.equal(await name.inputValue(), model)
  assert.equal(await role.isChecked(), true)
  assert.equal(await override.inputValue(), 'fixture-planner')
  assert.ok(await secret.inputValue() === key, '失败后应保留正在编辑的本机密钥')
  assert.equal(await page.locator('.workspace').count(), 0)
  await inspectBrowser(page)
  await address.fill('http://models.invalid/v1')
  await save.click()
  await visible(form.getByRole('alert').filter({hasText: 'HTTPS'}))
  assert.equal((await command(page, 'state')).setup, true)
  assert.ok(await secret.inputValue() === key, '地址校验错误不能清空配置')
  await address.fill(endpoint)
  await save.click()
  await visible(page.locator('.workspace'))
  await absent(form)
  assert.equal((await command(page, 'state')).provider, 'api')
  await logout(page)
  await stop(page)

  // Same home and vault, fresh desktop host and browser context.
  const reopened = await start()
  await signIn(reopened, first)
  await visible(reopened.locator('.workspace'))
  assert.equal(await reopened.locator('.model-onboarding').count(), 0)
  assert.deepEqual(await command(reopened, 'state'), { error: undefined, setup: false, provider: 'api',
    model, username: first.username, effort: 'high', roles: ['chat', 'planning'], planning: 'fixture-planner',
    optional:{} })
  await logout(reopened)
  await signIn(reopened, second, true)
  await button(reopened.locator('.model-onboarding'), '退出账号').click()
  await visible(button(reopened, '登录'))
  await signIn(reopened, second)
  const other = await onboarding(reopened)
  assert.ok(await other.secret.inputValue() === '', '另一账号不能沿用前一账号的密钥')
  assert.notEqual(await other.name.inputValue(), model)
  await other.address.fill('http://127.0.0.1:11434/v1')
  assert.equal(await other.save.isEnabled(), false)
  await other.name.fill('fixture-local')
  const roleNote = other.form.locator('.role-set [aria-live="polite"]')
  await visible(roleNote)
  assert.match(await roleNote.innerText(), /AI 管理员、工具管理员沿用日常对话模型/)
  assert.match(await roleNote.innerText(), /经验整理未启用模型/)
  await button(other.form,'全选').click()
  assert.match(await roleNote.innerText(), /经验整理沿用任务规划模型/)
  await button(other.form,'按岗位单独设置').click()
  assert.equal(await other.form.getByRole('checkbox',{name:/单独指定$/}).count(),allModelRoles.length)
  const expected = {}
  for(const [i,id] of optionalModelRoles.entries()) {
    const effort = ['low','medium','high'][i%3]
    await other.form.getByRole('checkbox',{name:coreAgents[id].name+'单独指定',exact:true}).check()
    assert.equal(await other.form.getByLabel(id+' 的模型',{exact:true}).inputValue(),'fixture-local')
    await other.form.getByLabel(id+' 的模型',{exact:true}).fill('fixture-'+id)
    await other.form.getByLabel(id+' 的推理强度',{exact:true}).selectOption(effort)
    expected[id] = {model:'fixture-'+id,effort}
  }
  await button(other.form,'按岗位单独设置').click()
  await absent(other.form.getByRole('checkbox',{name:/单独指定$/}).first())
  await button(other.form,'基础岗位只选对话').click()
  assert.equal(await other.form.getByRole('checkbox',{checked:true}).count(),1)
  const summary = await roleNote.innerText()
  for(const id of optionalModelRoles) assert.ok(summary.includes(coreAgents[id].name))
  assert.match(summary,/独立启用，不受基础岗位选择影响/)
  assert.doesNotMatch(summary,/沿用|未启用/)
  await button(other.form,'按岗位单独设置').click()
  for(const id of optionalModelRoles) {
    assert.equal(await other.form.getByLabel(id+' 的模型',{exact:true}).inputValue(),expected[id].model)
    assert.equal(await other.form.getByLabel(id+' 的推理强度',{exact:true}).inputValue(),expected[id].effort)
  }
  await other.save.click()
  await visible(reopened.locator('.workspace'))
  const configured = await command(reopened,'state')
  assert.equal(configured.provider,'local')
  assert.deepEqual(configured.roles,['chat',...optionalModelRoles])
  assert.deepEqual(configured.optional,expected)
  await stop(reopened)
  assert.deepEqual(saves, [{provider: 'api', hasKey: true}, {provider: 'api', hasKey: true},
    {provider: 'api', hasKey: true}, {provider: 'local', hasKey: false}])
  for (const entry of await readdir(home, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) inspect('device files', await readFile(join(entry.parentPath, entry.name)))
  }
  assert.deepEqual([...leaks], [])
  assert.ok(cloudCalls > 0)
  assert.equal(errors, 0)
  assert.equal(blocked, 0)
})
