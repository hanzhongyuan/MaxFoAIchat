import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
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
import type { Input } from '../src/shared/api.ts'
import type { PatchReview, PatchSelection } from '../src/shared/patches.ts'

type Release = Decision & { maySend: boolean }

async function fixture(t: TestContext) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'maxfo-revoke-'))
  const home = realpathSync.native(temp.path)
  const store = new SqliteStore(join(home, 'cloud.db'))
  const cloud = createCloud(store, { files: { objectRoot: join(home, 'objects') } })
  const close: (() => Promise<void>)[] = []
  t.after(async () => {
    for (const finish of close.reverse()) await finish()
    store.close()
    temp.remove()
  })
  const credentials = { username: '文件负责人', password: randomUUID() }
  async function install(name: string) {
    const config = installation(join(home, name), 'remote', randomBytes(32).toString('base64'))
    let listener = await listenCloud(cloud, { port: 0 })
    close.push(() => listener.close())
    let network = createCloudClient(listener.url)
    const client = new SyncClient({
      deviceId: config.deviceId, masterKey: config.master,
      openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key),
      call: (action, input, token) => network.call(action, input, token),
    })
    close.push(async () => client.expire())
    return {
      config, client, network,
      disconnect: () => listener.close(),
      reconnect: async () => {
        listener = await listenCloud(cloud, { port: 0 })
        network = createCloudClient(listener.url)
      },
    }
  }
  const { client, config } = await install('workspace')
  const { recoveryKey } = await client.register(credentials.username, credentials.password)
  config.modelPort = { fetch: async () => Response.json({ choices: [{
    message: { role: 'assistant', content: '已核实的基数 315' }, finish_reason: 'stop',
  }] }) }
  const desk = new Desk(client, config)
  close.push(() => desk.close())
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
  const writer = await install('writer')
  const tool = await install('delegate')
  const reader = await install('reader')
  for (const device of [writer, tool]) {
    await device.client.login(credentials.username, credentials.password)
    await device.client.unlockHistory(recoveryKey!)
  }
  const account = new Session(reader.config, reader.network)
  close.push(() => account.close())
  await account.call('login', credentials)
  const { data: unlocked } = await account.call('unlock', { recoveryKey })
  const owner = { client, run, state, workspace: settings.workspace }
  return { owner, writer, tool, reader, account, credentials, readerWorkspace: unlocked.settings!.workspace }
}

