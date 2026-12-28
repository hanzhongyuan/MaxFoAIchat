// Build the UI first. Run with Node 24 and a separate respondent for this run's requests.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { checkReply } from '../model-reply.mjs'
import { createTextStats, lookupDefinition } from '../../../src/harness/tools/index.ts'

const filename = '晨桥书店发货单.csv'
const header = '订单号,分馆,订购册数,已发册数,付款状态,处理状态'
const tasks = [
  {
    text: '晨桥书店要做发货预览。只算已付且正常的订单，待发册数为订购减已发。按附件生成标签「晨桥|东X|南X|北X|共X册」，X 填各馆待发数和总数，零也要写。请调用本机统计工具测一次标签原文的字符数和 UTF-8 字节数，最多 32 字节可用。只回两行，首行是标签原文，次行按「X 字符，X 字节，可用」填，超过上限就把可用改为超限。不加引号，不写文件或外发。',
    csv: [header, 'A01,东馆,34,12,已付,正常', 'A02,南馆,19,4,已付,正常', 'A03,东馆,15,0,未付,正常',
      'A04,南馆,10,0,已付,暂停', 'A05,东馆,18,18,已付,正常', 'A06,东馆,16,5,已付,正常', 'A07,北馆,9,3,已付,正常'].join('\n'),
    label: '晨桥|东33|南15|北6|共54册',
  },
  {
    text: '订单有更正，改用刚上传的同名新版，旧表作废。沿用刚才的规则和格式重算，重新用本机工具测量新标签。另加第三行「较上版增加 X 册」或「较上版减少 X 册」，比较两版待发总数。仍然只做预览。',
    csv: [header, 'A01,东馆,134,12,已付,正常', 'A02,南馆,17,4,已付,正常', 'A03,东馆,15,0,已付,正常',
      'A04,南馆,10,0,已付,正常', 'A05,东馆,18,18,已付,正常', 'A06,东馆,16,10,已付,正常', 'A07,北馆,9,3,已付,暂停'].join('\n'),
    label: '晨桥|东143|南23|北0|共166册', change: '较上版增加 112 册',
  },
]

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const save = (dir, name, value) => writeFileSync(join(dir, name), Buffer.isBuffer(value) ? value :
  JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
const read = (dir, name) => JSON.parse(readFileSync(join(dir, name), 'utf8'))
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
  await page.locator('.compose input[type=file]').setInputFiles({
    name: filename, mimeType: 'text/csv', buffer: Buffer.from(task.csv),
  })
  await button(page, '移除附件').waitFor()
  let state = await submit(page, page, '发送', 'send')
  const source = state.messages.find(m => m.mine && m.text === task.text)
  assert.ok(source?.status === 'sent' && source.conversationId === room.id && source.attachment?.id)
  assert.equal(source.attachment.name, filename)
  assert.equal(source.attachment.size, Buffer.byteLength(task.csv))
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
  return { sourceId: source.id, attachmentId: source.attachment.id, replyId: reply.id, reply: reply.text }
}

async function checkFeed(page, turns, name) {
  const rows = page.getByRole('log').locator('article')
  await rows.nth(turns.length * 2 - 1).locator('.quote').waitFor()
  assert.equal(await rows.count(), turns.length * 2)
  assert.equal(await rows.locator('.status').count(), 0)
  for (const [i, turn] of turns.entries()) {
    const user = rows.nth(2 * i), reply = rows.nth(2 * i + 1)
    assert.equal(await user.locator('.bubble > p').textContent(), tasks[i].text)
    assert.equal(await user.locator('.file strong').textContent(), filename)
    assert.equal(await reply.locator('.by strong').textContent(), name)
    assert.ok((await reply.locator('.quote').textContent()).endsWith(tasks[i].text))
    await checkReply(reply, turn.reply)
  }
}

