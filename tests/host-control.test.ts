import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { ProjectAutomation, type AutomationOptions } from '../src/app/automation/index.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { HostControl } from '../src/host/control.ts'
import type { OwnerStatus, ProjectHooks } from '../src/host/control-snapshots.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

async function fixture(t: TestContext) {
  const db = new SqliteStore()
  const files = mkdtempDisposableSync(join(tmpdir(), 'maxfo-control-'))
  const workspace = realpathSync.native(files.path)
  let now = Date.now()
  const cloud = createCloud(db, { auth: { now: () => now } })
  const apps: ProjectAutomation[] = []
  const panels: HostControl[] = []
  const events: string[] = []
  const failures = new Set<string>()
  const call: Call = async (action, input, token) => {
    if (action.startsWith('control.')) events.push(action)
    const reply = await cloud.call(action, input, token)
    if (failures.has(action)) {
      if (action === 'control.chunk') return { ...(reply as object), chunk: 'AQID' }
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return reply
  }
  const client = (deviceId: string) => new SyncClient({
    deviceId, masterKey: randomBytes(32), call, now: () => now, openStore: () => new SqliteStore(),
  })
  const a = client('original')
  const b = client('spare')
  t.after(async () => {
    for (const panel of panels) panel.close()
    for (const app of apps) { app.stop(); await app.idle() }
    a.expire()
    b.expire()
    db.close()
    files.remove()
  })
  const password = randomUUID()
  const account = await a.register('陈悦', password)
  const bot = await a.call<{id: string}>('chat.createAgent', {
    requestId: randomUUID(), name: '小程', role: '写作', shared: false,
  })
  const room = (title: string, parentId?: string) => a.call<ConversationView>('chat.create', {
    requestId: randomUUID(), kind: parentId ? 'task' : 'project', title,
    memberIds: [], agentIds: [bot.id], ...(parentId && { parentId }),
  })
  const { id: projectId } = await room('双语年报')
  const { id: childId } = await room('英文版', projectId)
  await b.login(account.username, password)
  await b.unlockHistory(account.recoveryKey!)
  const prepare = async (device: SyncClient, hooks?: ProjectHooks, generate?: AutomationOptions['generate']) => {
    const rooms = new Rooms(device, await device.refresh(), randomBytes(32))
    const app = new ProjectAutomation(device.store, {
      workspace, accountId: rooms.accountId,
      generate: generate ?? (async () => '第三章 财务报告'),
      post: async (conversationId, text, agentId, clientId) => {
        await device.send(conversationId, text, { agentId, clientId })
      },
      authorize: (conversationId, kind) => panel.authorize(conversationId, kind),
    })
    apps.push(app)
    for (const id of [projectId, childId]) app.ensure(rooms.view(rooms.room(id)), rooms.state.agents)
    const panel: HostControl = new HostControl(device, rooms, hooks ?? {
      snapshot: id => app.snapshot(id),
      restore: (id, value, expectedDigest) => app.restore(id, value, expectedDigest),
      suspendForTransfer: id => app.suspendForTransfer(id),
      recover: id => app.recover(id),
    })
    panels.push(panel)
    await panel.refresh()
    const request = (action: string, options: Record<string, unknown> = {}) =>
      panel.command('control.' + action, { requestId: randomUUID(), conversationId: projectId, ...options })
    const auth = (kind: 'dispatch' | 'generate' | 'deliver') => panel.authorize(childId, kind)
    return { app, panel, auth, request, status: () => panel.status(projectId) }
  }
  return {
    a, b, bot, projectId, childId, prepare, events, failures, workspace,
    status: () => a.call<OwnerStatus>('control.status', { projectId }),
    expireLease: () => { now += 301_000 },
  }
}

test('项目调度首次派工领取，暂停先显示待处理，撤回和恢复严格核对已有请求', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  const two = await f.prepare(f.b)
  assert.equal(one.status().canRun, true)
  assert.equal(await one.auth('generate'), false)
  assert.equal(await one.auth('deliver'), false)
  assert.equal((await f.status()).fence, 0)
  assert.equal(await one.auth('dispatch'), true)
  assert.equal(await one.auth('generate'), true)
  assert.equal(await one.auth('deliver'), true)
  assert.equal(await two.auth('dispatch'), false)
  assert.equal(one.panel.status(f.childId).holderId, 'original')
  const pause = { requestId: randomUUID() }
  await two.request('pause', pause)
  await two.request('pause', pause)
  assert.equal(two.status().paused, false)
  assert.equal(two.status().pending, true)
  assert.equal((await f.status()).pendingPauseCount, 1)
  await assert.rejects(two.request('withdraw', pause), /请求编号/)
  await assert.rejects(one.request('withdraw'), /没有可撤回/)
  assert.equal(await one.auth('generate'), false)
  await two.request('withdraw')
  assert.equal(await one.auth('generate'), true)
  await two.request('pause')
  await one.panel.refresh()
  assert.equal(one.status().paused, true)
  assert.equal(one.panel.status(f.childId).paused, true)
  await assert.rejects(two.request('resume'), /调度设备/)
  await assert.rejects(two.request('withdraw'), /没有可撤回/)
  await one.request('resume')
  assert.equal(await one.auth('generate'), true)
  one.panel.close()
  assert.equal(await one.auth('dispatch'), false)
  assert.equal(one.status().canRun, false)
})

