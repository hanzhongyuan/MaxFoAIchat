import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { Workspace } from '../src/app/workspace/index.ts'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { digest, installation } from '../src/host/config.ts'
import { Rooms } from '../src/host/rooms.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { BackupRestorePlan } from '../src/shared/backup-restore.ts'

async function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const temporary = mkdtempDisposableSync(join(root, 'maxfo-restore-'))
  const home = realpathSync.native(temporary.path)
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const key = randomBytes(32)
  const source = new SyncClient({ deviceId: 'origin', masterKey: key, call: cloud.call, openStore: () => new SqliteStore() })
  const traffic: { action: string, id: unknown }[] = []
  const intercept: { after?: (action: string, input: Input) => Promise<void> | void } = {}
  const network: Cloud = { ...cloud, async call(action, input, token) {
    traffic.push({ action, id: input.id })
    const result = await cloud.call(action, input, token)
    await intercept.after?.(action, input)
    return result
  } }
  const peer = new Session(installation(join(home, 'peer'), 'embedded'), network)
  t.after(async () => {
    await peer.close()
    source.expire()
    db.close()
    temporary.remove()
  })
  const credentials = { username: '原件补齐', password: randomUUID() }
  const login = await source.register(credentials.username, credentials.password)
  const { id: conversationId } = await source.call<{ id: string }>('chat.create', { kind: 'project', title: '恢复演练' })
  const rooms = new Rooms(source, await source.refresh(), key)
  const backup = async (filename: string, content: string, taskId: string = randomUUID(), deliveryId: string = randomUUID()) =>
    rooms.backup({ filename, conversationId, taskId, deliveryId, version: digest(content), bytes: Buffer.from(content) })
  const preview = async (input: Input = {}) => (await peer.call('restore.preview', input)).result as BackupRestorePlan
  const apply = async (plan: BackupRestorePlan, extra: Input = {}) => (await peer.call('restore.apply',
    { requestId: randomUUID(), planId: plan.planId, confirmed: true, ...extra })).result as BackupRestorePlan
  await peer.call('login', credentials)
  await assert.rejects(preview(), /解锁/)
  const { data } = await peer.call('unlock', { recoveryKey: login.recoveryKey })
  const workspace = data.settings!.workspace
  const directory = join(workspace, '换机恢复')
  return { rooms, peer, source, backup, preview, apply, workspace, directory, conversationId,
    home, login, credentials, intercept, traffic, downloads: () => traffic.filter(t => t.action === 'files.get').map(t => t.id) }
}

const status = (plan: BackupRestorePlan, id: string) => plan.items.find(row => row.id === id)?.status

