import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { Featured } from '../src/host/featured/index.ts'
import { Learning } from '../src/host/learning.ts'
import { installSkill, readySkill } from '../src/host/mcp-market/install-skill.ts'
import { skillOffers } from '../src/host/mcp-market/skill-offers.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Agent, Input, Settings } from '../src/shared/api.ts'
import { featuredSkills } from '../src/shared/featured-skills.ts'

const [item] = featuredSkills
const id = 'skill-' + item.id
const actor = { agentId: 'writer', scopeId: 'project' }
const answer = (content: string) => Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
type Request = { model: string; messages: { role: string; content: string }[]; tools?: unknown }

function fixture(t: TestContext, standalone = false) {
  const db = new SqliteStore()
  const user: Agent = { id: actor.agentId, name: '示例助手', role: '整理', ownerId: 'me', ownerName: '本人', shared: false }
  const agents = [user, { ...user, id: 'second' }, { ...user, id: 'manager', manager: true },
    { ...user, id: 'foreign', ownerId: 'other', shared: true }]
  const settings: Settings = {
    workspace: '.', notifications: false, retryCount: 0, skillDepth: 8, retentionDays: 7,
    model: { provider: 'local', model: 'trial', endpoint: 'http://127.0.0.1:11434/v1', effort: 'default', roles: ['experience'] },
  }
  const calls: Request[] = []
  const control = { authorized: true, runnable: true, respond: async (_signal: AbortSignal) => answer(item.expected) }
  const model = { fetch: (async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)))
    return control.respond(init!.signal!)
  }) satisfies typeof fetch }
  const featured = new Featured({ model, settings: () => settings, online: () => true })
  const options = {
    accountId: 'me', settings: () => settings, agents: () => agents, fetch: model.fetch,
    canUse: (_agent: string, scope: string) => ['project', 'me'].includes(scope),
    canRun: () => control.runnable, origin: standalone ? undefined : (reference: string) => featured.origin(reference),
  }
  const learning = new Learning(db, options)
  t.after(async () => { await learning.close(); featured.close(); db.close() })
  const install = (signal = new AbortController().signal, agent = actor.agentId, scope = actor.scopeId) =>
    installSkill(learning, id, agent, scope, () => control.authorized, signal)
  const ready = () => readySkill(learning, id, actor.agentId, actor.scopeId)
  const command = async (action: string, input: Input) => {
    const detail = await learning.command('skill.' + action, input)
    assert.ok(!Array.isArray(detail))
    return detail
  }
  return { db, learning, featured, settings, options, control, install, ready, command, calls }
}

test('精选技能目录只展示可信来源、关键词和版本，安装必须经过真实保存和试跑', async t => {
  const { db, learning, featured, options, install, ready, command, calls } = fixture(t)
  assert.equal(skillOffers.length, featuredSkills.length)
  for (const skill of featuredSkills) {
    const offer = skillOffers.find(row => row.id === 'skill-' + skill.id)!
    assert.deepEqual([offer.kind, offer.automatic, offer.installable], ['skill', true, true])
    assert.deepEqual(offer.keywords, [skill.id, ...skill.keywords])
    assert.equal(offer.version, featured.origin('featured/' + skill.id)?.version)
    assert.ok(!JSON.stringify(offer).includes(skill.expected))
  }
  assert.equal(ready(), false)
  const results = await Promise.all([install(), install(), install()])
  for (const receipt of results) {
    assert.equal(receipt.actorId, actor.agentId)
    assert.equal(receipt.enabled, true)
    assert.equal(receipt.offer.id, id)
    assert.ok(receipt.verifiedAt >= receipt.installedAt)
  }
  assert.equal(ready(), true)
  assert.equal(learning.list().length, 1)
  const saved = await command('get', { id: learning.list()[0].id })
  assert.deepEqual(saved.origin, featured.origin('featured/' + item.id))
  assert.deepEqual([saved.status, saved.activeRevision, saved.checks[0].passed, saved.tools], ['已启用', 1, true, []])
  assert.ok(learning.suggest(actor.agentId, actor.scopeId, item.name)[0].includes(item.instructions))
  assert.equal(readySkill(learning, id, 'second', actor.scopeId), false)
  assert.equal(readySkill(learning, id, actor.agentId, 'me'), false)
  const restored = new Learning(db, options)
  try {
    assert.equal(readySkill(restored, id, actor.agentId, actor.scopeId), true)
    await installSkill(restored, id, actor.agentId, actor.scopeId, () => true, new AbortController().signal)
  } finally { await restored.close() }
  assert.equal(calls.length, 1)
  assert.deepEqual([calls[0].model, calls[0].tools, calls[0].messages[1].content], ['trial', undefined, item.sample])
  assert.ok(!JSON.stringify(calls).includes(item.expected))
  await install(undefined, 'second')
  await install(undefined, actor.agentId, 'me')
  assert.equal(learning.list().length, 3)
  assert.equal(calls.length, 3)
})

