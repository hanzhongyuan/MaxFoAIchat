// Adapted from ../live-desk/browser.mjs, with optional attachments and per-run case data.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { checkReply } from '../model-reply.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const save = (dir, name, value) => writeFileSync(join(dir, name), Buffer.isBuffer(value) ? value :
  JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const click = (scope, name) => button(scope, name).click()

async function launch() {
  const args = ['--disable-background-networking', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  const executablePath = process.env.MAXFO_TEST_BROWSER
  if (executablePath) return chromium.launch({ executablePath, args, headless: true })
  const errors = []
  for (const channel of ['chrome', 'msedge', undefined]) {
    try { return await chromium.launch({ channel, args, headless: true }) }
    catch (error) { errors.push(error) }
  }
  throw new AggregateError(errors, '没有可用的本机 Chromium 浏览器')
}

// Observe only replies to real UI commands. Never replay a request or archive the login response.
const actionOf = res => res.url().endsWith('/api') && res.request().postDataJSON().action
async function submit(page, scope, label, action) {
  const [res] = await Promise.all([page.waitForResponse(r => actionOf(r) === action), click(scope, label)])
  assert.ok(res.ok(), action + ' 未成功')
  return (await res.json()).data
}

async function sendTurn(page, task, actor, room, timeout) {
  await page.getByLabel('输入消息').fill(task.text)
  if (task.file) {
    await page.locator('.compose input[type=file]').setInputFiles({
      name: task.file, mimeType: 'text/csv', buffer: Buffer.from(task.csv),
    })
    await button(page, '移除附件').waitFor()
  } else assert.equal(await button(page, '移除附件').count(), 0)
  let state = await submit(page, page, '发送', 'send')
  const source = state.messages.find(m => m.mine && m.text === task.text)
  assert.ok(source?.status === 'sent' && source.conversationId === room.id)
  if (task.file) {
    assert.ok(source.attachment?.id)
    assert.equal(source.attachment.name, task.file)
    assert.equal(source.attachment.size, Buffer.byteLength(task.csv))
  } else assert.ok(!source.attachment)
  const settled = data => data.notice || data.messages.some(m => m.status === 'failed' ||
    (m.replyTo === source.id && m.status === 'sent'))
  if (!settled(state)) {
    const response = await page.waitForResponse(async res => actionOf(res) === 'state' &&
      (!res.ok() || settled((await res.json()).data)), { timeout })
    assert.ok(response.ok(), '刷新协作台失败')
    state = (await response.json()).data
  }
  assert.ok(!state.notice, state.notice)
  assert.ok(!state.outbox.length && !state.projects.length && !state.todos.length, '出现非预期的待发或派工')
  const replies = state.messages.filter(m => m.replyTo === source.id)
  assert.equal(replies.length, 1)
  const [reply] = replies
  assert.ok(reply.status === 'sent' && reply.conversationId === room.id && reply.agentId === actor.id &&
    !reply.mine && reply.seq > source.seq && reply.text.trim())
  return { sourceId: source.id, attachmentId: source.attachment?.id, replyId: reply.id, reply: reply.text }
}

async function checkFeed(page, turns, name, tasks) {
  const rows = page.getByRole('log').locator('article')
  await rows.nth(turns.length * 2 - 1).locator('.quote').waitFor()
  assert.equal(await rows.count(), turns.length * 2)
  assert.equal(await rows.locator('.status').count(), 0)
  for (const [i, turn] of turns.entries()) {
    const user = rows.nth(2 * i), reply = rows.nth(2 * i + 1)
    assert.equal(await user.locator('.bubble > p').textContent(), tasks[i].text)
    assert.deepEqual(await user.locator('.file strong').allTextContents(), tasks[i].file ? [tasks[i].file] : [])
    assert.equal(await reply.locator('.by strong').textContent(), name)
    assert.ok((await reply.locator('.quote').textContent()).endsWith(tasks[i].text))
    await checkReply(reply, turn.reply)
  }
}

export async function runBrowser({ baseUrl, account, outputDir, timeoutMs = 1_800_000 }, tasks) {
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/u)
  const browser = await launch()
  try {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1380, height: 860 },
      serviceWorkers: 'block', acceptDownloads: false })
    const errors = [], shots = {}
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin === baseUrl || ['data:', 'blob:'].includes(url.protocol)) return route.continue()
      errors.push('拦截外部请求')
      return route.abort()
    })
    await context.routeWebSocket('**/*', socket => { errors.push('拦截 WebSocket'); return socket.close() })
    const page = await context.newPage()
    page.setDefaultTimeout(25_000)
    page.on('pageerror', e => errors.push(e.name))
    page.on('response', res => { if (!res.ok() && res.url().endsWith('/api')) errors.push(res.status()) })
    async function shot(name) {
      assert.equal(await page.locator('.secret, .mf-secret, input[type=password], .auth-form, dialog[open]').count(), 0)
      await page.mouse.move(1, 1)
      const png = await page.screenshot({ animations: 'disabled' })
      save(outputDir, name, png)
      shots[name] = digest(png)
    }
    await page.goto(baseUrl)
    await page.locator('[name=username]').fill(account.username)
    await page.locator('[name=password]').fill(account.password)
    await click(page, '登录')
    await click(page, '新建')
    await click(page.locator('.menu'), '创建智能体')
    const dialog = page.locator('dialog[open]')
    await dialog.locator('select').selectOption('assistant')
    const desk = await submit(page, dialog, '创建', 'agent.create')
    const room = desk.conversations.find(c => c.id === desk.activeId)
    const actor = desk.agents.find(a => a.id === room?.agentIds[0])
    assert.ok(desk.conversations.length === 1 && desk.agents.length === 1 && !desk.messages.length)
    assert.ok(room?.kind === 'ai' && room.memberIds.length === 1 && room.agentIds.length === 1 &&
      actor?.templateId === 'assistant' && !actor.shared && actor.ownerId === desk.session.accountId)
    assert.equal(desk.settings.model.provider, 'local')
    assert.equal(desk.settings.model.model, '本次会话代答')
    assert.match(desk.settings.model.endpoint, /^http:\/\/127\.0\.0\.1:1\/[a-f0-9-]{36}\/v1$/u)
    await page.locator('.heading h2').filter({ hasText: actor.name }).waitFor()
    assert.equal((await page.locator('.model-tag').innerText()).trim(), desk.settings.model.model)
    const turns = []
    for (const [i, task] of tasks.entries()) {
      const turn = await sendTurn(page, task, actor, room, timeoutMs)
      turns.push({ ...turn, lastRequest: readdirSync(join(outputDir, 'captured')).length })
      await checkFeed(page, turns, actor.name, tasks)
      const overflow = await page.getByRole('log').evaluate(el => el.scrollHeight - el.clientHeight)
      if (overflow > 0) await page.setViewportSize({ width: 1380, height: Math.min(2200, page.viewportSize().height + overflow + 18) })
      await shot('turn-' + (i + 1) + '.png')
      save(outputDir, 'observed-' + (i + 1) + '.json', { turn: turns[i], shots: { ...shots } })
    }
    await page.reload()
    await page.locator('.list .item').filter({ hasText: actor.name }).click()
    await checkFeed(page, turns, actor.name, tasks)
    await shot('reloaded.png')
    // Chromium discards downloads. The HTTP response must match the original upload byte for byte.
    for (const [i, turn] of turns.entries()) {
      if (!tasks[i].file) continue
      const [response] = await Promise.all([
        page.waitForResponse(r => actionOf(r) === 'attachment.download'),
        page.getByRole('log').locator('article').nth(i * 2).locator('.file').click(),
      ])
      assert.ok(response.ok())
      assert.equal(response.request().postDataJSON().input.id, turn.attachmentId)
      const { result, data } = await response.json()
      assert.deepEqual(data.messages.map(m => m.id), turns.flatMap(t => [t.sourceId, t.replyId]))
      const contents = Buffer.from(result.base64, 'base64')
      assert.deepEqual(contents, Buffer.from(tasks[i].csv))
      turn.downloadDigest = digest(contents)
    }
    await click(page, '设置')
    await click(page, '工作记录')
    const table = page.getByRole('table', { name: '操作摘要' })
    await table.waitFor()
    const records = await table.locator('tbody tr').evaluateAll(rows => rows.map(row => [...row.cells].slice(3).map(c => c.innerText)))
    assert.deepEqual(records.filter(r => r[1] === '智能体答复'), turns.map(() => [actor.name, '智能体答复', '完成']))
    await shot('activity.png')
    assert.deepEqual(errors, [])
    save(outputDir, 'browser.json', { conversationId: room.id, agentId: actor.id, turns, records, shots,
      version: browser.version(), reloaded: true, errors })
  } finally { await browser.close() }
}
