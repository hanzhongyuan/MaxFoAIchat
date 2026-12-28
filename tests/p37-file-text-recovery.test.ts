import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { digest, Workspace } from '../src/app/workspace/index.ts'
import type { Decision } from '../src/cloud/control/effects.ts'
import { createCloud } from '../src/cloud/index.ts'
import { installation, settings } from '../src/host/config.ts'
import { Desk } from '../src/host/desk.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input } from '../src/shared/api.ts'
import type { FileTextOptions, FileTextResult } from '../src/shared/file-text.ts'

const path = '初稿.md'
const original = '\ufeff标题\r\n基数 315  \r\n'
const candidate = '核定稿 316'

async function interrupted(t: TestContext, fault: 'rename' | 'lost-release' = 'rename') {
  const tmp = mkdtempDisposableSync(join(import.meta.dirname, 'tmp-p37-interrupt-'))
  const home = realpathSync.native(tmp.path)
  const username = '校对负责人', password = randomUUID()
  let desk: Desk | undefined, client: SyncClient | undefined, db: SqliteStore | undefined
  t.after(async () => {
    await desk?.close()
    client?.expire()
    db?.close()
    tmp.remove()
  })
  const child = spawnSync(process.execPath, [join(import.meta.dirname, 'p37-file-text-interrupt.ts')], {
    windowsHide: true, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    input: JSON.stringify({ home, password, username, original, candidate, path, fault }),
  })
  if (child.error) throw child.error
  assert.equal(child.status, fault === 'rename' ? 73 : 74, child.stderr)
  const { projectId, attemptId, decisionId, releases } = JSON.parse(readFileSync(join(home, 'released.json'), 'utf8'))
  assert.equal(releases, 1)
  db = new SqliteStore(join(home, 'cloud.db'))
  const cloud = createCloud(db, { files: { objectRoot: join(home, 'objects') } })
  const calls: { action: string; input: Input }[] = []
  const network = { loseReceipt: false }
  const call: Call = async (action, input, token) => {
    if (action.startsWith('control.')) calls.push({ action, input })
    const result = await cloud.call(action, input, token)
    if (network.loseReceipt && action === 'control.receipt') {
      network.loseReceipt = false
      throw new Error('CLOUD_RESULT_UNKNOWN')
    }
    return result
  }
  const config = installation(join(home, 'owner'), 'embedded')
  config.modelPort = { fetch: async () => { throw new Error('不调用模型') } }
  const owner = client = new SyncClient({ call, deviceId: config.deviceId, masterKey: config.master,
    openStore: key => SqliteStore.forAccount(join(config.home, 'accounts'), key) })
  await owner.login(username, password)
  const ownerId = owner.session.accountId
  const folder = settings(owner.store, config, ownerId).workspace
  const file = join(folder, path)
  let workspace = new Workspace(owner.store, { ownerId, projectId })
  let current = desk = new Desk(owner, config)
  await current.start()
  async function reopen() {
    await current.close()
    await owner.logout()
    await owner.login(username, password)
    workspace = new Workspace(owner.store, { ownerId, projectId })
    current = desk = new Desk(owner, config)
    await current.start()
  }
  const run = <T = unknown>(action: string, input: Input = {}) => current.action(action,
    { conversationId: projectId, requestId: randomUUID(), ...input }) as Promise<T>
  const options = () => run<FileTextOptions>('fileText.options')
  const pending = (await options()).pending
  assert.equal(pending.length, 1)
  const { id, version } = pending[0]
  assert.equal(pending[0].path, path)
  assert.equal(version, digest(candidate))
  const ref = { id, version }
  const decision = () => owner.call<Decision>('control.decision', { projectId, decisionId })
  const released = await decision()
  assert.equal(released.status, 'RELEASED_TO_SEND')
  assert.equal(released.attemptId, attemptId)
  assert.equal(released.receipt, undefined)
  const reconcile = () => run<FileTextResult>('fileText.reconcile', ref)
  const restore = async () => {
    const [intent] = workspace.pending()
    assert.equal(intent.phase, 'installing')
    assert.equal(intent.requestId, attemptId)
    assert.equal(intent.candidateId, id)
    assert.equal(existsSync(file), false)
    const prior = join(folder, intent.before)
    assert.deepEqual(readFileSync(prior), Buffer.from(original))
    const result = await reconcile()
    assert.equal(result.status, 'pending')
    assert.ok(result.restore)
    const { token, ...preview } = result.restore
    assert.ok(token)
    assert.deepEqual(preview, { ...ref, path, attemptId, operationId: intent.id, baseVersion: digest(original) })
    assert.equal(existsSync(file), false, '普通核对不能恢复原件')
    assert.equal((await decision()).receipt, undefined)
    return { prior, confirmation: { ...result.restore, confirmed: true } }
  }
  function noReplay() {
    assert.deepEqual(calls.filter(c => /^control\.(approve|prepare|release)$/.test(c.action)), [])
    assert.deepEqual(workspace.deliveries(), [])
  }
  async function settled() {
    const saved = await decision()
    assert.equal(saved.attemptId, attemptId)
    assert.equal(saved.receipt?.result, 'rejected')
    assert.equal(saved.receipt?.source, 'sender')
    const receipts = calls.filter(c => c.action === 'control.receipt')
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].input.attemptId, attemptId)
    assert.equal(receipts[0].input.keyClosed, true)
    assert.deepEqual(await owner.call('control.pending', { projectId }), [])
    assert.deepEqual((await options()).pending, [])
    assert.deepEqual(workspace.pending(), [])
    assert.deepEqual(readdirSync(folder), [path])
    assert.deepEqual(readFileSync(file), Buffer.from(original))
    noReplay()
  }
  return { run, file, network, options, pending, ref, decision, reconcile, restore, settled, noReplay, reopen }
}

