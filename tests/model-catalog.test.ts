import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createCloud } from '../src/cloud/index.ts'
import { installation, saveSettings, settings } from '../src/host/config.ts'
import { editModels, modelCatalog } from '../src/host/model-catalog.ts'
import { credentialRef, forgetBinding, hasModelBinding, hasSelectionBinding, modelConnection } from '../src/host/model-connection.ts'
import { configureModel } from '../src/host/model-setup.ts'
import { modelFor } from '../src/host/prompts.ts'
import { Session } from '../src/host/session.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, ModelSettings } from '../src/shared/api.ts'
import { modelSelection } from '../src/shared/model-catalog.ts'

const single: ModelSettings = {
  provider: 'api', model: 'writer', endpoint: 'https://model.invalid/v1', effort: 'medium',
  roles: ['chat', 'knowledge', 'planning', 'memory'],
  overrides: {
    knowledge: { model: 'reader', effort: 'high' },
    planning: { model: 'writer', effort: 'low' },
    memory: { model: 'reader', effort: 'default' },
  },
}
const standby = { name: '备用', provider: 'api', model: 'writer', endpoint: single.endpoint, effort: 'low' }
const active = () => true

function fixture(t: TestContext) {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const folder = mkdtempDisposableSync(join(root, 'catalog-'))
  const install = { ...installation(realpathSync.native(folder.path), 'remote', randomBytes(32).toString('base64')),
    requireModelSetup: true }
  const store = new SqliteStore()
  const account = randomUUID()
  const first = randomUUID(), second = randomUUID()
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('不允许访问网络') })
  t.after(() => {
    store.close()
    folder.remove()
    assert.equal(network.mock.callCount(), 0)
  })
  const read = () => settings(store, install, account)
  const catalog = () => modelCatalog(store, install, account, read().model)
  const port = modelConnection(store, install, account, () => read().model)
  const configure = (model = single, apiKey = first) =>
    configureModel(store, install, account, { model, apiKey }, active)
  const edit = (action: string, input: Input, current = active) =>
    editModels(store, install, account, action, { revision: catalog().revision, ...input }, current)
  return { store, install, account, first, second, read, catalog, port, configure, edit }
}

test('首次编辑迁移旧连接，岗位按模型去重，各自强度、任务回执和其他偏好不变', async t => {
  const { store, install, account, first, read, catalog, port, configure, edit } = fixture(t)
  const prior = { ...await configure(), retryCount: 6, recommendationOffset: 3, notifications: false }
  saveSettings(store, prior)
  const tasks = new TaskModels(store, account)
  tasks.set('group', 't1', { conversationId: 'group', taskId: 't1', confirmed: true,
    model: 'report', effort: 'high' }, prior)
  const receipt = tasks.revision('group', 't1', prior)
  assert.ok(receipt)
  const view = catalog()
  assert.equal(view.profiles.length, 2)
  assert.deepEqual(view, catalog())
  assert.deepEqual(read(), prior, '查看模型列表不应触发迁移')
  assert.equal(view.assignments.chat?.profileId, view.assignments.planning?.profileId)
  assert.equal(view.assignments.knowledge?.profileId, view.assignments.memory?.profileId)
  assert.notEqual(view.assignments.chat?.profileId, view.assignments.knowledge?.profileId)
  const after = await edit('model.assign', { assignments: view.assignments })
  assert.deepEqual({ ...after, model: prior.model }, prior)
  assert.equal(hasModelBinding(store, install, account, prior.model), false)
  for (const role of single.roles) {
    const before = modelFor(prior, role), current = modelFor(after, role)
    assert.equal(before.revision, current.revision)
    assert.equal(current.model, before.model)
    assert.equal(current.reasoningEffort, before.reasoningEffort)
    assert.ok(current.credentialRef && port.credential?.(current.credentialRef) === first)
  }
  assert.equal(tasks.revision('group', 't1', after), receipt)
  const changed = await edit('model.save', { profile: { ...catalog().profiles[0], effort: 'high' } })
  assert.equal(modelFor(changed, 'chat').reasoningEffort, 'high')
  assert.equal(modelFor(changed, 'planning').reasoningEffort, 'low')
  assert.equal(modelFor(changed, 'memory').allowOmitEffort, true)
  assert.equal(tasks.revision('group', 't1', changed), receipt)
})