export async function runBrowser({ baseUrl, account, outputDir, timeoutMs = 1_800_000 }) {
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/u)
  save(outputDir, 'scenario.json', { filename, tasks, driver: digest(readFileSync(import.meta.filename)) })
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
      await checkFeed(page, turns, actor.name)
      const overflow = await page.getByRole('log').evaluate(el => el.scrollHeight - el.clientHeight)
      if (overflow > 0) await page.setViewportSize({ width: 1380, height: Math.min(2200, page.viewportSize().height + overflow + 18) })
      await shot('turn-' + (i + 1) + '.png')
    }
    await page.reload()
    await page.locator('.list .item').filter({ hasText: actor.name }).click()
    await checkFeed(page, turns, actor.name)
    // The host returns both versions to the UI, while Chromium discards the downloads.
    for (const [i, turn] of turns.entries()) {
      const [response] = await Promise.all([
        page.waitForResponse(r => actionOf(r) === 'attachment.download'),
        page.getByRole('log').locator('article.mine .file').nth(i).click(),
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
    save(outputDir, 'browser.json', { conversationId: room.id, agentId: actor.id, turns, records, shots, reloaded: true, errors })
  } finally { await browser.close() }
}

function checkReceipts(dir, i, turn, previous, transmissions) {
  const task = tasks[i], stats = createTextStats()
  const measurements = [], proposals = []
  for (let n = (previous?.lastRequest ?? 0) + 1; n <= turn.lastRequest; n++) {
    const name = String(n).padStart(2, '0') + '.json'
    const request = readFileSync(join(dir, 'requests', name))
    const answer = readFileSync(join(dir, 'answers', name))
    const receipt = read(dir, join('captured', name))
    assert.equal(receipt.requestDigest, digest(request))
    assert.equal(receipt.answerDigest, digest(answer))
    assert.ok(receipt.transmission && !transmissions.has(receipt.transmission))
    transmissions.add(receipt.transmission)
    const { messages, tools } = JSON.parse(request)
    const source = messages.filter(m => m.role === 'user' && m.content.includes('attachment-' + turn.attachmentId + '@'))
    assert.equal(source.length, 1)
    assert.ok(source[0].content.includes(filename) && source[0].content.endsWith(task.csv))
    assert.ok(!messages.some(m => m.content?.includes(tasks[1 - i].csv)))
    const current = messages.findIndex(m => m.role === 'user' && m.content === task.text)
    assert.ok(current >= 0)
    if (previous) {
      const original = messages.findIndex(m => m.role === 'user' && m.content === tasks[0].text)
      const reply = messages.findIndex(m => m.role === 'assistant' && m.content === previous.reply)
      assert.ok(original >= 0 && original < reply && reply < current, '缺少上一轮实际对话')
    }
    // Each subsequent model request must contain the proposals it received and the product's actual receipts.
    assert.deepEqual(messages.flatMap(m => m.tool_calls ?? []), proposals)
    const { message, finish_reason } = receipt.response.choices[0]
    if (n === turn.lastRequest) {
      assert.equal(finish_reason, 'stop')
      assert.deepEqual(JSON.parse(answer), { answer: message.content })
      assert.equal(message.content.trim(), turn.reply.trim())
      for (const call of proposals) {
        const results = messages.filter(m => m.role === 'tool' && m.tool_call_id === call.id)
        assert.equal(results.length, 1)
        const result = JSON.parse(results[0].content)
        assert.equal(result.status, 'succeeded')
        if (call.function.name === lookupDefinition.name) continue
        assert.equal(call.function.name, stats.name)
        assert.deepEqual(JSON.parse(call.function.arguments), { text: task.label })
        measurements.push(result.output)
      }
    } else {
      assert.equal(finish_reason, 'tool_calls')
      const calls = message.tool_calls.map(c => ({ name: c.function.name, args: JSON.parse(c.function.arguments) }))
      assert.deepEqual(JSON.parse(answer), { calls })
      for (const call of calls) assert.ok(tools.some(t => t.function.name === call.name), '调用前未加载工具定义')
      proposals.push(...message.tool_calls)
    }
  }
  assert.equal(new Set(proposals.map(c => c.id)).size, proposals.length)
  assert.deepEqual(measurements, [{ characters: Array.from(task.label).length, bytes: Buffer.byteLength(task.label), lines: 1 }])
  return proposals.map(c => c.function.name)
}

export function verify(dir) {
  const scenario = read(dir, 'scenario.json')
  assert.deepEqual({ filename: scenario.filename, tasks: scenario.tasks }, { filename, tasks })
  const { turns, reloaded, errors, shots, records } = read(dir, 'browser.json')
  assert.ok(reloaded && !errors.length && turns.length === 2)
  assert.equal(records.filter(r => r[1] === '智能体答复' && r[2] === '完成').length, 2)
  for (const name of ['turn-1.png', 'turn-2.png', 'activity.png']) {
    assert.equal(digest(readFileSync(join(dir, name))), shots[name], name + ' 与留档不一致')
  }
  for (const field of ['attachmentId', 'sourceId', 'replyId']) assert.notEqual(turns[0][field], turns[1][field])
  const transmissions = new Set()
  const results = turns.map((turn, i) => {
    assert.equal(turn.downloadDigest, digest(tasks[i].csv))
    const { label, change } = tasks[i]
    const bytes = Buffer.byteLength(label)
    const expected = [label, Array.from(label).length + ' 字符，' + bytes + ' 字节，' + (bytes <= 32 ? '可用' : '超限')]
    if (change) expected.push(change)
    const business = turn.reply.trim().replaceAll('\r\n', '\n') === expected.join('\n')
    try {
      const tools = checkReceipts(dir, i, turn, turns[i - 1], transmissions)
      return { business, expected, tools, receipts: true }
    } catch (error) {
      return { business, expected, receipts: false, reason: error.message }
    }
  })
  const complete = ['requests', 'answers', 'captured'].every(part =>
    readdirSync(join(dir, part)).length === turns.at(-1).lastRequest)
  return { results, complete, passed: complete && results.every(r => r.business && r.receipts) }
}

if (import.meta.main) {
  let score
  if (process.argv[2] === '--verify') score = verify(process.argv[3])
  else {
    const { startDesk } = await import('./serve.ts')
    const desk = await startDesk({ createAgent: false })
    try {
      console.log('本轮浏览器演练目录', desk.outputDir)
      await runBrowser(desk)
      score = verify(desk.outputDir)
      save(desk.outputDir, 'score.json', score)
    } finally { await desk.close() }
  }
  console.log(JSON.stringify(score, null, 2))
  if (!score.passed) process.exitCode = 1
}
