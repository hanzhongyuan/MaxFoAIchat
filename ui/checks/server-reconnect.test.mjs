/** Full App + Workspace + useHost. Only the desktop bridge and local /api are simulated. */
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'

let browser, script, style
before(async () => {
  const entry = [
    "import { createApp } from 'vue'",
    "import App from '/App.vue'",
    "import '/style.css'",
    'const app = createApp(App)',
    "app.mount('#app')",
    'window.unmount = () => app.unmount()',
  ].join('\n')
  const { output } = await build({
    root: resolve(import.meta.dirname, '..'), configFile: false, logLevel: 'error',
    plugins: [vue(), { name: 'connection-fixture',
      resolveId(id) { if (id === 'fixture') return id },
      load(id) { if (id === 'fixture') return entry },
    }],
    build: { write: false, cssCodeSplit: false, rollupOptions: { input: 'fixture', output: { inlineDynamicImports: true } } },
  })
  script = output.find(o => o.type === 'chunk').code
  style = output.find(o => o.fileName.endsWith('.css')).source
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const failures = []
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { browser = await chromium.launch({ executablePath, channel, headless: true }); return }
    catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures, '请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
})
after(() => browser?.close())

function installHost(options) {
  const conversations = ['甲群', '乙群'].map((title, i) => ({
    id: i ? 'B' : 'A', title, kind: 'group', ownerId: 'me', memberIds: ['me'], agentIds: [],
    viewKey: 'group-' + i, revision: 2, archived: false, draft: '', unread: i ? 3 : 0, lastAt: 0, lastText: '',
  }))
  const data = {
    session: { accountId: 'me', username: '小林', deviceId: 'pc', locked: false },
    mode: 'remote', online: false, activeId: 'A', conversations, messages: [], outbox: [], projects: [],
    todos: [], requests: [], links: [], agents: [], friends: [], collaborations: [],
    devices: [{ id: 'pc', current: true, trusted: true }], ...options,
  }
  const calls = [], icons = [], badges = [], subscriptions = new Set()
  let held
  window.maxfoDesktop = {
    setConnection(online) { icons.push(online) },
    setBadge(...args) { badges.push(args) },
    onReconnect(callback) { subscriptions.add(callback); return () => subscriptions.delete(callback) },
  }
  window.host = {
    data, calls, icons, badges, subscriptions, unexpected: [],
    tray() { for (const callback of subscriptions) void callback() },
    poll(patch) { Object.assign(data, patch); window.dispatchEvent(new Event('online')) },
    finish(reply) {
      if (!held) throw new Error('未收到重连请求')
      held(reply)
      held = undefined
    },
  }
  window.fetch = async (url, { body }) => {
    const { action, input } = JSON.parse(body)
    calls.push({ action, input })
    let result
    if (url !== '/api' || !['state', 'directory.view', 'open', 'read', 'draft', 'send', 'server.reconnect'].includes(action)) {
      host.unexpected.push(action)
      throw new Error('意外操作')
    }
    if (action === 'open') data.activeId = input.conversationId
    if (action === 'send') {
      if (!input.queueOnly) throw new TypeError('模拟发送回执丢失')
      data.outbox.push({ id: input.requestId, conversationId: input.conversationId,
        text: input.text, status: 'pending', createdAt: Date.now() })
    }
    if (action === 'server.reconnect') {
      if (held) { host.unexpected.push('重复重连'); throw new Error('重复重连') }
      const before = structuredClone(data)
      const reply = await new Promise(resolve => { held = resolve })
      if (reply.error) return Response.json({ error: reply.error }, { status: 400 })
      Object.assign(data, reply.patch)
      result = reply.result
      if (reply.stale) return Response.json({ data: before, result })
    }
    return Response.json({ data, result })
  }
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
async function workspace(t, options = {}, width = 1180) {
  const context = await browser.newContext({ offline: true, viewport: { width, height: 760 }, locale: 'zh-CN' })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(async () => {
    const { calls, unexpected } = await page.evaluate(() => ({ calls: host.calls, unexpected: host.unexpected }))
    await context.close()
    assert.deepEqual(errors, [])
    assert.deepEqual(unexpected, [])
    for (const call of calls.filter(c => c.action === 'server.reconnect')) assert.deepEqual(call.input, {})
  })
  page.setDefaultTimeout(6000)
  await page.route('**/*', route => route.request().url() === 'http://localhost/'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app"></div>' })
    : route.abort())
  await page.goto('http://localhost/')
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 5000)
  await page.evaluate(installHost, options)
  await page.addStyleTag({ content: style })
  await page.addScriptTag({ type: 'module', content: script })
  await page.locator('.workspace,.model-onboarding,.auth-view').waitFor()
  const input = page.getByRole('textbox', { name: '输入消息', exact: true })
  const bar = page.locator('.offline-bar')
  const reconnect = button(page, '立即重连')
  const tray = () => page.evaluate(() => host.tray())
  const finish = reply => page.evaluate(reply => host.finish(reply), reply)
  const poll = patch => page.evaluate(patch => host.poll(patch), patch)
  const calls = action => page.evaluate(name => host.calls.filter(c => c.action === name).map(c => c.input), action)
  const icons = () => page.evaluate(() => host.icons)
  const toast = pattern => page.locator('.toast').filter({ hasText: pattern }).waitFor()
  return { page, input, bar, reconnect, tray, finish, poll, calls, icons, toast }
}

