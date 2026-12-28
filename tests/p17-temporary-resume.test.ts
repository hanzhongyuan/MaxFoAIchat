import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { ProjectService } from '../src/app/projects/index.ts'
import { docs } from '../src/app/automation/transfer.ts'
import { Rooms } from '../src/host/rooms.ts'
import { backupLimits } from '../src/host/backup-expiry.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import type { CopyRef, CopyResult } from '../src/harness/copies/index.ts'
import { digest, installation } from '../src/host/config.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, TakeoverPreview } from '../src/shared/api.ts'

const remove = 'control.removeTemporary'
const selected = '上月草稿摘录'
const retained = '本月核对摘录'

async function fixture(t: TestContext) {
  const base = join(process.cwd(), '.cache')
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'maxfo-p17-loss-'))
  const home = realpathSync.native(temp.path)
  const desktop = join(home, 'desktop')
  const db = new SqliteStore()
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const owner = new SyncClient({ deviceId: randomUUID(), masterKey: randomBytes(32),
    call: cloud.call, openStore: () => new SqliteStore() })
  let outage: 'before' | 'after' | undefined
  let offline = false
  let interruptedHistory = false
  let backupOnly = false
  let missingPage = false
  const calls: string[] = []
  let commits = 0
  const link: Cloud = { ...cloud, async call(action, input, token) {
    if (action.startsWith('control.')) calls.push(action)
    if (offline) throw new Error('CLOUD_UNAVAILABLE')
    if (backupOnly && ['control.append', 'control.stage', 'control.commit'].includes(action)) throw new Error('CLOUD_UNAVAILABLE')
    if (interruptedHistory && action === 'control.deletions') throw new Error('CLOUD_UNAVAILABLE')
    if (missingPage && action === 'control.deletions') return { items: [], next: 0, deletionSeq: 1 }
    if (action !== remove) return cloud.call(action, input, token)
    if (outage === 'before') {
      offline = true
      throw new Error('CLOUD_UNAVAILABLE')
    }
    const answer = await cloud.call(action, input, token)
    commits++
    if (outage === 'after') {
      offline = true
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return answer
  } }
  const start = () => new Session(installation(desktop, 'embedded'), link)
  let host = start()
  t.after(async () => {
    await host.close()
    owner.expire()
    db.close()
    temp.remove()
  })
  const invoke = (action: string, input: Input = {}) => host.call(action, { requestId: randomUUID(), ...input })
  const credentials = { username: '摘录重连', password: randomUUID() }
  const { data, result } = await host.call('register', credentials)
  const { recoveryKey } = result as { recoveryKey: string }
  const { accountId, deviceId } = data.session!
  await owner.login(credentials.username, credentials.password)
  await owner.unlockHistory(recoveryKey)
  const actorId = (await invoke('agent.create', { name: '小程', role: '校对' })).data.agents[0].id
  const projectId = (await invoke('create', { kind: 'project', title: '汇总', agentIds: [actorId] })).data.activeId!
  const room = { conversationId: projectId }
  const scope = { ...room, actorId, taskId: 'draft' }
  const project = (state: AppState) => state.projects.find(p => p.conversationId === projectId)!
  await invoke('project.plan', { ...room, steps: [{ id: scope.taskId, title: '核对月报', assigneeId: actorId }] })
  const deadline = performance.now() + 15_000
  while (project((await invoke('state')).data).tasks[0]?.status !== 'submitted') {
    if (performance.now() >= deadline) assert.fail('未取得待验收稿')
    await delay(25)
  }
  const path = '材料.txt'
  const file = join(data.settings!.workspace, path)
  writeFileSync(file, selected + '\n' + retained)
  const capture = async (line: number) => (await invoke('temporary.capture',
    { ...scope, path, from: line, to: line, confirmed: true })).result as CopyRef
  const a = await capture(1), b = await capture(2)
  assert.equal(a.version, b.version)
  assert.notEqual(a.id, b.id)
  await invoke('open', room)
  const target = { ...scope, id: a.id, version: a.version }
  const read = async (item: CopyRef) => (await invoke('temporary.read',
    { ...scope, id: item.id, version: item.version })).result as CopyResult
  const preview = (await invoke('control.previewTemporaryRemoval', target)).result as { token: string }
  assert.ok(preview.token)
  const status = () => owner.call<OwnerStatus>('control.status', { projectId })
  const baseline = await status()
  assert.ok(baseline.head)
  assert.equal(baseline.deletionSeq, 0)
  const submit = (when?: typeof outage) => {
    outage = when
    return invoke(remove, { ...target, token: preview.token, confirmed: true })
  }
  const restart = async (withoutHistory = false) => {
    await host.close()
    offline = false
    outage = undefined
    interruptedHistory = withoutHistory
    host = start()
    const state = (await host.call('login', credentials)).data
    assert.equal(state.session?.deviceId, deviceId)
    assert.equal(state.session?.locked, false)
    return project(state).control
  }
  const verifyArchive = async (removed: boolean) => {
    await host.close()
    const store = SqliteStore.forAccount(join(desktop, 'accounts'), accountId)
    try {
      const bucket = 'harness.copies.' + digest(JSON.stringify(accountId)) + '.bodies'
      assert.equal(store.get<{ text: string }>(bucket, b.id)?.text, retained)
      if (removed) assert.equal(store.get(bucket, a.id), undefined)
      else assert.equal(store.get<{ text: string }>(bucket, a.id)?.text, selected)
    } finally { store.close() }
    assert.equal(readFileSync(file, 'utf8'), selected + '\n' + retained)
  }
  const verifyCounts = (accepted: number) => {
    assert.equal(calls.filter(action => action === remove).length, 1)
    assert.equal(commits, accepted)
  }
  const omitPage = (value: boolean) => { missingPage = value }
  const loseDelivery = async (days?: number) => {
    const task = { ...room, taskId: scope.taskId, version: 'v1' }
    if (days !== undefined) {
      const page = (await invoke('temporary.page', { ...scope, withRetention: true })).result as { retention: { expected: string } }
      await invoke('temporary.retention', { ...scope, expected: page.retention.expected, days, confirmed: true })
    }
    await invoke('project.accept', task)
    const head = (await status()).head!.hash
    backupOnly = true
    const receipt = await invoke('project.deliver', { ...task, filename: '月报.md', backup: true })
    assert.equal((receipt.result as { backup: string }).backup, 'verified')
    assert.equal((await status()).head!.hash, head)
    const local = await read(a)
    if (days === 0) assert.equal(local.status, 'expired')
    const expires = days === 0 ? Date.now() : local.ref?.expiresAt
    assert.ok(expires)
    await host.close()
    backupOnly = false
    return expires
  }
  const takeover = async (name: string) => {
    await host.close()
    host = new Session(installation(join(home, name), 'embedded'), link)
    if ((await host.call('login', credentials)).data.session?.locked) await host.call('unlock', { recoveryKey })
    await host.call('open', room)
    const view = (await invoke('control.preview', room)).result as TakeoverPreview
    assert.equal(view.tasks.find(t => t.id === scope.taskId)?.status, 'accepted')
    await invoke('control.takeover', { ...room, confirmed: true, expectedFence: view.expectedFence, headHash: view.headHash })
    const current = project((await host.call('open', room)).data)
    assert.equal(current.tasks.find(t => t.id === scope.taskId)?.status, 'accepted')
    assert.ok(current.control?.canRun)
    assert.equal(current.control?.canCaptureWorkspace, false)
    assert.equal(readFileSync(file, 'utf8'), selected + '\n' + retained)
    return read(a)
  }
  return { a, b, owner, projectId, actorId, room, project, calls, baseline, invoke, read, status, submit, restart, omitPage,
    verifyArchive, verifyCounts, loseDelivery, takeover, scope, desktop, deviceId, accountId }
}

