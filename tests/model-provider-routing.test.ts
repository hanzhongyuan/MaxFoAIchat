import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { MemoryManager } from '../src/harness/memory/index.ts'
import { TaskScheduler } from '../src/harness/tasks/index.ts'
import { codexEndpoint, digest, type Installation } from '../src/host/config.ts'
import { HostDuplicates } from '../src/host/duplicates.ts'
import { dutyReview } from '../src/host/duty-review.ts'
import { analyzeSelected } from '../src/host/extraction.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { Learning } from '../src/host/learning.ts'
import { createCodexAdapter } from '../src/host/local-codex.ts'
import { modelConnection, saveModelBinding } from '../src/host/model-connection.ts'
import { modelFor } from '../src/host/prompts.ts'
import { generateRelay } from '../src/host/relay-model.ts'
import { TaskModels } from '../src/host/task-model.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { modelRoles, type Settings, type TaskView } from '../src/shared/api.ts'

const actor = { id: 'writer', name: '小程', role: '写作', ownerId: 'me', ownerName: '我', shared: false }
const api = 'https://models.example.invalid/accounts/demo/v1'
const key = 'fixture-only-' + randomBytes(12).toString('hex')
const fact = '本月完成七份报告。'
const inputQuote = '我喜欢简洁的月报'

function reply(model: string, input: string) {
  if (model === 'knowledge') return JSON.stringify(JSON.parse(input).chapter
    ? [{ quote: fact, start: 0 }] : { links: [], gaps: [] })
  if (model === 'memory') return JSON.stringify({ claims: [{ quote: inputQuote, topic: '月报', kind: 'preference' }] })
  if (model === 'review') {
    const items = JSON.parse(input).items as { id: string }[] | undefined
    return JSON.stringify(items ? { suspects: items.slice(0, 2).map(row => row.id),
      reason: '核对要求相同', contrary: '可能是复核', uncertain: '是否独立核对' } : { focus: ['scope'] })
  }
  if (model === 'planning') {
    const fields: { name: string; value: string }[] = JSON.parse(input)
    return fields.reverse().map(row => '## ' + row.name + '\n' + (row.value || '未提供')).join('\n\n')
  }
  return '尚未交付'
}

function fixture(t: TestContext, provider: 'api' | 'codex') {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request') })
  const store = new SqliteStore()
  const writes = t.mock.method(store, 'set')
  const config: Settings = {
    workspace: process.cwd(), notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: { provider, endpoint: provider === 'api' ? api : codexEndpoint, model: 'base', effort: 'default',
      roles: [...modelRoles], overrides: Object.fromEntries(modelRoles.map(model => [model, { model, effort: 'high' }])) },
  }
  const calls: string[] = []
  const port: NonNullable<Installation['modelPort']> = {
    credential: () => { throw new Error('Codex does not need an API key') },
    fetch: async (url, init) => {
      assert.equal(String(url), config.model.endpoint + '/chat/completions')
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.credentials, 'omit')
      assert.equal(new Headers(init?.headers).get('authorization'), provider === 'api' ? 'Bearer ' + key : null)
      assert.ok(!String(init?.body).includes(key))
      const { model, messages, reasoning_effort } = JSON.parse(String(init?.body))
      assert.equal(reasoning_effort, model === 'custom' ? 'low' : 'high')
      calls.push(model)
      const content = reply(model, messages.at(-1).content)
      if (provider === 'codex') {
        const adapter = createCodexAdapter(async (args, context) => {
          assert.equal(args[args.indexOf('--model') + 1], model)
          assert.equal(args[args.indexOf('--effort') + 1], reasoning_effort)
          const text = args.includes('--output-schema') ? JSON.stringify({ answer: content, calls: [] }) : content
          context.receive(JSON.stringify({ type: 'thread.started' }))
          context.receive(JSON.stringify({ type: 'turn.started' }))
          context.receive(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
          context.receive(JSON.stringify({ type: 'turn.completed' }))
          return true
        })
        return adapter.complete(init!)
      }
      if (model === 'custom') {
        const data = { model, choices: [{ delta: { content }, finish_reason: 'stop' }] }
        return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } })
      }
      return Response.json({ model, choices: [{ message: { content }, finish_reason: 'stop' }] })
    },
  }
  const install: Installation = { home: '', deviceId: 'laptop', master: randomBytes(32), mode: 'remote', modelPort: port }
  if (provider === 'api') saveModelBinding(store, install, 'me', config.model, key)
  // Exercise the account-bound credential resolver or the local adapter with a fake CLI.
  const modelPort = provider === 'api' ? modelConnection(store, install, 'me', () => config.model) : port
  t.after(() => {
    store.close()
    assert.equal(network.mock.callCount(), 0)
    assert.ok(!JSON.stringify(writes.mock.calls.map(call => call.arguments)).includes(key))
  })
  return { store, config, calls, modelPort, options: { accountId: 'me', agents: () => [actor], settings: () => config,
    authorize: async () => true, canRun: () => true, modelPort } }
}

