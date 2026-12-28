import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ProjectAutomation } from '../src/app/automation/index.ts'
import { SyncClient, type Call } from '../src/app/sync/index.ts'
import { FileTransfers } from '../src/app/transfers/index.ts'
import { createCloud } from '../src/cloud/server/routes.ts'
import { SystemRoles } from '../src/host/system-roles.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Conversation } from '../src/shared/api.ts'
import type { SystemRoleDetail, SystemRoleHistory } from '../src/shared/system-roles.ts'

test('单向完成通知独立于同步、备份和移交，恢复密钥及信任设备均不会下发调用详情', async t => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'system-role-isolation-'))
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const network: {action:string, input:unknown}[] = []
  const call: Call = (action, input, token) => {
    network.push({action, input})
    return cloud.call(action, input, token)
  }
  const device = (deviceId: string, masterKey = randomBytes(32)) => new SyncClient({
    deviceId, masterKey, call,
    openStore: accountId => SqliteStore.forAccount(join(dir.path, deviceId), accountId),
  })
  const key = randomBytes(32)
  const source = device('desktop', key), restored = device('restored'), approved = device('approved')
  const password = 'test-pass-123'
  try {
    const {accountId, username, deviceId} = await source.register('本机测试', password)
    const origin = source.store as SqliteStore
    const completed: SystemRoleDetail[] = []
    const roles = new SystemRoles(origin, accountId, deviceId, key, value => { completed.push(value) })
    const writes = t.mock.method(origin, 'set')
    const before = network.length
    roles.begin('manager', {kind:'model', operation:'群内问答', demand:'独立需求甲'})('succeeded', '独立响应乙')
    roles.close()
    assert.equal(completed.length, 1)
    assert.equal(network.length, before)
    const {id} = completed[0].entry
    const ciphertexts = writes.mock.calls.map(c => c.arguments).filter(([bucket]) => bucket.includes('.details.'))
    assert.equal(ciphertexts.length, 2)
    const reads = [t.mock.method(origin, 'get'), t.mock.method(origin, 'list'), t.mock.method(origin, 'entries'),
      t.mock.method(origin, 'page')]

    await source.savePrivate('document', '普通同步资料')
    const recovery = await source.rotateHistoryKey()
    await restored.login(username, password)
    await restored.unlockHistory(recovery)
    const other = await approved.login(username, password)
    await source.trustDevice(other.deviceId, other.challenge!)
    assert.equal(await approved.tryDeviceUnlock(), true)
    const transfers = (client: SyncClient) => new FileTransfers(client.store, {
      accountId, call: (action, input) => client.call(action, input),
    })
    const bytes = Buffer.from('指定备份资料')
    const files = transfers(source)
    const backup = files.stageBackup({name:'report.txt', bytes, selected:true, version:'v1',
      deliveryId:randomUUID(), sha256:createHash('sha256').update(bytes).digest('hex')})
    await files.upload(backup.id, {confirmed:true})
    assert.deepEqual(await transfers(restored).download(backup), bytes)
    for (const client of [restored, approved]) {
      assert.deepEqual((await client.syncPrivate()).map(row => row.text), ['普通同步资料'])
      for (const [bucket] of ciphertexts) assert.equal(client.store.get(bucket, id), undefined)
      const reader = new SystemRoles(client.store, accountId, client.session.deviceId, randomBytes(32))
      assert.deepEqual((reader.command('system.history', {role:'manager'}) as SystemRoleHistory).entries, [])
      assert.throws(() => reader.command('system.detail', {role:'manager', id}))
      reader.close()
    }
    assert.equal(completed.length, 1)
    assert.ok(network.some(r => r.action === 'auth.backupHistory'))
    assert.ok(reads.every(spy => spy.mock.calls.every(c => !c.arguments[0].startsWith('app.device.system-roles.'))))
    const serialized = JSON.stringify(network)
    assert.doesNotMatch(serialized, /app\.device\.system-roles|独立需求甲|独立响应乙/)
    for (const [, , value] of ciphertexts) assert.equal(serialized.includes(String(value)), false)
  } finally {
    for (const client of [source, restored, approved]) client.expire()
    db.close()
  }
})

test('项目移交快照与进度检查点不会带出系统好友的本机调用', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'system-role-project-'))
  const store = new SqliteStore()
  const roles = new SystemRoles(store, 'owner', 'desktop', randomBytes(32))
  const app = new ProjectAutomation(store, {
    accountId:'owner', workspace:realpathSync.native(dir.path), generate:async () => '', post:async () => {},
  })
  const room: Conversation = {
    id:'report', ownerId:'owner', kind:'project', title:'项目资料', memberIds:['owner', 'reader'],
    agentIds:['writer','manager'], managerId:'manager', unread:0, archived:false, lastText:'', lastAt:0, draft:'',
  }
  try {
    app.ensure(room, room.agentIds.map(id => ({
      id, name:id, role:id, ownerId:'owner', ownerName:'群主', shared:false, manager:id === room.managerId,
    })))
    const snapshot = app.snapshot(room.id)
    const checkpoint = app.checkpoint(room.id)
    roles.begin('manager', {kind:'model', operation:'群内问答', demand:'独立需求甲'})('succeeded', '独立响应乙')
    assert.deepEqual(app.snapshot(room.id), snapshot)
    assert.deepEqual(app.checkpoint(room.id), checkpoint)
  } finally {
    app.stop()
    await app.idle()
    roles.close()
    store.close()
  }
})
