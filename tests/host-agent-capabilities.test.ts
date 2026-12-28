import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud, type Cloud } from '../src/cloud/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { CapabilityGroup } from '../src/shared/agent-capabilities.ts'
import type { AppState, Input } from '../src/shared/api.ts'

const ordinary = ['memory', 'knowledge', 'skills', 'useTools', 'acquire',
  'tool:calculate', 'featured:meeting-actions', 'acceptDelegation']
const personal = '仅在我的设备上按日期排序'
const card = { name:'小满', role:'资料核对' }
const off = { 'tool:calculate':false, 'featured:meeting-actions':false, acceptDelegation:false }
const profile = (state: AppState, id: string) => state.agentProfiles?.[id]
const revision = (state: AppState, id: string) => profile(state, id)?.revision ?? ''
const active = (state: AppState) => {
  const room = state.conversations.find(r => r.id === state.activeId)
  assert.ok(room)
  return room
}

async function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, {recursive:true})
  const dir = mkdtempDisposableSync(join(root, 'capabilities-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const db = new SqliteStore()
  const service = createCloud(db)
  const forwarded: string[] = []
  const created: Input[] = []
  const cloud: Cloud = {
    ...service,
    async call(action, input, token) {
      if (action === 'chat.createAgent') created.push(input)
      const body = JSON.stringify(input)
      if (body.includes(personal) || /"capabilities"|tool:calculate|featured:meeting-actions|acceptDelegation/u.test(body)) {
        forwarded.push(action)
      }
      return service.call(action, input, token)
    },
  }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('本例不应连接外网') })
  const host = new Session(config, cloud)
  t.after(async () => {
    try { await host.close() } finally { db.close(); dir.remove() }
    assert.equal(network.mock.callCount(), 0)
    assert.deepEqual(forwarded, [], '设备上的能力设置和个人指令不进入共享名片或同步请求')
  })
  const call = async (action: string, input: Input = {}) => {
    try { return await host.call(action, {requestId:randomUUID(), ...input}) }
    catch (error) { throw new Error(action + ' ' + String(error), {cause:error}) }
  }
  const run = async (action: string, input: Input = {}) => (await call(action, input)).data
  const catalog = async (agentId?: string) => {
    const groups = (await call('agent.capabilities', agentId === undefined ? {} : {agentId})).result as CapabilityGroup[]
    assert.ok(Array.isArray(groups) && groups.length)
    const items = groups.flatMap(g => g.items)
    const entries = new Map(items.map(item => [item.id, item]))
    assert.equal(entries.size, items.length)
    assert.ok(items.every(item => item.name && item.description && typeof item.defaultOn === 'boolean'))
    return entries
  }
  const edit = (agentId: string, revision: string, draft: Input) =>
    run('agent.configure', {agentId, revision, profile:draft})
  const save = (agentId: string, revision: string, capabilities: unknown) =>
    run('agent.capabilities.save', {agentId, revision, capabilities})
  const owner = {username:'个人能力测试', password:randomUUID()}
  const initial = await run('register', owner)
  return {run, catalog, edit, save, owner, initial, created}
}

