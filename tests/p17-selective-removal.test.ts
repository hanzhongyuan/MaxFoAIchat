import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import type { CopyRef, CopyResult } from '../src/harness/copies/index.ts'
import { digest, installation } from '../src/host/config.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, MemoryView, TakeoverPreview, TaskView } from '../src/shared/api.ts'

interface RemovalPreview {
  token: string
  id: string
  version: string
  sourceId: string
  from: number
  to: number
}

const call = (session: Session, action: string, input: Input = {}) =>
  session.call(action, { requestId: randomUUID(), ...input })

async function fixture(t: TestContext, reassignmentModel?: typeof fetch) {
  const root = join(process.cwd(), '.cache')
  mkdirSync(root, { recursive: true })
  const temp = mkdtempDisposableSync(join(root, 'p17-copy-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const sessions = new Set<Session>()
  const actions: string[] = []
  let offline = false
  let afterControl: ((action: string, reply: unknown) => unknown) | undefined
  const start = (name: string) => {
    const link: Cloud = { ...cloud, async call(action, input, token) {
      if (offline) throw new Error('CLOUD_UNAVAILABLE')
      if (action.startsWith('control.')) actions.push(name + '/' + action)
      const reply = await cloud.call(action, input, token)
      return afterControl && action.startsWith('control.') ? afterControl(action, reply) : reply
    } }
    const config = installation(join(home, name), 'embedded')
    if (reassignmentModel) config.modelPort = { fetch: reassignmentModel }
    const host = new Session(config, link)
    sessions.add(host)
    return host
  }
  const stop = async (host: Session) => {
    await host.close()
    sessions.delete(host)
  }
  const observer = new SyncClient({ deviceId: randomUUID(), masterKey: randomBytes(32),
    call: cloud.call, openStore: () => new SqliteStore() })
  t.after(async () => {
    offline = false
    for (const session of sessions) await session.close()
    observer.expire()
    db.close()
    temp.remove()
  })
  const host = start('original')
  const credentials = { username: '摘录核对', password: randomUUID() }
  const { data, result } = await host.call('register', credentials)
  const { accountId, deviceId } = data.session!
  const { recoveryKey } = result as { recoveryKey: string }
  const login = async (name: string) => {
    const device = start(name)
    if ((await device.call('login', credentials)).data.session!.locked) await device.call('unlock', { recoveryKey })
    return device
  }
  const actorId = (await call(host, 'agent.create', { name: '小程', role: '编辑' })).data.agents[0].id
  const agentIds = [actorId]
  if (reassignmentModel) {
    const settings = data.settings!
    await call(host, 'settings.save', { settings: { ...settings,
      model: { ...settings.model, provider: 'local', roles: ['chat'], model: 'writer' } } })
    const agents = (await call(host, 'agent.create', { name: '小林', role: '复核' })).data.agents
    agentIds.push(agents.find(a => a.name === '小林')!.id)
  }
  const conversationId = (await call(host, 'create', {
    kind: 'project', title: '月报核对', agentIds,
  })).data.activeId!
  const room = { conversationId }
  const scope = { ...room, actorId, taskId: reassignmentModel ? 'check' : 'draft' }
  const project = (state: AppState) => state.projects.find(p => p.conversationId === conversationId)!
  const steps: Input[] = ['draft', 'summary'].map(id => ({ id, title: id, assigneeId: actorId }))
  if (reassignmentModel) steps.push({ id: 'check', title: '核对月报', assigneeId: actorId, dependsOn: ['draft'] })
  const note = '校对安排保持不变'
  await call(host, 'send', { ...room, text: note })
  const memory = (await call(host, 'memory.save', { scopeId: conversationId, text: '周一校对' })).result as MemoryView
  const retired = (await call(host, 'memory.save', { scopeId: conversationId, text: '上月旧安排' })).result as MemoryView
  await call(host, 'memory.delete', { scopeId: conversationId, id: retired.id, version: retired.version })
  await call(host, 'project.plan', { ...room, steps })
  const deadline = performance.now() + 15_000
  while (project((await host.call('state', {})).data).tasks.filter(t => t.status === 'submitted').length < 2) {
    if (performance.now() >= deadline) assert.fail('未收到两份候选稿')
    await delay(30)
  }
  const summary = { ...room, taskId: 'summary', version: 'v1' }
  await call(host, 'project.accept', summary)
  const filename = '正式稿.md'
  await call(host, 'project.deliver', { ...summary, filename, backup: false })
  const delivery = join(data.settings!.workspace, filename)
  const delivered = readFileSync(delivery)
  const path = '来源.txt'
  const lines = ['华南 205', '华北 317']
  const file = join(data.settings!.workspace, path)
  writeFileSync(file, lines.join('\n'))
  const capture = async (line: number, requestId = randomUUID()) => (await call(host, 'temporary.capture', {
    ...scope, path, from: line, to: line, confirmed: true, requestId,
  })).result as CopyRef
  const select = ({ id, version }: CopyRef) => ({ ...scope, id, version })
  const read = async (device: Session, ref: CopyRef) =>
    (await call(device, 'temporary.read', select(ref))).result as CopyResult
  const preview = async (device: Session, ref: CopyRef) =>
    (await call(device, 'control.previewTemporaryRemoval', select(ref))).result as RemovalPreview
  const remove = (ref: CopyRef, { token }: RemovalPreview, confirmed: boolean) =>
    call(host, 'control.removeTemporary', { ...select(ref), token, confirmed })
  await observer.login(credentials.username, credentials.password)
  await observer.unlockHistory(recoveryKey)
  const ledger = { projectId: conversationId }
  const status = () => observer.call<OwnerStatus>('control.status', ledger)
  const deletions = () => observer.call<{ items: { seq: number, reference: string, kind: string, position: number }[],
    next: number, deletionSeq: number }>('control.deletions', { ...ledger, after: 0 })
  const verifyIndependent = (state: AppState) => {
    assert.ok(state.messages.some(row => row.conversationId === conversationId && row.text === note))
    assert.deepEqual(state.memories.find(row => row.id === memory.id), memory)
    assert.ok(!state.memories.some(row => row.id === retired.id))
    assert.equal(project(state).tasks.find(t => t.id === 'summary')?.status, 'delivered')
    assert.deepEqual(readFileSync(delivery), delivered)
    assert.equal(readFileSync(file, 'utf8'), lines.join('\n'))
  }
  return { home, host, stop, login, project, room, scope, accountId, deviceId, lines, actions, agentIds,
    capture, read, preview, remove, verifyIndependent, status, deletions,
    intercept(handler?: typeof afterControl) { afterControl = handler },
    setOffline(value: boolean) { offline = value } }
}

test('P17 · 未确认、预览后进度已更新或离线时，保留同版两条摘录及原有水位', async t => {
  const { host, lines, room, capture, read, preview, remove, actions, status, deletions, setOffline } = await fixture(t)
  const first = await capture(1)
  await call(host, 'open', room)
  const before = await status()
  const stale = await preview(host, first)
  const second = await capture(2)
  await call(host, 'open', room)
  const next = await status()
  assert.ok(before.head && next.head && before.head.position < next.head.position)
  await assert.rejects(remove(first, stale, true), /预览已失效|进度已变化/)
  await assert.rejects(remove(first, await preview(host, first), false), /明确确认/)
  const latest = await preview(host, first)
  setOffline(true)
  await assert.rejects(remove(first, latest, true), /离线/)
  setOffline(false)
  // Renew the lease while the preview ages so that only the confirmation expires.
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const expiring = await preview(host, first)
  now += 240_000
  await call(host, 'open', room)
  now += 61_000
  assert.equal((await status()).active, true)
  await assert.rejects(remove(first, expiring, true), /预览已失效/)
  assert.equal((await read(host, first)).text, lines[0])
  assert.equal((await read(host, second)).text, lines[1])
  assert.equal((await status()).head?.hash, next.head.hash)
  assert.deepEqual(await deletions(), { items: [], next: 0, deletionSeq: 0 })
  assert.ok(!actions.some(action => action.endsWith('/control.removeTemporary')))
})

test('P17 · 同版只移除所选摘录，新快照经重启和接管可继续写入，旧安装同步后清理该条正文', async t => {
  const { home, host, stop, login, project, room, scope, accountId, deviceId, lines, actions,
    capture, read, preview, status, verifyIndependent, deletions } = await fixture(t)
  const first = await capture(1), second = await capture(2)
  assert.notEqual(first.id, second.id)
  assert.equal(first.sourceId, second.sourceId)
  assert.equal(first.version, second.version)
  assert.equal((await read(host, first)).text, lines[0])
  assert.equal((await read(host, second)).text, lines[1])
  await call(host, 'open', room)
  await stop(host)
  cpSync(join(home, 'original'), join(home, 'restored'), { recursive: true })
  // Check a closed synthetic installation, so losing the lease alone cannot make the test pass.
  function stored(name: string, removed: boolean) {
    const archive = SqliteStore.forAccount(join(home, name, 'accounts'), accountId)
    try {
      const namespace = 'harness.copies.' + digest(JSON.stringify(accountId))
      const body = (item: CopyRef) => archive.get<{ text: string }>(namespace + '.bodies', item.id)
      if (removed) {
        assert.equal(archive.get<{ state: string }>(namespace + '.refs', first.id)?.state, 'deleted')
        assert.equal(body(first), undefined)
      } else assert.equal(body(first)?.text, lines[0])
      assert.equal(body(second)?.text, lines[1])
    } finally { archive.close() }
  }
  stored('restored', false)
  const current = await login('original')
  const before = await status()
  assert.equal(before.deletionSeq, 0)
  assert.ok(before.head)
  const { token, ...selected } = await preview(current, first)
  assert.ok(token)
  assert.deepEqual(selected, { id: first.id, version: first.version, sourceId: first.sourceId, from: 1, to: 1 })
  const { result } = await call(current, 'control.removeTemporary', {
    ...scope, id: first.id, version: first.version, token, confirmed: true,
  })
  assert.deepEqual(result, { removed: true, id: first.id, version: first.version })
  const clean = await status()
  assert.ok(clean.head && clean.head.position > before.head.position)
  assert.equal(clean.deletionSeq, 1)
  assert.equal(clean.reconciledDeletionSeq, 1)
  assert.equal(clean.head.kind, 'snapshot')
  const ledger = await deletions()
  const entry = ledger.items[0]
  assert.match(entry.reference, /^temporary-v1:[0-9a-f]{64}$/)
  assert.deepEqual(ledger, { items: [{ seq: 1, kind: 'temporary-v1', reference: entry.reference,
    position: before.head.position }], next: 1, deletionSeq: 1 })
  const verifyCopies = async (device: Session) => {
    assert.deepEqual(await read(device, first), { status: 'deleted' })
    assert.equal((await read(device, second)).text, lines[1])
    const page = (await call(device, 'temporary.page', scope)).result as { items: CopyRef[] }
    assert.deepEqual(page.items.filter(r => r.sourceId === first.sourceId).map(r => r.id), [second.id])
    const coverage = (await call(device, 'temporary.coverage', { ...scope, sourceId: first.sourceId,
      version: first.version, from: 1, to: 2 })).result as { missing: unknown[] }
    assert.deepEqual(coverage.missing, [{ unit: 'line', from: 1, to: 1 }])
  }
  await verifyCopies(current)
  const draft = { ...room, taskId: scope.taskId }
  await call(current, 'project.revise', { ...draft, text: '核对后修订的月报', version: 'v1' })
  verifyIndependent((await call(current, 'open', room)).data)
  const revised = await status()
  assert.ok(revised.head && revised.head.position > clean.head.position)
  assert.equal(revised.deletionSeq, 1)
  await stop(current)
  stored('original', true)
  const reopened = await login('original')
  await verifyCopies(reopened)
  const peer = await login('peer')
  const takeover = (await call(peer, 'control.preview', room)).result as TakeoverPreview
  assert.equal(takeover.headHash, revised.head.hash)
  assert.deepEqual(takeover.tasks.map(task => task.id), [scope.taskId])
  await call(peer, 'control.takeover', { ...room, confirmed: true,
    expectedFence: takeover.expectedFence, headHash: takeover.headHash })
  await call(reopened, 'open', room)
  const taken = (await call(peer, 'open', room)).data
  assert.equal(project(taken).control?.canRun, true, project(taken).control?.label)
  assert.ok(actions.includes('peer/control.confirmRecovery'))
  await verifyCopies(peer)
  verifyIndependent(taken)
  const accepted = (await call(peer, 'project.accept', { ...draft, version: 'v2' })).data
  assert.equal(project(accepted).tasks.find(task => task.id === scope.taskId)?.status, 'accepted')
  const latest = await status()
  assert.equal(latest.deviceId, taken.session!.deviceId)
  assert.equal(latest.recoveryPending, false)
  assert.ok(latest.head && latest.head.position > revised.head.position)
  await stop(reopened)
  const restored = await login('restored')
  const old = (await call(restored, 'open', room)).data
  assert.equal(old.session!.deviceId, deviceId)
  assert.equal(project(old).control?.canRun, false)
  await assert.rejects(read(restored, first))
  await stop(restored)
  stored('restored', true)
  assert.equal((await status()).deviceId, taken.session!.deviceId)
  assert.deepEqual(await deletions(), ledger)
  assert.equal(actions.filter(action => action.endsWith('/control.removeTemporary')).length, 1)
  assert.ok(!actions.some(action => /^restored\/control\.(?:acquire|confirmRecovery|append|commit)$/.test(action)))
})

test('P17 · 连续两次单独确认后接管，两个删除位置都保留且原件不变', async t => {
  const { host, room, lines, capture, read, preview, remove, status, deletions, login, verifyIndependent } = await fixture(t)
  const requestId = randomUUID()
  const first = await capture(1, requestId), second = await capture(2)
  await call(host, 'open', room)
  const initial = await status()
  assert.ok(initial.head)
  await remove(first, await preview(host, first), true)
  const one = await status()
  assert.ok(one.head && one.head.position > initial.head.position)
  await assert.rejects(capture(1, requestId))
  assert.deepEqual(await read(host, first), { status: 'deleted' })
  assert.equal((await read(host, second)).text, lines[1])
  await remove(second, await preview(host, second), true)
  const two = await status()
  assert.ok(two.head && two.head.position > one.head.position)
  assert.equal(two.deletionSeq, 2)
  assert.equal(two.reconciledDeletionSeq, 2)
  const { items, next, deletionSeq } = await deletions()
  assert.equal(next, 2)
  assert.equal(deletionSeq, 2)
  assert.deepEqual(items.map(r => [r.seq, r.kind, r.position]), [
    [1, 'temporary-v1', initial.head.position], [2, 'temporary-v1', one.head.position],
  ])
  assert.notEqual(items[0].reference, items[1].reference)
  const peer = await login('peer')
  const takeover = (await call(peer, 'control.preview', room)).result as TakeoverPreview
  assert.equal(takeover.headHash, two.head.hash)
  await call(peer, 'control.takeover', { ...room, confirmed: true,
    expectedFence: takeover.expectedFence, headHash: takeover.headHash })
  await call(host, 'open', room)
  verifyIndependent((await call(peer, 'open', room)).data)
  assert.deepEqual(await read(peer, first), { status: 'deleted' })
  assert.deepEqual(await read(peer, second), { status: 'deleted' })
  assert.equal((await status()).recoveryPending, false)
})

async function largeFixture(t: TestContext) {
  const f = await fixture(t)
  const { host, scope, room, capture, status, actions } = f
  const first = await capture(1)
  const second = await capture(2)
  const path = '独立参考.txt'
  const { data } = await call(host, 'open', room)
  const line = '每一行均为独立的本机模拟资料。'.repeat(10)
  const text = Array(850).fill(line).join('\n')
  assert.ok(Buffer.byteLength(text) > 350 * 1024 && Buffer.byteLength(text) < 512 * 1024)
  writeFileSync(join(data.settings!.workspace, path), text)
  for (let i = 0; i < 3; i++) {
    await call(host, 'temporary.capture', { ...scope, path, from: 1, to: 850, confirmed: true })
  }
  await call(host, 'open', room)
  const before = await status()
  assert.ok(before.head)
  assert.ok(actions.includes('original/control.commit'))
  actions.length = 0
  const plan = await f.preview(host, first)
  assert.ok(!actions.includes('original/control.stage'))
  return { ...f, first, second, plan, before: before.head }
}

test('P17 · 超过 1 MiB 的移除快照遇到错片回执，保留原摘录和原同步位置', async t => {
  const f = await largeFixture(t)
  f.intercept((action, reply) => action === 'control.stage' ? { index: 0, hash: 'wrong' } : reply)
  await assert.rejects(f.remove(f.first, f.plan, true), /分片回执不一致，本次更改未提交/)
  f.intercept()
  assert.equal(f.actions.filter(a => a.endsWith('/control.stage')).length, 1)
  assert.ok(!f.actions.includes('original/control.removeTemporary'))
  assert.equal((await f.status()).head?.hash, f.before.hash)
  assert.deepEqual(await f.deletions(), { items: [], next: 0, deletionSeq: 0 })
  f.verifyIndependent((await call(f.host, 'open', f.room)).data)
  assert.equal((await f.read(f.host, f.first)).text, f.lines[0])
})

test('P17 · 大快照上传中预览恰好满五分钟，停止分片且不提交', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const f = await largeFixture(t)
  now += 240_000
  await call(f.host, 'open', f.room)
  f.intercept((action, reply) => {
    if (action === 'control.stage') now += 60_000
    return reply
  })
  await assert.rejects(f.remove(f.first, f.plan, true), /预览已失效/)
  f.intercept()
  assert.equal(f.actions.filter(a => a.endsWith('/control.stage')).length, 1)
  assert.ok(!f.actions.includes('original/control.removeTemporary'))
  const state = await f.status()
  assert.equal(state.active, true)
  assert.equal(state.head?.hash, f.before.hash)
  assert.equal(state.deletionSeq, 0)
  await call(f.host, 'open', f.room)
  assert.equal((await f.read(f.host, f.first)).text, f.lines[0])
})

test('P17 · 超过 1 MiB 的移除快照在确认后分片，一次发布，可接管并读取未选摘录', async t => {
  const f = await largeFixture(t)
  const answer = await f.remove(f.first, f.plan, true)
  assert.deepEqual(answer.result, { removed: true, id: f.first.id, version: f.first.version })
  assert.ok(f.actions.filter(a => a.endsWith('/control.stage')).length > 4)
  assert.ok(!f.actions.includes('original/control.commit'))
  assert.equal(f.actions.filter(a => a.endsWith('/control.removeTemporary')).length, 1)
  const next = await f.status()
  assert.equal(next.head?.position, f.before.position + 1)
  assert.equal(next.deletionSeq, 1)
  assert.equal(next.reconciledDeletionSeq, 1)
  const peer = await f.login('peer')
  await call(peer, 'control.takeover', { ...f.room, confirmed: true,
    expectedFence: next.fence, headHash: next.head!.hash })
  await call(f.host, 'open', f.room)
  f.verifyIndependent((await call(peer, 'open', f.room)).data)
  assert.deepEqual(await f.read(peer, f.first), { status: 'deleted' })
  assert.equal((await f.read(peer, f.second)).text, f.lines[1])
  assert.ok(f.actions.includes('peer/control.chunk'))
})

test('P17 · 超过 1 MiB 的移除回执丢失，重启后下载完整快照，不补发或复活正文', async t => {
  const f = await largeFixture(t)
  f.intercept((action, reply) => {
    if (action === 'control.removeTemporary') throw new Error('CLOUD_RESULT_UNKNOWN')
    return reply
  })
  await assert.rejects(f.remove(f.first, f.plan, true))
  f.intercept()
  assert.equal((await f.status()).head?.position, f.before.position + 1)
  await f.stop(f.host)
  const count = f.actions.length
  const reopened = await f.login('original')
  assert.deepEqual(await f.read(reopened, f.first), { status: 'deleted' })
  assert.equal((await f.read(reopened, f.second)).text, f.lines[1])
  assert.equal((await f.deletions()).deletionSeq, 1)
  assert.ok(f.actions.slice(count).includes('original/control.chunk'))
  assert.equal(f.actions.filter(a => a.endsWith('/control.removeTemporary')).length, 1)
})

async function reassigned(t: TestContext, removeFirst: boolean, retentionDays = 7) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let hold = false
  let blocked: AbortSignal | undefined
  let calls = 0
  const { host: first, home, accountId, login, stop, room, scope, project, capture, preview, read,
    agentIds, actions, status, verifyIndependent } = await fixture(t, async (_, init) => {
    const index = ++calls
    if (hold) {
      hold = false
      blocked = init!.signal!
      await once(blocked, 'abort')
    }
    const content = '模拟核对稿第 ' + index + ' 份'
    return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  })
  const settings = (await call(first, 'open', room)).data.settings!
  if (settings.retentionDays !== retentionDays) {
    await call(first, 'settings.save', { settings: { ...settings, retentionDays } })
  }
  const item = await capture(1), retained = await capture(2)
  await call(first, 'open', room)
  await stop(first)
  cpSync(join(home, 'original'), join(home, 'restored'), { recursive: true })
  const archived = (ref: CopyRef, name = 'restored') => {
    const archive = SqliteStore.forAccount(join(home, name, 'accounts'), accountId)
    try {
      const table = 'harness.copies.' + digest(JSON.stringify(accountId))
      const row = archive.get<{ ref: CopyRef, state: string }>(table + '.refs', ref.id)
      const text = archive.get<{ text: string }>(table + '.bodies', ref.id)?.text
      return { text, expiresAt: row?.ref.expiresAt, state: row?.state }
    } finally { archive.close() }
  }
  assert.equal(archived(item).text, '华南 205')
  assert.equal(archived(retained).text, '华北 317')
  const host = await login('original')
  const task = (state: AppState) => project(state).tasks.find(row => row.id === scope.taskId)!
  async function until(ready: (value: TaskView) => boolean) {
    const deadline = performance.now() + 15_000
    do {
      const value = task((await host.call('state', {})).data)
      if (ready(value)) return value
      if (value.status === 'failed') assert.fail(value.reason)
      await delay(30)
    } while (performance.now() < deadline)
    assert.fail('未进入预期改派状态')
  }
  const selection = { ...scope, id: item.id, version: item.version }
  if (removeFirst) {
    const { token } = await preview(host, item)
    await call(host, 'control.removeTemporary', { ...selection, token, confirmed: true })
    assert.deepEqual(await read(host, item), { status: 'deleted' })
  }
  const clean = await status()
  assert.ok(clean.head)
  hold = true
  await call(host, 'project.accept', { ...room, taskId: 'draft', version: 'v1' })
  await until(row => row.status === 'running' && !!blocked)
  now += 180_001
  const { attempt, nudgedAt, candidates } = (await until(row => !!row.reassignment)).reassignment!
  const successor = agentIds[1]
  assert.deepEqual(candidates, [successor])
  await call(host, 'project.reassign', { ...room, taskId: scope.taskId, expectedAssigneeId: scope.actorId,
    assigneeId: successor, attempt, nudgedAt, reason: '原执行者无法继续', confirmed: true })
  const candidate = await until(row => row.status === 'submitted' && row.assigneeId === successor)
  assert.ok(blocked?.aborted)
  assert.equal(candidate.text, '模拟核对稿第 ' + calls + ' 份')
  const current = (await call(host, 'open', room)).data
  const updated = await status()
  assert.ok(updated.head && updated.head.position > clean.head.position, project(current).control?.label)
  return { host, login, stop, room, scope, project, task, read, status, actions, verifyIndependent,
    candidate, successor, item, retained, archived, selection, head: updated.head, advance(ms: number) { now += ms } }
}

