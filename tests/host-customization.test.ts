import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { installation, type Installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { customizationOf, numericOptions, validOption, type Customization } from '../src/shared/customization.ts'

const personal = {
  sendShortcut: 'mod-enter', messageSpacing: 'compact', messageFontSize: 18, showMessageTime: false,
  skillSourceOpenai: false, skillSourceAnthropic: false, skillSourceCopilot: false,
  privateHistoryLimit: 0, managerHistoryTurns: 7, autoRegenerate: false,
  concurrency: 8, followUpMinutes: 2, mcpWaitMinutes: 12, knowledgeLimit: 9, contextWindow: 16384, maxContinuations: 0,
} satisfies Partial<Customization>
const skillSources = ['skillSourceOpenai', 'skillSourceAnthropic', 'skillSourceCopilot'] as const

async function immediate<T>(work: Promise<T>) {
  const result = await Promise.race([work.then(value => ({ value })), turn()])
  assert.ok(result, '本机个性化设置不应等待目录轮询')
  return result.value
}

async function fixture(t: TestContext, modelPort?: Installation['modelPort']) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'custom-'))
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  if (modelPort) config.modelPort = modelPort
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const requests: string[] = []
  let hold = false, notify!: () => void
  const remote: CloudClient = {
    authenticate: cloud.authenticate,
    watch(_token, changed) { notify = changed; return () => {} },
    async call(action, input, token) {
      requests.push(action)
      if (hold && action === 'chat.state') {
        entered.resolve()
        await resume.promise
      }
      return cloud.call(action, input, token)
    },
  }
  const sessions: Session[] = []
  const open = () => {
    const host = new Session(config, remote)
    sessions.push(host)
    return host
  }
  t.after(async () => {
    resume.resolve()
    await turn()
    for (const session of sessions) await session.close()
    db.close()
    dir.remove()
  })
  const host = open()
  const alice = { username: '个性设置甲', password: randomUUID() }
  const { data } = await host.call('register', alice)
  assert.ok(data.settings)
  const suspend = async () => {
    hold = true
    notify()
    const poll = host.call('state', {})
    await immediate(entered.promise)
    requests.length = 0
    return { poll, requests, release: resume.resolve }
  }
  return { host, open, alice, initial: data.settings, suspend }
}

test('个性化默认值独立，读取旧数据只采纳已知且有效的设置', () => {
  const defaults = customizationOf()
  assert.deepEqual(defaults, {
    messageFontSize: 14, messageSpacing: 'normal', sendShortcut: 'enter', showMessageTime: true,
    skillSourceOpenai: true, skillSourceAnthropic: true, skillSourceCopilot: true,
    privateHistoryLimit: 80, managerHistoryTurns: 3, autoRegenerate: true,
    concurrency: 6, reviewMinutes: 10, followUpMinutes: 3, deadlineMinutes: 10, duplicateThreshold: 10,
    inviteWaitMinutes: 10, mcpWaitMinutes: 10, memoryLimit: 10, knowledgeLimit: 5,
    experienceLimit: 8, skillLimit: 3, contextWindow: 65536, maxContinuations: 16,
  })
  const old = { showMessageTime: false, reviewMinutes: 0, contextWindow: Infinity, retiredOption: true }
  const result = customizationOf({ customization: old })
  assert.deepEqual(result, { ...defaults, showMessageTime: false })
  result.reviewMinutes = 45
  assert.deepEqual(customizationOf(), defaults)
  for (const [key, { min, max, initial }] of Object.entries(numericOptions)) {
    for (const value of [min, max, initial]) assert.equal(validOption(key, value), true, key)
    for (const value of [min - 1, max + 1, min + 0.5, String(min), null, true, NaN, Infinity]) {
      assert.equal(validOption(key, value), false, key)
    }
  }
  for (const key of [...skillSources, 'autoRegenerate']) {
    for (const flag of [true, false]) assert.equal(validOption(key, flag), true, key)
    for (const value of [0, 1, 'false', null, undefined, {}, []]) assert.equal(validOption(key, value), false, key)
    assert.deepEqual(customizationOf({ customization: { [key]: false } }), { ...defaults, [key]: false })
  }
  for (const key of ['constructor', '__proto__', 'toString', 'unknown']) assert.equal(validOption(key, 1), false)
})