test('首次迁移失败回滚旧连接，新模型不借用同址密钥，已退出或过期的窗口不能保存', async t => {
  const { store, install, account, read, catalog, configure, edit, second } = fixture(t)
  const old = await configure()
  const initial = catalog()
  await assert.rejects(edit('model.save', { profile: standby }), /密钥/)
  assert.deepEqual(catalog(), initial)
  assert.deepEqual(read(), old)
  assert.ok(hasModelBinding(store, install, account, old.model))
  await assert.rejects(edit('model.save', { profile: standby, apiKey: second }, () => false), /重新登录/)
  assert.deepEqual(catalog(), initial)
  await edit('model.save', { profile: standby, apiKey: second })
  const added = catalog()
  assert.notEqual(added.revision, initial.revision)
  await assert.rejects(edit('model.assign', { revision: initial.revision, assignments: initial.assignments }), /刷新/)
  await assert.rejects(edit('model.delete', { revision: initial.revision, id: added.profiles.at(-1)!.id }), /刷新/)
  await assert.rejects(edit('model.save', { revision: initial.revision, profile: initial.profiles[0] }), /刷新/)
  assert.deepEqual(catalog(), added)
})

test('提交前另一窗口更新偏好时中止本次修改，刷新再保存保留最新偏好', async t => {
  const { store, configure, read, edit, catalog, second } = fixture(t)
  const before = await configure()
  const initial = catalog()
  const otherWindow = { ...before, skillDepth: 5 }
  await assert.rejects(edit('model.save', { profile: standby, apiKey: second }, () => {
    saveSettings(store, otherWindow)
    return true
  }), /刷新/)
  assert.deepEqual(read(), otherWindow)
  assert.deepEqual(catalog(), initial)
  const updated = await edit('model.save', { profile: standby, apiKey: second })
  assert.equal(updated.skillDepth, 5)
})

test('模型重名、遗漏对话岗位或向岗位传入连接详情时不改写已确认的分配', async t => {
  const { configure, read, edit, catalog, second } = fixture(t)
  const prior = await configure()
  const view = catalog()
  const profile = { ...standby, name: '  ' + view.profiles[0].name.toUpperCase() + ' ' }
  await assert.rejects(edit('model.save', { profile, apiKey: second }), /同名/)
  await assert.rejects(edit('model.assign', { assignments: { knowledge: view.assignments.knowledge } }), /日常对话/)
  await assert.rejects(edit('model.assign', {
    assignments: { chat: { ...view.assignments.chat, endpoint: standby.endpoint } },
  }), /不支持/)
  assert.deepEqual(catalog(), view)
  assert.deepEqual(read(), prior)
})

test('仅已授权岗位可使用备用模型，取消引用后才可删除，删除同步清除绑定', async t => {
  const { store, install, account, first, second, port, catalog, configure, edit, read } = fixture(t)
  await configure()
  await edit('model.save', { profile: standby, apiKey: second })
  const { assignments, profiles } = catalog()
  const { id, ...profile } = profiles.find(p => p.name === standby.name)!
  const selection = { ...profile, profileId: id }
  const ref = credentialRef(selection)
  assert.ok(hasSelectionBinding(store, install, account, selection))
  assert.equal(port.credential?.(ref), undefined)
  assert.equal(hasSelectionBinding(store, { ...install, deviceId: randomUUID() }, account, selection), false)
  assert.equal(hasSelectionBinding(store, install, randomUUID(), selection), false)
  await edit('model.assign', { assignments: { ...assignments, review: { profileId: id } } })
  assert.ok(port.credential?.(ref) === second)
  assert.ok(port.credential?.(credentialRef(modelSelection(read().model, 'chat'))) === first)
  await assert.rejects(edit('model.delete', { id }), /岗位/)
  await edit('model.assign', { assignments })
  assert.equal(port.credential?.(ref), undefined)
  await edit('model.delete', { id })
  assert.equal(catalog().profiles.some(p => p.id === id), false)
  assert.equal(hasSelectionBinding(store, install, account, selection), false)
  await assert.rejects(edit('model.assign', { assignments: { ...assignments, review: { profileId: id } } }), /未找到/)
  assert.throws(() => modelFor(read(), 'review'), /岗位/)
})