test('主动接管只在新端确认。移交前可撤销，移交后主群和小群同时恢复，正式目录仍属于原端', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  const two = await f.prepare(f.b)
  for (const id of [f.projectId, f.childId]) {
    await one.app.command('project.plan', {
      requestId: randomUUID(), conversationId: id, steps: [{ id: 'report', title: '第三章', assigneeId: f.bot.id }],
    })
    await one.app.idle()
    assert.equal(one.app.view(id)?.tasks[0].status, 'submitted')
  }
  await two.panel.refresh()
  await assert.rejects(two.request('takeover'), /确认接管/)
  await two.request('takeover', { confirmed: true })
  assert.equal(two.status().transfer, true)
  assert.equal(await one.auth('dispatch'), false)
  await two.request('cancel')
  assert.equal(await one.auth('generate'), true)
  await two.request('takeover', { confirmed: true, conversationId: f.childId })
  await one.panel.refresh()
  assert.equal((await f.status()).recoveryPending, true)
  assert.equal(await two.auth('dispatch'), false)
  await two.panel.refresh()
  assert.equal(two.status().canRun, true, two.status().label)
  assert.equal(await one.auth('generate'), false)
  assert.equal(await two.auth('generate'), true)
  assert.equal(await two.auth('deliver'), false)
  assert.equal(two.status().holderId, 'spare')
  for (const id of [f.projectId, f.childId]) {
    assert.equal(two.app.view(id)?.tasks[0].status, 'submitted')
    assert.equal(two.app.view(id)?.tasks[0].id, 'report')
    assert.equal(f.b.cursor(id), f.a.cursor(id))
  }
  assert.equal(f.events.filter(e => e === 'control.handoff').length, 1)
  assert.equal(f.events.filter(e => e === 'control.confirmRecovery').length, 1)
})

test('备用设备只在原资格失效后自动接管，过期设备不可继续使用旧资格', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  const two = await f.prepare(f.b)
  assert.equal(await one.auth('dispatch'), true)
  await one.request('backup', { deviceId: 'spare' })
  assert.equal(one.status().backupDeviceId, 'spare')
  await two.panel.refresh()
  assert.equal(two.status().canRun, false)
  assert.equal(two.status().holderId, 'original')
  f.expireLease()
  await two.panel.refresh()
  assert.equal(two.status().canRun, true, two.status().label)
  assert.equal(two.status().holderId, 'spare')
  assert.equal(await one.auth('dispatch'), false)
  assert.equal((await f.status()).fence, 2)
})

test('预览只返回主群和小群在途清单，不能启动接管，也不能用旧清单授权新进度', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  const two = await f.prepare(f.b)
  for (const conversationId of [f.projectId, f.childId]) {
    await one.app.command('project.plan', {
      requestId: randomUUID(), conversationId,
      steps: [{ id: 'report', title: '第三章', assigneeId: f.bot.id }],
    })
    await one.app.idle()
  }
  await one.panel.refresh()
  const before = await f.status()
  const preview = await two.request('preview') as {
    expectedFence: number, headHash: string, pending: number, syncedAt: number,
    tasks: { conversationId: string, title: string, status: string }[],
  }
  assert.equal(preview.expectedFence, before.fence)
  assert.equal(preview.headHash, before.head?.hash)
  assert.equal(preview.syncedAt, before.head?.committedAt)
  assert.equal(preview.pending, 0)
  assert.deepEqual(preview.tasks.map(t => t.conversationId), [f.projectId, f.childId])
  assert.equal(preview.tasks[1].status, 'submitted')
  assert.equal(preview.tasks[0].title, '第三章')
  assert.doesNotMatch(JSON.stringify(preview), /财务报告/)
  assert.deepEqual(await f.status(), before)
  assert.equal(two.app.view(f.projectId)?.tasks.length, 0)
  await one.app.command('project.accept', {
    requestId: randomUUID(), conversationId: f.childId, taskId: 'report', version: 'v1',
  })
  await one.panel.refresh()
  await assert.rejects(two.request('takeover', {
    confirmed: true, expectedFence: preview.expectedFence, headHash: preview.headHash,
  }), /进度已变化/)
  assert.equal((await f.status()).transfer, null)
  assert.equal(await one.auth('generate'), true)
})

