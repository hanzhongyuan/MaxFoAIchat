import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { CloseItem } from '../src/app/projects/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const transfer = ['files.begin', 'files.put', 'files.complete']
const denied = /项目|结项|指派|派工|授权/

async function fixture(t: TestContext) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'outbox-retry-'))
  const root = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const service = createCloud(db, { files: { objectRoot: join(root, 'objects') } })
  const assigned = randomUUID(), plain = randomUUID()
  const sends: string[] = [], uploads: string[] = []
  const link = { offline: false, hold: false, lookups: 0 }
  let delayed: (() => Promise<unknown>) | undefined
  const local: Cloud = {
    ...service,
    async call(action, input, token) {
      if (link.offline) throw new Error('CLOUD_UNAVAILABLE')
      if (transfer.includes(action)) uploads.push(action)
      if (action === 'chat.send' && (input.clientId === assigned || input.clientId === plain)) {
        sends.push(input.clientId)
        if (link.hold && input.clientId === assigned) {
          delayed = () => service.call(action, input, token)
          throw new Error('CLOUD_RESULT_UNKNOWN')
        }
      }
      if (action === 'chat.receipt' && input.clientId === assigned) {
        link.lookups++
        if (link.hold) throw new Error('CLOUD_TIMEOUT')
      }
      return service.call(action, input, token)
    },
  }
  const owner = new Session(installation(join(root, 'author'), 'embedded'), local)
  t.after(async () => {
    link.offline = false
    await owner.close()
    db.close()
    temp.remove()
  })
  const call = async (action: string, input: Input) => (await owner.call(action, input)).data
  await call('register', { username: '重试复查', password: randomUUID() })
  const created = await call('agent.create', { requestId: randomUUID(), name: '小程', role: '校对' })
  const agentId = created.agents.find(a => a.role === '校对')!.id
  const conversationId = (await call('create', {
    requestId: randomUUID(), kind: 'project', title: '月报', agentIds: [agentId],
  })).activeId!
  const room = { conversationId }
  const content = { ...room, text: '核对示例', attachment: { name: '示例.txt', base64: 'YQ==' } }
  const work = { ...content, requestId: assigned, agentId }
  const message = { ...content, requestId: plain }
  const open = () => call('open', room)
  const project = (s: AppState) => s.projects.find(p => p.conversationId === conversationId)!
  const originals = (s: AppState) => s.messages.filter(m => m.mine && m.status === 'sent' && m.text === content.text)
  async function close() {
    const { result } = await owner.call('project.checklist', room)
    const checklist = result as CloseItem[]
    assert.deepEqual(checklist.map(i => [i.id, i.action]), link.hold ? [['message:' + assigned, 'reconcile']] : [])
    const closed = await call('project.close', { ...room, requestId: randomUUID(), checklist })
    assert.equal(project(closed).status, 'closed')
    return closed
  }
  async function arrive() {
    assert.ok(delayed)
    await delayed()
    delayed = undefined
    link.hold = false
  }
  return { call, link, work, message, open, close, arrive, originals, project, sends, uploads }
}

test('待发箱 · 结项后使用原发送编号重试附件指派，也必须在首次上传前拒绝', async t => {
  const f = await fixture(t)
  f.link.offline = true
  const saved = await f.call('send', f.work)
  assert.equal(saved.online, false)
  assert.deepEqual(saved.outbox.map(m => [m.id, m.assigneeId, m.status]), [[f.work.requestId, f.work.agentId, 'pending']])
  f.link.offline = false
  const closed = await f.close()
  assert.deepEqual(closed.outbox, saved.outbox)
  await assert.rejects(f.call('outbox.send', { id: f.work.requestId }), denied)
  // A renderer may retry the original send command if the first response was lost.
  const reason = await f.call('send', f.work).then(() => '', (e: Error) => e.message)
  const after = await f.open()
  assert.deepEqual(f.uploads, [])
  assert.deepEqual(f.sends, [])
  assert.match(reason, denied)
  assert.deepEqual(after.outbox, saved.outbox)
  assert.deepEqual(f.originals(after), [])
  assert.deepEqual(f.project(after).tasks, [])
})

for (const mode of ['在线', '断线', '仅入箱']) {
  test('待发箱 · 结项后' + mode + '拒绝新附件指派，同文普通消息仍可发送或留待选发', async t => {
    const f = await fixture(t)
    await f.close()
    f.link.offline = mode === '断线'
    const queueOnly = mode === '仅入箱'
    const reason = await f.call('send', { ...f.work, queueOnly }).then(() => '', (e: Error) => e.message)
    const after = await f.open()
    assert.equal(after.online, !f.link.offline)
    assert.deepEqual(f.uploads, [])
    assert.deepEqual(f.sends, [])
    assert.deepEqual(after.outbox, [])
    assert.deepEqual(f.originals(after), [])
    assert.match(reason, denied)
    let sent = await f.call('send', { ...f.message, queueOnly })
    if (mode !== '在线') {
      assert.deepEqual(sent.outbox.map(m => [m.id, m.status, m.assigneeId]), [[f.message.requestId, 'pending', undefined]])
      f.link.offline = false
      await f.open()
      assert.deepEqual(f.uploads, [])
      assert.deepEqual(f.sends, [])
      sent = await f.call('outbox.send', { id: f.message.requestId })
    }
    assert.deepEqual(f.uploads, transfer)
    assert.deepEqual(f.sends, [f.message.requestId])
    assert.deepEqual(f.originals(sent).map(m => [m.assigneeId, m.attachment?.name]), [[undefined, f.message.attachment.name]])
    assert.deepEqual(f.project(sent).tasks, [])
    assert.deepEqual(sent.outbox, [])
  })
}

test('待发箱 · 结项前已发起的附件指派仍核对原回执，迟到后仅入历史、不重传或派工', async t => {
  const f = await fixture(t)
  const id = f.work.requestId
  f.link.hold = true
  const pending = await f.call('send', f.work)
  assert.deepEqual(pending.outbox.map(m => [m.id, m.status]), [[id, 'checking']])
  const closed = await f.close()
  assert.deepEqual(closed.outbox, pending.outbox)
  const previous = f.link.lookups
  const checking = await f.call('outbox.send', { id })
  assert.ok(f.link.lookups > previous)
  assert.deepEqual(checking.outbox, pending.outbox)
  assert.deepEqual(f.uploads, transfer)
  assert.deepEqual(f.sends, [id])
  await f.arrive()
  for (const state of [await f.call('outbox.send', { id }), await f.open()]) {
    assert.deepEqual(state.outbox, [])
    assert.deepEqual(f.originals(state).map(m => [m.assigneeId, m.attachment?.name]), [[f.work.agentId, f.work.attachment.name]])
    assert.equal(f.project(state).status, 'closed')
    assert.deepEqual(f.project(state).tasks, [])
    assert.equal(f.project(state).events.filter(e => e.text.includes('收到原群消息')).length, 1)
  }
  assert.deepEqual(f.uploads, transfer)
  assert.deepEqual(f.sends, [id])
})
