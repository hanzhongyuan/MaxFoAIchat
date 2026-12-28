/** node --test ui/outbound/outbound.test.mjs · isolated build, accounts, browser and Electron profiles */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createUiTestDirectory } from '../checks/test-directory.mjs'
import { test } from 'node:test'
import { _electron, chromium } from 'playwright-core'
import vue from '@vitejs/plugin-vue'
import { build } from 'vite'
import { openApp } from '../../src/host/main.ts'
import { readView } from './model.ts'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const click = (scope, name) => button(scope, name).click()
const see = (scope, text) => scope.getByText(text, { exact: true }).waitFor()

async function launchBrowser() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER })
  const errors = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true }) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '需要 Chrome、Edge 或 MAXFO_TEST_BROWSER')
}

async function exercise(page, desktop) {
  const requests = []
  page.setDefaultTimeout(12_000)
  page.on('request', req => {
    if (!req.url().endsWith('/api')) return
    const { action, input } = req.postDataJSON()
    if (action.startsWith('outbound.')) requests.push({ action, input })
  })
  const dialog = page.locator('dialog[open]')
  const panel = page.getByRole('region', { name: '本机模拟发送审批' })
  const row = title => panel.getByRole('article').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
  const close = () => dialog.waitFor({ state: 'hidden' })
  const inspect = title => click(row(title), '查看申请')
  const register = async username => {
    await click(page, '注册账号')
    await page.locator('[name=username]').fill(username)
    await page.locator('[name=password]').fill(randomUUID())
    await click(page, '注册并登录')
    await click(dialog, '进入协作台')
  }
  const open = async () => {
    const before = requests.length
    await click(page, '设置')
    await click(page, '工具目录')
    const toggle = panel.getByRole('button', { name: /发送审批.*本机模拟.*不外发/ })
    await toggle.waitFor()
    assert.equal(requests.length, before, '折叠时不应访问模拟发件箱')
    await toggle.click()
    await panel.getByText(/^模拟发件账号 [AB]$/).waitFor()
  }
  const submit = async (title, mode = 'dynamic', filter = 'allow', interrupt = false) => {
    await click(panel, '新建模拟申请')
    const canSend = mode === 'dynamic' || mode === 'fixed'
    assert.ok(await button(dialog, '提交审批').isDisabled())
    await dialog.getByRole('textbox', { name: '收件人', exact: true }).fill('甲')
    await dialog.getByLabel('内容版本').fill('第 2 版')
    await dialog.getByLabel('标题').fill(title)
    await dialog.getByRole('textbox', { name: '正文', exact: true }).fill('模拟正文\n草稿即使写着“已发送”，也没有回执。')
    await dialog.getByLabel('模拟方式').selectOption(mode)
    if (canSend) await dialog.getByLabel('批准后处理').selectOption(filter)
    else assert.equal(await dialog.getByLabel('批准后处理').count(), 0)
    if (interrupt) await dialog.getByLabel('模拟发送后回执中断').check()
    if (!canSend || filter !== 'allow') assert.equal(await dialog.getByRole('checkbox').count(), 0)
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await click(dialog, canSend ? '提交审批' : mode === 'suggest' ? '生成建议' : '检查能否执行')
    await close()
    await see(row(title), canSend ? '待批准' : mode === 'suggest' ? '仅建议' : '已拦截')
  }
  const approve = async title => {
    await inspect(title)
    await see(dialog, '甲')
    await see(dialog, '第 2 版')
    assert.equal(await button(dialog, '模拟发送一次').count(), 0)
    assert.equal(await dialog.getByText(/本机模拟回执 SIM-/).count(), 0)
    await click(dialog, '仅批准本次')
    await close()
    await see(row(title), '已批准，待模拟发送')
  }
  const release = async (title, status) => {
    await inspect(title)
    await click(dialog, '模拟发送一次')
    await see(dialog, status)
    assert.equal(await button(dialog, '模拟发送一次').count(), 0)
  }
  const switchSender = async sender => {
    await click(panel, '切换到账号 ' + sender)
    await click(dialog, '确认切换')
    await close()
    await see(panel, '模拟发件账号 ' + sender)
  }
  await register(desktop ? '模拟桌面端' : '模拟浏览器端')
  await open()
  await see(panel, '暂无模拟申请。')
  await submit('回执中断', 'dynamic', 'allow', true)
  await page.reload()
  await open()
  await approve('回执中断')
  await release('回执中断', '待核对回执')
  assert.equal(await dialog.getByText(/模拟调用.*次/).count(), 0)
  await click(dialog, '关闭')
  await submit('旧发件人')
  await approve('旧发件人')
  await switchSender('B')
  await see(row('旧发件人'), '已拦截')
  await page.reload()
  await open()
  await inspect('回执中断')
  await see(dialog, '待核对回执')
  await click(dialog, '核对原回执')
  await see(dialog, '模拟发送成功')
  await dialog.getByText(/本机模拟回执 SIM-/).waitFor()
  await dialog.getByText(/模拟调用 1 次/).waitFor()
  await click(dialog, '关闭')
  await switchSender('A')
  await inspect('旧发件人')
  await see(dialog, '已拦截')
  await dialog.getByText(/模拟调用 0 次/).waitFor()
  assert.equal(await button(dialog, '模拟发送一次').count(), 0)
  await click(dialog, '重新填写')
  assert.equal(await dialog.getByLabel('标题').inputValue(), '旧发件人')
  await click(dialog, '取消')

  if (!desktop) await page.setViewportSize({ width: 390, height: 790 })
  for (const [title, mode, filter] of [
    ['换收件人', 'dynamic', 'change'], ['主动终止', 'dynamic', 'deny'],
    ['固定正文修改', 'fixed', 'edit'], ['原样放行', 'dynamic', 'allow'],
  ]) {
    await submit(title, mode, filter)
    await approve(title)
    const success = filter === 'allow'
    await release(title, success ? '模拟发送成功' : '已拦截')
    await dialog.getByText(success ? /模拟调用 1 次/ : /模拟调用 0 次/).waitFor()
    assert.equal(await dialog.getByText(/本机模拟回执 SIM-/).count(), success ? 1 : 0)
    await click(dialog, '关闭')
  }
  await submit('直接取消')
  await inspect('直接取消')
  await click(dialog, '取消申请')
  await close()
  await see(row('直接取消'), '已取消')
  await submit('建议', 'suggest')
  await submit('无事前拦截', 'notify')
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  assert.equal(requests.filter(req => req.action === 'outbound.release').length, 5)
  const first = requests.find(req => req.action === 'outbound.release').input
  assert.deepEqual(Object.keys(first).sort(), ['digest', 'id'])
  assert.deepEqual(requests.find(req => req.action === 'outbound.reconcile').input, first)
  for (const title of ['建议', '无事前拦截']) {
    await inspect(title)
    await dialog.getByText(/模拟调用 0 次/).waitFor()
    assert.equal(await button(dialog, '仅批准本次').count(), 0)
    await click(dialog, '关闭')
  }
  if (!desktop) {
    // A lost HTTP response is different from a simulated receipt outage. Do not release a second time.
    await submit('页面应答丢失', 'fixed')
    await approve('页面应答丢失')
    await inspect('页面应答丢失')
    const loseResponse = async route => {
      if (route.request().postDataJSON().action !== 'outbound.release') return route.fallback()
      const response = await route.fetch()
      assert.equal(response.status(), 200)
      await response.dispose()
      await route.abort()
    }
    const api = new URL('/api', page.url()).href
    await page.route(api, loseResponse)
    await click(dialog, '模拟发送一次')
    await see(dialog, '请先核对最新状态')
    await page.unroute(api, loseResponse)
    assert.equal(await button(dialog, '模拟发送一次').count(), 0)
    await click(dialog, '重新读取申请')
    await see(dialog, '模拟发送成功')
    await dialog.getByText(/模拟调用 1 次/).waitFor()
    await click(dialog, '关闭')
    assert.equal(requests.filter(req => req.action === 'outbound.release').length, 6)
  }
  await click(page.getByRole('navigation', { name: '设置分类' }), '账号与设备')
  await click(page, '退出登录')
  await click(dialog, '退出登录')
  await register(desktop ? '桌面隔离账号' : '浏览器隔离账号')
  await open()
  await see(panel, '暂无模拟申请。')
  assert.equal(await panel.getByRole('article').count(), 0)
}

