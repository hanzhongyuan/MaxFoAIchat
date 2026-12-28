import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { FileTextOptions, FileTextReview, FileTextSelection } from '../src/shared/file-text.ts'

test('P37 实际窗口命令 · 独立安装使用同一进程内协作服务，设备管理撤销上游，单版分享不跟随文件更新', async t => {
  const temp = mkdtempDisposableSync(join(process.cwd(), 'tmp-p37-sessions-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore(join(home, 'cloud.db'))
  const router = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  let models = 0
  const sessions = ['owner', 'old', 'writer', 'reader'].map(name => {
    const config = installation(join(home, name), 'remote', randomBytes(32).toString('base64'))
    config.modelPort = { fetch: async () => { models++; throw new Error('本测试不能调用模型') } }
    return new Session(config, router)
  })
  t.after(async () => {
    for (const session of sessions) await session.close()
    db.close()
    temp.remove()
    assert.equal(models, 0)
  })
  const [owner, old, writer, reader] = sessions
  const credentials = { username: '窗口资料主人', password: randomUUID() }
  const account = await owner.call('register', credentials)
  await old.call('login', credentials)
  const { data: original } = await old.call('unlock', { recoveryKey: (account.result as {recoveryKey: string}).recoveryKey })
  const { data: author } = await writer.call('register', { username: '窗口校对人', password: randomUUID() })
  const { data: guest } = await reader.call('register', { username: '窗口查阅者', password: randomUUID() })
  const members = [account.data.session!, author.session!, guest.session!]
  for (const [i, j] of [[0, 1], [0, 2], [1, 2]]) {
    const people = [owner, writer, reader]
    await people[i].call('friend.request', { username: members[j].username })
    const invite = (await people[j].call('state', {})).data.requests.find(r => r.from.accountId === members[i].accountId)!
    await people[j].call('friend.respond', { requestId: invite.id, accept: true })
  }
  await owner.call('logout', {})
  const { data: loggedIn } = await owner.call('login', credentials)
  const deviceId = original.session!.deviceId
  assert.ok(loggedIn.devices.some(d => d.id === deviceId && d.trusted && !d.revoked && !d.current))
  const created = await owner.call('create', { kind: 'project', title: '临时资料校对', requestId: randomUUID(),
    memberIds: [author.session!.accountId, guest.session!.accountId] })
  const { conversationId } = created.result as { conversationId: string }
  const run = (session: Session, action: string, input: Input = {}) =>
    session.call(action, { conversationId, requestId: randomUUID(), ...input })
  const file = async <T = unknown>(session: Session, name: string, input: Input = {}) =>
    (await run(session, 'fileText.' + name, input)).result as T
  const options = (session: Session) => file<FileTextOptions>(session, 'options')
  for (const session of sessions) {
    const { data } = await run(session, 'open')
    assert.equal(data.mode, 'remote')
    assert.equal(data.activeId, conversationId)
    assert.ok(data.devices.some(d => d.current && d.trusted && !d.revoked))
  }
  await run(owner, 'control.takeover', { confirmed: true, expectedFence: 0, headHash: null })
  const path = '年度原件.txt'
  const location = join(created.data.settings!.workspace, path)
  writeFileSync(location, '不在聊天中的旧版')
  await file(writer, 'request', { right: 'write', confirmed: true })
  await file(reader, 'request', { right: 'read', confirmed: true })
  const list = await options(owner)
  assert.equal(list.canSelect, true)
  const first = await file<FileTextSelection>(owner, 'select', { path })
  const chosen = { selectionId: first.selectionId, version: first.version, confirmed: true }
  await file(owner, 'grant', { ...chosen, deviceId })
  const oldView = await options(old)
  const root = oldView.grants.find(g => g.mine)!
  assert.equal(root.fileCode, first.fileCode)
  const target = oldView.applications.find(row => row.right === 'write')!
  await file(old, 'delegate', { grantId: root.grantId, applicationId: target.applicationId, confirmed: true })
  const viewer = list.applications.find(row => row.right === 'read')!
  await file(owner, 'share', { ...chosen, applicationId: viewer.applicationId })
  const shared = (await options(reader)).grants[0]
  const link = { version: first.version, grantId: shared.grantId }
  // The manager may have already acknowledged the opening message. Reply to the owner's original.
  const prompt = (await run(owner, 'send', { text: '请提交核定稿' })).data.messages
    .find(m => m.mine && !m.agentId && m.text === '请提交核定稿')!
  const reply = (await run(writer, 'send', { text: '核定稿 321', replyTo: prompt.id })).data.messages
    .find(m => m.mine && !m.agentId && m.replyTo === prompt.id)!
  const permission = (await options(writer)).grants[0]
  const submit = { grantId: permission.grantId, replyId: reply.id, confirmed: true }
  await file(writer, 'submit', submit)
  assert.doesNotMatch(JSON.stringify((await writer.call('state', {})).data), /不在聊天中的旧版|年度原件\.txt/)
  const visible = await options(owner)
  assert.equal(visible.submissions.length, 1)
  const draft = await file<FileTextReview>(owner, 'preview', { selectionId: first.selectionId, version: first.version,
    replyId: visible.submissions[0].replyId })
  assert.equal(draft.text, reply.text)
  assert.equal(draft.baseText, first.text)
  const ref = { id: draft.id, version: draft.version }
  await file(owner, 'accept', { ...ref, evidence: '与签发单相符' })
  assert.equal(readFileSync(location, 'utf8'), first.text)
  await file(owner, 'commit', { ...ref, confirmed: true })
  assert.equal(readFileSync(location, 'utf8'), reply.text)
  await owner.call('device.revoke', { deviceId })
  await assert.rejects(file(writer, 'submit', submit))
  await assert.rejects(file(old, 'delegate', { grantId: root.grantId, applicationId: target.applicationId, confirmed: true }))
  await assert.rejects(file(reader, 'submit', { ...submit, grantId: link.grantId }))
  await assert.rejects(file(reader, 'read', { ...link, version: draft.version }))
  assert.deepEqual(await file(reader, 'read', link), { version: first.version, text: first.text })
  const second = await file<FileTextSelection>(owner, 'select', { path })
  await file(owner, 'share', { selectionId: second.selectionId, version: second.version,
    applicationId: viewer.applicationId, confirmed: true })
  const updated = (await options(reader)).grants.find(g => g.version === second.version)!
  assert.notEqual(updated.grantId, link.grantId)
  assert.deepEqual(await file(reader, 'read', { version: second.version, grantId: updated.grantId }),
    { version: second.version, text: reply.text })
  assert.deepEqual(await file(reader, 'read', link), { version: first.version, text: first.text })
  await file(owner, 'revoke', { grantId: updated.grantId, confirmed: true })
  await assert.rejects(file(reader, 'read', { version: second.version, grantId: updated.grantId }))
  assert.doesNotMatch(JSON.stringify((await reader.call('state', {})).data), /不在聊天中的旧版|年度原件\.txt/)
})
