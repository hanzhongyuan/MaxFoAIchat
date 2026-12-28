import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { Workspace } from '../src/app/workspace/index.ts'
import { createCloud, createCloudClient, listenCloud } from '../src/cloud/index.ts'
import type { Decision } from '../src/cloud/control/effects.ts'
import { digest, initialState, installation } from '../src/host/config.ts'
import type { OwnerStatus } from '../src/host/control-snapshots.ts'
import { Desk } from '../src/host/desk.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, TakeoverPreview } from '../src/shared/api.ts'

type Release = Decision & { maySend: boolean }

async function fixture(t: TestContext) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'maxfo-p37-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore(join(home, 'cloud.db'))
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const server = process.env.MAXFO_P37_TRANSPORT === 'embedded' ? undefined : await listenCloud(cloud, { port: 0 })
  const network = server ? createCloudClient(server.url) : cloud
  t.diagnostic(server ? '本机 HTTP 回环' : '进程内云服务')
  const cleanup: (() => Promise<void>)[] = []
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
    await server?.close()
    db.close()
    temp.remove()
  })
  const attempts: string[] = []
  const models: string[] = []
  function install(name: string, vault = randomBytes(32).toString('base64')) {
    const config = installation(join(home, name), 'remote', vault)
    config.modelPort = { fetch: async () => {
      models.push(name)
      return Response.json({ choices: [{
        message: { role: 'assistant', content: '已验收基数 315' }, finish_reason: 'stop',
      }] })
    } }
    const client = new SyncClient({
      deviceId: config.deviceId, masterKey: config.master,
      openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key),
      call: async (action, input, token) => {
        const result = await network.call(action, input, token)
        if (action === 'control.release' && (result as Release).maySend) attempts.push((result as Release).attemptId!)
        return result
      },
    })
    cleanup.push(async () => client.expire())
    const session = () => {
      const host = new Session(config, network)
      cleanup.push(() => host.close())
      return host
    }
    return { config, client, session }
  }
  const old = install('original')
  const next = install('successor')
  const tool = install('delegate')
  const reader = install('reader')
  const credentials = { username: '项目负责人', password: randomUUID() }
  const password = randomUUID()
  const owner = await old.client.register(credentials.username, credentials.password)
  const peer = await tool.client.register('协作方', password)
  await next.client.login(credentials.username, credentials.password)
  await next.client.unlockHistory(owner.recoveryKey!)
  await reader.client.login(peer.username, password)
  await reader.client.unlockHistory(peer.recoveryKey!)
  const request = await old.client.call<{ id: string }>('chat.request', { username: peer.username })
  await tool.client.call('chat.respond', { requestId: request.id, accept: true })
  const desk = new Desk(old.client, old.config)
  let closed = false
  cleanup.push(async () => { if (!closed) await desk.close() })
  await desk.start()
  const state = async () => {
    const data = initialState('remote')
    await desk.project(data)
    return data
  }
  const run = (action: string, input: Input = {}) => desk.action(action, { requestId: randomUUID(), ...input })
  const settings = (await state()).settings!
  await run('settings.save', { settings: { ...settings, model: {
    ...settings.model, provider: 'local', model: 'local-test', roles: ['chat'],
  } } })
  async function backup() {
    await desk.close()
    closed = true
    old.client.expire()
    cpSync(old.config.home, join(home, 'backup'), { recursive: true })
    return install('backup', old.config.master.toString('base64'))
  }
  return { old, next, tool, reader, owner, peer, credentials, state, run, backup, models, attempts, settings }
}

