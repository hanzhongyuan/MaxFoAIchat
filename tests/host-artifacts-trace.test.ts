import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { TemporaryCopies, type CopyContext, type CopyRef, type CopyResult } from '../src/harness/copies/index.ts'
import { digest, installation, type Installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, TakeoverPreview } from '../src/shared/api.ts'

function invoke(session: Session, action: string, input: Input = {}) {
  return session.call(action, { requestId: randomUUID(), ...input })
}

async function submitted(session: Session, conversationId: string) {
  const deadline = performance.now() + 12_000
  do {
    const { data } = await session.call('state', {})
    const task = data.projects.find(p => p.conversationId === conversationId)?.tasks[0]
    if (task?.status === 'submitted') return task
    if (task?.status === 'failed') assert.fail(task.reason ?? data.notice)
    await delay(25)
  } while (performance.now() < deadline)
  assert.fail('未收到候选稿')
}

async function fixture(t: TestContext, modelPort?: Installation['modelPort']) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-artifacts-'))
  const home = realpathSync.native(dir.path)
  const db = new SqliteStore()
  const cloud = createCloud(db)
  // A clean wire trace alone would miss an entire original hidden inside an encrypted project snapshot.
  const sealed = t.mock.method(SyncClient.prototype, 'sealShared')
  const snapshots = () => JSON.stringify(sealed.mock.calls.map(call => call.arguments[1]))
  const traffic: { device: string, action: string, input: Input }[] = []
  const sessions = new Set<Session>()
  const start = (device: string) => {
    const config = installation(join(home, device), 'embedded')
    config.modelPort = modelPort
    const network: Cloud = { ...cloud, call: async (action, input, token) => {
      if (!action.startsWith('auth.')) traffic.push({ device, action, input: structuredClone(input) })
      return cloud.call(action, input, token)
    } }
    const session = new Session(config, network)
    sessions.add(session)
    return session
  }
  let local: SqliteStore | undefined
  t.after(async () => {
    for (const session of sessions) await session.close()
    local?.close()
    db.close()
    dir.remove()
  })
  const credentials = { username: 'reporter', password: randomUUID() }
  const desktop = start('desktop')
  const { data, result } = await desktop.call('register', credentials)
  const { accountId, deviceId } = data.session!
  const { recoveryKey } = result as { recoveryKey: string }
  const { data: created } = await invoke(desktop, 'agent.create', { name: '小程', role: '审稿' })
  const agentId = created.agents[0].id
  const { data: project } = await invoke(desktop, 'create', { kind: 'project', title: '月报', agentIds: [agentId] })
  const conversationId = project.activeId!
  local = SqliteStore.forAccount(join(home, 'desktop', 'accounts'), accountId)
  const copies = new TemporaryCopies(local, { accountId, deviceId, authorize: (_, ref) => ref.actorId === agentId })
  const peer = async () => {
    const other = start('laptop')
    assert.equal((await other.call('login', credentials)).data.session?.locked, true)
    await other.call('unlock', { recoveryKey })
    return other
  }
  return { start, credentials, desktop, peer, settings: data.settings!, agentId, conversationId,
    privateId: created.activeId!, local, accountId, copies, traffic, snapshots }
}