test('P37 · 原件改名后进程退出，先核对再确认恢复，原尝试只登记一次拒绝', async t => {
  const f = await interrupted(t)
  const { confirmation } = await f.restore()
  await assert.rejects(f.run('fileText.restore', { ...confirmation, confirmed: false }))
  assert.equal(existsSync(f.file), false)
  const result = await f.run('fileText.restore', confirmation)
  assert.deepEqual(result, { status: 'restored' })
  const saved = statSync(f.file, { bigint: true })
  assert.deepEqual(await f.reconcile(), result)
  assert.deepEqual(await f.run('fileText.commit', { ...f.ref, confirmed: true }), result)
  await f.settled()
  assert.equal(statSync(f.file, { bigint: true }).ino, saved.ino)
  assert.equal(statSync(f.file, { bigint: true }).mtimeNs, saved.mtimeNs)
})

for (const occupied of [true, false]) {
  test('P37 · 恢复确认前' + (occupied ? '用户在原路径新建文件' : '保护位置的原件被修改') + '，保留现场和未决操作', async t => {
    const f = await interrupted(t)
    const { prior, confirmation } = await f.restore()
    const userFile = occupied ? f.file : prior
    const manual = Buffer.from('用户人工修订 320\r\n')
    writeFileSync(userFile, manual, { flag: occupied ? 'wx' : 'w' })
    await assert.rejects(f.run('fileText.restore', confirmation))
    assert.deepEqual(readFileSync(userFile), manual)
    assert.equal(existsSync(f.file), occupied)
    if (occupied) assert.deepEqual(readFileSync(prior), Buffer.from(original))
    assert.deepEqual((await f.options()).pending, f.pending)
    assert.equal((await f.decision()).receipt, undefined)
    f.noReplay()
  })
}

test('P37 · 放行应答丢失后先结项，群主只能核对原尝试，不能新选文件', async t => {
  const f = await interrupted(t, 'lost-release')
  const checklist = await f.run('project.checklist')
  await f.run('project.close', { checklist })
  const view = await f.options()
  assert.equal(view.canSelect, false)
  assert.deepEqual(view.pending, f.pending)
  assert.deepEqual(view.grants, [])
  assert.deepEqual(view.applications, [])
  assert.deepEqual(view.submissions, [])
  assert.equal(view.closed, true)
  await assert.rejects(f.run('fileText.select', { path }))
  await assert.rejects(f.run('fileText.commit', { ...f.ref, confirmed: true }))
  assert.deepEqual(await f.reconcile(), { status: 'aborted' })
  await f.settled()
})

test('P37 · 恢复原件后拒绝回执应答丢失，重登只核对，不重复恢复或补发', async t => {
  const f = await interrupted(t)
  const { confirmation } = await f.restore()
  f.network.loseReceipt = true
  assert.deepEqual(await f.run('fileText.restore', confirmation), { status: 'pending' })
  assert.equal(f.network.loseReceipt, false)
  assert.deepEqual(readFileSync(f.file), Buffer.from(original))
  const restored = statSync(f.file, { bigint: true })
  assert.equal((await f.decision()).receipt?.result, 'rejected')
  await f.reopen()
  assert.deepEqual((await f.options()).pending, f.pending)
  assert.deepEqual(await f.reconcile(), { status: 'restored' })
  assert.deepEqual(await f.reconcile(), { status: 'restored' })
  await f.settled()
  assert.equal(statSync(f.file, { bigint: true }).ino, restored.ino)
  assert.equal(statSync(f.file, { bigint: true }).mtimeNs, restored.mtimeNs)
})

test('P37 · 原件已改名，结项后重登仅能恢复本机原件，项目保持关闭', async t => {
  const f = await interrupted(t)
  const checklist = await f.run('project.checklist')
  await f.run('project.close', { checklist })
  await f.reopen()
  const { confirmation } = await f.restore()
  assert.deepEqual(await f.run('fileText.restore', confirmation), { status: 'restored' })
  await f.settled()
  assert.equal((await f.options()).closed, true)
  await assert.rejects(f.run('fileText.select', { path }))
  await assert.rejects(f.run('fileText.commit', { ...f.ref, confirmed: true }))
  f.noReplay()
})