test('全部精选技能可复用技能库已有的同源草稿，归档后不重新启用', async t => {
  const { learning, command, control, calls } = fixture(t)
  for (const skill of featuredSkills) {
    const { name, description, instructions, sample, expected } = skill
    const saved = await command('save', { ...actor, name, description, instructions, sample, expected,
      reference: 'featured/' + skill.id })
    const key = 'skill-' + skill.id
    const install = () => installSkill(learning, key, actor.agentId, actor.scopeId, () => true, new AbortController().signal)
    control.respond = async () => answer(expected)
    await install()
    const ref = { id: saved.id, revision: saved.revision }
    assert.equal((await command('get', ref)).activeRevision, saved.revision)
    assert.equal(calls.at(-1)!.messages.at(-1)!.content, sample)
    await command('archive', { ...ref, archived: true })
    assert.equal(readySkill(learning, key, actor.agentId, actor.scopeId), false)
    await assert.rejects(install(), /归档/)
  }
  assert.equal(calls.length, featuredSkills.length)
  assert.equal(learning.list().length, featuredSkills.length)
})

test('未授权、非本人智能体、错误范围和未知来源均不保存、不试跑', async t => {
  const { learning, install, ready, control, calls } = fixture(t)
  await assert.rejects(installSkill(learning, 'skill-unknown', actor.agentId, actor.scopeId, () => true,
    new AbortController().signal), /不可用/)
  for (const name of ['manager', 'foreign', 'missing']) await assert.rejects(install(undefined, name), /不可用/)
  await assert.rejects(install(undefined, 'writer', 'wrong'), /不可用/)
  await assert.rejects(install(AbortSignal.abort()), /停止安装/)
  control.authorized = false
  await assert.rejects(install(), /停止安装/)
  control.authorized = true
  control.runnable = false
  await assert.rejects(install(), /不可用/)
  assert.deepEqual(learning.list(), [])
  assert.equal(calls.length, 0)
  assert.equal(ready(), false)
})

test('模型未配置或样例不符只留下同一草稿，试跑失败不得冒充启用', async t => {
  const { settings, learning, install, ready, control, calls } = fixture(t, true)
  settings.model.roles = ['chat']
  await assert.rejects(install(), /经验整理/)
  assert.equal(ready(), false)
  assert.equal(learning.list()[0].status, '待试跑')
  assert.equal(calls.length, 0)
  settings.model.roles.push('planning')
  control.respond = async () => answer('样例结果不匹配')
  await assert.rejects(install(), /试跑未通过.*保留草稿/)
  await assert.rejects(install(), /未通过/)
  assert.equal(ready(), false)
  assert.equal(learning.list().length, 1)
  assert.equal(learning.list()[0].status, '试跑未通过')
  assert.equal(learning.list()[0].activeRevision, undefined)
  assert.equal(calls.length, 1)
})

test('安装中止会中断模型请求，撤回授权后的迟到回复不能启用，同一草稿可以再次确认', {timeout: 10_000}, async t => {
  const { learning, install, ready, control, calls } = fixture(t)
  const started = Promise.withResolvers<AbortSignal>()
  const stop = new AbortController()
  control.respond = signal => new Promise((_resolve, reject) => {
    started.resolve(signal)
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  const pending = install(stop.signal)
  const request = await started.promise
  stop.abort()
  await assert.rejects(pending, /停止安装/)
  assert.equal(request.aborted, true)
  assert.equal(learning.list()[0].status, '试跑未完成')
  assert.equal(ready(), false)
  control.respond = async () => { control.authorized = false; return answer(item.expected) }
  await assert.rejects(install(), /停止安装/)
  assert.equal(ready(), false)
  assert.equal(learning.list()[0].activeRevision, undefined)
  control.authorized = true
  control.respond = async () => answer(item.expected)
  await install()
  assert.equal(ready(), true)
  assert.equal(learning.list().length, 1)
  assert.equal(learning.list()[0].activeRevision, 1)
  assert.equal(calls.length, 3)
  control.runnable = false
  assert.equal(ready(), false)
})

test('模型变更后重新试跑，不覆盖人工编辑、不擅自恢复已归档技能', async t => {
  const { learning, settings, ready, install, command, calls } = fixture(t)
  await install()
  settings.model.model = 'replacement'
  assert.equal(ready(), false)
  await install()
  const [checked] = learning.list()
  assert.equal(checked.activeRevision, 2)
  assert.equal(calls.length, 2)
  const draft = await command('save', { id: checked.id, revision: checked.revision, name: item.name,
    description: item.description, instructions: '用户修改的步骤', sample: item.sample, expected: item.expected })
  assert.equal(ready(), true)
  await install()
  assert.equal(calls.length, 2)
  const ref = { id: draft.id, revision: draft.revision }
  await command('trial', ref)
  assert.equal(ready(), false)
  await assert.rejects(install(), /不会覆盖/)
  await command('archive', { ...ref, archived: true })
  await assert.rejects(install(), /归档/)
  assert.equal(learning.list().length, 1)
  assert.equal(learning.list()[0].archived, true)
  assert.equal(calls.length, 3)
})