for (const provider of ['api', 'codex'] as const) {
  test(provider + ' · 宿主端口缺失时不会调用全局网络接口', async t => {
    const { store, config, options, calls } = fixture(t, provider)
    await assert.rejects(generateRelay({ ...options, store, modelPort: undefined, modelId: 'chat', requestId: 'no-port',
      revision: modelFor(config, 'chat').revision!, prompt: '请核对这段文字。', authorized: () => true,
      signal: new AbortController().signal }))
    assert.deepEqual(calls, [])
  })

  test(provider + ' · 岗位配置、任务覆盖、提示词试跑、知识精读和付款方代发使用已授权的端口', async t => {
    const { store, config, options, calls } = fixture(t, provider)
    for (const role of modelRoles) {
      const model = modelFor(config, role)
      assert.equal(model.model, role)
      assert.equal(model.credentialRef, provider === 'api' ? 'api:' + digest(api) : undefined)
      assert.throws(() => modelFor({ ...config, model: { ...config.model, roles: [] } }, role), /岗位/)
    }
    const brain = new Intelligence(store, { ...options, deviceId: 'laptop', memory: async () => [] })
    await brain.start()
    try {
      brain.setTaskModel('project', 'task', { conversationId: 'project', taskId: 'task', confirmed: true,
        model: 'custom', effort: 'low' })
      assert.equal(await brain.answer({ actorId: actor.id, requestId: 'request', scopeId: 'project', taskId: 'task',
        prompt: '核对进度' }), '尚未交付')
      await brain.manage('prompt.save', { id: 'framework', version: 1, text: '核对交付状态', trial: true })
      await brain.manage('knowledge.add', { title: '工作进展', text: fact })
      assert.equal(await generateRelay({ ...options, store, modelId: 'chat', requestId: 'relay',
        revision: modelFor(config, 'chat').revision!, prompt: '请核对这段文字。', authorized: () => true,
        signal: new AbortController().signal }), '尚未交付')
      assert.deepEqual(calls, ['custom', 'chat', 'knowledge', 'knowledge', 'knowledge', 'chat'])
    } finally { await brain.close() }
  })

  test(provider + ' · 记忆核查、管理员回看、重复任务审查与技能验证复用各岗位授权', async t => {
    const { store, modelPort, options, calls, config } = fixture(t, provider)
    const signal = new AbortController().signal
    new MemoryManager(store, { authorize: () => true }).ensureScope({ actorId: 'me', scopeId: 'me', purpose: 'chat' })
    const result = await analyzeSelected({ settings: options.settings, ...modelPort }, {
      store, actorId: 'me', scopeId: 'me', signal, active: () => true, verifyAudience: async () => {},
      source: { id: 'origin', version: 1, speaker: 'me', text: inputQuote, kind: 'original' },
    })
    assert.equal(result.proposals.length, 1)
    const review = dutyReview(store, options)
    const request = { conversationId: 'project', managerId: 'manager', batchId: 'one', signal,
      current: () => true, items: [{ question: '请核对月报', supplements: [] }] }
    assert.deepEqual(await review(request), ['scope'])
    const duplicates = new HostDuplicates(store, options)
    const learning = new Learning(store, { ...options, ...modelPort })
    try {
      const scheduler = new TaskScheduler(store, { scopeId: 'project', concurrency: 1, authorize: () => true })
      scheduler.dispatch({ sourceId: 'me', requestId: 'one', roundId: 'round',
        tasks: Array.from({ length: 11 }, (_, i) => ({ id: 'item' + i, assignee: actor.id, requirement: '核对销售额' })) })
      await duplicates.review(scheduler, 'round')
      config.model.roles = config.model.roles.filter(role => role !== 'review')
      assert.equal(duplicates.available('project'), false)
      assert.equal(await review({ ...request, batchId: 'two' }), undefined)
      for (const month of [1, 2]) {
        const task: TaskView = { id: 'task' + month, title: month + ' 月月报', status: 'accepted', version: 'v1',
          dependsOn: [], assigneeId: actor.id, text: '## 进展\n已交付' + month + '份\n## 风险\n无\n## 计划\n待核对' }
        await learning.observe({ conversationId: 'project', goal: '年度报告', status: 'active', events: [], tasks: [task] },
          task, 'accepted')
      }
      assert.equal(learning.list()[0]?.status, '已启用')
      assert.deepEqual(calls, ['memory', 'memory', 'review', 'review', 'planning', 'planning'])
    } finally { await duplicates.close(); await learning.close() }
  })
}

test('模型地址和服务必须匹配原授权，缺少 API 凭据时不发送', async t => {
  const { store, config, calls, options } = fixture(t, 'api')
  const bindings = new TaskModels(store, 'me')
  for (const model of [{ provider: 'api', endpoint: 'http://models.example.invalid/v1' },
    { provider: 'local', endpoint: api }, { provider: 'codex', endpoint: api }] as const) {
    assert.throws(() => modelFor({ ...config, model: { ...config.model, ...model } }, 'chat'))
  }
  const endpoint = 'https://localhost/v1'
  config.model.endpoint = endpoint
  bindings.set('project', 'task', { conversationId: 'project', taskId: 'task', confirmed: true, model: 'custom',
    effort: 'low' }, config)
  assert.equal(bindings.needsSelection('project', 'task', config), false)
  const legacy = bindings.key('project', 'legacy')
  store.set('app.taskModels', legacy, { model: 'legacy', effort: 'low', endpoint })
  assert.equal(bindings.needsSelection('project', 'legacy', config), true)
  config.model.provider = 'local'
  assert.equal(bindings.needsSelection('project', 'task', config), true)
  assert.equal(bindings.resolve(config, legacy).model, 'legacy')
  config.model.provider = 'api'
  await assert.rejects(generateRelay({ ...options, store, modelId: 'chat', requestId: 'stale',
    revision: modelFor(config, 'chat').revision!, prompt: '核对工作。', authorized: () => true,
    signal: new AbortController().signal }))
  assert.deepEqual(calls, [])
})