test('P17 · 摘录移除在提交前断线，重启不补发，两份同版摘录均保留', async t => {
  const f = await fixture(t)
  await assert.rejects(f.submit('before'))
  const interrupted = await f.status()
  assert.equal(interrupted.head?.hash, f.baseline.head!.hash)
  assert.equal(interrupted.deletionSeq, 0)
  assert.equal((await f.restart())?.canRun, true)
  assert.equal((await f.read(f.a)).text, selected)
  assert.equal((await f.read(f.b)).text, retained)
  assert.equal((await f.status()).deletionSeq, 0)
  f.verifyCounts(0)
  await f.verifyArchive(false)
})

test('P17 · 服务已提交但摘录移除回执丢失，重启核对新快照，不重复移除或恢复旧正文', async t => {
  const f = await fixture(t)
  await assert.rejects(f.submit('after'))
  const committed = await f.status()
  assert.equal(committed.deletionSeq, 1)
  assert.equal(committed.head?.position, f.baseline.head!.position + 1)
  assert.notEqual(committed.head?.hash, f.baseline.head!.hash)
  // A fresh control status alone cannot stand in for the missing deletion record.
  const interrupted = f.calls.length
  assert.equal((await f.restart(true))?.canRun, false)
  await assert.rejects(f.read(f.a))
  const attempts = f.calls.slice(interrupted)
  assert.ok(attempts.includes('control.deletions'))
  assert.ok(!attempts.includes('control.confirmRecovery') && !attempts.includes('control.sync'))
  const mark = f.calls.length
  for (let run = 0; run < 2; run++) {
    const state = await f.restart()
    assert.equal(state?.canRun, true, state?.label)
    assert.deepEqual(await f.read(f.a), { status: 'deleted' })
    assert.equal((await f.read(f.b)).text, retained)
    assert.equal((await f.status()).deletionSeq, 1)
  }
  const reads = f.calls.slice(mark)
  assert.ok(reads.includes('control.deletions') && reads.includes('control.sync'))
  f.verifyCounts(1)
  await f.verifyArchive(true)
})

