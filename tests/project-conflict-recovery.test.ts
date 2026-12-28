import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { SyncClient } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { HostControl } from '../src/host/control.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { SavedProgress, TakeoverPreview } from '../src/shared/api.ts'

async function conflict(t: TestContext, decision: 'same' | 'different' | 'delivered' = 'same') {
  const db = new SqliteStore()
  let now = Date.now()
  const cloud = createCloud(db, { auth: { now: () => now } })
  const calls: string[] = []
  const runs: string[] = []
  let drop = '', failGroup = ''
  const device = (deviceId: string) => new SyncClient({
    deviceId, masterKey: randomBytes(32), now: () => now, openStore: () => new SqliteStore(),
    call: async (action, input, token) => {
      calls.push(action)
      const value = await cloud.call(action, input, token)
      if (action === drop) { drop = ''; throw new Error('CLOUD_RESULT_UNKNOWN') }
      return value
    },
  })
  const a = device('original'), b = device('current')
  const sessions: { app: ProjectAutomation, panel: HostControl }[] = []
  const original = mkdtempDisposableSync(join(tmpdir(), 'original-'))
  const current = mkdtempDisposableSync(join(tmpdir(), 'current-'))
  t.after(async () => {
    for (const { panel, app } of sessions) { panel.close(); app.stop(); await app.idle() }
    a.expire()
    b.expire()
    db.close()
    original.remove()
    current.remove()
  })
  const password = randomUUID()
  const account = await a.register('项目接回复核', password)
  const agent = await a.call<{ id: string }>('chat.createAgent', {
    name: '资料员', role: '撰稿', requestId: randomUUID(), shared: false,
  })
  const create = (title: string, parentId?: string) => a.call<ConversationView>('chat.create', {
    title, parentId, kind: parentId ? 'task' : 'project', requestId: randomUUID(), agentIds: [agent.id], memberIds: [],
  })
  const { id } = await create('交接')
  const { id: child } = await create('复核', id)
  const status = () => a.call<OwnerStatus>('control.status', { projectId: id })
  await b.login(account.username, password)
  await b.unlockHistory(account.recoveryKey!)
  const prepare = async (client: SyncClient) => {
    const folder = realpathSync.native(client === a ? original.path : current.path)
    const rooms = new Rooms(client, await client.refresh(), randomBytes(32))
    const app: ProjectAutomation = new ProjectAutomation(client.store, {
      accountId: account.accountId, workspace: folder,
      generate: async ({ taskId }) => { runs.push(taskId); return '候选稿 ' + taskId },
      post: async (room, text, agentId, clientId) => { await client.send(room, text, { agentId, clientId }) },
      authorize: (room, kind) => panel.authorize(room, kind),
    })
    for (const group of [id, child]) app.ensure(rooms.view(rooms.room(group)), rooms.state.agents)
    const panel: HostControl = new HostControl(client, rooms, {
      snapshot: room => app.snapshot(room),
      restore: (room, value, digest, previous) => {
        app.restore(room, value, digest, previous)
        if (previous && room === failGroup) throw new Error('模拟恢复中断')
      },
      suspendForTransfer: room => app.suspendForTransfer(room), recover: room => app.recover(room),
    })
    sessions.push({ app, panel })
    const call = (name: string, input: Record<string, unknown> = {}) =>
      panel.command('control.' + name, { conversationId: id, requestId: randomUUID(), ...input })
    const preview = () => call('preview') as Promise<TakeoverPreview>
    const saved = () => call('savedProgress') as Promise<SavedProgress[]>
    const take = async () => {
      const { headHash, expectedFence } = await preview()
      await call('takeover', { headHash, expectedFence, confirmed: true })
    }
    const plan = async (taskId: string, conversationId = id) => {
      await app.command('project.plan', { requestId: randomUUID(), conversationId,
        steps: [{ id: taskId, title: '撰写' + taskId, assigneeId: agent.id }] })
      await app.idle()
    }
    const accept = (name: string, requestId = randomUUID()) => app.command('project.accept',
      { requestId, conversationId: id, taskId: name, version: 'v1' })
    await panel.refresh()
    return { app, folder, panel, call, saved, preview, take, plan, accept, refresh: () => panel.refresh(),
      control: () => panel.status(id) }
  }
  const old = await prepare(a)
  await old.plan('base')
  mkdirSync(join(old.folder, '已授权目录'))
  await old.app.command('project.preauthorize', { requestId: randomUUID(), conversationId: id,
    workspace: old.folder, directory: '已授权目录', type: 'md', operation: 'create', confirmed: true })
  const grant = old.app.view(id)?.deliveryGrant
  assert.ok(grant?.available)
  await old.refresh()
  const oldRequest = randomUUID()
  const oldReceipt = await old.accept('base', oldRequest)
  if (decision === 'delivered') {
    await old.app.command('project.deliver', { conversationId: id, requestId: randomUUID(), taskId: 'base',
      version: 'v1', filename: '本机.md' })
  }
  now += 301_000
  const next = await prepare(b)
  await next.take()
  assert.equal(next.app.view(id)?.deliveryGrant, undefined)
  if (decision !== 'different') await next.accept('base')
  await next.plan('extra')
  await next.accept('extra')
  await next.plan('child', child)
  await next.refresh()
  await old.refresh()
  await old.take()
  await next.refresh()
  await old.refresh()
  assert.equal((await status()).recoveryPending, true)
  assert.equal(old.control().reviewRecovery, true)
  assert.equal(await old.panel.authorize(child, 'generate'), false)
  assert.equal(await next.panel.authorize(id, 'dispatch'), false)
  const choice = async () => {
    const preview = await old.preview()
    assert.ok(preview.conflict)
    assert.equal(preview.conflict.canAdopt, decision === 'same', preview.conflict.reason)
    assert.deepEqual(preview.conflict.localTasks.map(t => t.id), ['base'])
    assert.deepEqual(preview.tasks.map(t => t.id), ['base', 'extra', 'child'])
    assert.doesNotMatch(JSON.stringify(preview), /候选稿|本机.md/)
    return { requestId: randomUUID(), token: preview.conflict.token, confirmed: true }
  }
  const reopen = async () => {
    old.panel.close()
    old.app.stop()
    await old.app.idle()
    return prepare(a)
  }
  return { old, next, id, child, reopen, choice, oldRequest, oldReceipt, status, calls, runs, grant,
    fail: (action: string) => { drop = action }, interrupt: (room: string) => { failGroup = room } }
}

