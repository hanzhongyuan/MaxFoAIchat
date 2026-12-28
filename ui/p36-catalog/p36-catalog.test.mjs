import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vue from '@vitejs/plugin-vue'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { createCloud } from '../../src/cloud/index.ts'
import { KnowledgeManager } from '../../src/harness/knowledge/index.ts'
import { installation } from '../../src/host/config.ts'
import { listenHost } from '../../src/host/http.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { description, respond, startServer } from '../../tests/fixtures/mcp/network.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER, headless: true })
  const errors = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true }) } catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '请安装 Chrome 或 Edge，或设置 MAXFO_TEST_BROWSER')
}

test('P36 · 实际工作台设置页清除已撤回的记忆历史和知识命中，本机工具断线后重新核对', { timeout: 120_000 }, async t => {
  const tmp = createUiTestDirectory(t)
  const prior = process.env.MAXFO_VECTORS_FILE
  delete process.env.MAXFO_VECTORS_FILE
  tmp.defer(() => { if (prior !== undefined) process.env.MAXFO_VECTORS_FILE = prior })
  const webRoot = join(tmp.path, 'web')
  await build({
    root: resolve(import.meta.dirname, '..'), configFile: false, base: './', logLevel: 'error', plugins: [vue()],
    build: { outDir: webRoot, emptyOutDir: false, target: 'es2023' },
  })
  const db = new SqliteStore()
  tmp.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(tmp.path, 'objects') } })
  const desk = new Session(installation(join(tmp.path, 'desk'), 'embedded'), cloud)
  const peer = new Session(installation(join(tmp.path, 'peer'), 'embedded'), cloud)
  tmp.defer(() => desk.close())
  tmp.defer(() => peer.close())
  const account = { username: '三页清单', password: randomUUID() }
  const { data, result } = await desk.call('register', account)
  const scopeId = data.session.accountId
  const memories = [], books = []
  for (const part of '甲乙丙') {
    const note = await desk.call('memory.save', { scopeId, text: part + '册记忆', requestId: randomUUID() })
    memories.push(note.result)
    const source = await desk.call('knowledge.add', { title: part + '册资料', text: '周报核对' + part + '表。' })
    books.push({ scopeId, sourceId: source.result.id, sourceRev: '1' })
  }
  await peer.call('login', account)
  await peer.call('unlock', { recoveryKey: result.recoveryKey })
  const actor = await desk.call('agent.create', { name: '小林', role: '复核', requestId: randomUUID() })
  const actorId = actor.data.agents[0].id
  let disconnect = false
  const tools = ['alpha', 'beta', 'gamma']
  const mcp = await startServer((rpc, response) => {
    if (rpc.method !== 'tools/list') return false
    const index = Number(rpc.params.cursor ?? 0)
    if (disconnect && index === 1) response.destroy()
    else respond(response, rpc, { tools: [description(tools[index])], ...(index < 2 && { nextCursor: String(index + 1) }) })
    return true
  })
  tmp.defer(() => mcp.close())
  await desk.call('mcp.configure', {
    services: [{ id: 'p36', url: mcp.url, serverName: 'fixture', tools, actors: [actorId] }],
  })
  const accountDb = SqliteStore.forAccount(join(tmp.path, 'desk', 'accounts'), scopeId)
  tmp.defer(() => accountDb.close())
  const kb = new KnowledgeManager(accountDb, { authorize: (_, ref) => ref.scopeId === scopeId })
  const accept = (revision, index) => kb.syncPage({
    scopeId, revision, batchId: 'batch-' + revision, index, total: 3, entries: [books[index - 1]],
  })
  const host = await listenHost({ webRoot, open: () => desk, maxSessions: 1 })
  tmp.defer(() => host.close())
  const browser = await launch()
  tmp.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1270, height: 850 }, locale: 'zh-CN' })
  page.setDefaultTimeout(12_000)
  const errors = [], actions = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const request = route.request()
    if (new URL(request.url()).origin !== host.url) {
      errors.push('浏览器试图访问本机工作台以外的地址')
      return route.abort()
    }
    if (request.url() === host.url + '/api') actions.push(request.postDataJSON().action)
    return route.continue()
  })
  await page.goto(host.url)
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
  const see = text => page.getByText(text, { exact: true }).waitFor()
  const poll = () => page.evaluate(() => window.dispatchEvent(new Event('online')))
  const sheet = page.locator('dialog[open]')
  await button('设置').click()
  await button('长期记忆').click()
  await button('修订记录', page.locator('.mf-block').filter({ hasText: '乙册记忆' })).click()
  await sheet.getByText('乙册记忆', { exact: true }).waitFor()
  await peer.call('memory.delete', { ...memories[1], requestId: randomUUID() })
  await poll()
  await sheet.waitFor({ state: 'hidden' })
  assert.equal(await page.getByText('乙册记忆').count(), 0)
  await see('甲册记忆')
  await see('丙册记忆')

  await button('知识库').click()
  assert.equal(accept(1, 1), 'partial')
  await page.getByLabel('检索知识').fill('周报')
  await button('检索').click()
  await see('检索结果 · 3')
  await see('周报核对乙表。')
  kb.invalidate({ ...books[1], operationId: randomUUID(), reason: 'revoked' })
  await poll()
  await page.getByText('周报核对乙表。').waitFor({ state: 'hidden' })
  await see('丙册资料')
  assert.equal(accept(2, 1), 'partial')
  assert.equal(accept(1, 2), 'stale')
  assert.equal(accept(2, 3), 'partial')
  assert.equal(accept(2, 2), 'complete')
  await button('检索').click()
  await see('检索结果 · 2')
  await see('周报核对甲表。')
  await see('周报核对丙表。')
  assert.equal(await page.getByText(/乙册资料|周报核对乙表/).count(), 0)

  await button('工具目录').click()
  await page.getByText('本机只读 MCP 服务', { exact: true }).click()
  await button('刷新目录').click()
  await see('p36 · 可用工具 3 个')
  disconnect = true
  await button('刷新目录').click()
  await see('p36 · 刷新失败，NETWORK')
  assert.equal(await page.getByText('p36 · 可用工具 3 个').count(), 0)
  await button('编辑', page.locator('details').filter({ hasText: '本机只读 MCP 服务' })).click()
  await sheet.getByLabel('只读工具白名单').fill('alpha\ngamma')
  await sheet.getByRole('checkbox', { name: /我已核实/ }).check()
  await button('保存服务', sheet).click()
  await sheet.waitFor({ state: 'hidden' })
  disconnect = false
  await button('刷新目录').click()
  await see('p36 · 可用工具 2 个')
  assert.deepEqual((await desk.call('mcp.list', {})).result[0].tools, ['alpha', 'gamma'])
  assert.equal(actions.filter(action => action === 'memory.history').length, 1)
  assert.equal(actions.filter(action => action === 'knowledge.search').length, 2)
  assert.equal(actions.filter(action => action === 'mcp.refresh').length, 3)
  assert.equal(actions.filter(action => action === 'mcp.configure').length, 1)
  assert.equal(mcp.calls.filter(call => call.method === 'tools/list').length, 8)
  assert.equal(mcp.calls.filter(call => call.method === 'tools/call').length, 0)
  assert.deepEqual(errors, [])
})
