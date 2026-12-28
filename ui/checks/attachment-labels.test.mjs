/** node --test ui/checks/attachment-labels.test.mjs */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from './test-directory.mjs'

async function launch(downloadsPath) {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, executablePath, headless: true, downloadsPath }) }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

test('收到同名等长附件 · 按会话消息序号区分，刷新、换群和翻页后仍能下载对应原件', { timeout: 180_000 }, async t => {
  const dir = createUiTestDirectory(t)
  const webRoot = join(dir.path, 'web')
  const { output } = await build({
    root: resolve(import.meta.dirname, '..'), base: './', configFile: false, plugins: [vue()], logLevel: 'error',
    build: { outDir: webRoot, target: 'es2023' },
  })
  const db = new SqliteStore()
  dir.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  async function account(username) {
    const config = installation(join(dir.path, username), 'embedded')
    dir.defer(() => config.master.fill(0))
    const session = new Session(config, cloud)
    dir.defer(() => session.close())
    const call = (action, input = {}) => session.call(action, { requestId: randomUUID(), ...input })
    const { data } = await call('register', { username, password: randomUUID() })
    return { session, call, ...data.session }
  }
  const sender = await account('制表人')
  const reader = await account('收件人')
  await sender.call('friend.request', { username: reader.username })
  const { data } = await reader.call('state')
  const request = data.requests.find(r => r.from.accountId === sender.accountId)
  await reader.call('friend.respond', { requestId: request.id, accept: true })
  async function group(title) {
    const { data } = await sender.call('create', { kind: 'group', title, memberIds: [reader.accountId] })
    return data.activeId
  }
  const filename = '季度统计表.csv'
  async function sendFile(conversationId, value, name = filename) {
    const bytes = Buffer.from('项目,数量\n订单,' + value + '\n')
    const attachment = { name, base64: bytes.toString('base64') }
    const { data } = await sender.call('send', { conversationId, text: '请核对', attachment })
    const message = data.messages.at(-1)
    assert.equal(message.attachment.size, bytes.length)
    return { name, bytes, seq: message.seq }
  }
  const other = await sendFile(await group('对照群'), 444)
  const conversationId = await group('季度报表')
  await sender.call('send', { conversationId, text: '准备核对' })
  const first = await sendFile(conversationId, 111)
  // Push the first copy outside the 500-message snapshot, leaving two visible duplicates.
  for (let i = 0; i < 499; i++) await sender.call('send', { conversationId, text: '核对记录 ' + i })
  const second = await sendFile(conversationId, 222)
  const unique = await sendFile(conversationId, 777, '月度汇总.csv')
  const third = await sendFile(conversationId, 333)
  assert.deepEqual([first.seq, second.seq, third.seq], [2, 502, 504])
  await reader.call('open', { conversationId })

  const browser = await launch(join(dir.path, 'downloads'))
  dir.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1320, height: 840 }, locale: 'zh-CN', acceptDownloads: true })
  page.setDefaultTimeout(15_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  // Serve only this run's Vite output. The actual receiver handles every API call, including history and downloads.
  const origin = 'http://localhost/'
  const assets = new Map(output.map(file => [origin + file.fileName, join(webRoot, file.fileName)]))
  assets.set(origin, join(webRoot, 'index.html'))
  for (const file of ['mark-48.png','mark-256.png','favicon.ico']) assets.set(origin + file, join(webRoot, file))
  await page.route('**/*', async route => {
    const req = route.request()
    const path = assets.get(req.url())
    if (path) return route.fulfill({ path })
    if (req.url() === origin + 'api' && req.method() === 'POST') {
      const { action, input } = req.postDataJSON()
      try { return route.fulfill({ json: await reader.session.call(action, input) }) }
      catch (error) { return route.fulfill({ status: 400, json: { error: error.message } }) }
    }
    errors.push(req.url())
    return route.abort()
  })
  const files = page.locator('article:not(.mine) button.file')
  const copies = files.filter({ hasText: filename })
  async function checkLabels(expected) {
    await copies.nth(expected.length - 1).waitFor()
    const labels = (await copies.allInnerTexts()).map(text => text.match(/消息 #\d+/gu) ?? [])
    assert.deepEqual(labels, expected.map(item => ['消息 #' + item.seq]))
    assert.doesNotMatch(await files.filter({ hasText: unique.name }).innerText(), /消息\s*#/u)
  }
  async function download(card, file) {
    const [saved] = await Promise.all([page.waitForEvent('download'), card.click()])
    assert.equal(saved.suggestedFilename(), file.name)
    assert.deepEqual(await readFile(await saved.path()), file.bytes)
  }
  async function open(title) {
    await page.locator('.list .item').filter({ hasText: title }).click()
    await page.locator('.heading h2').filter({ hasText: title }).waitFor()
  }
  await page.goto(origin)
  await checkLabels([second, third])
  await page.reload()
  await checkLabels([second, third])
  await open('对照群')
  assert.doesNotMatch(await copies.innerText(), /消息\s*#/u)
  await download(copies, other)
  await open('季度报表')
  await checkLabels([second, third])
  await page.getByRole('button', { name: '加载更早消息', exact: true }).click()
  await checkLabels([first, second, third])
  await page.setViewportSize({ width: 360, height: 680 })
  await checkLabels([first, second, third])
  assert.ok(await page.getByRole('log').evaluate(el => el.scrollWidth <= el.clientWidth))
  assert.ok(await files.evaluateAll(cards => cards.every(card => {
    const { left, right } = card.getBoundingClientRect()
    return left >= 0 && right <= innerWidth && card.scrollWidth <= card.clientWidth
  })))
  for (const file of [third, first, second]) {
    await download(copies.filter({ hasText: '消息 #' + file.seq }), file)
  }
  await download(files.filter({ hasText: unique.name }), unique)
  assert.deepEqual(errors, [])
})
