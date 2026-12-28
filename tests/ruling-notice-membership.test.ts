import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ChatAgent, ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/index.ts'
import { postProjectMessage } from '../src/host/manager-post.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'

for (const committed of [false, true]) {
  test('单人群交付通知' + (committed ? '已送达但丢回执' : '发送前断连') + '，新成员入群后仅收到新版简报', async t => {
    const directory = mkdtempDisposableSync(join(tmpdir(), 'ruling-members-'))
    const workspace = realpathSync.native(directory.path)
    const db = new SqliteStore()
    const cloud = createCloud(db)
    let interrupt = false
    let sends = 0
    const device = () => new SyncClient({
      deviceId: randomUUID(), masterKey: randomBytes(32), openStore: () => new SqliteStore(),
      call: async (action, input, token) => {
        if (action === 'chat.send') {
          sends++
          if (interrupt) {
            interrupt = false
            if (committed) await cloud.call(action, input, token)
            throw new Error('CLOUD_RESULT_UNKNOWN')
          }
        }
        return cloud.call(action, input, token)
      },
    })
    const owner = device(), peer = device()
    let running: ProjectAutomation | undefined
    t.after(async () => {
      running?.stop()
      await running?.idle()
      owner.expire()
      peer.expire()
      db.close()
      directory.remove()
    })
    await owner.register('群主', randomUUID())
    const { accountId } = await peer.register('同事', randomUUID())
    const worker = await owner.call<ChatAgent>('chat.createAgent', { name: '撰稿' })
    const room = await owner.call<ConversationView>('chat.create', {
      kind: 'project', title: '仓储周报', agentIds: [worker.id],
    })
    const conversationId = room.id
    const rooms = new Rooms(owner, await owner.refresh(), randomBytes(32))
    const start = () => {
      running = new ProjectAutomation(owner.store, {
        accountId: rooms.accountId, workspace, generate: async () => '候选稿',
        post: (...args) => postProjectMessage(rooms, ...args),
      })
      running.ensure(rooms.view(rooms.room(conversationId)), rooms.state.agents)
      return running
    }
    let app = start()
    const cmd = (name: string, input: Input) =>
      app.command('project.' + name, { conversationId, requestId: randomUUID(), ...input })
    const revise = (taskId: string, version: string, text: string) =>
      cmd('revise', { taskId, version, text }) as Promise<{ taskId: string, version: string }>
    const taskId = 'weekly'
    await cmd('plan', { steps: [{ id: taskId, title: '按发车量统计', assigneeId: worker.id }] })
    await app.idle()
    const { disputeId } = await cmd('openDispute', { taskId, version: 'v1', issue: '核对统计口径' }) as { disputeId: string }
    const decision = '改用已入库数量。\n内部依据 A-1948。'
    await cmd('resolveDispute', { disputeId, decision, needsRevision: true })
    await app.idle()
    const saved = await revise(taskId, 'v2', '签收 12 件')
    await cmd('accept', saved)
    const publish = () => cmd('deliver', { ...saved, requestId: 'publish', filename: '周报.txt', backup: false })
    interrupt = true
    const receipt = await publish()
    assert.equal(readFileSync(join(workspace, '周报.txt'), 'utf8'), '签收 12 件')
    const [pending] = owner.outbox()
    assert.equal(pending.status, 'unknown')
    assert.match(pending.text, /已入库数量.*v3.*正式交付/)
    assert.doesNotMatch(pending.text, /发车量|A-1948/)
    const beforeRecovery = sends
    app.stop()
    await app.idle()

    const { id } = await owner.call<{ id: string }>('chat.request', { accountId })
    await peer.call('chat.respond', { requestId: id, accept: true })
    await owner.call('chat.invite', { conversationId, accountId, revision: room.revision, memoryHistory: true })
    rooms.update(await owner.refresh())
    app = start()
    app.recover(conversationId)
    await app.idle()
    assert.deepEqual(await publish(), receipt)
    assert.equal(sends, beforeRecovery)
    assert.equal(owner.localPost(pending.clientId)?.status, committed ? 'sent' : 'queued')
    assert.deepEqual(await peer.sync(conversationId), [])

    const next = await revise(saved.taskId, saved.version, '签收 13 件')
    await cmd('accept', next)
    await cmd('deliver', { ...next, filename: '修订周报.txt', backup: false })
    const notices = await peer.sync(conversationId)
    assert.equal(notices.length, 3)
    assert.match(notices[0].text, /已保存修订版/)
    assert.match(notices[1].text, /已验收/)
    assert.match(notices[2].text, /正式交付/)
    for (const { text, agentId } of notices) {
      assert.equal(agentId, room.managerId)
      assert.ok(text.includes(next.taskId))
      assert.match(text, /要求已变更.*群主裁定.*任务.*v4/)
      assert.doesNotMatch(text, /发车量|已入库数量|A-1948|签收/)
    }
    assert.equal(readFileSync(join(workspace, '修订周报.txt'), 'utf8'), '签收 13 件')
  })
}