test('P17 · 已核对一条摘录，随后又收到未知删除记录，重新登录仍暂停执行', async t => {
  const f = await fixture(t)
  await f.submit()
  assert.deepEqual(await f.read(f.a), { status: 'deleted' })
  assert.equal((await f.read(f.b)).text, retained)
  const first = await f.status()
  assert.equal(first.deletionSeq, 1)
  const mark = f.calls.length
  await f.owner.call('control.tombstone', { projectId: f.projectId, requestId: randomUUID(),
    confirmed: true, expectedRevision: first.revision, reference: randomUUID() })
  const state = f.project((await f.invoke('open', f.room)).data).control
  for (const current of [state, await f.restart()]) {
    assert.equal(current?.canRun, false)
    assert.match(current?.label ?? '', /待核对的删除记录/)
  }
  await assert.rejects(f.read(f.b))
  await assert.rejects(f.invoke('control.preview', f.room))
  const latest = await f.status()
  assert.equal(latest.deletionSeq, 2)
  assert.equal(latest.head?.hash, first.head?.hash)
  assert.deepEqual(f.calls.slice(mark).filter(action => ['control.confirmRecovery', 'control.append',
    'control.commit', 'control.sync', 'control.chunk'].includes(action)), [])
  f.verifyCounts(1)
  await f.verifyArchive(true)
})

test('P17 · 本机已有删除记录但重查缺页时停止派工，取得完整一页后才能继续', async t => {
  const f = await fixture(t)
  await f.submit()
  assert.deepEqual(await f.read(f.a), { status: 'deleted' })
  const before = await f.status()
  assert.equal(before.deletionSeq, 1)
  const mark = f.calls.length
  f.omitPage(true)
  const plan = { ...f.room, steps: [{ id: 'next', title: '核对次月材料', assigneeId: f.actorId }] }
  const held = f.project((await f.invoke('open', f.room)).data)
  assert.equal(held.control?.canRun, false)
  await assert.rejects(f.invoke('project.plan', plan))
  await assert.rejects(f.invoke('control.preview', f.room))
  await assert.rejects(f.read(f.b))
  assert.equal((await f.restart())?.canRun, false)
  const attempts = f.calls.slice(mark)
  assert.ok(attempts.includes('control.deletions'))
  assert.deepEqual(attempts.filter(action => ['control.confirmRecovery', 'control.append',
    'control.commit', 'control.sync', 'control.chunk'].includes(action)), [])
  assert.equal((await f.status()).head?.hash, before.head?.hash)
  f.omitPage(false)
  const ready = f.project((await f.invoke('open', f.room)).data)
  assert.equal(ready.control?.canRun, true, ready.control?.label)
  assert.ok(!ready.tasks.some(task => task.id === 'next'))
  assert.deepEqual(await f.read(f.a), { status: 'deleted' })
  assert.equal((await f.read(f.b)).text, retained)
  const next = f.project((await f.invoke('project.plan', plan)).data)
  assert.equal(next.tasks.filter(task => task.id === 'next').length, 1)
  f.verifyCounts(1)
  await f.verifyArchive(true)
})