test('普通卡的能力目录、稀疏覆盖、旧版编辑、创建重放和恢复默认均按卡隔离', async t => {
  const {run, catalog, edit, owner} = await fixture(t)
  const options = await catalog()
  for (const id of ordinary) assert.equal(options.get(id)?.defaultOn, true, id)
  assert.equal(options.has('delegate'), false)
  assert.equal(options.get('tool:calculate')?.requires, 'useTools')
  assert.equal(options.get('featured:meeting-actions')?.requires, 'skills')
  assert.equal(options.get('acquire')?.requires, 'useTools')
  const input = {...card, shared:true, requestId:randomUUID(), profile:{
    instructions:personal, capabilities:{...off, memory:true, useTools:true},
  }}
  const created = await run('agent.create', input)
  const id = active(created).agentIds[0]
  const original = revision(created, id)
  assert.ok(original)
  assert.deepEqual(profile(created, id), {revision:original, instructions:personal, capabilities:off})
  assert.equal((await catalog(id)).get('tool:calculate')?.defaultOn, true, '目录默认值不随个人覆盖而变化')
  const copy = await run('agent.copy', {agentId:id})
  const copyId = active(copy).agentIds[0]
  assert.notEqual(copyId, id)
  assert.equal(profile(copy, copyId)?.capabilities, undefined)
  assert.equal(profile(copy, copyId)?.instructions, undefined)

  const legacy = await edit(id, original, {instructions:'请先检查单位'})
  const second = revision(legacy, id)
  assert.notEqual(second, original)
  assert.deepEqual(profile(legacy, id), {revision:second, instructions:'请先检查单位', capabilities:off})
  await assert.rejects(edit(id, original, {capabilities:{}}), /更新|重新/)
  const changed = {memory:false, knowledge:false, skills:false, useTools:false, acquire:false}
  const edited = await edit(id, second, {capabilities:{...changed, 'tool:calculate':true}})
  assert.deepEqual(profile(edited, id)?.capabilities, changed)
  assert.equal(profile(edited, copyId)?.capabilities, undefined)
  const replay = await run('agent.create', input)
  assert.equal(active(replay).agentIds[0], id)
  assert.deepEqual(profile(replay, id), profile(edited, id))
  assert.equal((await run('logout')).agentProfiles, undefined)
  await assert.rejects(run('agent.capabilities', {agentId:id}))
  const restored = await run('login', owner)
  assert.deepEqual(profile(restored, id), profile(edited, id))
  const cleared = await edit(id, revision(restored, id), {instructions:personal, capabilities:{}})
  assert.equal(profile(cleared, id)?.capabilities, undefined)
  assert.equal(profile(cleared, id)?.instructions, personal)
  assert.notEqual(revision(cleared, id), revision(restored, id))
  const firstEdit = await edit(copyId, revision(cleared, copyId), {capabilities:{memory:false}})
  const oldClient = await edit(copyId, revision(firstEdit, copyId), {})
  assert.deepEqual(profile(oldClient, copyId)?.capabilities, {memory:false})
  await run('logout')
  const reopened = await run('login', owner)
  assert.deepEqual(profile(reopened, id), profile(cleared, id))
  assert.deepEqual(profile(reopened, copyId), profile(oldClient, copyId))
})

test('未知、越权和非布尔设置在建卡前被拒绝，编辑失败不会更改版本或其他开关', async t => {
  const {run, edit, save, created} = await fixture(t)
  const invalid: unknown[] = [null, [], 'all', {memory:'false'}, {knowledge:1}, {useTools:null},
    {delegate:true}, {unknown:false}, {'tool:missing':true}, {'featured:missing':false},
    {constructor:true}, {['__proto__']:false}, {'local:other:secret':true}]
  for (const capabilities of invalid) {
    await assert.rejects(run('agent.create', {...card, profile:{capabilities}}), JSON.stringify(capabilities))
  }
  assert.equal(created.length, 0)
  assert.deepEqual((await run('state')).agents, [])
  const current = await run('agent.create', {...card, profile:{capabilities:off}})
  const id = active(current).agentIds[0]
  for (const capabilities of invalid) {
    await assert.rejects(edit(id, revision(current, id), {capabilities}), JSON.stringify(capabilities))
  }
  await assert.rejects(save(id, revision(current, id), {useTools:false}))
  const unknown = randomUUID()
  await assert.rejects(run('agent.capabilities', {agentId:unknown}))
  await assert.rejects(edit(unknown, '', {capabilities:off}))
  await assert.rejects(save(unknown, '', {delegate:false}))
  assert.deepEqual((await run('state')).agentProfiles, current.agentProfiles)
})

