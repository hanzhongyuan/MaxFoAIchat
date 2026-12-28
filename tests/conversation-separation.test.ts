import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Page } from 'playwright-core'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { listenHost } from '../src/host/http.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, MemoryView, Message } from '../src/shared/api.ts'

delete process.env.MAXFO_VECTORS_FILE

const common = '青簿年报的封面统一用横排'
const receipt = { direct: '白鹭回执', ai: '青藤回执', agent: '飞鱼回执' }
const personal = '青簿年报的封面我偏好靛蓝色'
const published = '青簿年报的封面请标注归档年份'
const task = '核对青簿年报的封面要求'
const browserEnabled = process.env.MAXFO_T62_BROWSER === '1'

function fixture(t: TestContext) {
  // Keep all three originals on one local calendar date, even during a midnight run.
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 27, 12).getTime() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 't62-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const sessions: Session[] = []
  t.after(async () => {
    for (const session of sessions) await session.close()
    db.close()
    dir.remove()
  })

  async function register(username: string, answer: string) {
    const config = installation(join(realpathSync.native(dir.path), username), 'embedded')
    const chats: string[] = [], extractions: string[] = []
    // Only model output is scripted. The host builds and authorizes every request.
    config.modelPort = { fetch: async (url, init) => {
      assert.equal(String(url), 'http://127.0.0.1:11434/v1/chat/completions')
      const body = JSON.parse(String(init?.body))
      let content = answer
      if (body.model === 't62-memory') {
        const { original, support } = JSON.parse(body.messages.at(-1).content)
        assert.deepEqual(support, [])
        extractions.push(original.text)
        content = JSON.stringify({ claims: [{ quote: original.text, topic: '封面', kind: 'preference' }] })
      } else {
        assert.equal(body.model, 't62-chat')
        const prompt = JSON.stringify(body.messages)
        chats.push(prompt)
        if (prompt.includes(task)) content = '已核对群内归档要求'
      }
      return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
    } }
    const session = new Session(config, cloud)
    sessions.push(session)
    const call = (action: string, input: Input = {}) => session.call(action, input)
    const state = async (action = 'state', input: Input = {}) => (await call(action, input)).data
    const registered = await state('register', { username, password: randomUUID() })
    const id = registered.session!.accountId
    await state('settings.save', { settings: { ...registered.settings, model: {
      ...registered.settings!.model, provider: 'local', model: 't62-chat', roles: ['chat', 'memory'],
      overrides: { memory: { model: 't62-memory', effort: 'default' } },
    } } })
    const open = (conversationId: string) => state('open', { conversationId })
    const send = async (conversationId: string, text: string, options: Input = {}) => {
      await open(conversationId)
      const data = await state('send', { conversationId, text, requestId: randomUUID(), ...options })
      const msg = data.messages.find(m => m.text === text && m.status === 'sent')
      assert.ok(msg && msg.conversationId === conversationId && msg.senderId === id)
      return msg
    }
    const extract = (msg: Message, scopeId = id, conversationId = msg.conversationId) =>
      call('memory.extract', { scopeId, conversationId, messageId: msg.id })
    return { username, id, call, state, open, send, extract, chats, extractions }
  }
  return register
}
type Desk = Awaited<ReturnType<ReturnType<typeof fixture>>>

async function reply(desk: Desk, source: Message, agentId: string) {
  const end = performance.now() + 12_000
  do {
    const state = await desk.open(source.conversationId)
    const answer = state.messages.find(m => m.status === 'sent' && m.replyTo === source.id)
    if (answer) {
      assert.equal(answer.agentId, agentId)
      return answer
    }
    await delay(30)
  } while (performance.now() < end)
  assert.fail('未收到同一会话内的智能体回复')
}

async function invisible(desk: Desk, msg: Message) {
  const conversationId = msg.conversationId
  const state = await desk.state()
  assert.ok(!state.conversations.some(c => c.id === conversationId))
  assert.ok(!JSON.stringify(state).includes(msg.id))
  await assert.rejects(desk.open(conversationId), /可见范围/)
  await assert.rejects(desk.call('history.page', { conversationId, beforeSeq: 3 }), /可见范围/)
  await assert.rejects(desk.extract(msg), /可见范围/)
}

