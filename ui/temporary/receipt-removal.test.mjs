/** After npm run build, run node --test ui/temporary/receipt-removal.test.mjs */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { createCloud } from '../../src/cloud/index.ts'
import { installation } from '../../src/host/config.ts'
import { listenHost } from '../../src/host/http.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'

async function launch() {
  if (process.env.MAXFO_TEST_BROWSER) return chromium.launch({ executablePath: process.env.MAXFO_TEST_BROWSER, headless: true })
  const failures = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, headless: true }) } catch (error) { failures.push(error) }
  }
  throw new AggregateError(failures, '请安装 Chrome、Edge 或设置 MAXFO_TEST_BROWSER')
}

test('P17 · 取消后重新核对，只移除所选摘录，重登后同版另一条和原文件仍在', { timeout: 120_000 }, async t => {
  const webRoot = resolve(import.meta.dirname, '../../dist')
  await access(join(webRoot, 'index.html'))
  const dir = createUiTestDirectory(t)
  const db = new SqliteStore()
  dir.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(dir.path, 'objects') } })
  const config = installation(join(dir.path, 'owner'), 'embedded')
  dir.defer(() => config.master.fill(0))
  let session
  const app = await listenHost({ webRoot, maxSessions: 1, open: () => (session = new Session(config, cloud)) })
  dir.defer(() => app.close())
  const browser = await launch()
  dir.defer(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN' })
  page.setDefaultTimeout(15_000)
  const errors = [], actions = []
  const preview = 'control.previewTemporaryRemoval'
  const remove = 'control.removeTemporary'
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== app.url) {
      errors.push(url.origin)
      return route.abort()
    }
    if (url.pathname === '/api') {
      const { action } = request.postDataJSON()
      if (action === preview || action === remove) actions.push(action)
    }
    return route.continue()
  })
  const dialog = page.locator('dialog[open]').last()
  const button = (name, scope = dialog) => scope.getByRole('button', { name, exact: true })
  const click = (name, scope) => button(name, scope).click()
  await page.goto(app.url)
  await button('登录', page).waitFor()

  // Seed the window's own session. All previews and removals go through the actual renderer and HTTP host.
  const call = (action, input = {}) => session.call(action, { requestId: randomUUID(), ...input })
  const credentials = { username: '摘录移除复核', password: randomUUID() }
  const { data } = await call('register', credentials)
  const workspace = await realpath(data.settings.workspace)
  assert.ok(workspace.startsWith(dir.path + sep))
  const path = '各区月报.txt'
  const file = join(workspace, path)
  const lines = ['本月产量', '华北 317', '华南 205', '华东 692']
  const original = Buffer.from(lines.join('\r\n'))
  await writeFile(file, original, { flag: 'wx' })
  const actorId = (await call('agent.create', { name: '小程', role: '核算' })).data.agents[0].id
  const title = '月报核对'
  const conversationId = (await call('create', { kind: 'project', title, agentIds: [actorId] })).data.activeId
  const scope = { conversationId, actorId, taskId: 'draft' }
  await call('project.plan', { conversationId, steps: [{ id: scope.taskId, title: '核对各区产量', assigneeId: actorId }] })
  const deadline = performance.now() + 20_000
  while (true) {
    const state = (await call('state')).data
    const task = state.projects.find(p => p.conversationId === conversationId)?.tasks.find(row => row.id === scope.taskId)
    if (task?.status === 'submitted') break
    assert.ok(task?.status !== 'failed' && performance.now() < deadline, task?.reason || '未收到候选稿')
    await delay(50)
  }
  const capture = async (from, to) => (await call('temporary.capture', { ...scope, path, from, to, confirmed: true })).result
  const target = await capture(2, 3)
  const keep = await capture(4, 4)
  assert.notEqual(target.id, keep.id)
  assert.equal(target.sourceId, keep.sourceId)
  assert.equal(target.version, keep.version)
  await call('open', { conversationId })
  const select = ({ id, version }) => ({ ...scope, id, version })
  const read = async item => (await call('temporary.read', select(item))).result
  const removedText = lines.slice(1, 3).join('\n')
  const row = label => dialog.locator('button.copy').filter({ hasText: label })
  const excerpt = dialog.locator('[aria-label="副本文字"]')
  const consent = dialog.getByRole('checkbox', { name: /确认只移除本任务中第 2–3 行的这条临时副本/ })
  async function openCopies() {
    await page.locator('.list .item').filter({ hasText: title }).click()
    await page.locator('.heading h2').filter({ hasText: title }).waitFor()
    await click('任务', page)
    await page.locator('button.task').filter({ hasText: '核对各区产量' }).click()
    await click('临时副本')
    await row('第 4 行').waitFor()
  }
  async function submit(name, action) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === app.url + '/api' && r.request().postDataJSON().action === action),
      click(name),
    ])
    const { result, error } = await response.json()
    assert.ok(response.ok(), error)
    return { input: response.request().postDataJSON().input, result }
  }
  async function review() {
    const { input, result } = await submit('移除这条临时副本', preview)
    assert.deepEqual(input, select(target))
    const { token, ...plan } = result
    assert.ok(token)
    assert.deepEqual(plan, { id: target.id, version: target.version, sourceId: target.sourceId, from: 2, to: 3 })
    await dialog.getByRole('heading', { name: '核对移除范围' }).waitFor()
    await dialog.getByText('版本 ' + target.version, { exact: true }).waitFor()
    await dialog.getByText(/工作区原文件、其他独立副本/).waitFor()
    await dialog.getByText(/离线设备下次同步/).waitFor()
    assert.equal(await excerpt.textContent(), removedText)
    assert.equal(await consent.isChecked(), false)
    assert.ok(await button('确认移除').isDisabled())
    await consent.check()
    assert.ok(await button('确认移除').isEnabled())
    return token
  }
  async function verifyRemoval() {
    await row('第 4 行').waitFor()
    assert.equal(await row('第 2–3 行').count(), 0)
    assert.equal(await excerpt.count(), 0)
    assert.deepEqual(await read(target), { status: 'deleted' })
    assert.equal((await read(keep)).text, lines[3])
    assert.deepEqual(await readFile(file), original)
    await row('第 4 行').click()
    assert.equal(await excerpt.textContent(), lines[3])
    await dialog.getByRole('spinbutton', { name: '起始行' }).fill('2')
    await click('核对文字范围')
    await dialog.getByText(/缺失或受限的范围为第 2–3 行/).waitFor()
    assert.ok(await button('移除这条临时副本').isDisabled())
    const body = await page.locator('body').textContent()
    assert.ok(!body.includes(lines[1]) && !body.includes(lines[2]))
  }

  await page.reload()
  await openCopies()
  await row('第 2–3 行').click()
  const cancelled = await review()
  await click('取消移除')
  await button('移除这条临时副本').waitFor()
  assert.deepEqual(actions, [preview])
  assert.equal(await excerpt.textContent(), removedText)
  assert.equal((await read(target)).text, removedText)
  assert.equal((await read(keep)).text, lines[3])
  assert.deepEqual(await readFile(file), original)
  const token = await review()
  assert.notEqual(token, cancelled)
  const { input, result } = await submit('确认移除', remove)
  assert.ok(input.requestId)
  assert.deepEqual(input, { ...select(target), confirmed: true, token, requestId: input.requestId })
  assert.deepEqual(result, { removed: true, id: target.id, version: target.version })
  await page.locator('.toast.ok').filter({ hasText: /本机已移除.*离线设备待同步/ }).waitFor()
  await verifyRemoval()

  await click('关闭')
  // The task dialog also has a separate footer close button.
  await dialog.getByLabel('关闭', { exact: true }).click()
  await click('设置', page)
  await click('退出登录', page)
  await click('退出登录')
  await button('登录', page).waitFor()
  await page.reload()
  await page.locator('[name=username]').fill(credentials.username)
  await page.locator('[name=password]').fill(credentials.password)
  await click('登录', page)
  await openCopies()
  await verifyRemoval()
  assert.deepEqual(actions, [preview, preview, remove])
  assert.deepEqual(errors, [])
})
