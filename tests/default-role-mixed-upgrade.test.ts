import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { defaultAgent } from '../src/app/defaults/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { namespace } from '../src/harness/roles/common.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { AppState, Input, ModelSettings } from '../src/shared/api.ts'

delete process.env.MAXFO_VECTORS_FILE

type Packet = { model: string, reasoning_effort?: string, messages: { role: string, content: string }[] }

test('旧库补齐内置提示词后，同名同岗的自建与模板智能体保持独立，旧任务重试保留原提示词和单独选型', async t => {
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-mixed-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const packets: Packet[] = []
  config.modelPort = { fetch: async (_, init) => {
    packets.push(JSON.parse(String(init?.body)))
    if (packets.length === 1) return Response.json({ error: 'unsupported effort' }, { status: 400 })
    return Response.json({ choices: [{ message: { role: 'assistant', content: '已核对' }, finish_reason: 'stop' }] })
  } }
  const db = new SqliteStore()
  const cloud = createCloud(db)
  let session = new Session(config, cloud)
  t.after(async () => { await session.close(); db.close(); dir.remove() })
  const run = async (action: string, input: Input = {}) =>
    (await session.call(action, { requestId: randomUUID(), ...input })).data
  const user = { username: '同岗复核', password: randomUUID() }
  const first = await run('register', user)
  const model: ModelSettings = {
    provider: 'local', endpoint: 'http://127.0.0.1:1/v1', model: 'general', effort: 'medium',
    roles: ['chat', 'planning'], overrides: {
      chat: { model: 'writer', effort: 'low' }, planning: { model: 'planner', effort: 'high' },
    },
  }
  await run('settings.save', { settings: { ...first.settings, model, retryCount: 0 } })
  const template = defaultAgent('assistant')!
  const other = defaultAgent('planning')!
  const profile = { name: other.name, role: template.role }
  const plain = (await run('agent.create', profile)).agents[0]
  const created = await run('agent.create', { ...profile, templateId: template.id })
  const actor = created.agents.find(a => a.templateId === template.id)!
  assert.notEqual(actor.id, plain.id)
  assert.equal(plain.templateId, undefined)
  const project = await run('create', { kind: 'project', title: '核对两份清单', agentIds: [actor.id, plain.id] })
  const conversationId = project.activeId!
  const tasks = (state: AppState) => state.projects.find(p => p.conversationId === conversationId)!.tasks
  async function until(state: AppState, title: string, status: string) {
    const deadline = Date.now() + 10_000
    while (true) {
      const task = tasks(state).find(t => t.title === title)
      if (task?.status === status) return task
      if (Date.now() > deadline) assert.fail(JSON.stringify({ title, status, task, notice: state.notice }))
      await delay(20)
      state = await run('state')
    }
  }
  const send = (agentId: string, text: string) => run('send', { conversationId, agentId, text })
  const old = '初审按原表逐行列出差异。'
  const current = '复审按部门汇总差异。'
  const prompt = (rule: string) => '{{name}}担任{{role}}。' + rule
  await run('prompt.save', { id: 'agent', version: 1, text: prompt(old) })
  const failed = await until(await send(actor.id, '初审明细'), '初审明细', 'failed')
  const choice = { model: 'specialist', effort: 'high' }
  await run('task.model', { conversationId, taskId: failed.id, confirmed: true, ...choice })
  const saved = await run('prompt.save', { id: 'agent', version: 2, text: prompt(current) })
  await session.close()

  // Model a partially restored account missing only the unused special prompt.
  const accountId = first.session!.accountId
  const store = SqliteStore.forAccount(join(config.home, 'accounts'), accountId)
  try {
    const key = JSON.stringify(['special', 1])
    assert.equal(store.get('app.setup', 'prompts'), 1)
    assert.ok(store.delete(namespace(accountId, 'prompts', 'heads'), 'special'))
    for (const bucket of ['versions', 'activated']) assert.ok(store.delete(namespace(accountId, 'prompts', bucket), key))
  } finally { store.close() }
  session = new Session(config, cloud)
  const restored = await run('login', user)
  assert.deepEqual(restored.settings?.model, model)
  assert.deepEqual(restored.prompts, saved.prompts)
  for (const a of [plain, actor]) assert.deepEqual(restored.agents.find(item => item.id === a.id), a)
  assert.deepEqual(tasks(restored).find(t => t.id === failed.id)?.modelOverride, choice)
  assert.equal(packets.length, 1)
  await run('open', { conversationId })
  const retry = await run('project.retry', { conversationId, taskId: failed.id })
  assert.equal((await until(retry, failed.title, 'submitted')).id, failed.id)
  for (const [agent, title] of [[actor, '复审部门合计'], [plain, '另核分部合计']] as const) {
    const task = await until(await send(agent.id, title), title, 'submitted')
    assert.equal(task.assigneeId, agent.id)
    assert.equal(task.modelOverride, undefined)
  }
  assert.deepEqual(packets.map(p => [p.model, p.reasoning_effort]), [
    ['writer', 'low'], ['specialist', 'high'], ['writer', 'low'], ['writer', 'low'],
  ])
  const systems = packets.map(p => p.messages.filter(m => m.role === 'system').map(m => m.content).join('\n'))
  assert.equal(systems[1], systems[0])
  const instructions = template.instructions.replace(template.name, profile.name)
  assert.equal(systems[2].replace('\n' + instructions, ''), systems[3])
  for (const [i, text] of systems.entries()) {
    assert.ok(text.includes(profile.name + '担任' + profile.role + '。' + (i < 2 ? old : current)))
    assert.ok(!text.includes(i < 2 ? current : old))
    assert.equal(text.split(instructions).length - 1, i === 3 ? 0 : 1)
    assert.ok(!text.includes(other.instructions))
  }
})
