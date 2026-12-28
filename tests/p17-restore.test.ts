import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync,
  statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, MemoryView } from '../src/shared/api.ts'
import type { BackupRestorePlan } from '../src/shared/backup-restore.ts'
import type { RecoveryInventory } from '../src/shared/recovery-inventory.ts'

const invoke = (host: Session, action: string, input: Input = {}) =>
  host.call(action, { requestId: randomUUID(), ...input })

function fixture(t: TestContext) {
  const base = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(base, { recursive: true })
  const temp = mkdtempDisposableSync(join(base, 'maxfo-p17-'))
  const home = realpathSync.native(temp.path)
  const db = new SqliteStore()
  const service = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const sessions = new Set<Session>()
  const reads: { id: unknown, index: unknown }[] = []
  const sends: unknown[] = []
  const claims: unknown[] = []
  const models: string[] = []
  function start(device: string) {
    const config = installation(join(home, device), 'embedded')
    config.modelPort = { fetch: async (_url, init) => {
      models.push(JSON.parse(String(init?.body)).model)
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'Revenue 315.' }, finish_reason: 'stop' }] })
    } }
    const network: Cloud = { ...service, async call(action, input, token) {
      if (action === 'files.get') {
        reads.push({ id: input.id, index: input.index })
        // Stop at the second block so the closed installation really holds a partial download.
        if (device === 'old' && input.index === 1) throw new Error('CLOUD_UNAVAILABLE')
      }
      if (action === 'chat.send') sends.push(input.clientId)
      if (action === 'chat.claimPartner') claims.push(input.messageId)
      return service.call(action, input, token)
    } }
    const host = new Session(config, network)
    sessions.add(host)
    return host
  }
  t.after(async () => {
    for (const host of sessions) await host.close()
    db.close()
    temp.remove()
  })
  return { home, start, service, reads, sends, claims, models }
}

async function attach(owner: Session, conversationId: string, text: string, bytes: string) {
  await invoke(owner, 'open', { conversationId })
  const attachment = { name: '核对稿.txt', base64: Buffer.from(bytes).toString('base64') }
  const { data } = await invoke(owner, 'send', { conversationId, text, attachment })
  const message = data.messages.find(m => m.text === text)!
  return { ref: { conversationId, id: message.attachment!.id, messageId: message.id }, attachment }
}

async function inventory(host: Session) {
  return (await invoke(host, 'restore.inventory')).result as RecoveryInventory
}

