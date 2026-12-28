/** npm run build, then node --test ui/checks/duplicate-review.test.mjs */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from './test-directory.mjs'
import { addLocalProfile, roleEffort, roleModel, saveRoles } from './model-settings.mjs'

async function launch() {
  const executablePath = process.env.MAXFO_TEST_BROWSER
  const errors = []
  for (const channel of executablePath ? [undefined] : ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, executablePath, headless: true }) }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

test('项目任务面板 · 启用审查后须确认本群，取消和重按均不重复调用', { timeout: 90000 }, async t => {
  const temp = createUiTestDirectory(t)
  const db = new SqliteStore()
  temp.defer(() => db.close())
  const install = installation(temp.path, 'embedded')
  const requests = [], endpoints = [], commands = [], errors = []
  const sent = Promise.withResolvers(), answer = Promise.withResolvers()
  install.modelPort = { fetch: async (url, init) => {
    const packet = JSON.parse(init.body)
    endpoints.push(String(url))
    requests.push(packet)
    sent.resolve()
    await answer.promise
    const content = JSON.stringify({ suspects: ['stock-0', 'stock-1'], reason: '范围和交付要求相同' })
    return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  } }
  const session = new Session(install, createCloud(db))
  temp.defer(async () => { answer.resolve(); await session.close() })
  const call = (action, input) => session.call(action, { requestId: randomUUID(), ...input })
  await call('register', { username: 'duplicateui', password: randomUUID() })
  const agent = await call('agent.create', { name: '小满', role: '仓库盘点' })
  const assigneeId = agent.data.agents[0].id
  const room = await call('create', { kind: 'project', title: '文具领用单复核', agentIds: [assigneeId] })
  const conversationId = room.data.activeId
  await call('project.plan', { conversationId, steps: [
    { id: 'source', title: '提供盘点依据', assigneeId },
    ...Array.from({ length: 11 }, (_, i) => ({ id: 'stock-' + i, title: '汇总蓝笔数量', assigneeId, dependsOn: ['source'] })),
  ] })

  const browser = await launch()
  temp.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1320, height: 840 }, locale: 'zh-CN', serviceWorkers: 'block' })
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => errors.push(error.message))
  const dist = resolve(import.meta.dirname, '../../dist')
  await page.route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== 'http://localhost') return route.abort()
    if (req.method() === 'GET') return route.fulfill({ path: join(dist, url.pathname.slice(1) || 'index.html') })
    if (url.pathname !== '/api') return route.abort()
    const { action, input } = req.postDataJSON()
    if (action === 'project.reviewDuplicates') commands.push(input)
    try { return route.fulfill({ json: await session.call(action, input) }) }
    catch (e) { return route.fulfill({ status: 400, json: { error: e.message } }) }
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog', { name: '检查重复任务' })
  const open = async () => {
    await page.goto('http://localhost/')
    await button('任务').click()
    await button('检查重复任务').click()
    await dialog.getByText(/文具领用单复核.*超过 10 项/).waitFor()
  }
  await open()
  assert.equal(await button('确认检查').count(), 0)
  await button('前往模型设置').click()
  await roleModel(page, '任务审查').waitFor()
  await button('管理模型').click()
  await addLocalProfile(page, 'http://127.0.0.1:11434/v1', 'local-default')
  await addLocalProfile(page, 'http://127.0.0.1:11435/v1', 'local-review')
  await button('分配岗位').click()
  await roleModel(page, '日常对话').selectOption({label:'local-default'})
  await roleModel(page, '任务审查').selectOption({label:'local-review'})
  await roleEffort(page, '任务审查').selectOption('high')
  await page.getByText(/超过 10 项.*工作记录.*检查重复任务/).waitFor()
  await page.getByText(/10 分钟.*尚未派工.*群主公开的问题和补充.*模型.*群内追问/).waitFor()
  await saveRoles(page)
  await open()
  await dialog.getByText(/原始要求.*验收要求.*本机审查模型「local-review」/).waitFor()
  await dialog.getByText(/工作记录.*不会发到群里.*按原计划执行/).waitFor()
  await button('取消').click()
  assert.deepEqual([commands.length, requests.length], [0, 0])
  await button('检查重复任务').click()
  await button('确认检查').evaluate(el => { el.click(); el.click() })
  await sent.promise
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(commands.length, 1)
  assert.ok(commands[0].requestId)
  assert.deepEqual(commands[0], { conversationId, requestId: commands[0].requestId, confirmed: true })
  await button('检查重复任务').click()
  await button('确认检查').click()
  await page.getByText('检查仍在进行中，未重复提交。').waitFor()
  answer.resolve()
  assert.equal(requests.length, 1)
  assert.deepEqual(endpoints,['http://127.0.0.1:11435/v1/chat/completions'])
  assert.equal(requests[0].model, 'local-review')
  assert.equal(requests[0].reasoning_effort, 'high')
  assert.equal(JSON.parse(requests[0].messages[1].content).items.length, 11)
  assert.deepEqual(errors, [])
})
