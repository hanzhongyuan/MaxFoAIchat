import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { SyncClient } from '../../src/app/sync/index.ts'
import { digest, Workspace } from '../../src/app/workspace/index.ts'
import { createCloud, createCloudClient, listenCloud } from '../../src/cloud/index.ts'
import { installation, settings } from '../../src/host/config.ts'
import { openApp } from '../../src/host/main.ts'
import { listenHost } from '../../src/host/http.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'

const title = '季度报告协作'
const filename = '进展.md'
const original = '原稿仅限指定设备查看 315'
const candidate = '复核后共计 316 项'
const prompt = '请引用本条回复，提交复核后的完整说明'
const button = (target, name) => target.getByRole('button', { name, exact: true })
// A manager reply can quote the same text. Match the original sender and body independently.
const message = (page, sender, body) => page.getByRole('article')
  .filter({ has: page.locator('.by').getByText(sender, { exact: true }) })
  .filter({ has: page.locator('.bubble > p').and(page.getByText(body, { exact: true })) })

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER })
  const errors = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true }) } catch (e) { errors.push(e) }
  }
  throw new AggregateError(errors, '请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

async function temporaryApp(t) {
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  const temp = mkdtempDisposableSync(join(import.meta.dirname, 'p37-'))
  const home = realpathSync.native(temp.path)
  assert.equal(dirname(home), realpathSync.native(import.meta.dirname))
  cleanup.use(temp)
  const webRoot = join(home, 'web')
  await build({ root: resolve(import.meta.dirname, '..'), configFile: false, base: './', plugins: [vue()],
    logLevel: 'error', build: { outDir: webRoot, target: 'es2023', emptyOutDir: false } })
  return { cleanup, home, webRoot }
}

// Seed only disposable accounts, the group and a local original. The four installed
// clients subsequently use the production browser, host HTTP API and loopback cloud.
async function setup(t) {
  const { cleanup, home, webRoot } = await temporaryApp(t)
  const db = new SqliteStore(join(home, 'router.db'))
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const service = await listenCloud(cloud, { port: 0 })
  cleanup.defer(() => service.close())
  const network = createCloudClient(service.url)
  function install(name, username, password = randomUUID()) {
    const vaultKey = randomBytes(32).toString('base64')
    const config = installation(join(home, name), 'remote', vaultKey)
    const client = new SyncClient({ call: (action, input, token) => network.call(action, input, token),
      deviceId: config.deviceId, masterKey: config.master,
      openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key) })
    cleanup.defer(() => client.expire())
    return { config, client, vaultKey, username, password, name }
  }
  const owner = install('owner', '报告主人')
  const other = install('other', owner.username, owner.password)
  const writer = install('writer', '报告校对')
  const reader = install('reader', '报告读者')
  const account = await owner.client.register(owner.username, owner.password)
  await other.client.login(other.username, other.password)
  await other.client.unlockHistory(account.recoveryKey)
  for (const d of [writer, reader]) await d.client.register(d.username, d.password)
  for (const [sender, recipient] of [[owner, writer], [owner, reader], [writer, reader]]) {
    const invite = await sender.client.call('chat.request', { username: recipient.username })
    await recipient.client.call('chat.respond', { requestId: invite.id, accept: true })
  }
  const { id: projectId } = await owner.client.call('chat.create', { kind: 'project', title,
    memberIds: [writer.client.session.accountId, reader.client.session.accountId] })
  const folder = settings(owner.client.store, owner.config, account.accountId).workspace
  const file = join(folder, filename)
  writeFileSync(file, original, { flag: 'wx' })
  new Workspace(owner.client.store, { ownerId: account.accountId, projectId }).bind(folder, account.accountId)
  const devices = [owner, other, writer, reader]
  for (const d of devices) await d.client.logout()
  const browser = await launch()
  const errors = []
  const calls = []
  const windows = []
  cleanup.defer(async () => {
    await browser.close()
    assert.deepEqual(errors, [])
  })
  for (const d of devices) {
    const app = await openApp({ home: d.config.home, vaultKey: d.vaultKey, cloudUrl: service.url, webRoot })
    cleanup.defer(() => app.close())
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1340, height: 850 } })
    cleanup.defer(() => page.close())
    page.setDefaultTimeout(15000)
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === app.url) return route.continue()
      errors.push('意外的跨站请求')
      return route.abort()
    })
    page.on('request', request => {
      if (!request.url().endsWith('/api')) return
      const { action, input } = request.postDataJSON()
      if (action.startsWith('fileText.')) calls.push({ name: d.name, action, input })
    })
    page.on('response', async res => {
      if (res.url().endsWith('/api') && res.status() >= 400) {
        const message = await res.json().catch(() => ({}))
        t.diagnostic(d.name + ' · ' + res.request().postDataJSON().action + ' · ' + message.error)
      }
    })
    await page.goto(app.url)
    await page.locator('.cloud-login .auth-form').waitFor()
    await page.getByLabel('用户名').fill(d.username)
    await page.getByLabel('密码', { exact: true }).fill(d.password)
    await button(page, '登录').click()
    const onboarding = page.locator('.model-onboarding')
    await onboarding.waitFor()
    assert.equal(await page.locator('.workspace').count(), 0)
    // No AI generation is required in this human-only project. Bind only
    // the disposable fixture's loopback port, separately on all four devices.
    await button(onboarding, '使用 API').click()
    await onboarding.getByLabel(/接口地址/).fill(new URL('/v1', service.url).href)
    await onboarding.getByLabel(/模型名称/).fill('file-collaboration-fixture')
    await button(onboarding, '保存并进入').click()
    await page.locator('button.item').filter({ hasText: title }).click()
    await button(page, '单文件协作').waitFor()
    const dialog = page.getByRole('dialog', { name: '单文件协作' })
    const click = label => button(dialog, label).click()
    const open = async () => {
      await page.bringToFront()
      if (await dialog.isVisible()) await click('刷新')
      else await button(page, '单文件协作').click()
      await dialog.waitFor()
    }
    const choose = async (label, match) => {
      const select = dialog.getByRole('combobox', { name: label })
      await select.waitFor()
      const labels = await select.locator('option').allTextContents()
      const index = labels.findIndex(text => text.includes(match))
      assert.ok(index > 0, '缺少指定选项 ' + match)
      await select.selectOption({ index })
    }
    const confirm = async label => {
      assert.ok(await button(dialog, label).isDisabled())
      await dialog.getByRole('checkbox').check()
      await click(label)
    }
    windows.push({ username: d.username, page, dialog, open, click, choose, confirm })
  }
  t.diagnostic('四个独立安装目录与浏览器上下文，三个合成账号，共用临时 HTTP 回环协作服务')
  return { windows, calls, folder, file, projectId, otherId: other.config.deviceId }
}