test('工作区原件留在本机，同名聊天附件分别绑定原消息，另一设备只按需下载所选版本', async t => {
  const { desktop, peer, conversationId, privateId, agentId, traffic, settings, snapshots } = await fixture(t)
  const name = '清单.md'
  const localText = '本机原件，未选择发送的第三列为 987672。'
  writeFileSync(join(settings.workspace, name), localText)
  await invoke(desktop, 'send', { conversationId, agentId, text: '准备本月汇总' })
  const task = await submitted(desktop, conversationId)
  const selected = await invoke(desktop, 'patch.read', { conversationId, path: name })
  assert.equal((selected.result as { text: string }).text, localText)
  const operation = { conversationId, taskId: task.id, version: task.version }
  await invoke(desktop, 'project.accept', operation)
  const filename = '仅本机月报.md'
  await invoke(desktop, 'project.deliver', { ...operation, filename, backup: false })
  assert.equal(readFileSync(join(settings.workspace, filename), 'utf8'), task.text)
  assert.equal(traffic.some(r => r.action.startsWith('files.')), false)
  const send = async (text: string) => {
    const attachment = { name, base64: Buffer.from(text).toString('base64') }
    const response = await invoke(desktop, 'send', { conversationId, text: '核对附件', attachment })
    const message = response.data.messages.at(-1)!
    assert.ok(message.attachment)
    return { id: message.attachment.id, messageId: message.id, attachment }
  }
  const first = await send('旧表，第一项为 120。')
  const second = await send('新表，第一项为 153。')
  assert.notEqual(first.id, second.id)
  const other = await peer()
  const { data } = await other.call('open', { conversationId })
  assert.deepEqual(data.messages.filter(m => m.attachment).map(m => m.attachment!.id), [first.id, second.id])
  for (const file of [name, filename]) assert.equal(existsSync(join(data.settings!.workspace, file)), false)
  assert.deepEqual((await other.call('backup.list', {})).result, [])
  await assert.rejects(other.call('attachment.download', { conversationId: privateId, id: first.id }), /原消息/)
  const reads = () => traffic.filter(r => r.device === 'laptop' && r.action === 'files.get').map(r => r.input)
  assert.deepEqual(reads(), [])
  const download = () => other.call('attachment.download', { conversationId, id: first.id })
  assert.deepEqual((await download()).result, first.attachment)
  assert.deepEqual(reads(), [{ id: first.id, messageId: first.messageId, index: 0 }])
  const before = traffic.length
  assert.deepEqual((await download()).result, first.attachment)
  assert.equal(reads().length, 1)
  assert.ok(traffic.slice(before).some(r => r.action === 'files.inspect' &&
    r.input.messageId === first.messageId && r.input.id === first.id))
  await desktop.call('device.revoke', { deviceId: data.session!.deviceId })
  await assert.rejects(download(), /设备|登录/)
  assert.equal(reads().length, 1)
  assert.deepEqual(traffic.filter(r => r.action === 'files.begin').map(r => r.input.id), [first.id, second.id])
  const wire = JSON.stringify(traffic), bodies = snapshots()
  const raw = [localText, Buffer.from(localText).toString('base64'), first.attachment.base64, second.attachment.base64]
  for (const value of [...raw, settings.workspace, name, filename]) {
    assert.ok(!wire.includes(JSON.stringify(value).slice(1, -1)))
  }
  assert.ok(bodies.includes(task.id))
  for (const value of raw) assert.ok(!bodies.includes(value))
  assert.equal(readFileSync(join(settings.workspace, name), 'utf8'), localText)
})

test('交付后第七天清理任务副本，原消息、聊天附件、正式文件和独立备份仍可用', t => verifyRetention(t, false))
test('提前清理任务副本不能复活，原消息、群附件、正式文件、交付历史和备份仍可用', t => verifyRetention(t, true))