test('P13 · 先核对再选择，暂停变更和旧清单均阻止采纳，整组恢复失败必须全部回滚', async t => {
  const f = await conflict(t)
  const request = await f.choice()
  const before = f.old.app.snapshot(f.id)
  await assert.rejects(f.old.call('adoptProgress', { ...request, confirmed: false }), /确认/)
  await assert.rejects(f.old.call('abandonTakeover', { ...request, confirmed: false }), /确认/)
  await assert.rejects(f.old.call('adoptProgress', { ...request, force: true }), /确认/)
  await assert.rejects(f.next.call('adoptProgress', request), /失效|变化/)
  await f.next.call('pause')
  await assert.rejects(f.old.call('adoptProgress', request), /失效|变化/)
  await f.next.call('withdraw')
  const retry = await f.choice()
  f.interrupt(f.child)
  await assert.rejects(f.old.call('adoptProgress', retry))
  assert.deepEqual(f.old.app.snapshot(f.id), before)
  assert.deepEqual(f.old.app.view(f.child)?.tasks, [])
  assert.deepEqual(await f.old.saved(), [])
  assert.equal((await f.status()).recoveryPending, true)
  f.interrupt('')
  await f.old.call('adoptProgress', retry)
  assert.equal(f.old.control().canRun, true)
  assert.equal(f.old.app.view(f.child)?.tasks[0].text, '候选稿 child')
  assert.deepEqual(f.runs, ['base', 'extra', 'child'])
})

