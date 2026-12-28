import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { SyncClient } from '../src/app/sync/index.ts'
import { createCloud } from '../src/cloud/index.ts'
import { ModelManager } from '../src/harness/model/index.ts'
import { AgentLoop } from '../src/harness/runtime/index.ts'
import { Intelligence } from '../src/host/intelligence.ts'
import { generationId } from '../src/host/jobs.ts'
import { Learning } from '../src/host/learning.ts'
import { MemoryLibrary } from '../src/host/library.ts'
import { Rooms } from '../src/host/rooms.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings, TaskView } from '../src/shared/api.ts'

type Input = Parameters<Intelligence['answer']>[0]
type Request = { model: string, messages: { role: string, content: string }[] }
const actorId = 'writer'
const prompt = '核对月报'
const answer = (content: string, finish = 'stop', model = 'writer') =>
  Response.json({ model, choices: [{ message: { role: 'assistant', content }, finish_reason: finish }] })
const lookup = () => Response.json({ model: 'writer', choices: [{ finish_reason: 'tool_calls',
  message: { role: 'assistant', tool_calls: [{ id: 'lookup', type: 'function', function: {
    name: 'find_tool', arguments: JSON.stringify({ service: 'maxfo.featured', name: 'calculate' }),
  } }] } }] })

async function fixture(t: TestContext) {
  const db = new SqliteStore()
  const cloud = createCloud(db)
  const deviceId = 'computer'
  const client = new SyncClient({ deviceId, masterKey: randomBytes(32), call: cloud.call, openStore: () => new SqliteStore() })
  const { accountId } = await client.register('测试用户', randomUUID())
  const library = new MemoryLibrary(client, new Rooms(client, await client.refresh(), randomBytes(32)))
  await library.refresh()
  const settings: Settings = {
    workspace: '', notifications: false, retryCount: 0, retentionDays: 7, skillDepth: 8,
    model: { provider: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'writer', effort: 'default',
      roles: ['chat', 'compression'], overrides: { compression: { model: 'digest', effort: 'high' } } },
  }
  const denied = new Set<string>()
  const common = {
    accountId, settings: () => settings, capability: (_: string, key: string) => !denied.has(key),
    agents: () => [{ id: actorId, name: '小程', role: '写作', ownerId: accountId, ownerName: '本人', shared: false }],
  }
  const learning = new Learning(client.store, { ...common, canUse: () => true, fetch: async () => answer('已核对') })
  const requests: Request[] = []
  const reads: [string, number][] = []
  const replies: (() => Response)[] = []
  const brain = new Intelligence(client.store, {
    ...common, deviceId, canRun: () => true,
    memoryBasis: scope => scope === accountId ? library.basis(scope) : scope,
    memory: (scope, query, limit) => {
      reads.push([scope, limit])
      return scope === accountId ? library.search(scope, query, limit) : Promise.resolve(['仅供项目阅读'])
    },
    suggestions: (...args) => learning.suggest(...args),
    modelPort: { fetch: async (_, init) => {
      const req: Request = JSON.parse(String(init?.body))
      requests.push(req)
      if (req.model === 'digest') return answer('上期资料待确认', 'stop', 'digest')
      return replies.shift()?.() ?? answer('已核对')
    } },
  })
  t.after(async () => {
    await brain.close()
    await learning.close()
    library.close()
    client.expire()
    db.close()
  })
  await brain.start()
  const ask = (patch: Partial<Input> = {}) => brain.answer(
    { scopeId: accountId, actorId, requestId: randomUUID(), prompt, ...patch }, undefined,
    { authorize: async () => true, current: () => true })
  const source = (sourceId: string, text: string) => brain.knowledge.submitSource({
    scopeId: accountId, title: '月报' + sourceId, sourceId, sourceRev: '1', text, operationId: 'add-' + sourceId,
  })
  const learn = (heading: string) => {
    const task: TaskView = { id: randomUUID(), title: '月报', status: 'accepted', version: 'v1', assigneeId: actorId,
      dependsOn: [], text: '## 进展\n样本\n## ' + heading + '\n待核对' }
    return learning.observe({ conversationId: accountId, goal: '月报', status: 'active', tasks: [task], events: [] },
      task, 'accepted')
  }
  const contents = () => requests.at(-1)!.messages.map(m => m.content).join('\n')
  return { settings, accountId, library, learning, requests, replies, reads, ask, contents, denied, source, learn,
    store: client.store, suggest: () => learning.suggest(actorId, accountId, prompt) }
}

