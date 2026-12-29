/** The production UI, a temporary account and real component trials, all offline. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from './test-directory.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const root = resolve(import.meta.dirname, '..')
const external = process.env.MAXFO_HARNESS_DIR
let browser, script, style
before(async () => {
  delete process.env.MAXFO_HARNESS_DIR
  const { output } = await build({
    root, configFile: false, logLevel: 'error', plugins: [vue()],
    build: { write: false, cssCodeSplit: false, rollupOptions: {
      input: resolve(root, 'main.ts'), output: { inlineDynamicImports: true },
    } },
  })
  script = output.find(item => item.type === 'chunk').code
  style = output.find(item => item.fileName.endsWith('.css')).source
  const errors = [], executablePath = process.env.MAXFO_TEST_BROWSER
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { browser = await chromium.launch({ executablePath, channel, headless: true }); return }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '请安装 Chrome、Edge 或指定 MAXFO_TEST_BROWSER')
})
after(async () => {
  if (external !== undefined) process.env.MAXFO_HARNESS_DIR = external
  await browser?.close()
})

async function openParts(t, width = 1280) {
  const temp = createUiTestDirectory(t)
  const db = new SqliteStore()
  temp.defer(() => db.close())
  const config = installation(join(temp.path, 'device'), 'embedded')
  config.modelPort = { fetch: async () => { throw new Error('不应访问外部模型') } }
  const session = new Session(config, createCloud(db))
  temp.defer(() => session.close())
  await session.call('register', { username: 'harnessparts', password: randomUUID() })
  const errors = [], calls = []
  const page = await browser.newPage({
    offline: true, locale: 'zh-CN', viewport: { width, height: 850 }, serviceWorkers: 'block',
  })
  page.setDefaultTimeout(20_000)
  page.on('pageerror', error => errors.push(error.message))
  temp.defer(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.route('**/*', route => route.request().url() === 'http://localhost/'
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><div id="app"></div>' })
    : route.abort())
  await page.goto('http://localhost/')
  await page.exposeFunction('dispatchLocal', async ({ action, input }) => {
    try {
      const reply = await session.call(action, input)
      if (action.startsWith('harness.')) calls.push({ action, input, result: reply.result })
      return reply
    } catch (error) {
      errors.push(error.message)
      return { error: error.message }
    }
  })
  await page.evaluate(() => {
    const localFetch = window.fetch
    window.fetch = async (url, options) => String(url).startsWith('blob:')
      ? localFetch(url, options)
      : Response.json(await window.dispatchLocal(JSON.parse(options.body)))
  })
  await page.addStyleTag({ content: style })
  await page.addScriptTag({ type: 'module', content: script })
  await button(page.getByRole('navigation', { name: '主要功能' }), '设置').click()
  await button(page.getByRole('navigation', { name: '设置分类' }), 'Harness 部件').click()
  const panel = page.getByRole('region', { name: 'Harness 部件', exact: true })
  await panel.locator('[data-part="orderReadyTasks"]').waitFor()
  const graph = panel.getByRole('region', { name: '内置实现流程图' })
  return { page, panel, graph, calls }
}

async function preview(page, label) {
  if (process.env.MAXFO_HARNESS_PREVIEW) {
    await page.screenshot({ path: resolve(root, '../.cache/harness-' + label + '.png'), animations: 'disabled' })
  }
}

async function fits(panel) {
  for (const element of await panel.locator('.mf-content, .harness-panel, .part, .flow-map, .stage').all()) {
    assert.ok(await element.evaluate(node => node.scrollWidth <= node.clientWidth + 1), await element.innerText())
  }
}

test('本机部件 · 从设置查看部件和任务两类流程图，窄屏可切换执行步骤与关联部件', { timeout: 90_000 }, async t => {
  const { page, panel, graph, calls } = await openParts(t)
  await button(panel, '流程图').click()
  await graph.waitFor()
  const list = calls.find(c => c.action === 'harness.list').result
  const names = list.rows.map(row => row.name).sort()
  assert.deepEqual(await page.evaluate(() => Object.keys(window.partFlows).sort()), names)
  const visible = await panel.locator('[data-part]').evaluateAll(nodes => nodes.map(node => node.dataset.part).sort())
  assert.deepEqual(visible, names)
  assert.ok(list.rows.every(row => row.tests.length >= 2))
  assert.ok(await graph.locator('.route.compact .stage').count() >= 3)
  await preview(page, 'component')
  await button(graph, '任务执行').click()
  const task = graph.getByRole('combobox')
  await task.selectOption('chat')
  assert.deepEqual(await task.locator('option').allTextContents(),
    await page.evaluate(() => Object.values(window.taskFlows).map(flow => flow[0])))
  const route = graph.getByRole('list', { name: '个人对话执行流程' })
  await route.waitFor()
  assert.ok(await route.locator('.stage').count() >= 5)
  assert.match(await route.innerText(), /输入|模型/)
  await preview(page, 'task')
  await route.locator('button[title="AgentLoop"]').first().click()
  await graph.locator('.source').getByText('src/harness/runtime/loop.ts').waitFor()
  await button(graph.locator('[aria-label="关联任务"]'), '个人对话').click()
  await route.waitFor()
  await page.setViewportSize({ width: 360, height: 760 })
  await task.selectOption('planning')
  await graph.locator('button[title="orderReadyTasks"]').waitFor()
  await fits(panel)
  await graph.evaluate(node => node.scrollIntoView({ block: 'start' }))
  await preview(page, 'narrow-task')
  await graph.locator('button[title="orderReadyTasks"]').click()
  await graph.locator('.source').getByText('src/harness/tasks/order.ts').waitFor()
  await fits(panel)
  assert.ok(calls.every(c => !['harness.test', 'harness.install', 'harness.undo', 'harness.restore'].includes(c.action)))
})

