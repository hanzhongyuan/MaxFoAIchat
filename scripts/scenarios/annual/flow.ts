import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCloud, type Cloud } from '../../../src/cloud/index.ts'
import { key } from '../../../src/cloud/chat/shared.ts'
import type { ChatMessage } from '../../../src/cloud/chat/types.ts'
import { objects, type CloudFile } from '../../../src/cloud/files/bindings.ts'
import { readChunk } from '../../../src/cloud/files/blobs.ts'
import { installation } from '../../../src/host/config.ts'
import { Session } from '../../../src/host/session.ts'
import type { OutboundView } from '../../../src/host/outbound.ts'
import { SqliteStore } from '../../../src/kernel/store/index.ts'
import { fingerprint, type Responder } from '../../review/bridge.ts'
import { AnnualModels, type Role } from './models.ts'
import { assignment, checkReport, filename, ledger, sourceName } from './report.ts'
import { desk, file, soleTask, type Desk } from './session.ts'
import { translate } from './translation.ts'

type Download = { name: string, base64: string }
type Backup = { id: string, name: string, size: number, version: string }
type Receipt = { taskId: string, version: string, path: string, deliveryId: string, backup: string }

async function register(user: Desk, login: {username: string, password: string}, models: AnnualModels, role: Role) {
  const { data, result } = await user.call('register', login)
  const { model, endpoint } = models.port(role)
  const settings = data.settings!
  await user.call('settings.save', { settings: { ...settings, model: {
    ...settings.model, provider: 'local', endpoint, model, roles: ['chat'],
  } } })
  return { ...data.session!, workspace: settings.workspace, recoveryKey: (result as {recoveryKey: string}).recoveryKey }
}

function encryptedFile(db: SqliteStore, id: string, kind: CloudFile['kind'], plain: string) {
  const row = db.get<CloudFile>(objects, id)
  assert.ok(row?.completedAt && row.kind === kind && row.hashes.length === 1)
  const block = readChunk(db, row, 0)
  assert.ok(block && !block.includes(Buffer.from(plain)) && block.length === Buffer.byteLength(plain) + 28)
  assert.ok(!JSON.stringify(row).includes(fingerprint(plain)))
  return { id, ciphertextDigest: row.hashes[0], bytes: row.size, digest: fingerprint(plain) }
}