test('离线本机草稿和手动待发消息在重连失败、托盘重试及定期同步后保留且不重复发送', async t => {
  const { page, input, bar, reconnect, tray, finish, calls, icons, toast } = await workspace(t, {
    settings: { model: { provider: 'demo' }, notifications: true },
  })
  assert.match(await bar.innerText(), /协作服务离线/)
  assert.equal((await icons()).at(-1), false)
  await input.fill('只存入待发箱')
  await button(page, '存入待发箱').click()
  await button(bar, '待发箱').click()
  const dialog = page.getByRole('dialog', { name: '待发箱' })
  await dialog.getByText('只存入待发箱', { exact: true }).waitFor()
  await button(dialog, '关闭').click()
  const [queued] = await calls('send')
  assert.ok(queued.queueOnly && queued.requestId)
  await input.fill('未发送的第二段')
  await reconnect.click()
  assert.ok(await button(bar, '正在重连…').isDisabled())
  await tray()
  await tray()
  assert.equal((await calls('server.reconnect')).length, 1)
  await finish({ result: false })
  await toast(/暂时连不上服务器/)
  assert.ok(await reconnect.isEnabled())
  await tray()
  await finish({ error: '模拟协作服务繁忙' })
  await toast(/模拟协作服务繁忙/)
  assert.equal((await icons()).at(-1), false)
  await reconnect.click()
  await input.fill('重连中继续写的第二段')
  await finish({ result: true, patch: { online: true } })
  await toast(/服务器已连接/)
  await bar.waitFor({ state: 'detached' })
  await page.clock.fastForward(4000)
  assert.ok((await calls('state')).length >= 2)
  assert.equal(await input.inputValue(), '重连中继续写的第二段')
  assert.equal((await calls('draft')).at(-1).text, '重连中继续写的第二段')
  assert.deepEqual(await calls('send'), [queued])
  assert.equal(await page.evaluate(() => host.data.outbox[0]?.id), queued.requestId)
  assert.equal((await calls('server.reconnect')).length, 3)
  assert.deepEqual((await icons()).slice(-2), [false, true])
  assert.deepEqual(await page.evaluate(() => host.badges), [[3, 0, true]])
})

test('实时通知断开时仍可轮询，重连只恢复同步时保持灰色图标，通知恢复后再还原', async t => {
  const { page, input, bar, reconnect, tray, finish, poll, calls, icons, toast } = await workspace(t, { online: true })
  assert.equal(await bar.count(), 0)
  assert.equal((await icons()).at(-1), true)
  await input.fill('这条发送的回执丢失')
  await button(page, '发送').click()
  await page.getByText(/尚未收到回执/).waitFor()
  const [sent] = await calls('send')
  assert.ok(sent.requestId && !sent.queueOnly)
  await poll({ realtimeDisconnected: true })
  await bar.getByText(/实时通知暂时中断/).waitFor()
  assert.equal(await button(bar, '待发箱').count(), 0)
  assert.equal((await icons()).at(-1), false)
  await reconnect.click()
  await finish({ result: true })
  await toast(/正在重连实时通知/)
  assert.equal((await icons()).at(-1), false)
  assert.ok(await reconnect.isEnabled())
  await tray()
  await finish({ result: true, patch: { realtimeDisconnected: undefined } })
  await toast(/服务器已连接/)
  assert.equal(await bar.count(), 0)
  assert.deepEqual((await icons()).slice(-3), [true, false, true])
  await poll({ realtimeDisconnected: true })
  await bar.waitFor()
  await page.evaluate(() => { delete host.data.realtimeDisconnected })
  await page.clock.fastForward(4000)
  await bar.waitFor({ state: 'detached' })
  assert.deepEqual((await icons()).slice(-2), [false, true])
  assert.equal(await input.inputValue(), sent.text)
  assert.deepEqual(await calls('send'), [sent])
  assert.equal((await calls('server.reconnect')).length, 2)
})