test('P17 · 只补齐有效缺项，保留同版与未知分支，冲突改名不得覆盖或重放', async t => {
  const { backup, preview, apply, directory, workspace, traffic, downloads, peer, credentials } = await fixture(t)
  const a = await backup('A.xlsx', '甲')
  const b = await backup('a.xlsx', '乙')
  const c = await backup('说明.pdf', '正文')
  const d = await backup('月报.txt', '备份原稿')
  const e = await backup('已有.txt', '同版')
  mkdirSync(directory)
  writeFileSync(join(directory, d.name), '本机稿')
  writeFileSync(join(directory, e.name), '同版')
  traffic.length = 0
  const plan = await preview()
  assert.equal(plan.directory, directory)
  assert.deepEqual([a,b,c,d,e].map(row => status(plan, row.id)), ['conflict','conflict','missing','conflict','same'])
  assert.equal(plan.partial, false)
  assert.doesNotMatch(JSON.stringify(plan), /manifestHash|"key"|"base64"|本机稿|备份原稿/)
  assert.deepEqual(downloads(), [])
  await assert.rejects(apply(plan, { confirmed: false }), /确认/)
  await assert.rejects(preview({ directory: workspace }), /路径/)
  for (const name of ['../越界.xlsx', '子目录\\文件.xlsx', join(workspace, '外部.xlsx'), '变更.exe', 'NUL.xlsx']) {
    await assert.rejects(apply(plan, { renames: [{ id: a.id, name }] }), /文件名/)
  }
  await assert.rejects(apply(plan, { renames: [{ id: c.id, name: '新名.pdf' }] }), /冲突/)
  const result = await apply(plan)
  assert.deepEqual([a,b,c,d,e].map(row => status(result, row.id)), ['conflict','conflict','restored','conflict','same'])
  assert.deepEqual(downloads(), [c.id])
  assert.equal(readFileSync(join(directory, c.name), 'utf8'), '正文')
  assert.equal(readFileSync(join(directory, d.name), 'utf8'), '本机稿')
  const choices = { renames: [{ id: a.id, name: '甲.xlsx' }, { id: b.id, name: '乙.xlsx' }] }
  writeFileSync(join(directory, '乙.xlsx'), '已占用')
  const renamed = await apply(result, choices)
  assert.deepEqual([a,b,c].map(row => status(renamed, row.id)), ['restored','conflict','same'])
  assert.equal(renamed.items.find(row => row.id === a.id)?.reviewLinks, true)
  assert.equal(readFileSync(join(directory, '甲.xlsx'), 'utf8'), '甲')
  assert.equal(readFileSync(join(directory, '乙.xlsx'), 'utf8'), '已占用')
  assert.deepEqual(downloads(), [c.id, a.id])
  const again = await apply(renamed, choices)
  assert.equal(status(again, a.id), 'same')
  assert.deepEqual(downloads(), [c.id, a.id])
  assert.ok(traffic.every(row => !['control.acquire','control.confirmRecovery','chat.send','control.release'].includes(row.action)))
  await peer.call('logout', {})
  await peer.call('login', credentials)
  await assert.rejects(apply(again), /预览/)
  const reopened = await preview()
  assert.equal(status(reopened, a.id), 'same')
  assert.equal(reopened.items.find(row => row.id === a.id)?.destination, '甲.xlsx')
})

test('P17 · 冲突确认前再次编辑须重算，改名失败可重试且不能顺带处理另一项冲突', async t => {
  const { backup, directory, preview, apply, downloads, intercept } = await fixture(t)
  const a = await backup('报告.md', '甲')
  const b = await backup('报告.md', '乙')
  mkdirSync(directory)
  const existing = join(directory, a.name)
  writeFileSync(existing, '已保存的本机稿')
  const plan = await preview()
  const choice = { renames: [{ id: a.id, name: '甲.md' }] }
  writeFileSync(existing, '又一次修改的本机稿')
  const edited = await apply(plan, choice)
  assert.equal(status(edited, a.id), 'conflict')
  assert.deepEqual(downloads(), [])
  intercept.after = action => {
    if (action === 'files.get') throw new Error('FILES_MISSING_CHUNK')
  }
  const failed = await apply(edited, choice)
  assert.equal(failed.partial, true)
  assert.equal(status(failed, a.id), 'conflict')
  assert.deepEqual(downloads(), [a.id])
  assert.deepEqual(readdirSync(directory), [a.name])
  intercept.after = undefined
  const recovered = await apply(failed, choice)
  assert.deepEqual([a,b].map(row => status(recovered, row.id)), ['restored','conflict'])
  assert.equal(readFileSync(existing, 'utf8'), '又一次修改的本机稿')
  assert.equal(readFileSync(join(directory, '甲.md'), 'utf8'), '甲')
  assert.equal(status(await apply(recovered), b.id), 'conflict')
  assert.deepEqual(downloads(), [a.id,a.id])
})