test('本机部件 · 测试失败保留原实现，通过后待重启，可撤销且记录可重读', { timeout: 120_000 }, async t => {
  const { page, panel, calls } = await openParts(t)
  const name = 'orderReadyTasks'
  const row = result => result.rows.find(item => item.name === name)
  const latest = action => calls.findLast(call => call.action === action).result
  const search = panel.getByLabel('搜索部件', { exact: true })
  await panel.getByLabel('部件分类', { exact: true }).selectOption({ label: '群管理与规划' })
  assert.equal(await panel.locator('[data-part="AgentLoop"]').count(), 0)
  await search.fill(name)
  const choice = panel.locator('[data-part="orderReadyTasks"]')
  await choice.click()
  assert.equal(await panel.locator('[data-part]').count(), 1)
  await preview(page, 'parts')
  async function read(label, file) {
    await button(panel, label).click()
    const sheet = page.getByRole('dialog', { name: file, exact: true })
    const text = await sheet.locator('pre').textContent()
    assert.equal(text, latest('harness.source').source)
    await button(sheet, '关闭弹窗').click()
    return text
  }
  const builtin = await read('查看源码', name + '.builtin.ts')
  assert.match(builtin, /orderReadyTasks/)
  const dataset = await read('查看测试数据', name + '.test.ts')
  for (const title of row(latest('harness.list')).tests) assert.ok(dataset.includes(title))
  // Inspect the file handed to the browser before the platform's save dialog.
  await page.evaluate(() => {
    window.templateFile = new Promise(resolve => {
      document.addEventListener('click', function capture(event) {
        const link = event.target.closest('a[download]')
        if (!link) return
        event.preventDefault()
        document.removeEventListener('click', capture, true)
        resolve(fetch(link.href).then(async response => ({ file: link.download, source: await response.text() })))
      }, true)
    })
  })
  await button(panel, '下载模板').click()
  const template = await page.evaluate(() => window.templateFile)
  assert.equal(template.file, name + '.mjs')
  assert.deepEqual(template, latest('harness.source'))
  const choose = (file, source) => panel.locator('input[type=file]').setInputFiles({
    name: file, mimeType: 'text/javascript', buffer: Buffer.from(source),
  })
  const install = button(panel, '测试并启用')
  assert.ok(await install.isDisabled())
  await choose('broken.mjs', 'export const orderReadyTasks = () => []')
  await install.click()
  await panel.getByText(/测试失败|测试未通过/).first().waitFor({ timeout: 40_000 })
  const failed = latest('harness.install')
  assert.equal(failed.history[0].ok, false)
  assert.equal(failed.history[0].failed, row(failed).tests[1])
  assert.equal(row(failed).pending, undefined)
  assert.equal(row(failed).active, undefined)
  assert.ok((await panel.getByRole('status').innerText()).includes(failed.history[0].failed))
  await preview(page, 'failure')
  const replacement = 'export const orderReadyTasks = tasks => tasks.map(task => task.id).reverse()'
  await choose('reverse.mjs', replacement)
  await button(panel, '运行测试').click()
  await panel.getByText(/测试通过，未改变配置/).first().waitFor({ timeout: 40_000 })
  const tested = latest('harness.test')
  assert.deepEqual(tested.history[0].passed, row(tested).tests)
  assert.equal(tested.history[0].file, 'reverse.mjs')
  assert.equal(row(tested).pending, undefined)
  await install.click()
  const undo = button(panel, '撤销变更')
  await undo.waitFor({ timeout: 40_000 })
  await panel.getByText(/待重启|重启程序后生效/).first().waitFor()
  const staged = latest('harness.install')
  assert.deepEqual(staged.history[0].passed, row(staged).tests)
  assert.equal(row(staged).active, undefined)
  assert.equal(row(staged).pending.file, 'reverse.mjs')
  await preview(page, 'pending')
  assert.equal(await read('查看源码', name + '.builtin.ts'), builtin)
  assert.equal(await read('查看待启用源码', 'reverse.mjs'), replacement)
  await undo.click()
  await undo.waitFor({ state: 'hidden', timeout: 40_000 })
  const undone = latest('harness.undo')
  assert.equal(row(undone).pending, undefined)
  assert.equal(row(undone).active, undefined)
  const nav = page.getByRole('navigation', { name: '设置分类' })
  await page.setViewportSize({ width: 1280, height: 1000 })
  await button(nav, '通用设置').click()
  await button(nav, 'Harness 部件').click()
  await search.fill('排列就绪任务')
  await choice.click()
  await button(panel, '操作记录').click()
  await panel.getByText(/broken\.mjs/).first().waitFor()
  await panel.getByText(/reverse\.mjs/).first().waitFor()
  await panel.locator('summary').filter({ hasText: '有未通过项' }).click()
  await panel.getByText('× ' + failed.history[0].failed).waitFor()
  await preview(page, 'records')
  assert.deepEqual(latest('harness.list').history.map(record => [record.action, record.ok]),
    [['undo', true], ['install', true], ['test', true], ['install', false]])
})
