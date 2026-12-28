import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import type { CopyRef, CopyResult } from '../src/harness/copies/index.ts'
import { digest, installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, TakeoverPreview } from '../src/shared/api.ts'

test('U79 · 曾经接管的设备重新登录即收紧已交付任务的副本期限，无须重新取得调度权', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-resync-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const sessions = new Set<Session>()
  const actions: string[] = []
  const peerCloud: Cloud = { ...cloud, call: async (action, input, token) => {
    if (action.startsWith('control.')) actions.push(action)
    return cloud.call(action, input, token)
  } }
  const start = (name: 'original' | 'peer') => {
    const host = new Session(installation(join(home, name), 'embedded'), name === 'peer' ? peerCloud : cloud)
    sessions.add(host)
    return host
  }
  let archive: SqliteStore | undefined
  t.after(async () => {
    for (const host of sessions) await host.close()
    archive?.close()
    db.close()
    dir.remove()
  })

  const original = start('original')
  const credentials = { username: 'retention', password: randomUUID() }
  const registration = await original.call('register', credentials)
  const { accountId } = registration.data.session!
  const { recoveryKey } = registration.result as { recoveryKey: string }
  const invoke = (host: Session, action: string, input: Input) => host.call(action, { requestId: randomUUID(), ...input })
  const actorId = (await invoke(original, 'agent.create', { name: '小程', role: '校对' })).data.agents[0].id
  const conversationId = (await invoke(original, 'create', {
    kind: 'project', title: '两份稿件', agentIds: [actorId],
  })).data.activeId!
  const steps = ['done', 'active'].map(id => ({ id, title: id, assigneeId: actorId }))
  await invoke(original, 'project.plan', { conversationId, steps })
  const deadline = performance.now() + 15_000
  while ((await original.call('state', {})).data.projects[0].tasks.filter(t => t.status === 'submitted').length < 2) {
    if (performance.now() >= deadline) assert.fail('未收到两份候选稿')
    await delay(25)
  }
  const path = '核对.txt'
  writeFileSync(join(registration.data.settings!.workspace, path), '已交付的摘录\n继续使用的摘录\n交还后新增的摘录')
  const capture = async (taskId: string, line: number) => (await invoke(original, 'temporary.capture', {
    conversationId, actorId, taskId, path, from: line, to: line, confirmed: true,
  })).result as CopyRef
  const done = await capture('done', 1)
  const active = await capture('active', 2)
  const openPeer = async () => {
    const peer = start('peer')
    if ((await peer.call('login', credentials)).data.session!.locked) await peer.call('unlock', { recoveryKey })
    await peer.call('open', { conversationId })
    return peer
  }
  const handoff = async (from: Session, to: Session) => {
    await from.call('open', { conversationId })
    const preview = (await invoke(to, 'control.preview', { conversationId })).result as TakeoverPreview
    await invoke(to, 'control.takeover', { conversationId, expectedFence: preview.expectedFence,
      headHash: preview.headHash, confirmed: true })
    await from.call('open', { conversationId })
    assert.equal((await to.call('open', { conversationId })).data.projects[0].control?.canRun, true)
  }
  const read = async (host: Session) => (await invoke(host, 'temporary.read', {
    conversationId, actorId, taskId: 'done', id: done.id, version: done.version,
  })).result as CopyResult
  const peer = await openPeer()
  await handoff(original, peer)
  assert.equal((await read(peer)).status, 'synced')
  await handoff(peer, original)
  await peer.close()
  actions.length = 0

  // The former holder is offline at delivery. Its original references have no deadline.
  archive = SqliteStore.forAccount(join(home, 'peer', 'accounts'), accountId)
  const namespace = 'harness.copies.' + digest(JSON.stringify(accountId))
  const row = (item: CopyRef) => archive!.get<{ ref: CopyRef, state: string }>(namespace + '.refs', item.id)
  const body = (item: CopyRef) => archive!.get<{ text: string }>(namespace + '.bodies', item.id)?.text
  assert.equal(row(done)?.ref.expiresAt, undefined)
  assert.equal(body(done), '已交付的摘录')
  assert.equal(body(active), '继续使用的摘录')
  const candidate = { conversationId, taskId: 'done', version: 'v1' }
  await invoke(original, 'project.accept', candidate)
  now += 1_000
  await invoke(original, 'project.deliver', { ...candidate, filename: '已交付.md', backup: false })
  const expiresAt = now + 7 * 86_400_000
  assert.equal((await read(original)).ref?.expiresAt, expiresAt)
  const newItem = await capture('active', 3)
  await original.call('open', { conversationId })

  now += 30_000 // A deadline recomputed from this login would extend retention.
  const before = await openPeer()
  await assert.rejects(read(before), /调度权/)
  const receivedDeadline = row(done)?.ref.expiresAt
  assert.equal(body(done), '已交付的摘录')
  assert.equal(row(newItem), undefined)
  await before.close()
  await original.close()

  // No holder is online to re-publish an expired marker. The previously signed deadline suffices.
  now = expiresAt
  const after = await openPeer()
  await assert.rejects(read(after), /调度权/)
  assert.ok(!actions.includes('control.acquire') && !actions.includes('control.confirmRecovery'))
  assert.equal(row(active)?.ref.expiresAt, undefined)
  assert.equal(body(active), '继续使用的摘录')
  assert.equal(row(newItem), undefined)
  assert.deepEqual({ receivedDeadline, state: row(done)?.state, stored: body(done) !== undefined },
    { receivedDeadline: expiresAt, state: 'expired', stored: false })
})