test('冷启动未完成账号同步时可手动重连，初次失败可再试，成功后进入会话', async t => {
  const { page, reconnect, finish, icons, calls, toast } = await workspace(t, { initializing: true }, 388)
  const onboarding = page.locator('.model-onboarding')
  await onboarding.getByText(/正在等待同步账号/).waitFor()
  assert.equal((await icons()).at(-1), false)
  await reconnect.click()
  assert.ok(await button(onboarding, '正在重连…').isDisabled())
  await finish({ result: false })
  await toast(/已保留本机内容/)
  await reconnect.click()
  await finish({ result: true, patch: { online: true, initializing: undefined } })
  await page.locator('.workspace').waitFor()
  assert.equal(await onboarding.count(), 0)
  assert.equal(await reconnect.count(), 0)
  assert.deepEqual((await icons()).slice(-2), [false, true])
  assert.deepEqual(await calls('server.reconnect'), [{}, {}])
})

test('切换会话后迟到的重连回执只补本机目录，不抢回旧会话或覆盖新草稿', async t => {
  const { page, input, reconnect, finish, calls, bar } = await workspace(t)
  const open = text => page.locator('.list .item').filter({ hasText: text }).click()
  await input.fill('甲群正在写')
  await reconnect.click()
  await open('乙群')
  await input.fill('乙群未发内容')
  await finish({ result: true, stale: true, patch: { online: true } })
  await bar.waitFor({ state: 'detached' })
  assert.deepEqual(await calls('directory.view'), [{ localOnly: true }])
  assert.equal(await page.locator('.heading h2').innerText(), '乙群')
  assert.equal(await input.inputValue(), '乙群未发内容')
  await open('甲群')
  assert.equal(await input.inputValue(), '甲群正在写')
  assert.deepEqual(await calls('send'), [])
})

test('切换账号后忽略旧回执，锁定、单机和退出状态不接受托盘重连，卸载时清理订阅', async t => {
  const { page, bar, reconnect, tray, finish, poll, calls, icons } = await workspace(t, { autoSyncMessages: true }, 360)
  assert.match(await bar.innerText(), /联网后自动同步/)
  assert.ok(await bar.evaluate(el => el.scrollWidth <= el.clientWidth))
  await tray()
  const session = { accountId: 'other', deviceId: 'pc', username: '新账号', locked: false }
  await poll({ session, online: true })
  await bar.waitFor({ state: 'detached' })
  await finish({ result: false, stale: true })
  assert.equal(await page.locator('.toast').count(), 0)
  assert.equal((await icons()).at(-1), true)
  await poll({ online: false, session: { ...session, locked: true } })
  await bar.getByText(/解锁后重连/).waitFor()
  await tray()
  assert.equal(await reconnect.count(), 0)
  await poll({ session, mode: 'embedded' })
  await bar.getByText(/联网后自动同步/).waitFor()
  await tray()
  assert.equal(await reconnect.count(), 0)
  await poll({ mode: 'remote', modelSetupRequired: true })
  await page.locator('.model-onboarding').waitFor()
  await tray()
  assert.equal(await reconnect.count(), 0)
  await poll({ modelSetupRequired: undefined, session: undefined })
  await page.locator('.auth-view').waitFor()
  await tray()
  assert.equal((await calls('server.reconnect')).length, 1)
  await poll({ session })
  await reconnect.waitFor()
  assert.equal((await icons()).at(-1), false)
  await page.evaluate(() => window.unmount())
  assert.equal(await page.evaluate(() => host.subscriptions.size), 0)
  assert.equal((await icons()).at(-1), true)
})