test('P37 · 正式文件的覆盖已批准且两笔写入已准备，撤销离线设备使原写入和委托写入同时失效', async t => {
  const { owner, writer, tool, reader, account, credentials, readerWorkspace } = await fixture(t)
  await owner.run('agent.create', { name: '小程', role: '撰稿' })
  const agentId = (await owner.state()).agents[0].id
  const { conversationId: projectId } = await owner.run('create', {
    title: '正式交付', kind: 'project', agentIds: [agentId],
  }) as { conversationId: string }
  const room = { conversationId: projectId }
  await owner.run('send', { ...room, agentId, text: '整理基数' })
  const deadline = Date.now() + 15_000
  let task = (await owner.state()).projects[0].tasks[0]
  while (task?.status !== 'submitted' && Date.now() < deadline) {
    await delay(25)
    task = (await owner.state()).projects[0].tasks[0]
  }
  assert.equal(task?.status, 'submitted', task?.reason)
  const approval = { ...room, taskId: task.id, version: task.version }
  await owner.run('project.accept', approval)
  const path = 'report.md'
  const original = await owner.run('project.deliver', { ...approval, filename: path }) as { deliveryId: string }
  const workspace = new Workspace(owner.client.store, { ownerId: owner.client.session.accountId, projectId })
  const baseline = workspace.snapshot(path)
  assert.equal(baseline.content.toString(), '已核实的基数 315')
  assert.equal(workspace.delivery(original.deliveryId).version, baseline.version)
  const file = await owner.run('patch.read', { ...room, path }) as PatchSelection
  const patch = (before: string, replacement: string) => {
    const start = file.text.indexOf(before)
    return { start, end: start + before.length, before, replacement }
  }
  const edit = await owner.run('patch.merge', { ...room, selectionId: file.selectionId, version: file.version,
    patches: [patch('核实', '校订'), patch('315', '316')],
  }) as PatchReview
  assert.equal(edit.text, '已校订的基数 316')
  const target = { ...room, id: edit.id, version: edit.version }
  await owner.run('patch.accept', { ...target, evidence: '核对校订稿' })
  assert.equal((await owner.run('patch.approve', target) as PatchReview).status, 'approved')

  const status = () => owner.client.call<OwnerStatus>('control.status', { projectId })
  const current = await status()
  const scope = { projectId, objectId: path, purpose: 'submit' }
  const grant = { ...scope, expectedRevision: current.revision, expiresAt: Date.now() + 600_000 }
  await owner.client.call('control.grant', { ...grant, requestId: 'original-write',
    deviceId: writer.config.deviceId, rights: ['write'], delegate: true })
  await writer.client.call('control.grant', { ...grant, requestId: 'tool-write',
    deviceId: tool.config.deviceId, parentId: 'original-write', rights: ['write'] })
  await owner.client.call('control.grant', { ...grant, requestId: 'independent-read',
    deviceId: reader.config.deviceId, rights: ['read'] })
  const check = (client: SyncClient, grantId: string, action: 'read' | 'write') =>
    client.call<{ allowed: boolean, dependencies: { grantId: string }[] }>('control.checkGrant', {
      ...scope, grantId, action,
    })
  const proposal = (actorDeviceId: string, grantId: string) => ({
    ...scope, actorDeviceId, grantId, action: 'write', confirmed: true, recoverable: true,
    expectedRevision: current.revision, fence: current.fence, expiresAt: grant.expiresAt,
    approvalId: randomUUID(), decisionId: randomUUID(), operationId: randomUUID(),
    effectId: randomUUID(), attemptId: randomUUID(), recipientId: current.deviceId!, endpointId: 'workspace',
    inputVersion: file.version, contentHash: edit.version, parametersHash: digest(JSON.stringify(target)),
  })
  const direct = proposal(writer.config.deviceId, 'original-write')
  const delegated = proposal(tool.config.deviceId, 'tool-write')
  assert.equal((await check(writer.client, direct.grantId, 'write')).allowed, true)
  assert.deepEqual((await check(tool.client, delegated.grantId, 'write')).dependencies.map(g => g.grantId),
    [delegated.grantId, direct.grantId])
  const plans = [direct, delegated]
  await Promise.all(plans.map(async plan => {
    await owner.client.call('control.approve', plan)
    const prepared = await owner.client.call<Release>('control.prepare', plan)
    assert.equal(prepared.status, 'PREPARED')
    assert.equal(prepared.maySend, false)
  }))
  const pending = () => owner.client.call<Release[]>('control.pending', { projectId })
  assert.equal((await pending()).length, 2)
  await assert.rejects(owner.run('patch.commit', target), /交付授权/)
  await writer.disconnect()
  const { data } = await account.call('device.revoke', { deviceId: writer.config.deviceId })
  assert.equal(data.devices.find(d => d.id === writer.config.deviceId)?.revoked, true)
  await account.call('logout', {})
  const login = await reader.client.login(credentials.username, credentials.password)
  assert.equal(login.locked, false)
  assert.equal(login.deviceId, reader.config.deviceId)
  await writer.reconnect()

  // The release itself must revalidate both reservations without relying on a
  // prior checkGrant, a pause, a clock advance or a change of scheduling device.
  const results = await Promise.all(plans.map(plan => owner.client.call<Release>('control.release', plan)))
  for (const [index, result] of results.entries()) {
    assert.equal(result.decisionId, plans[index].decisionId)
    assert.equal(result.status, 'ABORTED')
    assert.equal(result.maySend, false)
    assert.equal(result.attemptId, undefined)
    assert.ok(Date.now() < result.deadline!)
  }
  assert.deepEqual(await pending(), [])
  const after = await status()
  assert.equal(after.fence, current.fence)
  assert.equal(after.revision, current.revision)
  assert.equal(after.active, true)
  assert.equal(after.deviceId, current.deviceId)
  assert.equal(after.restricted, false)
  assert.ok(Date.now() < grant.expiresAt)
  await assert.rejects(check(writer.client, direct.grantId, 'write'), /AUTH_DEVICE_REVOKED|AUTH_SESSION_INVALID/)
  await assert.rejects(check(tool.client, delegated.grantId, 'write'), /CONTROL_GRANT_REVOKED/)
  const readOnly = 'independent-read'
  await assert.rejects(check(reader.client, readOnly, 'write'), /CONTROL_GRANT_REVOKED/)
  await assert.rejects(owner.client.call('control.approve', proposal(reader.config.deviceId, readOnly)), /CONTROL_GRANT_REVOKED/)
  // A test driver joins the read decision to the owner's existing file command.
  // The remote installation never receives the workspace path or a file handle.
  const permission = await check(reader.client, readOnly, 'read')
  assert.equal(permission.allowed, true)
  assert.deepEqual(permission.dependencies.map(g => g.grantId), [readOnly])
  const reread = await owner.run('patch.read', { ...room, path }) as PatchSelection
  assert.equal(reread.version, baseline.version)
  assert.equal(reread.text, file.text)
  assert.equal((await owner.run('patch.get', target) as PatchReview).status, 'approved')
  assert.deepEqual(workspace.snapshot(path), baseline)
  assert.deepEqual(readFileSync(join(owner.workspace, path)), baseline.content)
  assert.deepEqual(workspace.deliveries().map(d => d.id), [original.deliveryId])
  assert.deepEqual(workspace.pending(), [])
  assert.equal(existsSync(join(readerWorkspace, path)), false)
})