test('P17 · 移除临时摘录后再改派原任务，接管设备能验收新执行者的候选', async t => {
  const { host, login, stop, room, scope, project, task, read, status, actions, verifyIndependent,
    candidate, successor, item, retained, archived, selection, head } = await reassigned(t, true)
  const peer = await login('peer')
  const takeover = (await call(peer, 'control.preview', room)).result as TakeoverPreview
  assert.equal(takeover.headHash, head.hash)
  assert.equal(takeover.tasks.find(row => row.id === scope.taskId)?.status, 'submitted')
  await call(peer, 'control.takeover', { ...room, confirmed: true,
    expectedFence: takeover.expectedFence, headHash: takeover.headHash })
  await call(host, 'open', room)
  const taken = (await call(peer, 'open', room)).data
  assert.equal(project(taken).control?.canRun, true, project(taken).control?.label)
  assert.ok(actions.includes('peer/control.confirmRecovery'))
  assert.equal(task(taken).assigneeId, successor)
  assert.equal(task(taken).text, candidate.text)
  await assert.rejects(read(peer, item))
  const oldExcerpt = (await call(peer, 'temporary.read', { ...selection, actorId: successor })).result as CopyResult
  assert.ok(oldExcerpt.status === 'unavailable' || oldExcerpt.status === 'deleted')
  assert.equal(oldExcerpt.text, undefined)
  const accepted = (await call(peer, 'project.accept', { ...room, taskId: scope.taskId,
    version: candidate.version })).data
  assert.equal(task(accepted).status, 'accepted')
  verifyIndependent(accepted)
  assert.equal((await status()).deletionSeq, 1)
  await stop(host)
  const restored = await login('restored')
  assert.equal(project((await call(restored, 'open', room)).data).control?.canRun, false)
  await stop(restored)
  assert.equal(archived(item).text, undefined)
  assert.equal(archived(retained).expiresAt, undefined)
})

