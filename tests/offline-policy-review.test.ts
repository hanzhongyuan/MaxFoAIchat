import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

async function invoke(session: Session, action: string, input: Input = {}) {
  return (await session.call(action, { requestId: randomUUID(), ...input })).data
}

async function fixture(t: TestContext, offlineWindowMs = 60_000) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'maxfo-offline-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { auth: { offlineWindowMs }, files: { objectRoot: join(home, 'objects') } })
  const offline = new Set<string>()
  const requests: string[] = []
  const sessions: Session[] = []
  function start(device: string) {
    const config = installation(join(home, device), 'embedded')
    config.modelPort = { fetch: async () => {
      requests.push('model')
      return Response.json({ choices: [{ message: { role: 'assistant', content: '个人答复' }, finish_reason: 'stop' }] })
    } }
    const local: Cloud = {
      ...cloud,
      async call(action, input, token) {
        if (offline.has(device)) throw new Error('CLOUD_UNAVAILABLE')
        if (['chat.send', 'chat.archiveHistory', 'control.acquire', 'control.acceptPause'].includes(action)) {
          requests.push(action)
        }
        return cloud.call(action, input, token)
      },
    }
    const session = new Session(config, local)
    sessions.push(session)
    return session
  }
  t.after(async () => {
    offline.clear()
    for (const session of sessions) await session.close()
    db.close()
    temp.remove()
  })
  const desk = start('owner')
  const credentials = { username: '离线复核', password: randomUUID() }
  const { data, result } = await desk.call('register', credentials)
  const settings = data.settings!
  await invoke(desk, 'settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: 'offline-test', roles: ['chat'] } } })
  const agent = await invoke(desk, 'agent.create', { name: '小程', role: '编辑' })
  return { desk, start, offline, requests, credentials, recoveryKey: (result as { recoveryKey: string }).recoveryKey,
    personal: agent.activeId!, agentId: agent.agents[0].id }
}

test('P14 / P15 · 已授权的个人临时问答标为待同步，同期群消息和私聊附件仍需手动选发', async t => {
  const { desk, offline, requests, personal } = await fixture(t)
  const group = (await invoke(desk, 'create', { kind: 'group', title: '工作群' })).activeId!
  await invoke(desk, 'open', { conversationId: personal })
  offline.add('owner')
  const groupDraftId = randomUUID(), fileDraftId = randomUUID()
  await invoke(desk, 'send', { conversationId: group, requestId: groupDraftId, text: '留在群待发箱' })
  await invoke(desk, 'send', { conversationId: personal, requestId: fileDraftId, text: '附件待发',
    attachment: { name: '摘录.txt', base64: Buffer.from('附件正文').toString('base64') } })
  const temporary = await invoke(desk, 'send', { conversationId: personal, text: '独立问题' })
  assert.equal(temporary.online, false)
  assert.deepEqual(requests, ['model'])
  const queued = { [groupDraftId]: 'pending', [fileDraftId]: 'pending' }
  assert.deepEqual(Object.fromEntries(temporary.outbox.map(m => [m.id, m.status])), queued)
  offline.clear()
  for (let pass = 0; pass < 2; pass++) {
    const synced = await invoke(desk, 'open', { conversationId: personal })
    assert.deepEqual(synced.messages.map(m => [m.text, m.status]), [['独立问题', 'sent'], ['个人答复', 'sent']])
    assert.equal(synced.messages[1].replyTo, synced.messages[0].id)
    assert.deepEqual(Object.fromEntries(synced.outbox.map(m => [m.id, m.status])), queued)
  }
  assert.deepEqual(requests, ['model', 'chat.archiveHistory', 'chat.archiveHistory'])
  const sent = await invoke(desk, 'outbox.send', { id: groupDraftId })
  assert.deepEqual(sent.outbox.map(m => [m.id, m.attachment?.name]), [[fileDraftId, '摘录.txt']])
  assert.deepEqual(requests, ['model', 'chat.archiveHistory', 'chat.archiveHistory', 'chat.send'])
  assert.deepEqual(temporary.messages.map(m => [m.text, m.status]), [['独立问题', 'syncing'], ['个人答复', 'syncing']])
  assert.equal(temporary.canAskOffline, true)
})