test('P17 / P37 · 撤销原调度设备后，接管端重登仍显示跨账号委托的未决回单，核销后清除提示', async t => {
  const f = await fixture(t)
  const { old, next, tool, reader, peer, credentials, run, state } = f
  await run('agent.create', { name: '小程', role: '核对基数' })
  const agentId = (await state()).agents[0].id
  const { conversationId: projectId } = await run('create', {
    kind: 'project', title: '年报复核', agentIds: [agentId], memberIds: [peer.accountId],
  }) as { conversationId: string }
  const room = { conversationId: projectId }
  const project = (data: AppState) => data.projects.find(p => p.conversationId === projectId)!
  const assignment = { ...room, agentId, requestId: randomUUID(), text: '核对年报基数' }
  await run('send', assignment)
  const deadline = Date.now() + 15_000
  let task = project(await state()).tasks[0]
  while (task?.status !== 'submitted' && Date.now() < deadline) {
    await delay(25)
    task = project(await state()).tasks[0]
  }
  assert.equal(task?.status, 'submitted', task?.reason)
  const target = { ...room, taskId: task.id, version: task.version }
  const filename = 'report.md'
  await run('project.accept', target)
  await run('project.deliver', { ...target, filename })
  await run('project.revise', { ...target, corrected: true, text: '更正稿 316' })
  await run('open', room)
  const draft = project(await state()).tasks.find(row => row.id !== task.id)!
  assert.equal(draft.status, 'submitted')
  const workspace = new Workspace(old.client.store, { ownerId: f.owner.accountId, projectId })
  const original = workspace.snapshot(filename)
  assert.equal(original.content.toString(), '已验收基数 315')
  const status = await old.client.call<OwnerStatus>('control.status', { projectId })
  assert.equal(status.deviceId, old.config.deviceId)
  assert.ok(status.head)
  const group = (await state()).conversations.find(r => r.id === projectId)!
  const scope = { projectId, objectId: filename, purpose: 'submit' }
  const grant = { ...scope, expectedRevision: status.revision, expiresAt: Date.now() + 600_000 }
  const guest = { accountId: peer.accountId, targetIdentityVersion: peer.identityVersion, audienceRevision: group.revision }
  await next.client.call('control.grant', { ...grant, requestId: 'original', deviceId: old.config.deviceId,
    rights: ['write'], delegate: true })
  await old.client.call('control.grant', { ...grant, ...guest, requestId: 'derived', parentId: 'original',
    deviceId: tool.config.deviceId, rights: ['write'] })
  await next.client.call('control.grant', { ...grant, ...guest, requestId: 'read', deviceId: reader.config.deviceId,
    rights: ['read'] })
  const check = (client: SyncClient, grantId: string, action: 'read' | 'write') =>
    client.call<{ allowed: boolean, dependencies: { grantId: string }[] }>('control.checkGrant', { ...scope, grantId, action })
  assert.deepEqual((await check(tool.client, 'derived', 'write')).dependencies.map(g => g.grantId), ['derived', 'original'])
  const proposal = (content: string) => ({
    ...grant, action: 'write', actorId: peer.accountId, actorDeviceId: tool.config.deviceId, grantId: 'derived',
    confirmed: true, recoverable: true, fence: status.fence, approvalId: randomUUID(),
    operationId: randomUUID(), effectId: randomUUID(), decisionId: randomUUID(), attemptId: randomUUID(),
    inputVersion: original.version, recipientId: old.config.deviceId, endpointId: 'local-simulation',
    contentHash: digest(content), parametersHash: digest(filename),
  })
  const released = proposal('更正稿 316')
  const reserved = proposal('更正稿 317')
  for (const op of [released, reserved]) {
    await old.client.call('control.approve', op)
    assert.equal((await old.client.call<Release>('control.prepare', op)).status, 'PREPARED')
  }
  const first = await old.client.call<Release>('control.release', released)
  assert.equal(first.maySend, true)
  assert.equal(first.attemptId, released.attemptId)
  assert.equal((await next.client.call<Release[]>('control.pending', { projectId })).length, 2)
  const restored = await f.backup()
  assert.equal(restored.config.deviceId, old.config.deviceId)
  await next.client.logout()
  const host = next.session()
  await host.call('login', credentials)
  const { data } = await host.call('device.revoke', { deviceId: old.config.deviceId })
  assert.equal(data.devices.find(device => device.id === old.config.deviceId)?.revoked, true)
  const recovered = restored.session()
  await assert.rejects(recovered.call('login', credentials), /设备已被撤销/)
  await assert.rejects(recovered.call('send', assignment), /请先登录/)
  await assert.rejects(check(tool.client, 'derived', 'write'), /CONTROL_GRANT_REVOKED/)
  await assert.rejects(check(reader.client, 'read', 'write'), /CONTROL_GRANT_REVOKED/)
  assert.equal((await check(reader.client, 'read', 'read')).allowed, true)
  const preview = (await host.call('control.preview', room)).result as TakeoverPreview
  assert.equal(preview.pending, 1)
  assert.equal(preview.expectedFence, status.fence)
  assert.equal(preview.headHash, status.head.hash)
  assert.equal(preview.tasks.find(row => row.id === draft.id)?.status, 'submitted')
  const { data: taken } = await host.call('control.takeover', {
    ...room, requestId: randomUUID(), confirmed: true, expectedFence: preview.expectedFence, headHash: preview.headHash,
  })
  assert.equal(project(taken).control?.holderId, next.config.deviceId)
  assert.match(project(taken).control!.label!, /1 项外部操作待核对/)
  assert.equal(project(taken).tasks.find(row => row.id === draft.id)?.text, '更正稿 316')
  assert.equal(existsSync(join(taken.settings!.workspace, filename)), false)
  await host.call('logout', {})
  await host.call('login', credentials)
  const { data: reopened } = await host.call('open', room)
  const beforePreview = project(reopened).control!.label!
  const refreshed = await host.call('control.preview', room)
  assert.equal((refreshed.result as TakeoverPreview).pending, 1)
  assert.match(project(refreshed.data).control!.label!, /1 项外部操作待核对/)
  t.diagnostic('重登后首次打开为「' + beforePreview + '」，预览后为「' + project(refreshed.data).control!.label + '」')
  const receipt = { ...released, verifiedByUser: true, result: 'rejected', keyClosed: true,
    evidenceHash: digest('本地模拟出口拒绝写入并关闭原操作号') }
  await host.call('logout', {})
  await next.client.login(credentials.username, credentials.password)
  const current = await next.client.call<OwnerStatus>('control.status', { projectId })
  assert.equal(current.fence, status.fence + 1)
  assert.equal(current.recoveryPending, false)
  const aborted = await next.client.call<Release>('control.release', reserved)
  assert.equal(aborted.status, 'ABORTED')
  assert.equal(aborted.maySend, false)
  assert.equal(aborted.attemptId, undefined)
  const replay = await next.client.call<Release>('control.release', released)
  assert.equal(replay.status, 'RELEASED_TO_SEND')
  assert.equal(replay.maySend, false)
  assert.equal(replay.attemptId, first.attemptId)
  assert.equal(replay.receipt, undefined)
  const pending = () => next.client.call<Release[]>('control.pending', { projectId })
  await assert.rejects(next.client.call('control.receipt', { ...receipt, keyClosed: false }), /CONTROL_RECEIPT_UNKNOWN/)
  assert.deepEqual((await pending()).map(row => row.attemptId), [first.attemptId])
  const closed = await next.client.call<Release>('control.receipt', receipt)
  assert.equal(closed.receipt?.source, 'owner')
  assert.equal(closed.receipt?.by.deviceId, next.config.deviceId)
  assert.equal(closed.receipt?.result, 'rejected')
  assert.equal(closed.receipt?.evidenceHash, receipt.evidenceHash)
  assert.deepEqual(await next.client.call('control.receipt', receipt), closed)
  assert.deepEqual(await pending(), [])
  assert.equal((await next.client.call<Release>('control.release', released)).maySend, false)
  await next.client.logout()
  await host.call('login', credentials)
  const settled = await host.call('control.preview', room)
  assert.equal((settled.result as TakeoverPreview).pending, 0)
  assert.doesNotMatch(project(settled.data).control!.label!, /外部操作待核对/)
  t.diagnostic('原尝试核销后未决数为 0，调度提示为「' + project(settled.data).control!.label + '」')
  assert.deepEqual(f.attempts, [first.attemptId])
  assert.deepEqual(f.models, ['original'])
  assert.deepEqual(readFileSync(join(f.settings.workspace, filename)), original.content)
  // Check the captured first view last so failures still exercise receipt reconciliation and cleanup.
  assert.match(beforePreview, /1 项外部操作待核对/, '接管端重登后首次打开项目就应显示仍在途的操作数量')
})