test('P17 · 恢复过期委托的旧安装，删除与修订生效，补投不执行，同名原件只补缺块', async t => {
  const now = Date.now
  let offset = 0
  t.mock.method(Date, 'now', () => now() + offset)
  const { home, start, reads, sends, claims, models } = fixture(t)
  const owner = start('owner'), old = start('old')
  const credentials = { username: '受托校对', password: randomUUID() }
  const author = (await owner.call('register', { username: '月报编辑', password: randomUUID() })).data.session!
  const { data: registered } = await old.call('register', credentials)
  const guest = registered.session!
  const settings = registered.settings!
  const modelId = 'p17-local'
  await invoke(old, 'settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: modelId, roles: ['chat'] } } })
  await invoke(owner, 'friend.request', { username: credentials.username })
  const invite = (await old.call('state', {})).data.requests.find(r => r.from.accountId === author.accountId)!
  await old.call('friend.respond', { requestId: invite.id, accept: true })
  const writer = (await invoke(owner, 'agent.create', { name: '小程', role: '撰稿' })).data.agents[0].id
  const shared = await invoke(old, 'agent.create', { name: '晓衡', role: '翻译', shared: true })
  const agentId = shared.data.agents.find(agent => agent.ownerId === guest.accountId)!.id
  const project = async (title: string, memberIds: string[]) => (await invoke(owner, 'create', {
    kind: 'project', title, memberIds, agentIds: [writer],
  })).data.activeId!

  // The same account is a permanent reader here and a temporary translator elsewhere.
  const scopeId = await project('共同核对', [guest.accountId])
  const save = async (text: string, previous?: MemoryView) =>
    (await invoke(owner, 'memory.save', { ...previous, scopeId, text })).result as MemoryView
  const deleted = await save('撤销原定校稿日')
  const prior = await save('对账截止周三')
  const cached = await attach(owner, scopeId, '已有原件', '完整正文')
  const partial = await attach(owner, scopeId, '分块原件', 'a'.repeat(192 * 1024) + '末页')
  const { data: seen } = await invoke(old, 'open', { conversationId: scopeId })
  assert.deepEqual(seen.memories.find(row => row.id === deleted.id), deleted)
  assert.deepEqual(seen.memories.find(row => row.id === prior.id), prior)
  const download = async (host: Session, file: Awaited<ReturnType<typeof attach>>) =>
    (await invoke(host, 'attachment.download', file.ref)).result
  assert.deepEqual(await download(old, cached), cached.attachment)
  await assert.rejects(download(old, partial), /暂时连不上协作服务/)
  assert.deepEqual(reads.filter(r => r.id === partial.ref.id).map(r => r.index), [0, 1])

  const parentId = await project('月报', [])
  const conversationId = (await invoke(owner, 'create', {
    kind: 'task', title: '译文', parentId, agentIds: [writer],
  })).data.activeId!
  const room = { conversationId }
  async function authorize(host: Session, taskId: string) {
    const terms = { ...room, taskId, agentId, modelId, payerId: author.accountId,
      materialVersion: 'excerpt-' + taskId, duration: 'once', expiresAt: Date.now() + 60_000 }
    const { data } = await invoke(owner, 'collaboration.request', terms)
    const id = data.collaborations.find(g => g.taskId === taskId)!.id
    await invoke(host, 'collaboration.authorize', { id, approvals: { cooperate: true } })
    await invoke(owner, 'collaboration.authorize', { id, approvals: {
      invite: true, memoryHistory: true, materials: true, payment: true,
    } })
    await invoke(owner, 'collaboration.activate', { id })
    return id
  }
  const expired = await authorize(old, 'former')
  const obsolete = await attach(owner, conversationId, '上一轮材料', '旧授权正文')
  const before = (await invoke(old, 'open', room)).data
  assert.equal(before.collaborations.find(row => row.id === expired)?.status, 'active')
  assert.deepEqual(await download(old, obsolete), obsolete.attachment)
  await old.close()
  cpSync(join(home, 'old'), join(home, 'restored'), { recursive: true })

  const assignment = { ...room, requestId: randomUUID(), agentId, text: '只译上一轮摘录' }
  await owner.call('send', assignment)
  await invoke(owner, 'memory.delete', { id: deleted.id, version: deleted.version })
  const revision = await save('对账截止周五', prior)
  const added = await save('次月一日发送')
  const fresh = await attach(owner, scopeId, '新增原件', '新版正文')
  offset = 61_000
  reads.length = 0
  const restored = start('restored')
  const { data: first } = await restored.call('login', credentials)
  assert.equal(first.session?.deviceId, guest.deviceId)
  assert.equal(first.session?.locked, false)
  function verify(state: AppState) {
    assert.equal(state.collaborations.find(row => row.id === expired)?.status, 'revoked')
    assert.ok(!state.conversations.some(row => row.id === conversationId))
    const memories = state.memories.filter(row => row.scopeId === scopeId)
    assert.equal(memories.length, 2)
    assert.deepEqual(memories.find(row => row.id === revision.id), revision)
    assert.deepEqual(memories.find(row => row.id === added.id), added)
    assert.ok(!memories.some(row => row.id === deleted.id))
  }
  verify(first)
  await assert.rejects(invoke(restored, 'memory.history', { scopeId, id: deleted.id }), /记忆版本或权限已变化/)
  await assert.rejects(invoke(owner, 'collaboration.activate', { id: expired }), /已过期或被替换/)
  await assert.rejects(owner.call('send', assignment), /不在当前群|授权范围已改变|内容不同/)
  const { data: current } = await invoke(restored, 'open', { conversationId: scopeId })
  verify(current)
  const list = await inventory(restored)
  assert.equal(list.partial, false)
  assert.equal(list.items.length, 3)
  for (const file of [cached, partial, fresh]) {
    const item = list.items.find(row => row.id === file.ref.id)!
    assert.equal(item.kind, 'attachment')
    assert.equal(item.messageId, file.ref.messageId)
    assert.equal(item.status, file === cached ? 'verified' : 'downloadable')
  }
  assert.equal(reads.length, 0)
  for (const file of [cached, partial, fresh]) assert.deepEqual(await download(restored, file), file.attachment)
  const expected = [{ id: partial.ref.id, index: 1 }, { id: fresh.ref.id, index: 0 }]
  assert.deepEqual(reads, expected)
  await restored.close()

  const reopened = start('restored')
  verify((await reopened.call('login', credentials)).data)
  const after = await inventory(reopened)
  assert.equal(after.items.length, 3)
  assert.ok(after.items.every(item => item.status === 'verified'))
  for (const file of [cached, partial, fresh]) assert.deepEqual(await download(reopened, file), file.attachment)
  assert.deepEqual(reads, expected)
  assert.equal(claims.length, 0)
  assert.equal(models.length, 0)

  // A fresh authorization must allow a fresh task without adopting the old one.
  const currentGrant = await authorize(reopened, 'current')
  assert.notEqual(currentGrant, expired)
  await assert.rejects(owner.call('send', assignment), /内容不同|授权范围已改变/)
  const rejoined = (await invoke(reopened, 'open', room)).data
  assert.deepEqual(rejoined.messages, [])
  assert.equal(sends.filter(id => id === assignment.requestId).length, 1)
  assert.equal(claims.length, 0)
  assert.equal(models.length, 0)
  const question = '翻译本次摘录 315'
  const ownerSettings = (await owner.call('state', {})).data.settings!
  await invoke(owner, 'settings.save', { settings: { ...ownerSettings,
    model: { ...ownerSettings.model, provider: 'local', model: modelId, roles: ['chat'] } } })
  const materialVersion = 'excerpt-current'
  const enabled = await invoke(owner, 'collaboration.relay', { id: currentGrant, allow: true, modelId, materialVersion })
  assert.deepEqual(enabled.data.relayEnabled, [currentGrant])
  await invoke(owner, 'send', { ...room, agentId, text: question, relayDisclosure: {
    grantId: currentGrant, materialVersion, payerId: author.accountId, modelId, text: question,
  } })
  let state = (await invoke(reopened, 'open', room)).data
  const deadline = performance.now() + 15_000
  while (state.messages.length < 2 && performance.now() < deadline) {
    await delay(35)
    state = (await reopened.call('state', {})).data
  }
  // The owner may have already published the matching acceptance notice before this poll.
  assert.deepEqual(state.messages.filter(m => !m.manager).map(m => m.text), [question, 'Revenue 315.'])
  const notices=state.messages.filter(m=>m.manager)
  assert.ok(notices.length<=1)
  if(notices.length)assert.equal(notices[0].text,'已收到外部协作候选，请在任务中核对并验收。')
  assert.equal(state.messages[1].replyTo, state.messages[0].id)
  assert.deepEqual(claims, [state.messages[0].id])
  assert.deepEqual(models, [modelId])
})

test('P17 · 换机恢复正式成果，预览后撤销一份，只补缺项并保留本机新稿', async t => {
  const { home, start, service, reads } = fixture(t)
  const author = start('author'), peer = start('peer')
  const credentials = { username: '成果核对', password: randomUUID() }
  const { data: source, result } = await author.call('register', credentials)
  const assigneeId = (await invoke(author, 'agent.create', { name: '小程', role: '撰稿' })).data.agents[0].id
  const conversationId = (await invoke(author, 'create', {
    kind: 'project', title: '月报交付', agentIds: [assigneeId],
  })).data.activeId!
  const files = [
    { id: 'keep', name: '本机稿.md', text: '先前交付的底稿' },
    { id: 'same', name: '相同稿.md', text: '已存在的逐字稿' },
    { id: 'missing', name: '补齐稿.md', text: '缺失的交付原件' },
    { id: 'revoked', name: '撤回稿.md', text: '预览后停止恢复' },
  ]
  const [keep, same, missing, revoked] = files
  const steps = files.map(({ id, name }) => ({ id, title: name, assigneeId }))
  let state = (await invoke(author, 'project.plan', { conversationId, steps })).data
  const deadline = performance.now() + 20_000
  while (state.projects[0].tasks.filter(task => task.status === 'submitted').length < files.length) {
    if (performance.now() >= deadline) assert.fail('交付候选稿未到齐')
    await delay(30)
    state = (await author.call('state', {})).data
  }
  for (const { id: taskId, name: filename, text } of files) {
    const scope = { conversationId, taskId }
    await invoke(author, 'project.revise', { ...scope, version: 'v1', text })
    await invoke(author, 'project.accept', { ...scope, version: 'v2' })
    await invoke(author, 'project.deliver', { ...scope, version: 'v2', filename, backup: true })
    assert.equal(readFileSync(join(source.settings!.workspace, filename), 'utf8'), text)
  }
  const backups = (await inventory(author)).items.filter(row => row.kind === 'backup')
  assert.equal(backups.length, files.length)
  const id = (taskId: string) => backups.find(row => row.taskId === taskId)!.id
  const status = (plan: BackupRestorePlan, task: string) => plan.items.find(row => row.id === id(task))?.status
  // Publication verifies each uploaded copy. Count recovery reads only after those checks.
  reads.length = 0
  const localPlan = (await invoke(author, 'restore.preview')).result as BackupRestorePlan
  assert.equal(localPlan.items.length, files.length)
  assert.ok(localPlan.items.every(item => item.status === 'same'))
  // A later formal revision has its own delivery receipt. The old preview must honor that chain.
  const corrected = '本机另行验收的第三版'
  const { result: revision } = await invoke(author, 'project.revise', {
    conversationId, taskId: keep.id, version: 'v2', text: corrected,
  })
  const next = { conversationId, ...revision as { taskId: string, version: string } }
  assert.equal(next.version, 'v3')
  await invoke(author, 'project.accept', next)
  const filename = '校订第三版.md'
  await invoke(author, 'project.deliver', { ...next, filename, backup: false })
  const retained = (await invoke(author, 'restore.apply', {
    planId: localPlan.planId, confirmed: true,
  })).result as BackupRestorePlan
  assert.equal(status(retained, keep.id), 'newer')
  assert.equal(readFileSync(join(source.settings!.workspace, filename), 'utf8'), corrected)
  assert.equal(existsSync(localPlan.directory), false)
  assert.equal(reads.length, 0)
  await author.close()
  await peer.call('login', credentials)
  const { data: destination } = await peer.call('unlock', { recoveryKey: (result as { recoveryKey: string }).recoveryKey })
  assert.notEqual(source.session!.deviceId, destination.session!.deviceId)
  const directory = join(realpathSync.native(destination.settings!.workspace), '换机恢复')
  const preview = async () => (await invoke(peer, 'restore.preview')).result as BackupRestorePlan
  const apply = async (plan: BackupRestorePlan, extra: Input = {}) =>
    (await invoke(peer, 'restore.apply', { planId: plan.planId, confirmed: true, ...extra })).result as BackupRestorePlan
  const empty = await preview()
  assert.equal(empty.accountId, source.session!.accountId)
  assert.equal(empty.deviceId, destination.session!.deviceId)
  assert.equal(empty.directory, directory)
  assert.equal(empty.partial, false)
  assert.equal(empty.items.length, files.length)
  assert.ok(empty.items.every(row => row.status === 'missing'))
  assert.equal(existsSync(directory), false)
  mkdirSync(directory)
  const path = (file: typeof keep) => join(directory, file.name)
  writeFileSync(path(same), same.text)
  const plan = await preview()
  assert.deepEqual(files.map(file => status(plan, file.id)), ['missing', 'same', 'missing', 'missing'])
  assert.equal(reads.length, 0)

  // The user adds a local draft after the preview. A valid cached copy of another
  // file is also present when its owner subsequently withdraws it.
  const local = '已在本机校订后的正文'
  writeFileSync(path(keep), local)
  const mark = (file: typeof keep) => {
    const { ino, mtimeNs } = statSync(path(file), { bigint: true })
    return { ino, mtimeNs }
  }
  const before = [keep, same].map(mark)
  const cached = (await invoke(peer, 'backup.download', { id: id(revoked.id) })).result
  assert.deepEqual(cached, { name: revoked.name, base64: Buffer.from(revoked.text).toString('base64') })
  assert.deepEqual(reads, [{ id: id(revoked.id), index: 0 }])
  reads.length = 0

  // Reopen only this test's original installation. The owner uses the collaboration
  // service file operation, since the desktop exposes no revoke-backup command.
  const config = installation(join(home, 'author'), 'embedded')
  const sender = new SyncClient({
    deviceId: config.deviceId, masterKey: config.master, call: service.call,
    openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key),
  })
  try {
    await sender.login(credentials.username, credentials.password)
    await sender.call('files.revoke', { id: id(revoked.id) })
  } finally { await sender.logout() }
  const applied = await apply(plan)
  assert.equal(applied.partial, true)
  assert.equal(status(applied, revoked.id), undefined)
  assert.equal(status(applied, missing.id), 'restored')
  assert.equal(status(applied, keep.id), 'conflict')
  assert.equal(status(applied, same.id), 'same')
  assert.deepEqual(reads, [{ id: id(missing.id), index: 0 }])
  assert.equal(readFileSync(path(missing), 'utf8'), missing.text)
  assert.deepEqual(readdirSync(directory).sort(), [keep.name, same.name, missing.name].sort())
  const again = await preview()
  assert.equal(again.partial, true)
  assert.equal(status(again, keep.id), 'conflict')
  assert.equal(status(again, missing.id), 'same')
  assert.equal(status(again, revoked.id), undefined)
  await apply(again)
  assert.deepEqual(reads, [{ id: id(missing.id), index: 0 }])
  const anotherName = '另存的原稿.md'
  const renamed = await apply(await preview(), { renames: [{ id: id(keep.id), name: anotherName }] })
  assert.equal(status(renamed, keep.id), 'restored')
  assert.equal(readFileSync(join(directory, anotherName), 'utf8'), keep.text)
  const saved = (await preview()).items.find(item => item.id === id(keep.id))!
  assert.equal(saved.destination, anotherName)
  assert.equal(saved.reviewLinks, true)
  assert.equal(saved.status, 'same')
  assert.deepEqual(reads.map(row => row.id), [id(missing.id), id(keep.id)])
  assert.equal(existsSync(path(revoked)), false)
  assert.equal(readFileSync(path(keep), 'utf8'), local)
  assert.equal(readFileSync(path(same), 'utf8'), same.text)
  assert.deepEqual([keep, same].map(mark), before)
})