test('原工作区设备接回项目后可以继续交付新设备验收的同一候选', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  const two = await f.prepare(f.b)
  const conversationId = f.projectId
  await one.app.command('project.plan', {
    requestId: randomUUID(), conversationId,
    steps: [{ id: 'report', title: '第三章', assigneeId: f.bot.id }],
  })
  await one.app.idle()
  await two.panel.refresh()
  await two.request('takeover', { confirmed: true })
  await one.panel.refresh()
  await two.panel.refresh()
  assert.equal(two.status().canRun, true, two.status().label)
  const approval = { requestId: randomUUID(), conversationId, taskId: 'report', version: 'v1' }
  await two.app.command('project.accept', approval)
  await two.app.idle()
  assert.equal(two.app.view(conversationId)?.tasks[0].status, 'accepted')
  assert.equal(await two.auth('deliver'), false)
  await one.request('takeover', { confirmed: true })
  await two.panel.refresh()
  await one.panel.refresh()
  assert.equal(one.status().canRun, true, one.status().label)
  assert.equal(await one.auth('deliver'), true)
  assert.equal(await two.auth('generate'), false)
  assert.equal(one.app.view(conversationId)?.tasks[0].status, 'accepted')
  await one.app.command('project.accept', approval)
  assert.equal(one.app.view(conversationId)?.tasks.length, 1)
  await one.app.command('project.deliver', { ...approval, requestId: randomUUID(), filename: '年报.md' })
  assert.equal(readFileSync(join(f.workspace, '年报.md'), 'utf8'), '第三章 财务报告')
})

test('发送已获放行但尚无结果，接管后独立工作继续，迟到回执只核销原操作', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  const two = await f.prepare(f.b)
  assert.equal(await one.auth('dispatch'), true)
  await one.panel.refresh()
  const state = await f.status()
  const operation = {
    projectId: f.projectId, expectedRevision: state.revision, fence: state.fence,
    confirmed: true, recoverable: true, expiresAt: Date.now() + 120_000,
    approvalId: randomUUID(), decisionId: randomUUID(), operationId: randomUUID(),
    effectId: randomUUID(), attemptId: randomUUID(), actorDeviceId: 'original',
    objectId: 'draft', action: 'send', purpose: 'report', recipientId: 'reviewer', endpointId: 'mail',
    inputVersion: '1', contentHash: randomBytes(32).toString('hex'), parametersHash: randomBytes(32).toString('hex'),
  }
  await f.a.call('control.approve', operation)
  await f.a.call('control.prepare', operation)
  assert.equal((await f.a.call<{ maySend: boolean }>('control.release', operation)).maySend, true)
  assert.equal(await one.auth('deliver'), false)
  await two.panel.refresh()
  assert.equal((await two.request('preview') as {pending: number}).pending, 1)
  await two.request('takeover', { confirmed: true })
  await one.panel.refresh()
  await two.panel.refresh()
  assert.equal(await two.auth('generate'), true)
  assert.equal(await two.auth('dispatch'), true)
  assert.match(two.status().label!, /待核对/)
  await f.a.call('control.receipt', {
    ...operation, result: 'completed', evidenceHash: randomBytes(32).toString('hex'),
  })
  assert.equal((await two.request('preview') as {pending: number}).pending, 0)
  assert.equal(f.events.filter(e => e === 'control.release').length, 1)
  assert.equal(await one.auth('generate'), false)
})

test('正在生成时接管，旧端停稳才交接，任务保留暂停原因并等用户恢复', { timeout: 12_000 }, async t => {
  const f = await fixture(t)
  let begin!: () => void
  const started = new Promise<void>(resolve => { begin = resolve })
  const one = await f.prepare(f.a, undefined, async ({ signal }) => {
    begin()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return '迟到的候选'
  })
  const two = await f.prepare(f.b)
  const conversationId = f.childId
  await one.app.command('project.plan', {
    requestId: randomUUID(), conversationId, steps: [{ id: 'report', title: '第三章', assigneeId: f.bot.id }],
  })
  await started
  await two.panel.refresh()
  await two.request('takeover', { confirmed: true })
  await one.panel.refresh()
  await two.panel.refresh()
  assert.equal(two.status().canRun, true, two.status().label)
  assert.equal(two.app.view(conversationId)?.tasks[0].status, 'paused')
  assert.equal(one.app.view(conversationId)?.tasks[0].status, 'paused')
  assert.equal(await one.auth('generate'), false)
  await two.app.command('project.resume', { conversationId, requestId: randomUUID(), taskId: 'report' })
  await two.app.idle()
  assert.equal(two.app.view(conversationId)?.tasks[0].text, '第三章 财务报告')
})

