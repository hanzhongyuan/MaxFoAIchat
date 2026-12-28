import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { createCloud, type CloudClient } from '../src/cloud/index.ts'
import { KnowledgeManager } from '../src/harness/knowledge/index.ts'
import { initialState, installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Input, SkillDetail } from '../src/shared/api.ts'
import type { SystemRoleProfile } from '../src/shared/system-roles.ts'

// A suspended directory prevents an accidentally queued action from finishing.
async function immediate<T>(work: Promise<T>) {
  const result = await Promise.race([work.then(value => ({ value })), turn()])
  assert.ok(result, '本机操作在等待目录轮询')
  return result.value
}

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'local-actions-'))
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
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  const host = new Session(config, remote)
  t.after(async () => {
    resume.resolve()
    await turn()
    await host.close()
    db.close()
    dir.remove()
  })
  const { data: user } = await host.call('register', { username: '本机编辑', password: randomUUID() })
  await host.call('knowledge.add', { title: '编号规范', text: '月报按编号排序。' })
  const { data: actor } = await host.call('agent.create', { name: '小满', role: '编辑', requestId: randomUUID() })
  const agentId = actor.agents[0].id
  const revision = actor.agentProfiles?.[agentId]?.revision ?? ''
  const { data } = await host.call('create', { kind: 'group', title: '月报组', requestId: randomUUID() })
  assert.equal(data.interactiveDirectory, true)
  const group = data.conversations.find(c => c.id === data.activeId)!
  const chat = data.conversations.find(c => c.id === actor.activeId)!
  await host.call('send', { conversationId: group.id, requestId: randomUUID(), text: '本组消息' })
  const open = (room: typeof group) =>
    immediate(host.call('open', { localOnly: true, conversationId: room.id, viewKey: room.viewKey }))
  await open(chat)
  hold = true
  notify()
  const poll = host.call('state', {})
  await immediate(entered.promise)
  requests.length = 0
  const run = (action: string, input: Input = {}) => immediate(host.call(action, { ...input, interactive: true }))
  const read = async (action: string, input: Input = {}) => {
    const response = await run(action, input)
    assert.deepEqual(response.data, initialState('remote'), '本机查询不应携带会话快照')
    return response.result
  }
  return { host, user, agentId, revision, group, chat, open, run, read, requests, poll, release: resume.resolve }
}

test('目录轮询挂起时，本机查询仅返回结果，智能体和偏好保存保留最新打开的聊天', async t => {
  const { user, agentId, revision, group, open, run, read, requests, poll, release } = await fixture(t)
  const saving = run('agent.configure', { agentId, revision, profile: { instructions: '先核对单位' } })
  await open(group)
  const { data: saved } = await saving
  assert.equal(saved.activeId, group.id)
  assert.equal(saved.agentProfiles?.[agentId].instructions, '先核对单位')
  assert.deepEqual(saved.messages.map(m => m.text), ['本组消息'])
  await run('settings.save', { settings: { ...saved.settings, notifications: false } })
  await run('agent.avatar', { agentId, avatar: 'memory-03' })
  await run('mcp.market.settings', { automatic: false, onlineSearch: false, weatherAccess: false })
  assert.equal((await read('mcp.market.list') as { automatic: boolean }).automatic, false)
  assert.deepEqual(await read('mcp.list'), [])
  const hits = await read('knowledge.search', { query: '月报' }) as { text: string }[]
  assert.deepEqual(hits.map(h => h.text), ['月报按编号排序。'])
  const skill = (await run('skill.save', { requestId: randomUUID(), agentId, scopeId: user.session!.accountId,
    name: '核对编号', description: '核对编号是否重复', instructions: '列出重复编号。', sample: '1,1', expected: '1' })).result as SkillDetail
  const result = await read('skill.get', { id: skill.id, revision: skill.revision }) as SkillDetail
  assert.equal(result.instructions, skill.instructions)
  assert.deepEqual(requests, [])
  release()
  const { data } = await poll
  assert.equal(data.activeId, group.id)
  assert.equal(data.settings?.notifications, false)
  assert.equal(data.agents.find(a => a.id === agentId)?.avatar, 'memory-03')
  assert.equal(data.agentProfiles?.[agentId].revision, saved.agentProfiles?.[agentId].revision)
})

test('交互入口仍检查职责字段、配置版本和输入范围，失败不覆盖已保存内容', async t => {
  const { host, agentId, revision, chat, run, read, requests, poll, release } = await fixture(t)
  const input = { agentId, revision, profile: { instructions: '保留当前版本' } }
  const { data } = await run('agent.configure', input)
  await assert.rejects(run('agent.configure', { ...input, profile: { instructions: '旧版覆盖' } }), /更新|重新/)
  await assert.rejects(run('agent.avatar', { agentId, avatar: 'invalid' }), /头像/)
  await assert.rejects(run('settings.save', { settings: { ...data.settings, retryCount: -1 } }), /数值/)
  await assert.rejects(read('system.list', { accountId: 'other' }), /字段/)
  await assert.rejects(read('knowledge.search', { query: '' }), /内容|长度/)
  const profile = (await read('system.list') as SystemRoleProfile[]).find(p => p.id === 'chat')!
  const role = { role: profile.id, expectedVersion: profile.version, instructions: '每次先核对原文。', requestId: randomUUID() }
  await run('system.save', role)
  await assert.rejects(run('system.save', { ...role, requestId: randomUUID(), instructions: '过期修订' }), /已更新/)
  const latest = await read('system.version', { role: profile.id, version: profile.version + 1 }) as SystemRoleProfile
  assert.equal(latest.instructions, role.instructions)
  const current = (await immediate(host.call('directory.view', { localOnly: true }))).data
  assert.equal(current.activeId, chat.id)
  assert.deepEqual(current.agentProfiles, data.agentProfiles)
  assert.deepEqual(current.agents, data.agents)
  assert.equal(current.settings?.retryCount, data.settings?.retryCount)
  assert.deepEqual(requests, [])
  release()
  await poll
})

test('退出排队立即停止本机读写，旧账号迟到的查询不能返回给新账号', async t => {
  const { host, user, agentId, run, read, requests, poll, release } = await fixture(t)
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const original = KnowledgeManager.prototype.lookup
  t.mock.method(KnowledgeManager.prototype, 'lookup', async function (this: KnowledgeManager, query: Parameters<typeof original>[0]) {
    const result = await original.call(this, query)
    entered.resolve()
    await resume.promise
    return result
  })
  const stale = host.call('knowledge.search', { query: '月报', interactive: true })
  await immediate(entered.promise)
  const quit = host.call('logout', {})
  await assert.rejects(read('system.list'), /登录|结束/)
  await assert.rejects(run('agent.avatar', { agentId, avatar: 'memory-03' }), /登录|结束/)
  assert.deepEqual(requests, [])
  release()
  await Promise.all([assert.rejects(poll, /会话已结束/), quit])
  const { data } = await host.call('register', { username: '另一账号', password: randomUUID() })
  assert.notEqual(data.session?.accountId, user.session?.accountId)
  resume.resolve()
  await assert.rejects(immediate(stale), /会话已切换|登录|结束/)
  assert.deepEqual(await read('knowledge.search', { query: '月报' }), [])
  await assert.rejects(run('agent.avatar', { agentId, avatar: 'memory-03' }), /自己|拥有/)
})
