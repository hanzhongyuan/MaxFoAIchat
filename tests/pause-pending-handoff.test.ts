import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, TakeoverPreview } from '../src/shared/api.ts'

test('P13 · 移交等待期间仍提示暂停尚未生效，原端重连先受理暂停，接管端保持已暂停', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'maxfo-pause-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  let disconnected = false
  const actions: string[] = []
  const link: Cloud = {
    ...cloud,
    async call(action, input, token) {
      if (disconnected) throw new Error('CLOUD_UNAVAILABLE')
      const reply = await cloud.call(action, input, token)
      if (action === 'control.acceptPause' || action === 'control.handoff') actions.push(action)
      return reply
    },
  }
  const original = new Session(installation(join(home, 'original'), 'embedded'), link)
  const peer = new Session(installation(join(home, 'peer'), 'embedded'), cloud)
  t.after(async () => {
    disconnected = false
    await original.close()
    await peer.close()
    db.close()
    temp.remove()
  })
  function call(session: Session, action: string, input: Input = {}) {
    return session.call(action, { requestId: randomUUID(), ...input })
  }
  const credentials = { username: '暂停移交', password: randomUUID() }
  const { result } = await original.call('register', credentials)
  const agent = await call(original, 'agent.create', { name: '小程', role: '编辑' })
  const created = await call(original, 'create', { kind: 'project', title: '年报', agentIds: [agent.data.agents[0].id] })
  const room = { conversationId: created.data.activeId! }
  await call(original, 'control.takeover', { ...room, confirmed: true, expectedFence: 0, headHash: null })
  await peer.call('login', credentials)
  const { data: unlocked } = await peer.call('unlock', { recoveryKey: (result as { recoveryKey: string }).recoveryKey })
  disconnected = true
  assert.equal((await call(original, 'open', room)).data.online, false)
  const requested = (await call(peer, 'control.pause', room)).data.projects[0].control!
  assert.match(requested.label ?? '', /暂停尚未生效/)
  const preview = (await call(peer, 'control.preview', room)).result as TakeoverPreview
  const waiting = (await call(peer, 'control.takeover', { ...room, confirmed: true,
    expectedFence: preview.expectedFence, headHash: preview.headHash })).data.projects[0].control!
  assert.equal(waiting.pending, true)
  assert.equal(waiting.paused, false)
  assert.equal(waiting.transfer, true)
  assert.equal(waiting.canRun, false)
  assert.match(waiting.label ?? '', /移交/)
  assert.deepEqual(actions, [])

  disconnected = false
  await call(original, 'open', room)
  const accepted = (await call(peer, 'open', room)).data.projects[0].control!
  assert.deepEqual(actions, ['control.acceptPause', 'control.handoff'])
  assert.equal(accepted.holderId, unlocked.session!.deviceId)
  assert.equal(accepted.pending, false)
  assert.equal(accepted.transfer, false)
  assert.equal(accepted.paused, true)
  assert.equal(accepted.canRun, false)
  assert.match(accepted.label ?? '', /已暂停/)
  assert.doesNotMatch(accepted.label ?? '', /尚未生效/)
  assert.match(waiting.label ?? '', /暂停尚未生效/)
})