async function chooseFile(owner, expected) {
  await owner.open()
  await owner.dialog.getByRole('textbox', { name: /工作区文件相对路径/ }).fill(filename)
  await owner.click('选择文件')
  await owner.dialog.locator('pre').filter({ hasText: expected }).waitFor()
}

async function fits(dialog) {
  assert.ok(await dialog.evaluate(el => [el, ...el.querySelectorAll('.sheet-body,.m-form,pre')].every(node =>
    node.scrollWidth <= node.clientWidth + 1 && node.getBoundingClientRect().right <= innerWidth + 1)))
}

test('P37 · 浏览器四端同路由，逐项授权、签名候选、验收后单次写入，撤销委托保留独立只读旧版',
  { timeout: 180000 }, async t => {
    const { windows: [owner, other, writer, reader], calls, file, folder, projectId, otherId } = await setup(t)
    const current = () => readFileSync(file, 'utf8')
    const actions = action => calls.filter(c => c.action === 'fileText.' + action)
    assert.deepEqual(calls, [])
    await owner.page.bringToFront()
    await button(owner.page, '任务').click()
    await button(owner.page, '整个项目的调度').click()
    const control = owner.page.getByRole('dialog', { name: '项目调度' })
    await button(control, '本机接管').click()
    await button(control, '确认接管').click()
    await control.getByText('本机调度', { exact: true }).first().waitFor()
    await button(control, '关闭').click()
    await button(owner.page, '会话信息').click()
    await owner.page.getByLabel('输入消息').fill(prompt)
    await button(owner.page, '发送').click()
    await writer.page.bringToFront()
    const question = message(writer.page, owner.username, prompt)
    await question.hover()
    await button(question, '回复').click()
    await writer.page.getByLabel('输入消息').fill(candidate)
    await button(writer.page, '发送').click()
    await owner.page.bringToFront()
    const reply = message(owner.page, writer.username, candidate)
    await button(reply, owner.username + ' · ' + prompt).waitFor()
    for (const [device, label] of [[writer, '登记提交'], [reader, '登记只读']]) {
      await device.open()
      await device.click(label)
      await device.dialog.getByText(/已登记本机/).waitFor()
    }
    await chooseFile(owner, original)
    assert.equal(actions('share').length, 0)
    await owner.click('仅分享此版')
    await owner.choose(/已登记的只读设备/, '报告读者')
    await owner.confirm('确认分享此版')
    await owner.dialog.getByText(/已向指定设备分享/).waitFor()
    await chooseFile(owner, original)
    await owner.choose(/我的受信设备/, otherId)
    await owner.confirm('确认授权')
    await owner.dialog.getByText(/已授权指定设备/).waitFor()
    await other.open()
    await other.choose(/已有授权/, '委托提交')
    await other.choose(/已登记的提交设备/, '报告校对')
    await other.confirm('确认委托')
    await other.dialog.getByText(/已委托指定设备/).waitFor()
    await writer.open()
    await writer.choose(/已有授权/, '提交候选')
    await writer.choose(/本人已发送的文字回复/, candidate)
    assert.equal(await writer.dialog.getByText(original, { exact: true }).count(), 0)
    await writer.confirm('提交候选')
    await writer.dialog.getByText(/候选已提交/).waitFor()
    assert.equal(current(), original)
    await owner.click('关闭')
    await owner.page.setViewportSize({ width: 320, height: 640 })
    await button(owner.page, '小群').click()
    await chooseFile(owner, original)
    await owner.choose(/该文件的候选回复/, candidate)
    await owner.click('预览候选')
    await owner.dialog.locator('pre').filter({ hasText: candidate }).waitFor()
    assert.deepEqual(await owner.dialog.locator('pre').allTextContents(), [original, candidate])
    await fits(owner.dialog)
    assert.equal(await button(owner.dialog, '确认写入').count(), 0)
    await owner.dialog.getByLabel('验收依据').fill('已对照原稿核实总数')
    await owner.click('确认验收')
    await owner.dialog.getByText(/已验收 · 已对照原稿/).waitFor()
    await fits(owner.dialog)
    assert.equal(current(), original)
    assert.equal(actions('commit').length, 0)
    await owner.confirm('确认写入')
    await owner.dialog.getByText(/已写入文件。回执/).waitFor()
    assert.equal(current(), candidate)
    await owner.open()
    await owner.choose(/已有授权/, '委托提交')
    await owner.click('撤销授权')
    await owner.click('确认撤销')
    await owner.dialog.getByText(/已撤销该授权/).waitFor()
    await writer.open()
    await writer.dialog.getByText('暂无有效授权。').waitFor()
    assert.equal(await button(writer.dialog, '提交候选').count(), 0)
    await reader.click('关闭')
    await reader.page.setViewportSize({ width: 320, height: 640 })
    await button(reader.page, '小群').click()
    await reader.open()
    await reader.choose(/已有授权/, '只读')
    assert.equal(actions('read').length, 0)
    await reader.click('查看此版')
    await reader.dialog.locator('pre').filter({ hasText: original }).waitFor()
    await fits(reader.dialog)
    await reader.click('刷新')
    await reader.dialog.getByRole('combobox', { name: /已有授权/ }).waitFor()
    assert.equal(await reader.dialog.locator('pre').count(), 0)
    assert.equal(actions('read').length, 1)
    // Leave a previously valid grant selected, then revoke it in a different
    // installation. The reader must not restore the old copy or retry on refresh.
    await reader.choose(/已有授权/, '只读')
    await owner.open()
    await owner.choose(/已有授权/, '只读')
    await owner.click('撤销授权')
    await owner.click('确认撤销')
    await owner.dialog.getByText(/已撤销该授权/).waitFor()
    await reader.page.bringToFront()
    await reader.click('查看此版')
    await reader.dialog.getByRole('alert').filter({ hasText: /授权/ }).waitFor()
    assert.equal(await reader.dialog.locator('pre').count(), 0)
    await reader.click('刷新')
    await reader.dialog.getByText('暂无有效授权。').waitFor()
    assert.deepEqual(readdirSync(folder), [filename])
    assert.equal(current(), candidate)
    assert.equal(actions('read').length, 2)
    assert.equal(actions('share').length, 1)
    assert.equal(actions('submit').length, 1)
    assert.equal(actions('accept').length, 1)
    assert.equal(actions('commit').length, 1)
    assert.equal(actions('commit')[0].name, 'owner')
    assert.deepEqual(Object.keys(actions('commit')[0].input).sort(), ['confirmed', 'conversationId', 'id', 'requestId', 'version'])
    assert.equal(actions('commit')[0].input.confirmed, true)
    assert.ok(calls.every(c => c.input.conversationId === projectId && !Object.hasOwn(c.input, 'text')))
    assert.equal(new Set(calls.map(c => c.input.requestId)).size, calls.length)
  })