test('聊天每次构建都按当前设置检索，任务只读对应范围，禁用或隔离时不带入材料', async t => {
  const { settings, accountId, library, requests, replies, reads, ask, contents, denied, source } = await fixture(t)
  for (const item of ['摘要', '风险', '目标']) {
    await library.command('memory.save', { scopeId: accountId, text: '月报需包含' + item })
    await source(item, '月报需核对' + item + '。')
  }
  replies.push(() => {
    settings.customization = { memoryLimit: 1, knowledgeLimit: 2 }
    return lookup()
  })
  assert.equal(await ask(), '已核对')
  assert.deepEqual(reads, [[accountId, 10], [accountId, 1]])
  assert.equal(requests.length, 2)
  for (const [index, [memory, knowledge]] of [[3, 3], [1, 2]].entries()) {
    const content = JSON.stringify(requests[index].messages)
    assert.equal(content.match(/【记忆 /gu)?.length, memory)
    assert.equal(content.match(/【知识 /gu)?.length, knowledge)
  }
  await ask({ scopeId: 'project', taskId: 'monthly' })
  assert.deepEqual(reads.at(-1), ['project', 1])
  assert.match(contents(), /仅供项目阅读/u)
  assert.doesNotMatch(contents(), /月报需|【知识 /u)
  await ask({ isolated: true })
  assert.doesNotMatch(contents(), /月报需|【知识 |【记忆 /u)
  denied.add('knowledge')
  denied.add('memory')
  await ask()
  assert.doesNotMatch(contents(), /月报需|【知识 |【记忆 /u)
  assert.equal(reads.length, 3)
})

test('知识只取一条时仍提示矛盾来源，避免把相互冲突的条款当成确定事实', async t => {
  const { source, settings, ask, contents } = await fixture(t)
  await source('手册', '每批最多 500 行。')
  await source('补编', '每批最多 300 行。')
  settings.customization = { knowledgeLimit: 1 }
  await ask({ prompt: '请整理月报，核对每批导出行数' })
  assert.equal(contents().match(/低置信度】\n依据 相关条款相互矛盾/gu)?.length, 2)
})

test('经验候选与最终建议分别设限，超出旧默认值的条数也能实际进入模型', async t => {
  const { learn, settings, ask, contents, suggest, denied } = await fixture(t)
  for (const heading of ['风险', '计划', '待办', '工期', '成本', '收入', '预算', '成果', '目的', '结论']) await learn(heading)
  assert.equal(suggest().length, 3)
  settings.customization = { experienceLimit: 1, skillLimit: 10 }
  assert.equal(suggest().length, 1)
  settings.customization = { experienceLimit: 20, skillLimit: 10 }
  await ask()
  assert.equal(contents().match(/【经验线索/g)?.length, 10)
  denied.add('experience')
  assert.deepEqual(suggest(), [])
})

test('试跑生效的技能可按设置推荐十项，禁用单项后不再带入指令', async t => {
  const { learning, settings, accountId, denied, ask, contents } = await fixture(t)
  settings.model.roles.push('experience')
  const names = Array.from({ length: 10 }, (_, i) => '核对月报' + i)
  const ids: string[] = []
  for (const name of names) {
    const version = await learning.command('skill.save', {
      scopeId: accountId, agentId: actorId, name, description: name + '的进展',
      instructions: '执行' + name + '的检查。', sample: '月报草稿', expected: '已核对',
    })
    assert.ok(!Array.isArray(version))
    const { id, revision } = version
    const checked = await learning.command('skill.trial', { id, revision })
    assert.ok(!Array.isArray(checked) && checked.activeRevision === revision)
    ids.push(id)
  }
  const query = { prompt: names.join('、') }
  settings.customization = { skillLimit: 10 }
  await ask(query)
  assert.equal(contents().match(/【可选技能 /gu)?.length, 10)
  denied.add('skill:' + ids[2])
  await ask(query)
  assert.equal(contents().match(/【可选技能 /gu)?.length, 9)
  assert.doesNotMatch(contents(), /执行核对月报2的检查/u)
  settings.customization = { skillLimit: 1 }
  await ask(query)
  assert.equal(contents().match(/【可选技能 /gu)?.length, 1)
})

