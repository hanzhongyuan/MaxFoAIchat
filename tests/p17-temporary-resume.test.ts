import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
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
  let missingPage = false
  const calls: string[] = []
  let commits = 0
  const link: Cloud = { ...cloud, async call(action, input, token) {
    if (action.startsWith('control.')) calls.push(action)
    if (offline) throw new Error('CLOUD_UNAVAILABLE')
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
  return { a, b, owner, projectId, actorId, room, project, calls, baseline, invoke, read, status, submit, restart, omitPage,
    verifyArchive, verifyCounts }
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