// Optional renderer pass uses the same signed-in Session and the normal /api projection.
// Node-only CI does not require a prebuilt dist directory or an installed browser.
async function desktopUI(desk: Desk, run: (page: Page) => Promise<void>) {
  const { chromium } = await import('playwright-core')
  const browser = await chromium.launch(process.env.MAXFO_TEST_BROWSER
    ? { executablePath: process.env.MAXFO_TEST_BROWSER } : { channel: 'chrome' })
  try {
    const secret = randomUUID()
    const host = await listenHost({ secret, maxSessions: 1, open: () => ({
      call: (action, input) => desk.call(action, input), close() { /* fixture owns the session */ },
    }) })
    try {
      const page = await browser.newPage({ extraHTTPHeaders: { 'x-maxfo-secret': secret } })
      page.setDefaultTimeout(10_000)
      await page.route('**/*', route => new URL(route.request().url()).origin === host.url
        ? route.continue() : route.abort())
      await page.goto(host.url)
      await run(page)
      await page.close()
    } finally { await host.close() }
  } finally { await browser.close() }
}

async function searchUI(owner: Desk, member: Desk) {
  const tabs = { direct: '真人', ai: 'AI', agent: 'AI 互聊' }
  for (const desk of [owner, member]) await desktopUI(desk, async page => {
    const search = page.getByLabel('搜索会话')
    const row = page.locator('.list .item')
    const find = async (text: string, expected: number) => {
      await page.getByLabel('消息关键词').fill(text)
      assert.equal(await page.locator('.find .m-muted').innerText(), expected + '/' + expected, text)
    }
    for (const kind of ['direct', 'ai', 'agent'] as const) {
      const marker = receipt[kind]
      if (desk === owner) await page.getByRole('button', { name: tabs[kind], exact: true }).click()
      await search.fill(marker)
      if (desk === member) {
        await page.getByText('没有匹配的会话', { exact: true }).waitFor()
        assert.equal(await row.count(), 0)
        continue
      }
      await row.filter({ hasText: marker }).click()
      await page.locator('.post p').filter({ hasText: marker }).waitFor()
      assert.equal(await row.count(), 1)
      assert.deepEqual(await page.locator('.post .quote').allTextContents(),
        [(kind === 'agent' ? '小程' : owner.username) + ' · ' + common])
      await page.getByLabel('查找消息').click()
      await find(common, 1)
      for (const other of Object.values(receipt)) await find(other, Number(other === marker))
      await find(published, 0)
    }
    await page.getByRole('button', { name: '群聊', exact: true }).click()
    await search.fill(published)
    await row.filter({ hasText: published }).click()
    await page.locator('.post p').filter({ hasText: published }).waitFor()
    await page.getByLabel('查找消息').click()
    await find(published, 1)
    for (const text of [common, ...Object.values(receipt)]) await find(text, 0)
  })
}