test('P17 · 同一设备重新取得调度权后，上一代的摘录移除预览不能继续提交', async t => {
  const f = await fixture(t)
  await f.owner.call('control.revokeLease', { projectId: f.projectId,
    requestId: randomUUID(), expectedFence: f.baseline.fence })
  const view = (await f.invoke('control.preview', f.room)).result as TakeoverPreview
  assert.equal(view.headHash, f.baseline.head!.hash)
  await f.invoke('control.takeover', { ...f.room, confirmed: true,
    expectedFence: view.expectedFence, headHash: view.headHash })
  const renewed = await f.status()
  assert.equal(renewed.deviceId, f.baseline.deviceId)
  assert.equal(renewed.fence, f.baseline.fence + 1)
  await assert.rejects(f.submit(), /预览已失效|进度已变化/)
  assert.equal((await f.status()).deletionSeq, 0)
  assert.ok(!f.calls.includes(remove))
  assert.equal((await f.read(f.a)).text, selected)
  assert.equal((await f.read(f.b)).text, retained)
  await f.verifyArchive(false)
})

test('仅备份成功时到期摘录不落新机，不补写交付，私有备份仍可读', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const f = await fixture(t)
  now = await f.loseDelivery()
  const expired = await f.takeover('B')
  assert.equal(expired.status, 'expired')
  assert.equal(expired.text, undefined)
  const page = (await f.invoke('temporary.page', { ...f.scope, limit: 10, query: selected })).result as { items: unknown[] }
  assert.equal(page.items.length, 0)
  assert.equal(((await f.invoke('backup.list')).result as unknown[]).length, 1)
})

test('到期前接管保留原截止时间，再次接管时不得延期', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const f = await fixture(t)
  const expires = await f.loseDelivery()
  now += 301_000
  const fresh = await f.takeover('B')
  assert.equal(fresh.text, selected)
  assert.equal(fresh.ref?.expiresAt, expires)
  now = expires
  assert.equal((await f.takeover('C')).status, 'expired')
})

test('零天保留时仅交付任务的旧摘录到期，仍需核实正式交付', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const f = await fixture(t)
  await f.loseDelivery(0)
  now += 301_000
  assert.equal((await f.takeover('B')).status, 'expired')
})

for (const days of [2, 14]) test('独立私有备份保留当前任务选择的 ' + days + ' 天和真实截止时刻', async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const f = await fixture(t)
  const expires = await f.loseDelivery(days)
  assert.equal(expires, now + days * 86_400_000)
  now = expires - 1
  const justBefore = await f.takeover('B')
  assert.equal(justBefore.text, selected)
  assert.equal(justBefore.ref?.expiresAt, expires)
  now++
  assert.equal((await f.read(f.a)).status, 'expired')
})

test('备份限制只接受原工作区设备、原成员身份、同任务同稿和文件服务回执', async t => {
  const f = await fixture(t)
  const expires = await f.loseDelivery()
  const id = f.projectId
  const store = SqliteStore.forAccount(join(f.desktop, 'accounts'), f.accountId)
  try {
    const rooms = new Rooms(f.owner, await f.owner.refresh(), randomBytes(32))
    const project = new ProjectService(store).getGroup(id)
    const task = project.tasks.find(t => t.id === f.scope.taskId)!
    delete task.deliveryReceipt
    const ref = task.submission!.result
    const links: [string, { copyRetention: { days: number | null } }][] = []
    const data = { project, documents: [[ref, store.get(docs, ref)]], links }
    const group = { id, membershipId: rooms.room(id).membershipId, data, temporary: {} }
    const limit = async (device = f.deviceId, membership = group.membershipId, days = 7) =>
      (await backupLimits(rooms, device, [{ ...group, membershipId: membership }], days)).limits.get(id)?.get(task.id)
    const deadline = await limit()
    assert.ok(deadline && deadline <= expires)
    assert.equal(await limit(f.deviceId, group.membershipId, 2), deadline - 5 * 86_400_000)
    assert.equal(await limit(f.deviceId, group.membershipId, 30), deadline)
    links.push([task.id, { copyRetention: { days: 0 } }])
    assert.equal(await limit(), deadline - 7 * 86_400_000)
    links.pop()
    assert.equal(await limit(f.owner.session.deviceId), undefined)
    assert.equal(await limit(f.deviceId, randomUUID()), undefined)
    task.accepted!.version = 'v2'
    assert.equal(await limit(), undefined)
    task.accepted!.version = 'v1'
    const evidence = task.accepted!.evidence
    task.accepted!.evidence = randomUUID()
    assert.equal(await limit(), undefined)
    task.accepted!.evidence = evidence
    task.id = 'different'
    assert.equal(await limit(), undefined)
    task.id = f.scope.taskId
    t.mock.method(rooms.files, 'inspect', async () => { throw new Error('FILES_RECEIPT_MISMATCH') })
    assert.equal(await limit(), undefined)
  } finally { store.close() }
})
