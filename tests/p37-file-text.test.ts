import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { digest, Workspace } from '../src/app/workspace/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { fileTextPurpose } from '../src/cloud/control/file-copy.ts'
import { createCloud } from '../src/cloud/index.ts'
import { installation, settings } from '../src/host/config.ts'
import { Desk } from '../src/host/desk.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { FileTextOptions, FileTextResult, FileTextReview, FileTextSelection } from '../src/shared/file-text.ts'

/** Four separate installed clients and authenticated desks. All files and
 * generated accounts live in a disposable local directory, with no listeners. */
async function fixture(t: TestContext) {
  const temp = mkdtempDisposableSync(join(process.cwd(), 'tmp-p37-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore(join(home, 'cloud.db'))
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const calls: {action: string; input: Input}[] = []
  const network: { lost: string; beforeRelease?: () => Promise<void>; afterRelease?: () => Promise<void> } = { lost: '' }
  let sends = 0, models = 0
  const call: Call = async (action, input, token) => {
    if (action.startsWith('control.')) calls.push({ action, input })
    if (action === 'control.release' && network.beforeRelease) {
      const hook = network.beforeRelease
      network.beforeRelease = undefined
      await hook()
    }
    const value = await cloud.call(action, input, token)
    if (action === 'control.release' && (value as {maySend: boolean}).maySend) sends++
    if (action === 'control.release' && network.afterRelease) {
      const hook = network.afterRelease
      network.afterRelease = undefined
      await hook()
    }
    if (network.lost === action) {
      network.lost = ''
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return value
  }
  const devices = ['owner', 'original', 'tool', 'reader'].map(name => {
    const config = installation(join(home, name), 'embedded')
    config.modelPort = { fetch: async () => { models++; throw new Error('不能调用外部服务') } }
    const client = new SyncClient({ call, openStore: key => SqliteStore.forAccount(config.home, key),
      deviceId: config.deviceId, masterKey: config.master })
    return { config, client, desk: undefined as Desk | undefined }
  })
  t.after(async () => {
    for (const device of devices) {
      await device.desk?.close()
      device.client.expire()
    }
    db.close()
    temp.remove()
    assert.equal(models, 0)
  })
  const [owner, old, tool, reader] = devices
  const password = randomUUID()
  const account = await owner.client.register('资料主人', password)
  await old.client.login(account.username, password)
  await old.client.unlockHistory(account.recoveryKey!)
  const author = await tool.client.register('受托校对', randomUUID())
  const guest = await reader.client.register('独立读者', randomUUID())
  for (const [sender, recipient] of [[owner, tool], [owner, reader], [tool, reader]]) {
    const invite = await sender.client.call<{ id: string }>('chat.request', { username: recipient.client.session.username })
    await recipient.client.call('chat.respond', { requestId: invite.id, accept: true })
  }
  const { id: projectId } = await owner.client.call<ConversationView>('chat.create', {
    kind: 'project', title: '年度校对', memberIds: [author.accountId, guest.accountId],
  })
  const path = '本地报告.md'
  const folder = settings(owner.client.store, owner.config, account.accountId).workspace
  const file = join(folder, path)
  writeFileSync(file, '基数 315')
  const workspace = new Workspace(owner.client.store, { ownerId: account.accountId, projectId })
  workspace.bind(folder, account.accountId)
  const start = async (device: typeof owner) => {
    device.desk = new Desk(device.client, device.config)
    await device.desk.start()
  }
  for (const device of devices) await start(device)
  const command = <T = unknown>(device: typeof owner, name: string, input: Input = {}) =>
    device.desk!.action('fileText.' + name, { conversationId: projectId, requestId: randomUUID(), ...input }) as Promise<T>
  const options = (device: typeof owner) => command<FileTextOptions>(device, 'options')
  await owner.desk!.action('control.takeover', { conversationId: projectId, confirmed: true,
    requestId: randomUUID(), expectedFence: 0, headHash: null })
  const selected = await command<FileTextSelection>(owner, 'select', { path })
  assert.equal(selected.text, '基数 315')
  const scope = { selectionId: selected.selectionId, version: selected.version }
  await command(tool, 'request', { right: 'write', confirmed: true })
  await command(reader, 'request', { right: 'read', confirmed: true })
  const { applications } = await options(owner)
  const writer = applications.find(row => row.accountId === author.accountId)!
  const observer = applications.find(row => row.accountId === guest.accountId)!
  assert.equal(writer.deviceId, tool.config.deviceId)
  assert.equal(observer.deviceId, reader.config.deviceId)
  await command(owner, 'grant', { ...scope, deviceId: old.config.deviceId, confirmed: true })
  const direct = (await options(old)).grants.find(row => row.mine && row.role === 'delegate')!
  await command(old, 'delegate', { grantId: direct.grantId, applicationId: writer.applicationId, confirmed: true })
  const delegated = (await options(tool)).grants.find(row => row.mine && row.role === 'submit')!
  assert.equal(direct.fileCode, delegated.fileCode)
  const message = async (device: typeof owner, text: string, replyTo?: string) => {
    const requestId = randomUUID()
    await device.desk!.action('send', { conversationId: projectId, text, replyTo, requestId })
    return device.client.localPost(requestId)!.id
  }
  const taskId = await message(owner, '请以完整文本回复复核结果')
  const replyId = await message(tool, '基数 316', taskId)
  const submit = { grantId: delegated.grantId, replyId, confirmed: true }
  const preview = async () => {
    await command(tool, 'submit', submit)
    const review = await command<FileTextReview>(owner, 'preview', { ...scope, replyId })
    assert.equal(review.accountId, author.accountId)
    assert.equal(review.deviceId, tool.config.deviceId)
    assert.equal(review.baseText, '基数 315')
    assert.equal(review.text, '基数 316')
    assert.equal(review.taskId, taskId)
    assert.equal(review.version, digest(review.text))
    return { id: review.id, version: review.version }
  }
  const accept = async (ref: {id: string; version: string}) => {
    const evidence = '复核原始口径'
    const result = await command<FileTextReview>(owner, 'accept', { ...ref, evidence })
    assert.equal(result.evidence, evidence)
  }
  const commit = (ref: {id: string; version: string}) =>
    command<FileTextResult>(owner, 'commit', { ...ref, confirmed: true })
  const revokeOld = () => owner.client.call<void>('auth.revokeDevice', { deviceId: old.config.deviceId })
  const reopen = async () => {
    await owner.desk!.close()
    await owner.client.logout()
    await owner.client.login(account.username, password)
    await start(owner)
  }
  const secondWindow = async () => {
    const config = owner.config
    const client = new SyncClient({ call, openStore: key => SqliteStore.forAccount(config.home, key),
      deviceId: config.deviceId, masterKey: config.master })
    const second: typeof owner = { config, client, desk: undefined }
    devices.push(second)
    await client.login(account.username, password)
    await start(second)
    return second
  }
  return { owner, old, tool, reader, options, command, scope, writer, observer, submit, preview, accept, commit, message,
    projectId, direct, delegated, workspace, taskId, replyId, path, file, folder, revokeOld, reopen, network, calls,
    account, password, secondWindow, sends: () => sends }
}

test('P37 工作台 · 四端分别签名，主人逐稿预览验收与单次批准，撤销旧机后独立读者仍能读回已确认版本', async t => {
  const f = await fixture(t)
  const { owner, old, tool, reader, options, command, scope, observer, submit, file, workspace, calls } = f
  assert.equal((await options(owner)).submissions.length, 0)
  assert.equal((await options(tool)).canSelect, false)
  assert.equal((await options(old)).canSelect, false)
  await assert.rejects(command(tool, 'select', { path: f.path }))
  await assert.rejects(command(old, 'delegate', { grantId: f.direct.grantId, applicationId: observer.applicationId, confirmed: true }))
  await assert.rejects(command(owner, 'submit', submit))
  await assert.rejects(command(tool, 'submit', { ...submit, text: '写入别的内容' }))
  await assert.rejects(command(tool, 'submit', { ...submit, replyId: await f.message(tool, '普通群发言') }))
  await assert.rejects(command(owner, 'preview', { ...scope, replyId: f.replyId }))
  const ref = await f.preview()
  assert.deepEqual(await f.preview(), ref)
  assert.equal(workspace.candidates().length, 1)
  await assert.rejects(f.commit(ref))
  await assert.rejects(command(tool, 'accept', { ...ref, evidence: '自行验收' }))
  await f.accept(ref)
  await assert.rejects(command(owner, 'commit', ref))
  await assert.rejects(command(owner, 'commit', { ...ref, confirmed: true, path: 'other.md' }))
  assert.equal(readFileSync(file, 'utf8'), '基数 315')
  assert.equal(calls.some(row => row.action === 'control.prepare'), false)
  const delivered = await f.commit(ref)
  assert.equal(delivered.status, 'delivered')
  assert.equal(workspace.deliveries().length, 1)
  assert.equal(delivered.deliveryId, workspace.deliveries()[0].id)
  assert.equal(workspace.deliveries()[0].priorVersion, scope.version)
  assert.equal(workspace.deliveries()[0].grantId, undefined)
  assert.equal(workspace.candidate(ref.id).authorId, tool.client.session.accountId)
  assert.equal(readFileSync(file, 'utf8'), '基数 316')
  const saved = statSync(file, { bigint: true })
  assert.deepEqual(await f.commit(ref), delivered)
  assert.deepEqual(calls.filter(row => /^control\.(approve|prepare|release|receipt)$/.test(row.action)).map(row => row.action),
    ['control.approve', 'control.prepare', 'control.release', 'control.receipt'])
  for (const row of calls.filter(row => /^control\.(grant|fileTextSubmit|approve|prepare|release|receipt)$/.test(row.action))) {
    assert.ok(row.input.signature)
  }
  assert.equal(f.sends(), 1)
  assert.deepEqual(await owner.client.call('control.pending', { projectId: f.projectId }), [])
  const share = { ...scope, applicationId: observer.applicationId, confirmed: true }
  await assert.rejects(command(owner, 'share', share))
  const fresh = await command<FileTextSelection>(owner, 'select', { path: f.path })
  await command(owner, 'share', { ...share, selectionId: fresh.selectionId, version: fresh.version })
  const read = (await options(reader)).grants.find(g => g.role === 'read')!
  const link = { grantId: read.grantId, version: read.version }
  assert.equal(link.version, digest('基数 316'))
  await assert.rejects(command(tool, 'read', link))
  await assert.rejects(command(tool, 'read', { ...link, grantId: f.delegated.grantId }))
  assert.deepEqual(await command(reader, 'read', link), { version: fresh.version, text: '基数 316' })
  assert.doesNotMatch(JSON.stringify(calls), /基数 315|基数 316|本地报告\.md|复核原始口径/)
  assert.doesNotMatch(JSON.stringify(await options(tool)), /基数 315|基数 316|本地报告\.md/)
  await f.revokeOld()
  await assert.rejects(command(old, 'submit', { ...submit, grantId: f.direct.grantId }))
  await assert.rejects(old.client.login(f.account.username, f.password), /AUTH_DEVICE_REVOKED/)
  await assert.rejects(command(tool, 'submit', { ...submit, replyId: await f.message(tool, '基数 317', f.taskId) }))
  await assert.rejects(command(reader, 'submit', { ...submit, grantId: read.grantId, replyId: await f.message(reader, '基数 318', f.taskId) }))
  assert.deepEqual(await command(reader, 'read', link), { version: fresh.version, text: '基数 316' })
  await command(owner, 'revoke', { grantId: read.grantId, confirmed: true })
  await assert.rejects(command(reader, 'read', link))
  assert.deepEqual(readdirSync(f.folder), [f.path])
  assert.equal(readFileSync(file, 'utf8'), '基数 316')
  assert.equal(statSync(file, { bigint: true }).ino, saved.ino)
  assert.equal(statSync(file, { bigint: true }).mtimeNs, saved.mtimeNs)
  assert.equal(workspace.candidates().length, 1)
  assert.equal(workspace.deliveries().length, 1)
  assert.deepEqual(workspace.pending(), [])
})

test('P37 工作台 · 预留后立即撤销上游旧机，在放行重验时中止，独立读者仍可获取主人确认的原件', async t => {
  const f = await fixture(t)
  const ref = await f.preview()
  await f.accept(ref)
  await f.command(f.owner, 'share', { ...f.scope, applicationId: f.observer.applicationId, confirmed: true })
  const { grantId, version } = (await f.options(f.reader)).grants[0]
  f.network.beforeRelease = f.revokeOld
  assert.deepEqual(await f.commit(ref), { status: 'aborted' })
  assert.deepEqual(await f.commit(ref), { status: 'aborted' })
  assert.equal(f.sends(), 0)
  assert.equal(f.calls.filter(c => c.action === 'control.prepare').length, 1)
  assert.equal(f.calls.filter(c => c.action === 'control.release').length, 1)
  assert.deepEqual(await f.command(f.reader, 'read', { grantId, version }), { text: '基数 315', version })
  assert.deepEqual(await f.owner.client.call('control.pending', { projectId: f.projectId }), [])
  assert.equal(readFileSync(f.file, 'utf8'), '基数 315')
  assert.deepEqual(f.workspace.deliveries(), [])
  assert.deepEqual(f.workspace.pending(), [])
})

for (const lost of ['control.prepare', 'control.release', 'control.receipt']) {
  test('P37 工作台 · ' + lost + ' 应答丢失，重登只核对原尝试，不再放行或替换', async t => {
    const f = await fixture(t)
    const ref = await f.preview()
    await f.accept(ref)
    f.network.lost = lost
    assert.deepEqual(await f.commit(ref), { status: 'pending' })
    assert.equal(f.network.lost, '')
    const saved = statSync(f.file, { bigint: true })
    const delivered = lost === 'control.receipt'
    assert.equal(readFileSync(f.file, 'utf8'), delivered ? '基数 316' : '基数 315')
    await f.reopen()
    assert.deepEqual((await f.options(f.owner)).pending, [{ ...ref, path: f.path }])
    assert.deepEqual(await f.commit(ref), { status: 'pending' })
    const checked = await f.command<FileTextResult>(f.owner, 'reconcile', ref)
    assert.equal(checked.status, delivered ? 'delivered' : 'aborted')
    assert.deepEqual(await f.command(f.owner, 'reconcile', ref), checked)
    assert.deepEqual(await f.commit(ref), checked)
    assert.deepEqual((await f.options(f.owner)).pending, [])
    assert.deepEqual(await f.owner.client.call('control.pending', { projectId: f.projectId }), [])
    assert.equal(f.calls.filter(c => c.action === 'control.approve').length, 1)
    assert.equal(f.calls.filter(c => c.action === 'control.prepare').length, 1)
    assert.equal(f.calls.filter(c => c.action === 'control.release').length, lost === 'control.prepare' ? 0 : 1)
    assert.equal(f.calls.filter(c => c.action === 'control.receipt').length, lost === 'control.prepare' ? 0 : 1)
    assert.equal(f.sends(), lost === 'control.prepare' ? 0 : 1)
    assert.equal(statSync(f.file, { bigint: true }).ino, saved.ino)
    assert.equal(statSync(f.file, { bigint: true }).mtimeNs, saved.mtimeNs)
    const reopened = new Workspace(f.owner.client.store, { ownerId: f.account.accountId, projectId: f.projectId })
    assert.equal(reopened.deliveries().length, delivered ? 1 : 0)
    assert.deepEqual(reopened.pending(), [])
  })
}

test('P37 工作台 · 确认后原件变更时保留人工修改，不用同一路径或内容摘要代替物理见证', async t => {
  const f = await fixture(t)
  const ref = await f.preview()
  await f.accept(ref)
  f.network.beforeRelease = async () => { writeFileSync(f.file, '人工更新 320') }
  assert.deepEqual(await f.commit(ref), { status: 'pending' })
  assert.equal(f.sends(), 1)
  assert.deepEqual(await f.command(f.owner, 'reconcile', ref), { status: 'aborted' })
  assert.deepEqual(await f.owner.client.call('control.pending', { projectId: f.projectId }), [])
  assert.equal(readFileSync(f.file, 'utf8'), '人工更新 320')
  assert.deepEqual(f.workspace.deliveries(), [])
  assert.deepEqual(f.workspace.pending(), [])
})

test('P37 工作台 · 另一窗口同时批准，同一回复只有一笔交付，已处理回复从候选清单移除', async t => {
  const f = await fixture(t)
  const ref = await f.preview()
  await f.accept(ref)
  const other = await f.secondWindow()
  let second: unknown
  f.network.beforeRelease = async () => {
    second = await f.command(other, 'commit', { ...ref, confirmed: true })
  }
  const result = await f.commit(ref)
  assert.deepEqual(second, { status: 'pending' })
  assert.equal(result.status, 'delivered')
  assert.equal(f.sends(), 1)
  assert.equal(f.workspace.deliveries().length, 1)
  assert.deepEqual(await f.command(other, 'commit', { ...ref, confirmed: true }), result)
  assert.deepEqual((await f.options(other)).submissions, [])
  assert.deepEqual((await f.options(f.owner)).submissions, [])
})

test('P37 工作台 · 第二窗口先核对关闭，迟到的唯一放行应答不能再写盘', async t => {
  const f = await fixture(t)
  const ref = await f.preview()
  await f.accept(ref)
  const other = await f.secondWindow()
  let checked: unknown
  f.network.afterRelease = async () => {
    checked = await f.command(other, 'reconcile', ref)
  }
  await f.commit(ref)
  assert.deepEqual(checked, { status: 'aborted' })
  assert.deepEqual(await f.commit(ref), checked)
  assert.equal(f.sends(), 1)
  assert.equal(f.calls.filter(c => c.action === 'control.receipt' && c.input.result === 'rejected').length, 1)
  assert.deepEqual(await f.owner.client.call('control.pending', { projectId: f.projectId }), [])
  assert.equal(readFileSync(f.file, 'utf8'), '基数 315')
  assert.deepEqual(f.workspace.deliveries(), [])
})

test('P37 工作台 · 按签名设备核对两层只写授权，拒绝错项目、私聊、非文本文件及另一个同内容文件', async t => {
  const f = await fixture(t)
  const { owner, tool, command, scope, projectId, direct, delegated } = f
  const request = { projectId, grantId: delegated.grantId, purpose: fileTextPurpose, objectId: delegated.fileCode }
  const result = await tool.client.call<{dependencies: {grantId: string}[]}>('control.checkGrant', { ...request, action: 'write' })
  assert.deepEqual(result.dependencies.map(row => row.grantId), [delegated.grantId, direct.grantId])
  await assert.rejects(tool.client.call('control.checkGrant', { ...request, action: 'read' }), /CONTROL_GRANT_REVOKED/)
  const other = await owner.client.call<ConversationView>('chat.create', { kind: 'direct', memberIds: [tool.client.session.accountId] })
  const privateTask = await owner.client.send(other.id, '私下核对')
  await tool.client.sync(other.id)
  const privateReply = await tool.client.send(other.id, '私人回复', { replyTo: privateTask.id })
  await assert.rejects(command(tool, 'submit', { ...f.submit, replyId: privateReply.id }))
  await assert.rejects(command(tool, 'submit', { ...f.submit, conversationId: other.id }))
  await assert.rejects(command(owner, 'select', { path: f.path, conversationId: other.id }))
  await assert.rejects(command(owner, 'select', { path: '../report.md' }))
  writeFileSync(join(f.folder, '表格.xlsx'), '基数 315')
  await assert.rejects(command(owner, 'select', { path: '表格.xlsx' }))
  writeFileSync(join(f.folder, '同内容.md'), '基数 315')
  const another = await command<FileTextSelection>(owner, 'select', { path: '同内容.md' })
  assert.equal(another.version, scope.version)
  await command(tool, 'submit', f.submit)
  await assert.rejects(command(owner, 'preview', { ...scope, selectionId: another.selectionId, replyId: f.replyId }))
  assert.equal(f.sends(), 0)
  assert.deepEqual(f.workspace.candidates(), [])
  assert.deepEqual(f.workspace.deliveries(), [])
  assert.doesNotMatch(JSON.stringify(f.calls), /私人回复|私下核对|同内容\.md|本地报告\.md/)
})