test('P37 · 原件改名中断后重新登录，群主结项后核对并单独确认恢复原件', { timeout: 120000 }, async t => {
  const { home, webRoot, cleanup } = await temporaryApp(t)
  const username = '校对负责人', password = randomUUID(), path = '初稿.md'
  const baseline = '\ufeff标题\r\n基数 315  \r\n'
  const child = spawnSync(process.execPath, [resolve(import.meta.dirname, '../../tests/p37-file-text-interrupt.ts')], {
    windowsHide: true, encoding: 'utf8', timeout: 45000, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    input: JSON.stringify({ home, password, username, original: baseline, candidate, path, fault: 'rename' })
  })
  if (child.error) throw child.error
  assert.equal(child.status, 73, child.stderr)
  const { projectId, attemptId, releases } = JSON.parse(readFileSync(join(home, 'released.json'), 'utf8'))
  assert.equal(releases, 1)
  const config = installation(join(home, 'owner'), 'embedded')
  const deliveries = join(config.home, 'deliveries')
  const [account] = readdirSync(deliveries)
  const folder = join(deliveries, account)
  const file = join(folder, path)
  const prior = readdirSync(folder).find(name => name.endsWith('.old'))
  assert.ok(prior)
  assert.equal(existsSync(file), false)
  assert.deepEqual(readFileSync(join(folder, prior)), Buffer.from(baseline))
  const db = new SqliteStore(join(home, 'cloud.db'))
  cleanup.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const ledger = []
  const connection = { ...cloud, call(action, input, token) {
    if (/^control\.(approve|prepare|release|receipt)$/.test(action)) ledger.push([action, input.attemptId, input.result])
    return cloud.call(action, input, token)
  } }
  const app = await listenHost({ webRoot, open: () => new Session(config, connection) })
  cleanup.defer(() => app.close())
  const browser = await launch()
  cleanup.defer(() => browser.close())
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 320, height: 640 } })
  page.setDefaultTimeout(12000)
  const errors = [], actions = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => new URL(route.request().url()).origin === app.url ? route.continue() : route.abort())
  page.on('request', req => {
    if (!req.url().endsWith('/api')) return
    const { action, input } = req.postDataJSON()
    if (action.startsWith('fileText.')) actions.push([action, input.conversationId])
  })
  page.on('response', async res => {
    if (res.url().endsWith('/api') && res.status() >= 400) {
      const data = await res.json().catch(() => ({}))
      t.diagnostic(res.request().postDataJSON().action + ' · ' + data.error)
    }
  })
  await page.goto(app.url)
  await page.getByLabel('用户名').fill(username)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await button(page, '登录').click()
  await page.locator('button.item').filter({ hasText: '写盘中断核对' }).click()
  await button(page, '任务').click()
  await button(page, '项目结项').click()
  await button(page, '确认结项').click()
  await page.getByText('项目已结项', { exact: true }).first().waitFor()
  await button(page.locator('aside.right'), '收起侧栏').click()
  await button(page, '小群').click()
  assert.equal(await button(page, '单文件协作').count(), 0)
  const dialog = page.getByRole('dialog', { name: '核对单文件写入' })
  const confirm = button(dialog, '确认恢复原件')
  const check = dialog.getByRole('checkbox')
  for (const cancel of [true, false]) {
    await button(page, '核对单文件写入').click()
    await button(dialog, '仅核对原操作').click()
    await confirm.waitFor()
    assert.equal(await button(dialog, '选择文件').count(), 0)
    assert.equal(await button(dialog, '确认写入').count(), 0)
    assert.ok(await confirm.isDisabled())
    assert.equal(await check.isChecked(), false)
    for (const item of [path, digest(baseline), digest(candidate), prior.slice(7, -4), attemptId]) {
      await dialog.getByText(item, { exact: true }).waitFor()
    }
    await fits(dialog)
    await check.check()
    assert.equal(existsSync(file), false)
    assert.deepEqual(ledger, [])
    if (cancel) {
      await button(dialog, '暂不恢复').click()
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(existsSync(file), false)
    }
  }
  const response = page.waitForResponse(res => res.url().endsWith('/api') &&
    res.request().postDataJSON().action === 'fileText.restore')
  await confirm.click()
  const reply = await (await response).json()
  assert.equal(reply.result?.status, 'restored', reply.error)
  assert.deepEqual(readFileSync(file), Buffer.from(baseline))
  assert.deepEqual(ledger, [['control.receipt', attemptId, 'rejected']])
  t.diagnostic('子进程改名后退出 73，恢复字节与原稿完全一致，原尝试收到一笔拒绝回执。')
  assert.ok(await dialog.isVisible(), '恢复后仍须向群主显示处理结果')
  await dialog.getByText('原件已恢复到原路径，候选未交付。').waitFor()
  await button(dialog, '刷新').click()
  await dialog.getByText(/本机没有待核对的写入/).waitFor()
  assert.deepEqual(actions, ['options', 'reconcile', 'options', 'reconcile', 'restore', 'options']
    .map(name => ['fileText.' + name, projectId]))
  assert.deepEqual(readdirSync(folder), [path])
  assert.deepEqual(errors, [])
})
