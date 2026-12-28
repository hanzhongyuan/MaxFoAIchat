import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, MemoryView, TakeoverPreview } from '../src/shared/api.ts'

const call = (host: Session, action: string, input: Input = {}) =>
  host.call(action, { requestId: randomUUID(), ...input })

test('P17 · 离线期间新增未知控制域删除记录，备用机和旧安装副本均不得恢复执行', async t => {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'maxfo-p17-control-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  let offset = 0
  let offline = false
  const now = () => Date.now() + offset
  const cloud = createCloud(db, { auth: { now }, files: { objectRoot: join(home, 'objects') } })
  const sessions = new Set<Session>()
  const events: string[] = []
  function start(name: string) {
    const link: Cloud = { ...cloud, async call(action, input, token) {
      if (offline) throw new Error('CLOUD_UNAVAILABLE')
      if (action.startsWith('control.') || action === 'chat.send') events.push(action)
      return cloud.call(action, input, token)
    } }
    const host = new Session(installation(join(home, name), 'embedded'), link)
    sessions.add(host)
    return host
  }
  // The desktop has no project tombstone command. Use another authenticated
  // owner session to create the opaque record, independently of memory.delete.
  const owner = new SyncClient({ deviceId: randomUUID(), masterKey: randomBytes(32),
    call: cloud.call, now, openStore: () => new SqliteStore() })
  t.after(async () => {
    offline = false
    for (const host of sessions) await host.close()
    owner.expire()
    db.close()
    temp.remove()
  })
  const original = start('original'), peer = start('peer')
  const credentials = { username: '交接核对', password: randomUUID() }
  const { data: first, result } = await original.call('register', credentials)
  const { recoveryKey } = result as { recoveryKey: string }
  const assigneeId = (await call(original, 'agent.create', { name: '小程', role: '编辑' })).data.agents[0].id
  const projectId = (await call(original, 'create', {
    kind: 'project', title: '资料核对', agentIds: [assigneeId],
  })).data.activeId!
  const room = { conversationId: projectId }
  const project = (data: AppState) => data.projects.find(p => p.conversationId === projectId)!
  const memory = (await call(original, 'memory.save', { scopeId: projectId, text: '旧校对日' })).result as MemoryView
  const plan = { ...room, requestId: randomUUID(), steps: [{ id: 'draft', title: '月报草稿', assigneeId }] }
  await original.call('project.plan', plan)
  const deadline = performance.now() + 15_000
  while (project((await original.call('state', {})).data).tasks[0]?.status !== 'submitted') {
    if (performance.now() >= deadline) assert.fail('原机未生成待验收稿')
    await delay(30)
  }
  await peer.call('login', credentials)
  const { data: unlocked } = await peer.call('unlock', { recoveryKey })
  const deviceId = unlocked.session!.deviceId
  await call(original, 'control.backup', { ...room, deviceId })
  const preview = (await call(peer, 'control.preview', room)).result as TakeoverPreview
  assert.deepEqual(preview.tasks.map(item => item.id), ['draft'])
  await original.close()
  sessions.delete(original)
  cpSync(join(home, 'original'), join(home, 'restored'), { recursive: true })
  await call(peer, 'memory.delete', { id: memory.id, version: memory.version })
  offline = true
  assert.equal((await call(peer, 'open', room)).data.online, false)
  await assert.rejects(call(peer, 'restore.preview'), /协作服务暂时离线/)

  await owner.login(credentials.username, credentials.password)
  await owner.unlockHistory(recoveryKey)
  const status = () => owner.call<OwnerStatus>('control.status', { projectId })
  const before = await status()
  assert.ok(before.head)
  assert.equal(before.head.hash, preview.headHash)
  assert.equal(before.deletionSeq, 0)
  const reference = randomUUID()
  const removed = await owner.call('control.tombstone', { projectId, requestId: randomUUID(),
    confirmed: true, expectedRevision: before.revision, reference })
  assert.deepEqual(removed, { seq: 1, reference, position: before.head.position })
  assert.deepEqual(await owner.call('control.deletions', { projectId, after: 0 }),
    { items: [removed], next: 1, deletionSeq: 1 })

  events.length = 0
  offset = 301_000
  offline = false
  const reconnected = (await call(peer, 'open', room)).data
  const held = await status()
  assert.equal(held.deviceId, deviceId)
  assert.equal(held.fence, before.fence + 1)
  assert.equal(held.recoveryPending, true)
  assert.equal(held.deletionSeq, 1)
  assert.equal(held.head?.hash, preview.headHash)
  assert.deepEqual(project(reconnected).tasks, [])
  await assert.rejects(peer.call('project.plan', plan), /暂停调度|未获项目执行授权/)
  const restored = start('restored')
  const returned = (await restored.call('login', credentials)).data
  assert.equal(returned.session!.deviceId, first.session!.deviceId)
  for (const state of [reconnected, returned]) {
    assert.equal(project(state).control?.canRun, false)
    assert.match(project(state).control?.label ?? '', /有待核对的删除记录/)
    assert.ok(!state.memories.some(item => item.id === memory.id))
  }
  await assert.rejects(call(restored, 'control.preview', room), /项目同步记录不完整或版本不兼容，不能接管/)
  await assert.rejects(call(restored, 'project.accept', { ...room, taskId: 'draft', version: 'v1' }),
    /暂停调度|未获项目执行授权/)
  await assert.rejects(call(restored, 'memory.history', { scopeId: projectId, id: memory.id }), /记忆版本或权限已变化/)
  assert.equal((await status()).recoveryPending, true)
  assert.deepEqual(events.filter(action => ['control.confirmRecovery', 'control.append', 'control.commit',
    'control.sync', 'control.chunk', 'chat.send'].includes(action)), [])
})