test('通用设置兼容旧版缺省字段，个性化设置与其他偏好按账号保存并在重开窗口后恢复', async t => {
  const { host, open, alice, initial } = await fixture(t)
  assert.equal(initial.customization, undefined)
  const full = { ...customizationOf(initial), ...personal }
  const saved = (await host.call('settings.customize', { customization: full, expected: customizationOf() })).data.settings!
  assert.deepEqual(saved, { ...initial, customization: personal })
  const legacy = { ...initial, retryCount: 9, notifications: false, recommendationOffset: 0.5 }
  const general = (await host.call('settings.save', { settings: legacy })).data.settings!
  assert.deepEqual(general.customization, personal)
  assert.equal(general.retryCount, 9)
  assert.equal(general.notifications, false)
  assert.equal(general.recommendationOffset, 0.5)
  await host.call('logout', {})
  const bob = { username: '个性设置乙', password: randomUUID() }
  const other = (await host.call('register', bob)).data.settings!
  assert.deepEqual(customizationOf(other), customizationOf())
  const second = { ...other, customization: { messageSpacing: 'relaxed', reviewMinutes: 30 } }
  await host.call('settings.save', { settings: second })
  await host.close()
  const reopened = open()
  assert.deepEqual((await reopened.call('login', alice)).data.settings, general)
  const reset = (await reopened.call('settings.customize', { expected: personal, customization: customizationOf() })).data
  assert.deepEqual(customizationOf(reset.settings), customizationOf())
  assert.equal(reset.settings?.recommendationOffset, 0.5)
  await reopened.call('logout', {})
  assert.deepEqual((await reopened.call('login', bob)).data.settings?.customization, second.customization)
})

test('所有数值边界可保存，非法选项、类型和预期值不会部分改写设置', async t => {
  const { host } = await fixture(t)
  const min = Object.fromEntries(Object.entries(numericOptions).map(([key, range]) => [key, range.min]))
  const max = Object.fromEntries(Object.entries(numericOptions).map(([key, range]) => [key, range.max]))
  const low = (await host.call('settings.customize', { expected: {}, customization: min })).data.settings!
  assert.deepEqual(customizationOf(low), { ...customizationOf(), ...min })
  const saved = (await host.call('settings.save', { settings: { ...low, customization: max } })).data.settings!
  assert.deepEqual(customizationOf(saved), { ...customizationOf(), ...max })
  const invalid = (customization: unknown) => host.call('settings.customize', { customization, expected: max, interactive: true })
  for (const [key, range] of Object.entries(numericOptions)) {
    for (const value of [range.min - 1, range.max + 1]) {
      await assert.rejects(invalid({ showMessageTime: false, [key]: value }), /个性化选项无效/, key)
    }
  }
  for (const input of [{ unknown: 1 }, { messageSpacing: 'dense' }, { sendShortcut: 'shift-enter' },
    ...skillSources.map(key => ({ showMessageTime: false, [key]: 'false' })),
    { showMessageTime: 0 }, { autoRegenerate: 'false' }, { reviewMinutes: 1.5 }, { skillLimit: '3' }, { memoryLimit: NaN }, null, []]) {
    await assert.rejects(invalid(input), /个性化选项无效|缺少必要/)
    await assert.rejects(host.call('settings.save', {
      settings: { ...saved, notifications: false, customization: input },
    }), /个性化选项无效|缺少必要/)
  }
  await assert.rejects(host.call('settings.customize', { customization: personal }), /缺少必要/)
  await assert.rejects(host.call('settings.customize', { customization: personal, expected: { ...max, unknown: 1 } }), /个性化选项无效/)
  assert.deepEqual((await host.call('state', {})).data.settings, saved)
})

test('技能目录可分别关闭、全部关闭和逐个恢复，其他偏好保持不变', async t => {
  const { host } = await fixture(t)
  let expected = customizationOf()
  for (const enabled of [false, true]) {
    for (const key of skillSources) {
      const customization = { ...expected, [key]: enabled, messageFontSize: 17 }
      const reply = await host.call('settings.customize', { expected, customization, interactive: true })
      assert.deepEqual(customizationOf(reply.data.settings), customization)
      for (const source of skillSources) {
        assert.equal(reply.data.settings?.customization?.[source], customization[source] ? undefined : false, source)
      }
      expected = customization
    }
  }
  assert.deepEqual((await host.call('state', {})).data.settings?.customization, { messageFontSize: 17 })
})