export async function runAnnual(answer: Responder, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const started = new Date().toISOString()
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  using temporary = mkdtempDisposableSync(join(root, 'p27-'))
  const home = realpathSync.native(temporary.path)
  await using resources = new AsyncDisposableStack()
  const db = resources.adopt(new SqliteStore(join(home, 'cloud.sqlite')), store => store.close())
  const cloud = createCloud(db)
  const models = new AnnualModels(answer)
  const downloads: {device: string, fileId: unknown}[] = []
  const ports = { writer: models.port('writer'), translator: models.port('translator') }
  const modelRoutes: {device: string, role: Role}[] = []
  function device(name: Role | 'recovery') {
    const config = installation(join(home, name), 'embedded')
    resources.defer(() => { config.master.fill(0) })
    // Both in-process models have the same public name. Check the selected
    // endpoint and the installation which actually opened the transport.
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const role = (['writer', 'translator'] as const).find(r => String(url) === ports[r].endpoint + '/chat/completions')
      assert.ok(role, '请求未使用本轮指定的模型端口')
      modelRoutes.push({ device: name, role })
      assert.equal(name, 'writer', '只有付款群主设备可以调用本轮模型')
      return ports[role].fetch(url, init)
    }
    config.modelPort = { fetch, timeoutMs: name === 'writer' ? 1_200_000 : 210_000 }
    const connection: Cloud = { ...cloud, call: async (action, input, token) => {
      const result = await cloud.call(action, input, token)
      if (action === 'files.get') downloads.push({ device: name, fileId: input.id })
      return result
    } }
    const session = resources.adopt(new Session(config, connection), s => s.close())
    return desk(session, models, signal)
  }
  const owner = device('writer'), guest = device('translator'), recovery = device('recovery')
  signal?.addEventListener('abort', models.close, { once: true })
  resources.defer(() => { signal?.removeEventListener('abort', models.close); models.close() })

  const login = { username: '林晓', password: randomUUID() }
  const self = await register(owner, login, models, 'writer')
  const friend = await register(guest, { username: '陈悦', password: randomUUID() }, models, 'translator')
  assert.notEqual(self.accountId, friend.accountId)
  await assert.rejects(owner.call('friend.request', { username: '陈' }), /完整用户名/)
  await owner.call('friend.request', { username: friend.username })
  const invite = (await guest.state()).requests.find(r => r.from.accountId === self.accountId)!
  await guest.call('friend.respond', { requestId: invite.id, accept: true })
  assert.deepEqual((await owner.state()).friends.map(p => p.accountId), [friend.accountId])
  assert.deepEqual((await guest.state()).friends.map(p => p.accountId), [self.accountId])

  const writer = (await owner.call('agent.create', { name: '小程', role: '年报撰稿' }))
    .data.agents.find(a => a.name === '小程' && a.ownerId === self.accountId)!
  const translator = (await guest.call('agent.create', { name: '晓衡', role: '英文翻译', shared: true }))
    .data.agents.find(a => a.name === '晓衡')!
  assert.equal(writer.ownerId, self.accountId)
  assert.equal(translator.ownerId, friend.accountId)
  const { data: group } = await owner.call('create', { kind: 'project', title: '青禾文具双语年报',
    goal: '向群主交付双语年度经营简报，金额以原表为准。仅在本地验收和备份，不得外发。', agentIds: [writer.id] })
  const conversationId = group.activeId!
  const manager = group.conversations.find(r => r.id === conversationId)?.managerId
  assert.ok(manager)
  const dispatch = { conversationId, agentId: writer.id, text: assignment,
    attachment: file(sourceName, ledger), requestId: randomUUID() }
  const { data: sent } = await owner.call('send', dispatch)
  const original = sent.messages.find(m => m.assigneeId === writer.id)!
  assert.ok(original.attachment && original.status === 'sent')
  const draft = await owner.submitted(conversationId)
  assert.equal(draft.assigneeId, writer.id)
  assert.equal(draft.sourceMessageId, original.id)
  const replay = (await owner.call('send', dispatch)).data
  assert.equal(soleTask(replay, conversationId).id, draft.id)
  assert.deepEqual(replay.messages.filter(m => m.assigneeId === writer.id).map(m => m.id), [original.id])
  const writerReceipt = models.receipt('writer', draft.text)
  const sourceId = original.attachment.id
  const downloaded = await owner.result<Download>('attachment.download', { conversationId, id: sourceId })
  assert.deepEqual(downloaded, dispatch.attachment)
  const csv = Buffer.from(downloaded.base64, 'base64').toString('utf8')
  const checks = checkReport(draft.text, 'zh', csv)
  const attachment = encryptedFile(db, sourceId, 'attachment', csv)
  const envelope = db.list<ChatMessage>(key('chat.messages', conversationId)).find(m => m.id === original.id)
  assert.ok(envelope?.ciphertext && envelope.attachmentIds?.includes(sourceId))
  assert.ok(!JSON.stringify(envelope).includes(assignment) && !JSON.stringify(envelope).includes(sourceName))
  assert.equal(db.get<CloudFile>(objects, sourceId)?.messageId, envelope.id)

  const translation = await translate(owner, guest, models, conversationId, translator.id, draft.text, csv, sourceId)
  const report = draft.text + '\n\n' + translation.english
  await owner.call('open', { conversationId })
  const prior = { conversationId, taskId: draft.id, version: draft.version }
  const revision = await owner.call('project.revise', { ...prior, text: report })
  const revised = soleTask(revision.data, conversationId)
  assert.equal(revised.id, draft.id)
  assert.equal(revised.text, report)
  assert.ok(revised.version && revised.version !== draft.version)
  const current = { ...prior, version: revised.version }
  await assert.rejects(owner.call('project.accept', prior))
  await assert.rejects(owner.call('project.deliver', { ...current, filename, backup: true }))
  const approved = await owner.call('project.accept', current)
  assert.equal(soleTask(approved.data, conversationId).status, 'accepted')
  assert.ok(!existsSync(join(self.workspace, filename)))
  assert.deepEqual(await owner.result('backup.list'), [])

  const delivery = { ...current, filename, backup: true, requestId: randomUUID() }
  const receipt = await owner.result<Receipt>('project.deliver', delivery)
  assert.ok(receipt.deliveryId && receipt.taskId === draft.id && receipt.path === filename)
  assert.equal(receipt.version, revised.version)
  assert.equal(receipt.backup, 'verified')
  const local = readFileSync(join(self.workspace, filename))
  assert.ok(local.equals(Buffer.from(report)), '群主端正式文件与已验收候选不一致')
  const final = await owner.state()
  const complete = soleTask(final, conversationId)
  assert.equal(complete.status, 'delivered')
  assert.equal(complete.sourceMessageId, original.id)
  assert.deepEqual(complete.history, [{ version: current.version, path: filename }])
  const records = final.records.filter(r => r.task === draft.id).map(r => r.action)
  for (const action of ['生成候选稿', '修订成果', '验收候选', '确认交付']) {
    assert.equal(records.filter(a => a === action).length, 1, '小程的工作记录不唯一或缺失 ' + action)
  }
  const notices = ['已验收', '已正式交付'].map(label => {
    const messages = final.messages.filter(m => m.agentId === manager && m.text.includes(current.version + ' ' + label))
    assert.equal(messages.length, 1)
    return { label, id: messages[0].id, seq: messages[0].seq }
  })
  assert.ok(original.seq < notices[0].seq && notices[0].seq < notices[1].seq)

  const { data: locked } = await recovery.call('login', login)
  assert.equal(locked.session?.accountId, self.accountId)
  assert.equal(new Set([self.deviceId, friend.deviceId, locked.session!.deviceId]).size, 3)
  assert.ok(locked.session?.locked && !locked.messages.length)
  await assert.rejects(recovery.call('backup.list'), /解锁/)
  const { data: unlocked } = await recovery.call('unlock', { recoveryKey: self.recoveryKey })
  assert.equal(unlocked.session?.locked, false)
  const backups = await recovery.result<Backup[]>('backup.list')
  assert.equal(backups.length, 1)
  const [backup] = backups
  assert.equal(backup.name, filename)
  assert.equal(backup.version, fingerprint(report))
  assert.deepEqual(await owner.result('backup.list'), backups)
  await assert.rejects(guest.call('backup.download', { id: backup.id }), /没有这份/)
  const recovered = await recovery.result<Download>('backup.download', { id: backup.id })
  assert.equal(recovered.name, filename)
  const restored = Buffer.from(recovered.base64, 'base64')
  assert.ok(local.equals(restored), '换机取回的正式成果与群主本机文件不一致')
  assert.ok(downloads.some(d => d.device === 'recovery' && d.fileId === backup.id))
  assert.ok(!downloads.some(d => d.device === 'translator'))
  let outboundItems = 0
  for (const device of [owner, guest, recovery]) {
    const view = await device.result<OutboundView>('outbound.list')
    outboundItems += view.items.length
    assert.deepEqual((await device.state()).outbox, [])
  }
  assert.equal(outboundItems, 0)
  assert.deepEqual(modelRoutes, [{ device: 'writer', role: 'writer' }, { device: 'writer', role: 'translator' }])
  const stored = encryptedFile(db, backup.id, 'backup', report)
  return {
    report, csv,
    evidence: {
      scenario: 'P27', started, completed: new Date().toISOString(), accounts: 2, devices: 3,
      source: { ...attachment, name: sourceName, messageId: original.id, seq: original.seq },
      writer: { model: writerReceipt, checks, agent: writer.name, version: draft.version, taskId: draft.id },
      translation: { ...translation.evidence, agent: translator.name, principal: friend.username, payer: self.username },
      delivery: { ...receipt, conversationId, sourceMessageId: complete.sourceMessageId, records, manager, notices },
      backup: { ...stored, historyLockedBeforeUnlock: true, retrievedDigest: fingerprint(restored.toString('utf8')) },
      transport: 'embedded', modelCalls: models.verifiedCalls(), modelRoutes, outboundItems,
    },
  }
}