test('拒绝非模拟结果和缺少回执的成功记录', () => {
  assert.throws(() => readView({ simulated: false, sender: 'A', items: [] }))
  const item = { id: 'request', sender: 'A', digest: 'digest', createdAt: 1, mode: 'dynamic', filter: 'allow', status: 'succeeded', attempts: 1 }
  const view = { simulated: true, sender: 'A', items: [item] }
  assert.throws(() => readView(view))
  assert.throws(() => readView({ ...view, items: [{ ...item, receipt: '草稿称已发送' }] }))
  assert.doesNotThrow(() => readView({ ...view, items: [{ ...item, status: 'unknown', attempts: null }] }))
})

test('P23/P35/P38 · 真实本机宿主和完整应用', { timeout: 180_000 }, async t => {
  const temp = createUiTestDirectory(t)
  const webRoot = join(temp.path, 'web')
  await build({ configFile: false, root: resolve(import.meta.dirname, '..'), base: './', plugins: [vue()],
    logLevel: 'error', build: { target: 'es2023', outDir: webRoot, emptyOutDir: false } })
  for (const desktop of [false, true]) await t.test(desktop ? 'Electron 隐藏窗口' : 'Chromium 浏览器', async t => {
    const home = join(temp.path, desktop ? 'desktop' : 'browser')
    const secret = desktop ? randomUUID() : undefined
    const service = await openApp({ home, webRoot, secret })
    let agent, page
    t.after(async () => {
      try { await agent?.close() } finally { await service.close() }
    })
    const errors = []
    if (desktop) {
      const profile = join(temp.path, 'electron')
      mkdirSync(profile)
      agent = await _electron.launch({
        args: [join(import.meta.dirname, 'test-window.cjs')],
        env: { ...process.env, OUTBOUND_TEST_PROFILE: profile, OUTBOUND_TEST_SECRET: secret, OUTBOUND_TEST_ORIGIN: service.url },
      })
      page = await agent.firstWindow()
      await page.waitForURL(service.url + '/')
      assert.ok(await page.evaluate(() => !!window.maxfoDesktop && !window.require))
      assert.equal(await agent.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false)
    } else {
      agent = await launchBrowser()
      page = await agent.newPage({ viewport: { width: 1200, height: 820 } })
      await page.route('**/*', route => new URL(route.request().url()).origin === service.url ? route.continue() : route.abort())
      await page.goto(service.url)
    }
    page.on('pageerror', e => errors.push(e.message))
    page.on('request', req => { if (new URL(req.url()).origin !== service.url) errors.push('意外的站外请求') })
    await exercise(page, desktop)
    assert.deepEqual(errors, [])
  })
})
