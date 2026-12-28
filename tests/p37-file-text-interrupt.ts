/** Child process for the P37 recovery test. Only this disposable process has
 * the rename hook. Do not run teardown between the real rename and exit. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import type { ConversationView } from '../src/cloud/chat/types.ts'
import { createCloud } from '../src/cloud/index.ts'
import { installation, settings } from '../src/host/config.ts'
import { Desk } from '../src/host/desk.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { FileTextOptions, FileTextReview, FileTextSelection } from '../src/shared/file-text.ts'

const { home, password, username, original, candidate, path, fault } = JSON.parse(fs.readFileSync(0, 'utf8'))
const cloud = createCloud(new SqliteStore(join(home, 'cloud.db')), { files: { objectRoot: join(home, 'objects') } })
let releases = 0
const call: Call = async (action, input, token) => {
  const result = await cloud.call(action, input, token)
  if (action === 'control.release') {
    assert.equal((result as { maySend: boolean }).maySend, true)
    releases++
    fs.writeFileSync(join(home, 'released.json'), JSON.stringify({
      projectId: input.projectId, attemptId: input.attemptId, decisionId: input.decisionId, releases,
    }), { flag: 'wx' })
    if (fault === 'lost-release') throw new Error('CLOUD_RESULT_UNKNOWN')
  }
  return result
}
function device(name: string) {
  const config = installation(join(home, name), 'embedded')
  config.modelPort = { fetch: async () => { throw new Error('不调用模型') } }
  const client = new SyncClient({ call, deviceId: config.deviceId, masterKey: config.master,
    openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key) })
  let desk: Desk | undefined
  return { config, client, get desk() { return desk ??= new Desk(client, config) } }
}
const owner = device('owner'), delegate = device('delegate'), author = device('author')
const user = await owner.client.register(username, password)
await delegate.client.login(user.username, password)
await delegate.client.unlockHistory(user.recoveryKey!)
const writer = await author.client.register('复核人员', randomUUID())
const invite = await owner.client.call<{ id: string }>('chat.request', { username: writer.username })
await author.client.call('chat.respond', { requestId: invite.id, accept: true })
const { id: conversationId } = await owner.client.call<ConversationView>('chat.create', {
  kind: 'project', title: '写盘中断核对', memberIds: [writer.accountId],
})
const file = join(settings(owner.client.store, owner.config, user.accountId).workspace, path)
fs.writeFileSync(file, original, { flag: 'wx' })
for (const d of [owner, delegate, author]) await d.desk.start()
const run = <T = unknown>(d: typeof owner, name: string, input: Input = {}) =>
  d.desk.action('fileText.' + name, { conversationId, requestId: randomUUID(), ...input }) as Promise<T>
await owner.desk.action('control.takeover', { conversationId, requestId: randomUUID(),
  confirmed: true, expectedFence: 0, headHash: null })
const { selectionId, version } = await run<FileTextSelection>(owner, 'select', { path })
await run(author, 'request', { right: 'write', confirmed: true })
await run(owner, 'grant', { selectionId, version, deviceId: delegate.config.deviceId, confirmed: true })
const { applications, grants } = await run<FileTextOptions>(delegate, 'options')
await run(delegate, 'delegate', { grantId: grants[0].grantId, applicationId: applications[0].applicationId, confirmed: true })
async function sent(d: typeof owner, text: string, replyTo?: string) {
  const requestId = randomUUID()
  await d.desk.action('send', { conversationId, requestId, text, replyTo })
  return d.client.localPost(requestId)!.id
}
const task = await sent(owner, '请回复核定全文')
const replyId = await sent(author, candidate, task)
const [grant] = (await run<FileTextOptions>(author, 'options')).grants
await run(author, 'submit', { grantId: grant.grantId, replyId, confirmed: true })
const row = await run<FileTextReview>(owner, 'preview', { selectionId, version, replyId })
const ref = { id: row.id, version: row.version }
await run(owner, 'accept', { ...ref, evidence: '逐项核对完毕' })
if (fault === 'rename') {
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    rename(from, to)
    if (from === file && String(to).endsWith('.old')) process.exit(73)
  }
  syncBuiltinESMExports()
}
const result = await run(owner, 'commit', { ...ref, confirmed: true })
assert.equal(fault, 'lost-release', '子进程未在原件改名后退出')
assert.deepEqual(result, { status: 'pending' })
assert.equal(releases, 1)
process.exit(74)
