import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import type { ChatMessage, ConversationView } from '../src/cloud/chat/types.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState } from '../src/shared/api.ts'

async function lostReceipt(t: TestContext, scenario: 'private' | 'dispatch' | 'stale') {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-receipt-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore(join(home, 'cloud.sqlite'))
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const credentials = { username: '回执测试', password: randomUUID() }
  const requestId = randomUUID()
  let offline = false
  let accepted: ChatMessage | undefined
  let rejoined: ConversationView | undefined
  let originalSends = 0
  let replies = 0
  const network: Cloud = {
    ...cloud,
    async call(action, input, token) {
      if (offline && action.startsWith('chat.')) throw new Error('CLOUD_UNAVAILABLE')
      if (action === 'chat.send' && input.clientId === requestId) originalSends++
      if (action === 'chat.send' && accepted && input.replyTo === accepted.id) replies++
      const response = await cloud.call(action, input, token)
      if (action === 'chat.send' && input.clientId === requestId && !accepted) {
        // The real server committed the envelope. Only the response was lost.
        accepted = response as ChatMessage
        if (scenario === 'dispatch') offline = true
        if (scenario === 'stale') {
          // Membership looks identical after re-invitation, but the audience revision changed.
          const member = { conversationId: input.conversationId, agentId }
          const removed = await cloud.call('chat.remove', { ...member, revision: input.revision }, token) as ConversationView
          rejoined = await cloud.call('chat.invite', { ...member, revision: removed.revision }, token) as ConversationView
        }
        throw new Error('CLOUD_RESULT_UNKNOWN')
      }
      return response
    },
  }
  const start = () => new Session(installation(join(home, 'desktop'), 'embedded'), network)
  let session = start()
  t.after(async () => {
    await session.close()
    db.close()
    dir.remove()
  })
  await session.call('register', credentials)
  const { data: agent } = await session.call('agent.create', { requestId: randomUUID(), name: '小程', role: '助手' })
  const agentId = agent.agents[0].id
  const project = scenario !== 'private'
  const room = project ? (await session.call('create', {
    requestId: randomUUID(), title: '验收', kind: 'project', agentIds: [agentId],
  })).data : agent
  const conversationId = room.activeId
  assert.ok(conversationId)
  const text = project ? '准备年度报告初稿' : '统计字数：四个汉字'
  const { data: initial } = await session.call('send', {
    requestId, conversationId, text, ...(project && { agentId }),
  })
  const receipt = accepted
  assert.equal(receipt?.clientId, requestId)
  assert.ok(receipt?.id)
  if (scenario === 'stale') {
    assert.ok(rejoined && rejoined.revision > receipt.revision && rejoined.agentIds.includes(agentId))
  }
  return {
    initial, agentId, conversationId, requestId, text, receipt,
    get session() { return session },
    get replies() { return replies },
    async restart() {
      await session.close()
      offline = false
      session = start()
      return (await session.call('login', credentials)).data
    },
    checkReceipt(data: AppState) {
      assert.equal(originalSends, 1, '核对回执不得重发原消息')
      assert.equal(data.outbox.some(item => item.id === requestId), false)
      assert.deepEqual(data.messages.filter(m => m.mine && m.text === text).map(m => [m.id, m.status]),
        [[receipt.id, 'sent']])
    },
  }
}

async function until(session: Session, ready: (data: AppState) => boolean, reason: string) {
  const deadline = Date.now() + 8_000
  do {
    const { data } = await session.call('state', {})
    if (ready(data)) return data
    await delay(40)
  } while (Date.now() < deadline)
  assert.fail(reason)
}

test('私聊发送回执丢失，刷新确认后只答复一次，重启不重复答复', async t => {
  const f = await lostReceipt(t, 'private')
  f.checkReceipt((await f.session.call('state', {})).data)
  const answered = await until(f.session,
    data => data.messages.some(m => m.replyTo === f.receipt.id && m.status === 'sent'),
    '私聊原消息已确认，但未收到智能体答复')
  const reply = answered.messages.find(m => m.replyTo === f.receipt.id)!
  assert.equal(reply.agentId, f.agentId)
  assert.match(reply.text, /4 个字符/u)
  await f.restart()
  const { data } = await f.session.call('open', { conversationId: f.conversationId })
  f.checkReceipt(data)
  assert.deepEqual(data.messages.filter(m => !m.mine).map(m => m.id), [reply.id])
  assert.equal(f.replies, 1)
})

test('派工发送回执丢失后断网，重启核实原消息并且只派一次', async t => {
  const f = await lostReceipt(t, 'dispatch')
  assert.equal(f.initial.outbox.find(item => item.id === f.requestId)?.status, 'checking')
  assert.deepEqual(f.initial.projects[0].tasks, [])
  f.checkReceipt(await f.restart())
  const submitted = await until(f.session, data => data.projects[0].tasks.some(task => task.status === 'submitted'),
    '重启已确认群内原消息，但派工未提交')
  const [task] = submitted.projects[0].tasks
  assert.equal(task.assigneeId, f.agentId)
  assert.ok(task.text?.includes(f.text))
  const { data } = await f.session.call('outbox.send', { id: f.requestId })
  f.checkReceipt(data)
  assert.deepEqual(data.projects[0].tasks.map(item => item.id), [task.id])
  const restarted = await f.restart()
  f.checkReceipt(restarted)
  assert.deepEqual(restarted.projects[0].tasks.map(item => item.id), [task.id])
})

test('派工回执丢失后移除并重邀同一成员，确认旧消息不能沿用旧授权启动任务', async t => {
  const f = await lostReceipt(t, 'stale')
  f.checkReceipt(f.initial)
  assert.ok(f.initial.conversations.find(room => room.id === f.conversationId)?.agentIds.includes(f.agentId))
  assert.deepEqual(f.initial.projects[0].tasks, [])
  const rejected = (error: Error) => assert.match(error.message, /权限|授权|成员|范围|重新确认/u)
  await f.session.call('outbox.send', { id: f.requestId }).catch(rejected)
  await f.session.call('send', {
    requestId: f.requestId, conversationId: f.conversationId, text: f.text, agentId: f.agentId,
  }).catch(rejected)
  const { data } = await f.session.call('state', {})
  f.checkReceipt(data)
  assert.deepEqual(data.projects[0].tasks, [])
  const restarted = await f.restart()
  f.checkReceipt(restarted)
  assert.deepEqual(restarted.projects[0].tasks, [])
})