test('服务变更需重新绑定，换密钥使旧任务等待确认，其他岗位仍使用原连接', async t => {
  const { store, account, first, second, port, read, catalog, configure, edit } = fixture(t)
  await configure()
  await edit('model.assign', { assignments: catalog().assignments })
  const tasks = new TaskModels(store, account)
  tasks.set('p', 't', { conversationId: 'p', taskId: 't', model: 'draft', effort: 'low', confirmed: true }, read())
  const before = catalog()
  const previous = modelFor(read(), 'chat')
  const profile = { ...before.profiles[0], endpoint: 'https://next.invalid/v1' }
  await assert.rejects(edit('model.save', { profile }), /密钥/)
  assert.deepEqual(catalog(), before)
  assert.equal(tasks.needsSelection('p', 't', read()), false)
  const next = await edit('model.save', { profile, apiKey: second })
  const changed = modelFor(next, 'chat')
  assert.notEqual(changed.revision, previous.revision)
  assert.equal(port.credential?.(previous.credentialRef!), undefined)
  assert.ok(port.credential?.(changed.credentialRef!) === second)
  assert.ok(port.credential?.(modelFor(next, 'knowledge').credentialRef!) === first)
  assert.equal(tasks.needsSelection('p', 't', next), true)
  tasks.set('p', 't', { conversationId: 'p', taskId: 't', model: 'draft', effort: 'low', confirmed: true }, next)
  assert.equal(tasks.needsSelection('p', 't', next), false)
  const rotated = await edit('model.save', { profile: catalog().profiles[0], apiKey: randomUUID() })
  assert.equal(port.credential?.(changed.credentialRef!), undefined)
  assert.equal(tasks.needsSelection('p', 't', rotated), true)
})

test('对话连接丢失后重新配置，保留其他模型但只启用向导明确指定的岗位', async t => {
  const { store, install, account, second, port, catalog, configure, edit } = fixture(t)
  await configure()
  const saved = await edit('model.assign', { assignments: catalog().assignments })
  const old = catalog()
  const reader = old.profiles.find(p => p.id === old.assignments.memory!.profileId)!
  await assert.rejects(configure(), /已更新/)
  forgetBinding(store, install, account, old.assignments.chat!.profileId)
  assert.equal(hasModelBinding(store, install, account, saved.model), false)
  const repaired = await configure({ ...single, roles: ['chat'], overrides: {} }, second)
  assert.deepEqual(repaired.model.roles, ['chat'])
  assert.ok(port.credential?.(modelFor(repaired, 'chat').credentialRef!) === second)
  assert.equal(port.credential?.(modelFor(saved, 'memory').credentialRef!), undefined)
  assert.deepEqual(catalog().profiles.find(p => p.id === reader.id), reader)
  assert.notEqual(catalog().revision, old.revision)
})

type Desktop = (action: string, input?: Input) => Promise<AppState>

async function desktop(t: TestContext, run: (call: Desktop, initial: AppState, latest: AppState) => Promise<void>) {
  const { store, install, first, second } = fixture(t)
  const session = new Session(install, createCloud(store))
  try {
    const call = async (action: string, input: Input = {}) => {
      const response = await session.call(action, input)
      assert.equal([first, second].some(key => JSON.stringify(response).includes(key)), false)
      return response.data
    }
    await call('register', { username: 'user-' + randomUUID(), password: randomUUID() })
    const initial = await call('model.configure', { model: single, apiKey: first })
    const latest = await call('model.save', { revision: initial.modelCatalog!.revision, profile: standby, apiKey: second })
    await run(call, initial, latest)
  } finally { await session.close() }
}

test('普通设置保存保留最新模型列表，旧设置不能覆盖岗位，窗口回包不返回密钥', t => desktop(t, async (call, initial, latest) => {
  await assert.rejects(call('settings.save', { settings: initial.settings }), /模型和岗位/)
  const updated = await call('settings.save', { settings: { ...latest.settings, retryCount: 7 } })
  assert.equal(updated.settings?.retryCount, 7)
  assert.deepEqual(updated.modelCatalog, latest.modelCatalog)
  assert.deepEqual(updated.settings?.model, latest.settings?.model)
}))

test('模型仅被自定义智能体使用时也不能删除，改为跟随日常对话后才可删除', t => desktop(t, async (call, _, latest) => {
  const { revision, profiles, assignments } = latest.modelCatalog!
  const id = profiles.find(p => p.name === standby.name)!.id
  assert.equal(Object.values(assignments).some(a => a.profileId === id), false)
  const created = await call('agent.create', {
    name: '清单复核员', role: '核对', requestId: randomUUID(), catalogRevision: revision,
    profile: { profileId: id, effort: 'high' },
  })
  const agentId = created.agents.find(a => a.name === '清单复核员')!.id
  const assigned = created.agentProfiles![agentId]
  assert.equal(assigned.profileId, id)
  await assert.rejects(call('model.delete', { id, revision }), /智能体/)
  const retained = await call('state')
  assert.deepEqual(retained.modelCatalog, latest.modelCatalog)
  assert.equal(retained.agentProfiles![agentId].profileId, id)
  await call('agent.configure', { agentId, profile: {}, revision: assigned.revision, catalogRevision: revision })
  const removed = await call('model.delete', { id, revision })
  assert.equal(removed.modelCatalog!.profiles.some(p => p.id === id), false)
  assert.deepEqual(removed.modelCatalog!.assignments, assignments)
  assert.equal(removed.agentProfiles?.[agentId]?.profileId, undefined)
}))
