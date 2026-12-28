import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const query = 'weekly report'
const text = '周报内容用中文。'
const warning = '语义检索不可用，仅检索关键词'

async function verify(home: string, password: string, first: boolean) {
  const db = new SqliteStore(join(home, 'cloud.db'))
  const session = new Session(installation(join(home, 'desk'), 'embedded'), createCloud(db))
  const credentials = { username: 'reader', password }
  const search = async (query: string) =>
    (await session.call('knowledge.search', { query, includeCoverage: true })).result
  try {
    const { data } = await session.call(first ? 'register' : 'login', credentials)
    if (first) {
      await session.call('knowledge.add', { requestId: randomUUID(), title: '规范', text })
      await session.call('agent.create', { requestId: randomUUID(), name: '小程', role: '查阅' })
    }
    const { data: state } = await session.call('state', {})
    const agent = state.agents[0]
    const chat = state.conversations.find(row => row.kind === 'ai' && row.agentIds.includes(agent.id))
    assert.ok(chat)
    const gaps = first ? [warning] : []
    const known = (await session.call('knowledge.search', { query: '周报' })).result
    assert.ok(Array.isArray(known) && known.length === 1)
    assert.equal(known[0].text, text)
    assert.deepEqual(await search('周报'), { items: known, gaps })
    const result = await search(query)
    assert.deepEqual(result, { items: first ? [] : known, gaps })
    const opened = await session.call('open', { conversationId: chat.id })
    const previous = new Set(opened.data.messages.map(row => row.id))
    const prompt = '查询知识：' + query
    const { data: sent } = await session.call('send', { requestId: randomUUID(), conversationId: chat.id, text: prompt })
    const original = sent.messages.find(row => row.mine && row.text === prompt && !previous.has(row.id))
    assert.ok(original)
    const deadline = Date.now() + 12_000
    let reply = ''
    do {
      const { data } = await session.call('state', {})
      reply = data.messages.find(row => row.agentId === agent.id && row.replyTo === original.id && row.status === 'sent')?.text ?? ''
      if (!reply) await delay(30)
    } while (!reply && Date.now() < deadline)
    assert.ok(reply)
    assert.equal(reply.includes(warning), first)
    assert.equal(reply.includes('没有找到相关资料'), first)
    assert.equal(reply.includes(text), !first)
    assert.doesNotMatch(reply, /missing\.vec|kb-restart-/)
    if (first) return

    // A matching source in a different account must not affect this reader's query.
    await session.call('logout', {})
    await session.call('register', { username: 'other', password: randomUUID() })
    await session.call('knowledge.add', { requestId: randomUUID(), title: '规范', text: '周报 weekly report 内部标识 8712' })
    await session.call('logout', {})
    const back = await session.call('login', credentials)
    assert.equal(back.data.session!.accountId, data.session!.accountId)
    assert.deepEqual(await search(query), result)
  } finally {
    try { await session.close() } finally { db.close() }
  }
}

// The host pins the encoder for its entire process lifetime.
if (process.argv[2] === '--verify-knowledge') {
  await verify(process.argv[3], readFileSync(0, 'utf8'), process.argv[4] === 'offline')
} else {
  test('HX20 · 同一账号重启宿主恢复内置词表，英文同问命中中文知识，另一账号同名资料不改变结果', t => {
    const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
      ? join(process.cwd(), '.cache') : tmpdir()
    mkdirSync(root, { recursive: true })
    const dir = mkdtempDisposableSync(join(root, 'kb-restart-'))
    t.after(() => dir.remove())
    const password = randomUUID()
    for (const state of ['offline', 'restored']) {
      const env = { ...process.env }
      if (state === 'offline') env.MAXFO_VECTORS_FILE = join(dir.path, 'missing.vec')
      else delete env.MAXFO_VECTORS_FILE
      const child = spawnSync(process.execPath, [import.meta.filename, '--verify-knowledge', dir.path, state], {
        input: password, encoding: 'utf8', timeout: 30_000, windowsHide: true, env,
      })
      assert.equal(child.status, 0, state + ' ' + (child.error?.message ?? child.stderr))
    }
  })
}