async function verifyRetention(t: TestContext, immediate: boolean) {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const source = '待核对的原始销量为 736 份。'
  const draft = '本月销量共 736 份，已与原表核对。'
  const inputs: string[] = []
  const { start, desktop, peer, settings, credentials, conversationId, agentId, copies, local, accountId } =
    await fixture(t, { fetch: async (_, init) => {
      inputs.push(String(init?.body))
      return Response.json({ choices: [{ message: { role: 'assistant', content: draft }, finish_reason: 'stop' }] })
    } })
  assert.equal(settings.retentionDays, 7)
  await desktop.call('settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: 'fixture', roles: ['chat'] } } })
  const attachment = { name: '原始销量.txt', base64: Buffer.from(source).toString('base64') }
  const text = '请核对本月销量'
  const { data } = await invoke(desktop, 'send', { conversationId, text, agentId, attachment })
  const original = data.messages.find(m => m.text === text)
  assert.ok(original?.attachment)
  const task = await submitted(desktop, conversationId)
  assert.ok(inputs.some(input => input.includes(source)))
  assert.equal(task.text, draft)
  const path = '核验记录.txt'
  const note = '单独读取的工具核验记录 39216'
  writeFileSync(join(settings.workspace, path), note)
  const scope = { conversationId, taskId: task.id, actorId: agentId }
  const captured = (await invoke(desktop, 'temporary.capture', {
    ...scope, path, from: 1, to: 1, confirmed: true,
  })).result as CopyRef
  const [ctx] = local.list<CopyContext>('app.taskCopies')
  assert.ok(ctx?.taskId)
  const pending = copies.page(ctx).items
  assert.ok(pending.some(row => row.source === 'tool' && row.id === captured.id))
  assert.ok(pending.every(row => row.expiresAt === undefined))
  const operation = { conversationId, taskId: task.id, version: task.version }
  await invoke(desktop, 'project.accept', operation)
  now += 1_000
  const filename = '正式月报.md'
  const delivery = { ...operation, requestId: randomUUID(), filename, backup: true }
  const delivered = await desktop.call('project.deliver', delivery)
  assert.equal((delivered.result as { backup: string }).backup, 'verified')
  const expiry = now + 7 * 86_400_000
  now += 1_000
  assert.deepEqual((await desktop.call('project.deliver', delivery)).result, delivered.result)
  const ids = pending.map(row => row.id)
  const bodies = 'harness.copies.' + digest(JSON.stringify(accountId)) + '.bodies'
  for (const id of ids) {
    assert.equal(copies.read(ctx, id).ref?.expiresAt, expiry)
    assert.ok(local.get(bodies, id))
  }
  await desktop.close()
  now = expiry - 1
  const before = start('desktop')
  await before.call('login', credentials)
  assert.deepEqual(copies.page(ctx).items.map(row => row.id), ids)
  assert.ok(ids.some(id => copies.read(ctx, id).text === draft))
  const read = async (device: Session) => (await invoke(device, 'temporary.read',
    { ...scope, id: captured.id, version: captured.version })).result as CopyResult
  assert.equal((await read(before)).text, note)
  if (immediate) {
    const page = async () => (await invoke(before, 'temporary.page',
      { ...scope, withRetention: true })).result as { retention?: { expected: string, expiresAt: number } }
    const current = (await page()).retention!
    assert.equal(current.expiresAt, expiry)
    const input = { ...scope, days: 0, confirmed: true, expected: current.expected }
    const response = await invoke(before, 'temporary.retention', input)
    const history = response.data.projects.find(p => p.conversationId === conversationId)?.tasks.find(t => t.id === task.id)?.history
    assert.deepEqual(history, [{ version: 'v1', path: filename }])
    assert.deepEqual(await read(before), { status: 'expired' })
    assert.equal((await page()).retention, undefined)
    await assert.rejects(invoke(before, 'temporary.retention', { ...input, days: 3650 }))
    for (const id of ids) assert.equal(local.get(bodies, id), undefined)
  }
  await before.close()
  now = expiry
  const reopened = start('desktop')
  await reopened.call('login', credentials)
  assert.deepEqual(await read(reopened), { status: 'expired' })
  assert.deepEqual(copies.page(ctx).items, [])
  for (const id of ids) {
    assert.deepEqual(copies.read(ctx, id), { status: 'expired' })
    assert.equal(local.get(bodies, id), undefined)
  }
  assert.equal(readFileSync(join(settings.workspace, filename), 'utf8'), draft)
  assert.equal(readFileSync(join(settings.workspace, path), 'utf8'), note)
  const other = await peer()
  const opened = await other.call('open', { conversationId })
  const retained = opened.data.messages.find(m => m.id === original.id)
  assert.equal(retained?.text, text)
  assert.deepEqual(retained?.attachment, original.attachment)
  assert.deepEqual((await other.call('attachment.download', { conversationId, id: original.attachment.id })).result, attachment)
  const backups = (await other.call('backup.list', {})).result as { id: string, name: string }[]
  assert.deepEqual(backups.map(b => b.name), [filename])
  assert.deepEqual((await other.call('backup.download', { id: backups[0].id })).result,
    { name: filename, base64: Buffer.from(draft).toString('base64') })
  assert.deepEqual(copies.page(ctx).items, [])
}

test('项目移交只恢复工具读取的第 2–4 行，未读范围与所需原件分别报告缺项', async t => {
  const { desktop, peer, conversationId, agentId, settings, traffic, snapshots } = await fixture(t)
  const path = '内部核算表.txt'
  const lines = ['未读表头 34927', '华南 80211', '华东 60103', '华北 53821', '未读底稿 90219']
  const source = lines.join('\n')
  writeFileSync(join(settings.workspace, path), source)
  await invoke(desktop, 'send', { conversationId, agentId, text: '核对指定的三个地区' })
  const task = await submitted(desktop, conversationId)
  const scope = { conversationId, taskId: task.id, actorId: agentId }
  const selection = { ...scope, path, from: 2, to: 4 }
  await assert.rejects(invoke(desktop, 'temporary.capture', selection))
  const ref = (await invoke(desktop, 'temporary.capture', { ...selection, confirmed: true })).result as CopyRef
  assert.equal(ref.source, 'tool')
  assert.equal(ref.version, digest(source))
  assert.deepEqual(ref.range, { unit: 'line', from: 2, to: 4 })
  const read = async (device: Session, extra: Input = {}) =>
    (await invoke(device, 'temporary.read', { ...scope, id: ref.id, version: ref.version, ...extra })).result as CopyResult
  await desktop.call('open', { conversationId })
  const other = await peer()
  await assert.rejects(read(other))
  const preview = (await invoke(other, 'control.preview', { conversationId })).result as TakeoverPreview
  assert.ok(preview.tasks.some(candidate => candidate.id === task.id))
  assert.ok(lines.every(line => !JSON.stringify(preview).includes(line)))
  await invoke(other, 'control.takeover', { conversationId, confirmed: true,
    expectedFence: preview.expectedFence, headHash: preview.headHash })
  await desktop.call('open', { conversationId })
  const { data } = await other.call('open', { conversationId })
  const project = data.projects.find(row => row.conversationId === conversationId)
  assert.equal(project?.control?.canRun, true, project?.control?.label)
  assert.ok(project?.tasks.some(row => row.id === task.id && row.status === 'submitted'))
  await assert.rejects(read(desktop))
  const manager = data.conversations.find(row => row.id === conversationId)?.managerId
  assert.ok(manager && manager !== agentId)
  await assert.rejects(read(other, { actorId: manager }))
  await assert.rejects(read(other, { taskId: 'another-task' }))
  const restored = await read(other)
  assert.equal(restored.status, 'synced')
  assert.equal(restored.text, lines.slice(1, 4).join('\n'))
  assert.equal(restored.coverage, 'complete')
  assert.equal(restored.ref?.id, ref.id)
  assert.equal(restored.ref?.sourceId, ref.sourceId)
  assert.equal(restored.ref?.version, ref.version)
  assert.deepEqual(restored.ref?.range, ref.range)
  assert.equal((await read(other, { version: 'different' })).status, 'wrong-version')
  const original = await read(other, { needOriginal: true })
  assert.equal(original.status, 'needs-original')
  assert.equal(original.text, undefined)
  const coverage = (await invoke(other, 'temporary.coverage', {
    ...scope, sourceId: ref.sourceId, version: ref.version, from: 1, to: 5,
  })).result as { complete: boolean, missing: unknown[] }
  assert.equal(coverage.complete, false)
  assert.deepEqual(coverage.missing, [{ unit: 'line', from: 1, to: 1 }, { unit: 'line', from: 5, to: 5 }])
  assert.equal(existsSync(join(data.settings!.workspace, path)), false)
  assert.equal(readFileSync(join(settings.workspace, path), 'utf8'), source)
  assert.ok(traffic.some(r => r.action === 'control.confirmRecovery' && r.device === 'laptop'))
  assert.ok(traffic.every(r => !r.action.startsWith('files.')))
  const bodies = snapshots()
  for (const line of lines.slice(1, 4)) assert.ok(bodies.includes(line))
  for (const value of [lines[0], lines[4], Buffer.from(source).toString('base64')]) assert.ok(!bodies.includes(value))
  const wire = JSON.stringify(traffic)
  for (const value of [...lines, path, Buffer.from(source).toString('base64')]) assert.ok(!wire.includes(value))
})