test('同一账号两个窗口分别提交旧通用设置或旧个性化基线时都不能覆盖新值', async t => {
  const { host, open, alice } = await fixture(t)
  const original = { reviewMinutes: 20 }
  await host.call('settings.customize', { expected: {}, customization: original })
  const other = open()
  const stale = (await other.call('login', alice)).data.settings!
  assert.deepEqual(stale.customization, original)
  await host.call('settings.customize', { expected: original, customization: personal, interactive: true })
  await assert.rejects(other.call('settings.save', {
    settings: { ...stale, retryCount: 18 }, interactive: true,
  }), /个性化设置已更新/)
  const oldDraft = { expected: customizationOf(stale), customization: { reviewMinutes: 40 }, interactive: true }
  await assert.rejects(other.call('settings.customize', oldDraft), /个性化设置已变更/)
  const latest = (await other.call('directory.view', { localOnly: true })).data.settings!
  assert.deepEqual(latest.customization, personal)
  assert.equal(latest.retryCount, stale.retryCount)
  await assert.rejects(other.call('settings.customize', oldDraft), /个性化设置已变更/)
  const { customization: _personal, ...preferences } = stale
  const saved = (await other.call('settings.save', {
    settings: { ...preferences, notifications: false }, interactive: true,
  })).data.settings!
  assert.deepEqual(saved.customization, personal)
  assert.equal(saved.notifications, false)
  const updated = { ...personal, followUpMinutes: 4 }
  await other.call('settings.customize', { ...oldDraft, expected: customizationOf(latest), customization: updated })
  assert.deepEqual((await host.call('directory.view', { localOnly: true })).data.settings?.customization, updated)
})

test('另一窗口只改通用设置时，个性化保存应保留并返回最新通用偏好', async t => {
  const { host, open, alice, initial } = await fixture(t)
  await host.call('settings.save', { settings: initial })
  const other = open()
  const first = (await other.call('login', alice)).data.settings!
  const workspace = join(initial.workspace, 'new')
  mkdirSync(workspace)
  const general = (await host.call('settings.save', {
    settings: { ...first, workspace, notifications: false, retryCount: 8, recommendationOffset: 0.5 }, interactive: true,
  })).data.settings!
  await assert.rejects(other.call('settings.save', {
    settings: { ...first, retentionDays: 30 }, interactive: true,
  }), /通用设置已在其他窗口修改/)
  const updated = (await other.call('settings.customize', {
    expected: customizationOf(first), customization: personal, interactive: true,
  })).data.settings!
  assert.deepEqual(updated, { ...general, customization: personal })
  for (const window of [host, other]) {
    assert.deepEqual((await window.call('directory.view', { localOnly: true })).data.settings, updated)
  }
})

test('目录轮询挂起时两种本机保存立即完成，旧轮询返回最新个性化和通用设置', async t => {
  const { host, initial, suspend } = await fixture(t)
  const { poll, requests, release } = await suspend()
  const saved = await immediate(host.call('settings.customize', {
    expected: customizationOf(initial), customization: personal, interactive: true,
  }))
  assert.deepEqual(saved.data.settings?.customization, personal)
  const general = await immediate(host.call('settings.save', {
    settings: { ...initial, notifications: false }, interactive: true,
  }))
  assert.equal(general.data.settings?.notifications, false)
  assert.deepEqual(general.data.settings?.customization, personal)
  await assert.rejects(immediate(host.call('settings.customize', {
    expected: {}, customization: {}, interactive: true,
  })), /个性化设置已变更/)
  assert.deepEqual(requests, [])
  release()
  assert.deepEqual((await poll).data.settings, general.data.settings)
})

test('同一窗口修改并发上限后，当前项目的下一次派工使用新值', async t => {
  const release = Promise.withResolvers<void>()
  const { host, initial } = await fixture(t, { fetch: async () => {
    await release.promise
    return Response.json({ choices: [{ message: { role: 'assistant', content: '已核对' }, finish_reason: 'stop' }] })
  } })
  const model = { ...initial.model, provider: 'local', model: 'test-local', roles: ['chat'] }
  await host.call('settings.save', { settings: { ...initial, model } })
  const actor = await host.call('agent.create', { name: '校对员', role: '核对金额', requestId: randomUUID() })
  const assigneeId = actor.data.agents[0].id
  const room = await host.call('create', { kind: 'project', title: '月报', agentIds: [assigneeId], requestId: randomUUID() })
  const conversationId = room.data.activeId!
  const plan = async (requestId: string) => {
    const steps = [1, 2].map(i => ({ id: requestId + i, title: '核对月报金额', assigneeId }))
    const { data } = await host.call('project.plan', { requestId, conversationId, steps })
    return data.projects[0].tasks.map(task => task.status)
  }
  try {
    await host.call('settings.customize', { expected: {}, customization: { concurrency: 1 }, interactive: true })
    assert.deepEqual(await plan('first'), ['running', 'assigned'])
    await host.call('settings.customize', { expected: { concurrency: 1 }, customization: { concurrency: 3 }, interactive: true })
    assert.deepEqual(await plan('second'), ['running', 'running', 'running', 'assigned'])
  } finally { release.resolve() }
})