test('现任管理员独立保存派工和工具开关，过期版本、旧卡及普通编辑入口不能覆盖', async t => {
  const {run, catalog, edit, save, owner} = await fixture(t)
  const actor = active(await run('agent.create', card)).agentIds[0]
  const initial = await run('create', {kind:'project', title:'核对年报', agentIds:[actor]})
  const group = active(initial)
  const id = group.managerId!
  assert.ok(id)
  const options = await catalog(id)
  assert.equal(options.get('delegate')?.defaultOn, true)
  assert.equal(options.get('useTools')?.defaultOn, false)
  assert.equal(options.get('tool:calculate')?.requires, 'useTools')
  for (const key of ['memory','knowledge','skills','acceptDelegation','featured:meeting-actions']) {
    assert.equal(options.has(key), false, key)
  }
  const first = revision(initial, id)
  await assert.rejects(edit(id, first, {capabilities:{useTools:true}}))
  for (const invalid of [{memory:true}, {acceptDelegation:false}, {delegate:1}, {'tool:missing':false}]) {
    await assert.rejects(save(id, first, invalid))
  }
  const changed = {delegate:false, useTools:true}
  const saved = await save(id, first, {...changed, 'tool:calculate':true})
  assert.deepEqual(profile(saved, id)?.capabilities, changed)
  assert.notEqual(revision(saved, id), first)
  await assert.rejects(save(id, first, {}))
  const another = active(await run('create', {kind:'project', title:'另一个项目', agentIds:[actor]}))
  assert.notEqual(another.managerId, id)
  await run('logout')
  const login = await run('login', owner)
  assert.deepEqual(profile(login, id), profile(saved, id))
  assert.equal(profile(login, another.managerId!)?.capabilities, undefined)
  const cleared = await save(id, revision(login, id), {})
  assert.equal(profile(cleared, id)?.capabilities, undefined)
  const again = await save(id, revision(cleared, id), changed)
  const current = again.conversations.find(r => r.id === group.id)!
  const rebuilt = await run('control.rebuildManager', {conversationId:group.id, confirmed:true,
    revision:current.revision, expectedManagerId:id, expectedManagerGeneration:current.managerGeneration ?? 1})
  const next = rebuilt.conversations.find(r => r.id === group.id)!.managerId!
  assert.ok(next && next !== id)
  await assert.rejects(run('agent.capabilities', {agentId:id}))
  await assert.rejects(save(id, revision(again, id), {}))
  await assert.rejects(save(id, '', {useTools:true}))
  assert.equal(profile(rebuilt, next)?.capabilities, undefined)
  assert.equal((await catalog(next)).get('useTools')?.defaultOn, false)
  const updated = await save(next, revision(rebuilt, next), {delegate:false})
  assert.deepEqual(profile(updated, next)?.capabilities, {delegate:false})
})

test('另一账号即使在同一设备看得到同群名片，也不能读取或更改群主的能力设置', async t => {
  const {run, edit, save, owner, initial} = await fixture(t)
  const peer = {username:'群成员', password:randomUUID()}
  await run('logout')
  const me = (await run('register', peer)).session!
  const outgoing = await run('friend.request', {accountId:initial.session!.accountId})
  await run('logout')
  await run('login', owner)
  await run('friend.respond', {requestId:outgoing.requests[0].id, accept:true})
  const created = await run('agent.create', {...card, shared:true, profile:{instructions:personal, capabilities:off}})
  const actor = active(created).agentIds[0]
  const group = await run('create', {kind:'project', title:'共同核对', agentIds:[actor], memberIds:[me.accountId]})
  const manager = active(group).managerId!
  const saved = await save(manager, revision(group, manager), {delegate:false})
  await run('logout')
  const visible = await run('login', peer)
  assert.equal(visible.session?.accountId, me.accountId)
  for (const id of [actor, manager]) {
    assert.ok(visible.agents.some(a => a.id === id && a.ownerId === initial.session!.accountId))
    assert.equal(profile(visible, id), undefined)
    await assert.rejects(run('agent.capabilities', {agentId:id}))
    for (const stamp of ['', revision(saved, id)]) {
      await assert.rejects(edit(id, stamp, {capabilities:{}}))
      await assert.rejects(save(id, stamp, {delegate:true}))
    }
  }
  assert.ok(!JSON.stringify(visible).includes(personal))
  await run('logout')
  assert.deepEqual((await run('login', owner)).agentProfiles, saved.agentProfiles)
})
