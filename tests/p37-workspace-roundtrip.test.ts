import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { Workspace, digest, safePath } from '../src/app/workspace/index.ts'
import { authenticate } from '../src/cloud/auth/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import type { Decision } from '../src/cloud/control/effects.ts'
import { handleControl, type ControlStatus, type Grant } from '../src/cloud/control/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

type Release = Decision & { maySend: boolean }
type Permission = { allowed: boolean, dependencies: { grantId: string }[] }

test('P37 · 受托文本经主人预览批准后替换原件，撤销旧设备后三方均不能再提交，独立读端仍可读回', async t => {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'maxfo-p37-workspace-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore(join(home, 'cloud.db'))
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const devices = ['owner', 'original', 'delegate', 'reader'].map(deviceId => new SyncClient({
    deviceId, masterKey: randomBytes(32), call: cloud.call,
    openStore: key => SqliteStore.forAccount(join(home, deviceId), key),
  }))
  t.after(() => {
    for (const client of devices) client.expire()
    db.close()
    temp.remove()
  })
  const [owner, original, tool, reader] = devices
  const password = randomUUID()
  const { accountId: ownerId, username, recoveryKey } = await owner.register('资料主人', password)
  await original.login(username, password)
  await original.unlockHistory(recoveryKey!)
  const author = await tool.register('受托校对', randomUUID())
  const observer = await reader.register('独立查阅', randomUUID())
  for (const [sender, recipient] of [[owner, tool], [owner, reader], [tool, reader]]) {
    const invite = await sender.call<{ id: string }>('chat.request', { username: recipient.session.username })
    await recipient.call('chat.respond', { requestId: invite.id, accept: true })
  }
  const room = await owner.call<ConversationView>('chat.create', {
    kind: 'project', title: '校对报告', memberIds: [author.accountId, observer.accountId],
  })
  const projectId = room.id
  const lease = await owner.call<ControlStatus>('control.acquire', {
    projectId, requestId: randomUUID(), expectedFence: 0, confirmed: true,
  })
  const folder = join(home, 'official')
  mkdirSync(folder)
  const path = safePath('report.md')
  const ws = new Workspace(owner.store, { ownerId, projectId })
  ws.bind(folder, ownerId)
  const initial = ws.propose({ authorId: ownerId, taskId: 'initial', path, expectedVersion: null, content: '基数 315' })
  assert.equal(ws.preview(initial.id).toString(), '基数 315')
  ws.accept(initial.id, ownerId, '核对初稿')
  ws.approve(initial.id, ownerId)
  const first = ws.commit(initial.id, ownerId)
  const baseline = ws.snapshot(path)
  assert.equal(baseline.version, first.version)
  const scope = { projectId, objectId: first.path, purpose: 'submit' }
  const grant = { ...scope, expectedRevision: lease.revision, expiresAt: Date.now() + 600_000 }
  const direct = await owner.call<Grant>('control.grant', {
    ...grant, requestId: 'direct', deviceId: original.session.deviceId, rights: ['write'], delegate: true,
  })
  const delegated = await original.call<Grant>('control.grant', {
    ...grant, requestId: 'delegated', parentId: direct.grantId, rights: ['write'], audienceRevision: room.revision,
    accountId: author.accountId, deviceId: author.deviceId, targetIdentityVersion: author.identityVersion,
  })
  const readOnly = await owner.call<Grant>('control.grant', {
    ...grant, requestId: 'independent', rights: ['read'], audienceRevision: room.revision,
    accountId: observer.accountId, deviceId: observer.deviceId, targetIdentityVersion: observer.identityVersion,
  })
  const check = (client: SyncClient, permission: Grant, action: 'read' | 'write') =>
    client.call<Permission>('control.checkGrant', { ...scope, action, grantId: permission.grantId })
  assert.equal((await check(original, direct, 'write')).allowed, true)
  assert.deepEqual((await check(tool, delegated, 'write')).dependencies.map(d => d.grantId),
    [delegated.grantId, direct.grantId])

  // In-process test wiring for the synchronous Workspace policy port. The desktop
  // does not route chat replies to the filesystem. Only the owner selects a file.
  function view(client: SyncClient, permission: Grant) {
    const { token, accountId } = client.session
    return new Workspace(owner.store, { ownerId, projectId, authorize(request) {
      if (request.actorId !== accountId || request.path !== first.path ||
          (request.action !== 'read' && request.action !== 'propose')) return false
      const action = request.action === 'read' ? 'read' : 'write'
      return (handleControl(db, 'control.checkGrant', { ...scope, grantId: permission.grantId, action },
        authenticate(db, token)) as Permission).allowed
    } })
  }
  const oldView = view(original, direct)
  const toolView = view(tool, delegated)
  const readView = view(reader, readOnly)
  const read = () => readView.snapshot(path, undefined, observer.accountId)
  assert.deepEqual(read(), baseline)
  assert.throws(() => toolView.snapshot(path, undefined, author.accountId), /CONTROL_GRANT_REVOKED/)

  const assignment = await owner.send(projectId, '请提交复核后的基数')
  const [task] = await tool.sync(projectId)
  assert.equal(task.id, assignment.id)
  const sent = await tool.send(projectId, '基数 316', { replyTo: task.id, expectedRevision: room.revision })
  const reply = (await owner.sync(projectId)).find(m => m.id === sent.id)!
  assert.equal(reply.replyTo, assignment.id)
  assert.equal(reply.senderId, author.accountId)
  const draft = toolView.propose({
    path: first.path, taskId: assignment.id, authorId: reply.senderId, expectedVersion: first.version,
    requestId: reply.id, content: reply.text,
  })
  assert.equal(draft.authorId, author.accountId)
  assert.equal(draft.operation, 'replace')
  assert.equal(ws.preview(draft.id, ownerId).toString(), '基数 316')
  assert.throws(() => ws.commit(draft.id, ownerId), { code: 'acceptance' })
  ws.accept(draft.id, ownerId, '与复核结果相符')
  assert.throws(() => ws.commit(draft.id, ownerId), { code: 'approval' })
  assert.throws(() => toolView.approve(draft.id, author.accountId), { code: 'access' })
  ws.approve(draft.id, ownerId)
  assert.throws(() => toolView.commit(draft.id, author.accountId), { code: 'access' })
  const op = {
    ...grant, grantId: delegated.grantId, action: 'write', actorId: reply.senderId, actorDeviceId: author.deviceId,
    fence: lease.fence, confirmed: true, recoverable: true, endpointId: 'workspace', recipientId: owner.session.deviceId,
    approvalId: randomUUID(), operationId: randomUUID(), decisionId: randomUUID(), effectId: randomUUID(),
    attemptId: randomUUID(), inputVersion: first.version, contentHash: draft.version,
    parametersHash: digest(JSON.stringify([draft.bindingId, draft.path, draft.taskId, draft.id, draft.operation])),
  }
  await owner.call('control.approve', op)
  const prepared = await owner.call<Release>('control.prepare', op)
  assert.equal(prepared.status, 'PREPARED')
  assert.equal(prepared.maySend, false)
  assert.deepEqual(read(), baseline)
  assert.deepEqual(readFileSync(join(folder, path)), baseline.content)
  const release = await owner.call<Release>('control.release', op)
  assert.equal(release.status, 'RELEASED_TO_SEND')
  assert.equal(release.maySend, true)
  assert.equal(release.attemptId, op.attemptId)
  // commit persists the request and write intent before publishing the file.
  const delivery = ws.commit(draft.id, ownerId, { requestId: release.attemptId })
  assert.equal(delivery.priorVersion, first.version)
  assert.equal(delivery.approvedBy, ownerId)
  assert.equal(delivery.acceptedBy, ownerId)
  assert.equal(delivery.candidateId, draft.id)
  const published = read()
  assert.equal(published.content.toString(), '基数 316')
  assert.equal(published.version, delivery.version)
  assert.equal(published.version, op.contentHash)
  assert.deepEqual(readFileSync(join(folder, path)), published.content)
  const file = statSync(join(folder, path), { bigint: true })
  const done = await owner.call<Release>('control.receipt', {
    ...op, result: 'completed', evidenceHash: digest(JSON.stringify([delivery.receipt, published.version])),
  })
  assert.equal(done.receipt?.result, 'completed')
  assert.equal((await owner.call<Release>('control.release', op)).maySend, false)
  assert.deepEqual(await owner.call('control.pending', { projectId }), [])

  original.expire()
  await owner.call('auth.revokeDevice', { deviceId: direct.to.deviceId })
  await assert.rejects(original.login(username, password), /AUTH_DEVICE_REVOKED/)
  await assert.rejects(check(tool, delegated, 'write'), /CONTROL_GRANT_REVOKED/)
  await assert.rejects(check(reader, readOnly, 'write'), /CONTROL_GRANT_REVOKED/)
  const next = { path, taskId: 'correction', content: '基数 317', expectedVersion: published.version }
  assert.throws(() => oldView.propose({ ...next, authorId: ownerId }), /AUTH_DEVICE_REVOKED|AUTH_SESSION_INVALID/)
  assert.throws(() => toolView.propose({ ...next, authorId: author.accountId }), /CONTROL_GRANT_REVOKED/)
  assert.throws(() => readView.propose({ ...next, authorId: observer.accountId }), /CONTROL_GRANT_REVOKED/)
  assert.ok(Date.now() < grant.expiresAt)
  assert.deepEqual((await check(reader, readOnly, 'read')).dependencies.map(d => d.grantId), [readOnly.grantId])
  assert.deepEqual(read(), published)
  assert.deepEqual(readFileSync(join(folder, path)), published.content)
  const after = statSync(join(folder, path), { bigint: true })
  assert.equal(after.ino, file.ino)
  assert.equal(after.mtimeNs, file.mtimeNs)
  assert.deepEqual(readdirSync(folder), [path])
  assert.equal(ws.candidates().length, 2)
  assert.equal(ws.deliveries().length, 2)
  assert.deepEqual(ws.pending(), [])
})