test('快照已提交但回执丢失，原调度端核对同一份密文，不重复导入项目或派工', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  await one.app.command('project.plan', {
    requestId: randomUUID(), conversationId: f.projectId,
    steps: [{ id: 'summary', title: '汇总财务数据', assigneeId: f.bot.id }],
  })
  await one.app.idle()
  f.failures.add('control.append')
  await one.panel.refresh()
  f.failures.clear()
  assert.equal((await f.status()).head?.position, 1)
  await one.panel.refresh()
  assert.equal(one.status().canRun, true, one.status().label)
  assert.equal(await one.auth('generate'), true)
  assert.equal(f.events.filter(e => e === 'control.append').length, 1)
  const tasks = one.app.view(f.projectId)?.tasks
  assert.equal(tasks?.length, 1)
  assert.equal(tasks?.[0].id, 'summary')
})

test('尚无完整快照时备用设备不直接领取，确认可以重做后仍不转移原工作区权限', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  const two = await f.prepare(f.b)
  assert.equal(await one.auth('dispatch'), true)
  await f.a.call('control.setBackup', {
    projectId: f.projectId, requestId: randomUUID(), expectedRevision: (await f.status()).revision, deviceId: 'spare',
  })
  assert.equal((await f.status()).head, null)
  f.expireLease()
  await two.panel.refresh()
  assert.equal(two.status().canRun, false)
  assert.equal((await f.status()).fence, 1)
  await two.request('takeover', { confirmed: true })
  assert.equal(await two.auth('generate'), true)
  assert.equal(await two.auth('deliver'), false)
})

test('无备用时等待手工接管，分片异常阻止解锁，重新核对完成后才可恢复', async t => {
  const f = await fixture(t)
  const body = '机密资料'.repeat(100_000)
  const restored: string[] = []
  const hooks: ProjectHooks = {
    snapshot: id => id === f.childId ? body : '计划',
    restore: (id, value) => {
      assert.equal(value, id === f.childId ? body : '计划')
      restored.push(id)
    },
    suspendForTransfer: async () => {}, recover: () => {},
  }
  const one = await f.prepare(f.a, hooks)
  const two = await f.prepare(f.b, hooks)
  assert.equal(await one.auth('dispatch'), true)
  await one.panel.refresh()
  assert.ok(f.events.includes('control.stage'))
  assert.equal(f.events.filter(e => e === 'control.commit').length, 1)
  await one.panel.refresh()
  assert.equal(f.events.filter(e => e === 'control.commit').length, 1)
  f.expireLease()
  await two.panel.refresh()
  assert.equal(two.status().holderId, 'original')
  assert.equal(two.status().canRun, false)
  assert.equal(await two.auth('dispatch'), false)
  f.failures.add('control.chunk')
  await assert.rejects(two.request('takeover', { confirmed: true }), /不完整/)
  assert.equal((await f.status()).recoveryPending, true)
  assert.deepEqual(restored, [])
  assert.equal(await two.auth('generate'), false)
  f.failures.clear()
  await two.panel.refresh()
  assert.deepEqual(restored, [f.projectId, f.childId])
  assert.equal(await two.auth('generate'), true)
})

test('接管确认后云端已收到请求但回执丢失，同端仅核对已获批的下一代调度权', async t => {
  const f = await fixture(t)
  const one = await f.prepare(f.a)
  const two = await f.prepare(f.b)
  assert.equal(await one.auth('dispatch'), true)
  f.expireLease()
  await two.panel.refresh()
  f.failures.add('control.acquire')
  await assert.rejects(two.request('takeover', { confirmed: true, expectedFence: 1, headHash: null }), /控制请求待核实/)
  f.failures.clear()
  assert.equal((await f.status()).recoveryPending, true)
  await two.panel.refresh()
  assert.equal((await f.status()).fence, 2)
  assert.equal(await two.auth('generate'), true)
  assert.equal(f.events.filter(e => e === 'control.acquire').length, 2)
})