test('P13 · 采纳后确认回执丢失，重登和双击不重跑，旧验收只读原回执，新候选须手动交付', async t => {
  const f = await conflict(t)
  const request = await f.choice()
  const target = join(f.old.folder, '索引.md')
  const original = join(f.old.folder, '原件.txt')
  writeFileSync(original, '原件不得覆盖')
  f.fail('control.confirmRecovery')
  await assert.rejects(f.old.call('adoptProgress', request))
  const resumed = await f.reopen()
  await Promise.all([resumed.call('adoptProgress', request), resumed.call('adoptProgress', request)])
  await assert.rejects(resumed.call('abandonTakeover', request), /请求编号/)
  assert.equal(resumed.control().canRun, true)
  assert.deepEqual(resumed.app.view(f.id)?.deliveryGrant, f.grant)
  assert.equal(await f.next.panel.authorize(f.id, 'dispatch'), false)
  assert.equal(existsSync(target), false)
  const [saved, ...other] = await resumed.saved()
  assert.equal(other.length, 0)
  assert.equal(saved.tasks[0].text, '候选稿 base')
  assert.equal(saved.tasks[0].status, 'accepted')
  assert.deepEqual(await f.next.saved(), [])
  const snapshot = resumed.app.snapshot(f.id)
  assert.deepEqual(await resumed.accept('base', f.oldRequest), f.oldReceipt)
  assert.deepEqual(resumed.app.snapshot(f.id), snapshot)
  assert.equal(JSON.stringify(snapshot).includes(f.oldRequest), false)
  const publish = { requestId: randomUUID(), conversationId: f.id, taskId: 'extra', version: 'v1', filename: '索引.md' }
  const delivered = await resumed.app.command('project.deliver', publish) as { deliveryId: string }
  assert.ok(delivered.deliveryId)
  assert.deepEqual(await resumed.app.command('project.deliver', publish), delivered)
  assert.equal(readFileSync(target, 'utf8'), '候选稿 extra')
  assert.equal(readFileSync(original, 'utf8'), '原件不得覆盖')
  assert.equal(existsSync(join(f.next.folder, '索引.md')), false)
  assert.deepEqual(f.runs, ['base', 'extra', 'child'])
  assert.equal(f.calls.filter(c => c === 'control.confirmRecovery').length, 2)
})

test('P13 · 放弃接回时丢回执，双击不重撤，当前端明确接管再交还，旧撤销请求不能作用于新代次', async t => {
  const f = await conflict(t)
  const request = await f.choice()
  const initial = await f.status()
  f.fail('control.revokeLease')
  await assert.rejects(f.old.call('abandonTakeover', request))
  await Promise.all([f.old.call('abandonTakeover', request), f.old.call('abandonTakeover', request)])
  await f.old.refresh()
  await f.next.refresh()
  const released = await f.status()
  assert.equal(released.deviceId, null)
  assert.equal(released.revision, initial.revision + 1)
  assert.equal(released.head?.hash, initial.head?.hash)
  assert.equal(f.old.control().canRun || f.next.control().canRun, false)
  assert.equal(f.old.app.view(f.id)?.tasks.length, 1)
  await f.next.take()
  assert.equal(f.next.control().canRun, true)
  assert.equal(await f.next.panel.authorize(f.id, 'deliver'), false)
  await f.old.refresh()
  await f.old.take()
  await f.next.refresh()
  await f.old.refresh()
  const nextTerm = await f.status()
  assert.ok(nextTerm.fence > initial.fence)
  await f.old.call('abandonTakeover', request)
  assert.deepEqual(await f.status(), nextTerm)
  await f.old.call('adoptProgress', await f.choice())
  assert.equal(f.old.control().canRun, true)
  assert.equal(await f.next.panel.authorize(f.id, 'generate'), false)
  assert.deepEqual(f.runs, ['base', 'extra', 'child'])
})

for (const kind of ['different', 'delivered'] as const) {
  test('P13 · 不同验收或本地交付证据拒绝覆盖，保留原机后仍可安全退回最新端 ' + kind, async t => {
    const f = await conflict(t, kind)
    const request = await f.choice()
    const before = f.old.app.snapshot(f.id)
    await assert.rejects(f.old.call('adoptProgress', request), /待核对/)
    await f.old.call('abandonTakeover', request)
    await f.next.take()
    assert.equal(f.next.control().canRun, true)
    assert.deepEqual(f.old.app.snapshot(f.id), before)
    if (kind === 'delivered') assert.equal(readFileSync(join(f.old.folder, '本机.md'), 'utf8'), '候选稿 base')
    assert.equal(await f.next.panel.authorize(f.id, 'deliver'), false)
  })
}