test('工具返回后窗口变化触发重新压缩，超长材料不发给压缩助手或主模型', async t => {
  const { settings, ask, requests, replies } = await fixture(t)
  replies.push(() => {
    settings.customization = { contextWindow: 16_384 }
    return lookup()
  })
  const history = [{ text: '上期记录，尚未确认。'.repeat(340), status: 'sent' as const }]
  assert.equal(await ask({ history }), '已核对')
  assert.deepEqual(requests.map(r => r.model), ['writer', 'digest', 'writer'])
  assert.match(JSON.stringify(requests.at(-1)?.messages), /上期资料待确认/u)
  settings.customization = { contextWindow: 8192 }
  await assert.rejects(ask({ prompt: '长'.repeat(1500) }), /超出上下文容量/u)
  assert.equal(requests.length, 3)
})

test('禁用自动续写时保留未完成稿，开启一次后允许接续', async t => {
  const { settings, store, accountId, ask, requests, replies } = await fixture(t)
  const item = { actorId, scopeId: accountId, requestId: randomUUID(), prompt }
  settings.customization = { maxContinuations: 0 }
  replies.push(() => answer('第一段。', 'length'))
  await assert.rejects(ask(item), /已达本次自动续写上限/u)
  assert.equal(AgentLoop.snapshot(store, generationId(item))?.draft, '第一段。')
  assert.equal(requests.length, 1)
  settings.customization = { maxContinuations: 1 }
  replies.push(() => answer('第一段。', 'length'), () => answer('第二段。'))
  assert.equal(await ask(), '第一段。第二段。')
  assert.equal(requests.length, 3)
})

test('小窗口续写只缩短随请求重复发送的末尾，原指令和已写正文完整保留', async t => {
  const { settings, requests, ask, replies } = await fixture(t)
  settings.customization = { contextWindow: 8192 }
  const draft = '请核对。🌱'.repeat(600)
  replies.push(() => answer(draft, 'length'), () => answer('核对完毕。'))
  assert.equal(await ask(), draft + '核对完毕。')
  assert.equal(requests.length, 2)
  const first = requests[0].messages
  const next = requests[1].messages
  assert.deepEqual(next.slice(0, first.length), first)
  const tail = next[first.length].content
  assert.ok(tail.length > 0 && tail.length < draft.length && draft.endsWith(tail))
  assert.ok(tail.isWellFormed())
  assert.ok(Buffer.byteLength(JSON.stringify(next)) < 8192 - 4096)
})

test('无空间续写或修复不完整工具参数时停留在原进度，不发出多余请求或截断的工具调用', async t => {
  const db = new SqliteStore()
  t.after(() => db.close())
  for (const repair of [false, true]) {
    const manager = new ModelManager(db, {
      authorize: () => true,
      fetch: async () => repair ? Response.json({ model: 'writer', choices: [{ finish_reason: 'length',
        message: { role: 'assistant', tool_calls: [{ id: 'incomplete', type: 'function',
          function: { name: 'read', arguments: '{"path":' } }] } }] }) : answer('尚未完成。', 'length'),
    })
    const response = await manager.complete({
      requestId: randomUUID(), actorId, workId: 'trial', purpose: 'answer',
      config: { provider: 'openai-compatible', model: 'writer', baseURL: 'http://127.0.0.1:1/v1', acceptsTools: true },
      messages: [{ role: 'user', content: prompt }],
      tools: [{ name: 'read', description: '读取', ref: 'read:1', inputSchema: { type: 'object' } }],
      fitsContinuation: () => false,
    })
    assert.equal(response.kind, 'unavailable')
    assert.equal(response.callsMade, 1)
    assert.match(response.reason, repair ? /工具参数的上下文容量不足/u : /续写上下文容量不足/u)
    if (!repair) assert.equal(response.draft, '尚未完成。')
  }
})