test('T62 · 同日同项目的真人私聊、人机私聊和 AI 互聊按原会话检索、引用和提炼', async t => {
  const register = fixture(t)
  const owner = await register('主编', receipt.ai)
  const peer = await register('校对', receipt.agent)
  const member = await register('审阅', '旁听回执')
  for (const other of [peer, member]) {
    await owner.call('friend.request', { username: other.username })
    const request = (await other.state()).requests.find(r => r.from.accountId === owner.id)!
    await other.call('friend.respond', { requestId: request.id, accept: true })
  }
  const a = await owner.state('agent.create', { name: '小程', shared: true })
  const b = await peer.state('agent.create', { name: '小林', shared: true })
  const ai = a.activeId!, local = a.agents.find(x => x.ownerId === owner.id)!.id
  const remote = b.agents.find(x => x.ownerId === peer.id)!.id
  const create = async (input: Input) => (await owner.state('create', input)).activeId!
  const project = await create({ kind: 'project', title: '青簿年报', memberIds: [peer.id, member.id], agentIds: [local] })
  const direct = await create({ kind: 'direct', memberIds: [peer.id] })
  const pair = { kind: 'agent', agentIds: [local, remote] }
  await owner.call('agent.link', { fromAgentId: local, toAgentId: remote })
  const link = (await peer.state()).links.find(l => l.fromAgentId === local && l.toAgentId === remote)!
  await assert.rejects(create(pair), /授权/)
  await peer.call('agent.respond', { id: link.id, accept: true })
  const agent = await create(pair)
  assert.equal(new Set([project, direct, ai, agent]).size, 4)

  const group = await member.send(project, published)
  const human = await owner.send(direct, common)
  const friendReply = await peer.send(direct, receipt.direct, { replyTo: human.id })
  assert.deepEqual([owner.chats, peer.chats, member.chats], [[], [], []])
  const question = await owner.send(ai, common)
  const personalReply = await reply(owner, question, local)
  const mutual = await owner.send(agent, common)
  const mutualReply = await reply(peer, mutual, remote)
  const originals = { direct: human, ai: question, agent: mutual }
  assert.equal(new Set(Object.values(originals).map(m => m.id)).size, 3)
  assert.deepEqual([human.agentId, question.agentId, mutual.agentId], [undefined, undefined, local])
  assert.equal(mutualReply.senderId, peer.id)
  assert.equal(personalReply.senderId, owner.id)
  assert.deepEqual([owner.chats.length, peer.chats.length, member.chats.length], [1, 1, 0])
  for (const prompt of [...owner.chats, ...peer.chats]) {
    assert.ok(prompt.includes(common))
    for (const other of [published, ...Object.values(receipt)]) assert.ok(!prompt.includes(other))
  }

  await t.test('首屏、早期消息页、预览和同路引用都保留原始消息号及发送身份', async () => {
    for (const kind of ['direct', 'ai', 'agent'] as const) {
      const source = originals[kind], conversationId = source.conversationId
      const expected = receipt[kind]
      for (const desk of kind === 'ai' ? [owner] : [owner, peer]) {
        const data = await desk.open(conversationId)
        const room = data.conversations.find(c => c.id === conversationId)!
        assert.deepEqual([room.kind, room.lastText], [kind, expected])
        const page = await desk.call('history.page', { conversationId, beforeSeq: 3 })
        for (const rows of [data.messages, (page.result as { messages: Message[] }).messages]) {
          assert.deepEqual(rows.map(m => m.conversationId), [conversationId, conversationId])
          assert.deepEqual(rows.map(m => m.text), [common, expected])
          assert.deepEqual([rows[0].id, rows[0].agentId, rows[1].replyTo], [source.id, source.agentId, source.id])
        }
      }
      await invisible(member, source)
    }
    await invisible(peer, question)
    const data = await member.open(project)
    assert.deepEqual(data.messages.map(m => m.text), [published])
    for (const text of [common, ...Object.values(receipt)]) assert.ok(!JSON.stringify(data).includes(text))
  })

  if (browserEnabled) {
    await t.test('桌面界面逐路查找预览、正文和引用，普通项目成员只查到群消息', () => searchUI(owner, member))
  }

  await t.test('跨路回复和引用被拒，明确批准后只转入本人摘要', async () => {
    for (const source of Object.values(originals)) {
      for (const conversationId of [direct, ai, agent, project]) {
        if (source.conversationId === conversationId) continue
        const requestId = randomUUID()
        await assert.rejects(owner.call('send', { conversationId, text: '跨路引用', replyTo: source.id, requestId }),
          /CHAT_REPLY_FORBIDDEN/)
        await owner.call('outbox.delete', { id: requestId })
      }
      await assert.rejects(owner.call('project.proposeGoal', {
        conversationId: project, messageId: source.id, requestId: randomUUID(),
      }), /没有找到可核对的群内发言/)
    }
    const summary = '只确认封面已讨论'
    const forward = (msg: Message, confirmDisclosure: boolean) => owner.call('forward', {
      conversationId: project, sourceConversationId: msg.conversationId, sourceMessageId: msg.id,
      sourceSeq: msg.seq, summary, confirmDisclosure, requestId: randomUUID(),
    })
    await assert.rejects(forward(human, false), /确认允许/)
    for (const msg of [friendReply, mutual, personalReply]) await assert.rejects(forward(msg, true), /本人以真人身份/)
    await forward(human, true)
    const data = await member.open(project)
    assert.deepEqual(data.messages.map(m => m.text), [published, summary])
    const copy = data.messages[1]
    assert.ok(copy.forwarded && !copy.replyTo && !copy.agentId)
    for (const value of [direct, human.id, common, receipt.direct]) assert.ok(!JSON.stringify(data).includes(value))
    await assert.rejects(owner.extract(copy, project), /真人原消息/)
    assert.deepEqual((await owner.state()).outbox, [])
  })

  await t.test('跨路原文、他人私聊和 AI 发言不能提炼，本人两路同文分别处理', async () => {
    for (const msg of Object.values(originals)) {
      await assert.rejects(owner.extract(msg, project), /范围/)
      await assert.rejects(owner.extract(msg, project, project), /真人原消息/)
    }
    await assert.rejects(owner.extract(human, owner.id, ai), /真人原消息/)
    await assert.rejects(owner.extract(question, owner.id, direct), /真人原消息/)
    for (const msg of [friendReply, personalReply, mutual, mutualReply]) {
      await assert.rejects(owner.extract(msg), /真人原消息/)
    }
    await assert.rejects(peer.extract(human), /真人原消息/)
    assert.deepEqual([owner.extractions, peer.extractions, member.extractions], [[], [], []])
    // Rejecting a suggestion in one room must not suppress the identical text in another.
    const rejected = new Set<string>()
    for (const msg of [question, human]) {
      const rows = (await owner.extract(msg)).result as MemoryView[]
      assert.deepEqual(rows.map(m => [m.text, m.scopeId, m.confirmed]), [[common, owner.id, false]])
      const { id, scopeId, version } = rows[0]
      rejected.add(id)
      await owner.call('memory.delete', { id, scopeId, version })
      assert.deepEqual((await owner.extract(msg)).result, [])
    }
    assert.equal(rejected.size, 2)
    assert.deepEqual(owner.extractions, [common, common, common, common])
    assert.deepEqual((await owner.state()).memories, [])
  })

  await t.test('个人记忆与项目记忆分别确认、按范围召回，反向互聊不携带两者', async () => {
    const privateNote = await owner.send(direct, personal)
    for (const [msg, scopeId] of [[privateNote, owner.id], [group, project]] as const) {
      const pending = (await owner.extract(msg, scopeId)).result as MemoryView[]
      assert.deepEqual(pending.map(m => [m.scopeId, m.text, m.confirmed]), [[scopeId, msg.text, false]])
      const confirmed = (await owner.call('memory.confirm', { scopeId,
        id: pending[0].id, version: pending[0].version })).result as MemoryView
      const id = confirmed.id
      assert.equal(confirmed.confirmed, true)
      assert.deepEqual((await owner.call('memory.history', { scopeId, id })).result, [confirmed])
      assert.deepEqual((await owner.extract(msg, scopeId)).result, [])
      if (scopeId === owner.id) {
        await assert.rejects(member.call('memory.history', { scopeId, id }), /无权/)
        await assert.rejects(member.call('memory.history', { scopeId: project, id }), /版本或权限/)
      }
    }
    assert.deepEqual(owner.extractions.slice(4), [personal, personal, published, published])
    for (const desk of [peer, member]) {
      const data = await desk.open(project)
      assert.deepEqual(data.memories.map(m => [m.scopeId, m.text, m.confirmed]), [[project, published, true]])
    }
    const ask = await owner.send(ai, '青簿年报的封面我偏好什么颜色')
    await reply(owner, ask, local)
    assert.ok(owner.chats.at(-1)!.includes(personal))
    assert.ok(!owner.chats.at(-1)!.includes(published))
    const reverse = await peer.send(agent, '青簿年报的封面有何要求')
    await reply(owner, reverse, local)
    const isolated = owner.chats.at(-1)!
    assert.ok(isolated.includes(reverse.text))
    for (const value of [personal, published, receipt.direct, receipt.ai]) assert.ok(!isolated.includes(value))

    await owner.send(project, task, { agentId: local })
    const end = performance.now() + 12_000
    while (performance.now() < end) {
      const data = await owner.state()
      const work = data.projects.find(p => p.conversationId === project)!.tasks[0]
      if (work?.status === 'submitted') {
        assert.equal(work.assigneeId, local)
        const prompt = owner.chats.at(-1)!
        assert.ok(prompt.includes(task) && prompt.includes(published))
        for (const value of [personal, common, ...Object.values(receipt)]) assert.ok(!prompt.includes(value))
        return
      }
      await delay(30)
    }
    assert.fail('项目内同一智能体未提交封面核对结果')
  })

  await t.test('对方撤回互聊后双方失去该路历史，真人私聊、人机对话与共同项目仍在', async () => {
    const revoke = () => peer.call('agent.revoke', { id: link.id })
    await owner.open(agent)
    if (browserEnabled) {
      await desktopUI(owner, async page => {
        await page.getByRole('button', { name: 'AI 互聊', exact: true }).click()
        const body = page.locator('.post p').filter({ hasText: receipt.agent })
        await body.waitFor()
        await page.getByLabel('查找消息').click()
        const input = page.getByLabel('消息关键词')
        await input.fill(receipt.agent)
        await page.locator('.find .m-muted').filter({ hasText: '1/1' }).waitFor()
        await revoke()
        await page.evaluate(() => window.dispatchEvent(new Event('online')))
        await body.waitFor({ state: 'detached' })
        await input.waitFor({ state: 'detached' })
        assert.equal(await page.locator('.list .item').count(), 0)
      })
    } else await revoke()
    for (const desk of [owner, peer]) {
      await invisible(desk, mutual)
      assert.ok(!JSON.stringify(await desk.state()).includes(receipt.agent))
      assert.ok((await desk.open(direct)).messages.some(m => m.id === human.id))
      assert.ok((await desk.open(project)).messages.some(m => m.id === group.id))
    }
    assert.ok((await owner.open(ai)).messages.some(m => m.id === question.id))
  })
})