for (const removeFirst of [true, false]) {
  test('P17 · ' + (removeFirst ? '部分移除' : '无删除') + '，改派交付后旧端按原完成时间清理原执行者摘录', async t => {
    const days = removeFirst ? 7 : 2
    const { host, login, stop, room, scope, project, task, status, candidate,
      item, retained, archived, advance, verifyIndependent } = await reassigned(t, removeFirst, days)
    const target = { ...room, taskId: scope.taskId, version: candidate.version }
    await call(host, 'project.accept', target)
    const delivered = (await call(host, 'project.deliver', { ...target, filename: '改派稿.md', backup: false })).data
    assert.equal(task(delivered).status, 'delivered')
    const expiresAt = Date.now() + days * 86_400_000
    await call(host, 'open', room)
    const peer = await login('peer')
    const takeover = (await call(peer, 'control.preview', room)).result as TakeoverPreview
    await call(peer, 'control.takeover', { ...room, confirmed: true,
      expectedFence: takeover.expectedFence, headHash: takeover.headHash })
    await call(host, 'open', room)
    const taken = (await call(peer, 'open', room)).data
    assert.equal(project(taken).control?.canRun, true, project(taken).control?.label)
    verifyIndependent(taken)
    assert.equal((await status()).deletionSeq, Number(removeFirst))
    await stop(host)
    await stop(peer)
    assert.equal(archived(retained, 'original').expiresAt, expiresAt)
    assert.equal(archived(retained, 'peer').state, undefined)
    assert.equal(archived(retained).expiresAt, undefined)
    const reconnect = async () => {
      const old = await login('restored')
      assert.equal(project((await call(old, 'open', room)).data).control?.canRun, false)
      await stop(old)
    }
    advance(30_000)
    await reconnect()
    assert.equal(archived(item).text, removeFirst ? undefined : '华南 205')
    assert.equal(archived(retained).text, '华北 317')
    assert.equal(archived(retained).expiresAt, expiresAt)
    advance(expiresAt - Date.now())
    await reconnect()
    assert.deepEqual(archived(retained), { state: 'expired', expiresAt, text: undefined })
    assert.equal(archived(item).state, removeFirst ? 'deleted' : 'expired')
  })
}