test('P17 · 保留可验证的新交付，人工改写和两个后继分支均改列冲突', async t => {
  const { home, workspace, directory, login, conversationId, backup, preview, apply, downloads } = await fixture(t)
  const ownerId = login.accountId
  const db = SqliteStore.forAccount(join(home, 'peer', 'accounts'), ownerId)
  t.after(() => db.close())
  const ws = new Workspace(db, { ownerId, projectId: conversationId })
  ws.bind(workspace, ownerId)
  const deliver = (path: string, content: string, revisionOf?: string) => {
    const candidate = ws.propose({ path, content, taskId: randomUUID(), authorId: ownerId,
      ...(revisionOf && { revisionOf, reason: '复核后另存修订版' }) })
    ws.accept(candidate.id, ownerId, '已核对')
    ws.approve(candidate.id, ownerId)
    return ws.commit(candidate.id, ownerId, { backup: !revisionOf })
  }
  const first = deliver('周报.md', '初稿')
  const old = await backup(first.path, '初稿', first.taskId, first.id)
  assert.equal(status(await preview(), old.id), 'same')
  const current = deliver('新周报.md', '已核实新稿', first.id)
  const plan = await preview()
  assert.equal(status(plan, old.id), 'newer')
  assert.equal(status(await apply(plan), old.id), 'newer')
  assert.equal(existsSync(directory), false)
  writeFileSync(join(workspace, current.path), '另有修改')
  assert.equal(status(await preview(), old.id), 'conflict')
  writeFileSync(join(workspace, current.path), '已核实新稿')
  deliver('另一版.md', '独立版本', first.id)
  const fork = await preview()
  assert.equal(status(fork, old.id), 'conflict')
  await apply(fork)
  assert.deepEqual(downloads(), [])
  assert.equal(existsSync(directory), false)
  assert.equal(readFileSync(join(workspace, current.path), 'utf8'), '已核实新稿')
  assert.equal(ws.deliveries().length, 3)
  db.close()
})

test('P17 · 预览后撤销、传输中撤销和写入前占位均不能阻碍独立缺项', async t => {
  const { backup, preview, apply, rooms, directory, intercept, downloads, peer } = await fixture(t)
  const cached = await backup('缓存文件.txt', '先前有权')
  const interrupted = await backup('中途撤销.txt', '撤销前开始传输')
  const changed = await backup('有人编辑.txt', '云端文件')
  const valid = await backup('仍应补齐.txt', '授权有效')
  await peer.call('backup.download', { id: cached.id })
  const plan = await preview()
  assert.equal(existsSync(directory), false)
  assert.ok(plan.items.every(row => row.status === 'missing'))
  await rooms.files.revoke(cached.id)
  intercept.after = async (action, input) => {
    if (action !== 'files.get') return
    if (input.id === interrupted.id) await rooms.files.revoke(interrupted.id)
    if (input.id === changed.id) writeFileSync(join(directory, changed.name), '外部新稿')
  }
  const result = await apply(plan)
  assert.equal(result.partial, true)
  assert.deepEqual([cached,interrupted,changed,valid].map(row => status(result, row.id)),
    [undefined,undefined,'conflict','restored'])
  assert.doesNotMatch(JSON.stringify(result), /缓存文件|中途撤销/)
  assert.deepEqual(downloads(), [cached.id,interrupted.id,changed.id,valid.id])
  assert.deepEqual(readdirSync(directory).sort(), [changed.name,valid.name].sort())
  assert.equal(readFileSync(join(directory, changed.name), 'utf8'), '外部新稿')
  assert.equal(readFileSync(join(directory, valid.name), 'utf8'), '授权有效')
  assert.equal(status(await preview(), valid.id), 'same')
})

test('P17 · 重新预览、切换目录和下载时替换目录都使旧确认失效', async t => {
  const { backup, preview, apply, directory, workspace, peer, intercept, downloads } = await fixture(t)
  const file = await backup('未签发.md', '只进本机恢复目录')
  const first = await preview()
  const current = await preview()
  await assert.rejects(apply(first), /重新预览/)
  await assert.rejects(apply(current, { directory: workspace }), /路径/)
  assert.deepEqual(downloads(), [])
  const saved = (await peer.call('state', {})).data.settings!
  const alternate = join(workspace, '备用目录')
  mkdirSync(alternate)
  await peer.call('settings.save', { settings: { ...saved, workspace: alternate } })
  await peer.call('settings.save', { settings: saved })
  await assert.rejects(apply(current), /重新预览/)
  mkdirSync(directory)
  const plan = await preview()
  const moved = join(workspace, '原目录')
  intercept.after = (action, input) => {
    if (action === 'files.get' && input.id === file.id) {
      renameSync(directory, moved)
      mkdirSync(directory)
    }
  }
  await assert.rejects(apply(plan), /重新预览/)
  for (const location of [directory,moved,alternate]) assert.deepEqual(readdirSync(location), [])
})