test('P14 · 点击存入待发箱后连接恢复，仍须在待发箱明确选发', async t => {
  const { desk, offline, requests } = await fixture(t)
  const conversationId = (await invoke(desk, 'create', { kind: 'group', title: '工作群' })).activeId!
  offline.add('owner')
  const displayed = await invoke(desk, 'open', { conversationId })
  assert.equal(displayed.online, false)
  const draft = { conversationId, requestId: randomUUID(), text: '仅存入待发箱', queueOnly: true }
  offline.clear()
  const saved = await invoke(desk, 'send', draft)
  assert.equal(saved.online, true)
  assert.deepEqual(requests, [])
  assert.deepEqual(saved.outbox.map(m => [m.id, m.status]), [[draft.requestId, 'pending']])
  const refreshed = await invoke(desk, 'open', { conversationId })
  assert.deepEqual(refreshed.messages, [])
  assert.deepEqual(requests, [])
  const sent = await invoke(desk, 'outbox.send', { id: draft.requestId })
  assert.deepEqual(requests, ['chat.send'])
  assert.deepEqual(sent.outbox, [])
  assert.deepEqual(sent.messages.map(m => [m.text, m.status]), [[draft.text, 'sent']])
})

test('P14 / P15 · 离线资格已过期时，个人文字仅待发，重连不代发、不调用模型', async t => {
  const { desk, offline, requests, personal } = await fixture(t, 0)
  offline.add('owner')
  const requestId = randomUUID()
  const pending = await invoke(desk, 'send', { conversationId: personal, requestId, text: '暂不调用模型' })
  assert.equal(pending.online, false)
  assert.deepEqual(pending.messages, [])
  assert.deepEqual(pending.outbox.map(m => [m.id, m.status]), [[requestId, 'pending']])
  offline.clear()
  const back = await invoke(desk, 'open', { conversationId: personal })
  assert.equal(back.online, true)
  assert.deepEqual(back.outbox.map(m => [m.id, m.status]), [[requestId, 'pending']])
  assert.deepEqual(back.messages, [])
  assert.deepEqual(requests, [])
  assert.equal(pending.canAskOffline, false)
})

test('P13 · 调度端断线时主群和小群都显示暂停尚未生效，调度端确认后才显示已暂停', async t => {
  const { desk, start, offline, requests, credentials, recoveryKey, agentId } = await fixture(t)
  const project = (await invoke(desk, 'create', { kind: 'project', title: '年报', agentIds: [agentId] })).activeId!
  const child = (await invoke(desk, 'create', { kind: 'task', parentId: project, title: '附录', agentIds: [agentId] })).activeId!
  await invoke(desk, 'control.takeover', { conversationId: project, confirmed: true, expectedFence: 0, headHash: null })
  const peer = start('peer')
  await peer.call('login', credentials)
  await peer.call('unlock', { recoveryKey })
  offline.add('owner')
  assert.equal((await invoke(desk, 'open', { conversationId: project })).online, false)
  const pending = await invoke(peer, 'control.pause', { conversationId: child })
  for (const id of [project, child]) {
    const control = pending.projects.find(p => p.conversationId === id)?.control
    assert.equal(control?.pending, true)
    assert.equal(control.paused, false)
    assert.equal(control.canRun, false)
    assert.match(control.label ?? '', /暂停尚未生效/)
  }
  assert.deepEqual(requests, ['control.acquire'])
  offline.clear()
  await invoke(desk, 'open', { conversationId: project })
  const accepted = await invoke(peer, 'open', { conversationId: child })
  for (const id of [project, child]) {
    const control = accepted.projects.find(p => p.conversationId === id)?.control
    assert.equal(control?.pending, false)
    assert.equal(control.paused, true)
    assert.equal(control.canRun, false)
    assert.match(control.label ?? '', /已暂停/)
  }
  assert.deepEqual(requests, ['control.acquire', 'control.acceptPause'])
})
