import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { installation } from '../src/host/config.ts'
import { PublicSkills } from '../src/host/featured/public-skills.ts'
import { skillFinder } from '../src/host/featured/tools.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { featuredSkills } from '../src/shared/featured-skills.ts'

interface Packet {
  tools: { function: { name: string, parameters: object } }[]
  messages: { role: string, content: string, tool_call_id?: string }[]
}

function offline(t: TestContext) {
  const blocked = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止外部网络请求') })
  t.after(() => assert.equal(blocked.mock.callCount(), 0))
}

function call(id: string, name: string, args: object) {
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant',
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  } }] })
}

function receipt(packet: Packet, id: string) {
  const last = packet.messages.at(-1)!
  assert.equal(last.role, 'tool')
  assert.equal(last.tool_call_id, id)
  const result = JSON.parse(last.content)
  assert.equal(result.status, 'succeeded', last.content)
  return result.output
}

test('登录后本人私聊通过 find_tool 按需加载计算器与精选技能，新会话不继承旧工具', async t => {
  offline(t)
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-featured-'))
  const config = installation(realpathSync.native(dir.path), 'remote', randomBytes(32).toString('base64'))
  const db = new SqliteStore()
  const packets: Packet[] = []
  const checked: string[][] = []
  const expression = '(120 + 35) * 12.5%'
  const service = 'maxfo.featured'
  const finish = (content: string) => Response.json({ choices: [
    { finish_reason: 'stop', message: { role: 'assistant', content } },
  ] })
  // Only the model is scripted. The final chat messages must come from host-generated tool receipts.
  const provider: typeof fetch = async (_, init) => {
    const packet: Packet = JSON.parse(String(init?.body))
    if (packet.messages[0].content.includes('本轮只核验工具适用性')) {
      const {tools}: {tools:{id:number,name:string,description:string,inputSchema:{properties:object}}[]} =
        JSON.parse(packet.messages.at(-1)!.content)
      const expected = packets.length === 1 ? 'calculate' : 'find_skill'
      const field = expected === 'calculate' ? 'expression' : 'query'
      const matching = tools.filter(t => t.name === expected && t.description && Object.hasOwn(t.inputSchema.properties,field))
      checked.push(matching.map(t => t.name))
      return finish(JSON.stringify({allowed:matching.map(t => t.id),reason:'符合本轮的计算或模板查找需求。'}))
    }
    packets.push(packet)
    switch (packets.length) {
      case 1: return call('load-calc', 'find_tool', { service, name: 'calculate' })
      case 2: return call('calc', 'calculate', { expression })
      case 3: return finish('计算结果为 ' + JSON.parse(packet.messages.at(-1)!.content).output?.result)
      case 4: return call('load-skill', 'find_tool', { service, name: 'find_skill' })
      case 5: return call('skill', 'find_skill', { query: '周报' })
      case 6: return finish('找到模板 ' + JSON.parse(packet.messages.at(-1)!.content).output?.matches[0]?.name)
      default: return finish('意外调用')
    }
  }
  const host = new Session({ ...config, requireModelSetup: true, modelPort: { fetch: provider } }, createCloud(db))
  t.after(async () => { await host.close(); db.close(); dir.remove() })
  const user = { username: 'featured-runtime', password: randomUUID() }
  await host.call('register', user)
  await host.call('logout', {})
  assert.equal((await host.call('login', user)).data.modelSetupRequired, true)
  const configured = await host.call('model.configure', { apiKey: randomUUID(), model: {
    provider: 'api', model: 'fixture', endpoint: 'https://model.invalid/v1', effort: 'medium', roles: ['chat'],
  } })
  assert.ok(!configured.data.modelSetupRequired)

  async function chat(name: string, text: string, expected: string) {
    const { data } = await host.call('agent.create', { name, role: '项目助理', requestId: randomUUID() })
    const conversationId = data.activeId!
    const agent = data.agents.find(a => a.name === name)!
    const room = data.conversations.find(c => c.id === conversationId)!
    assert.equal(room.kind, 'ai')
    assert.deepEqual(room.agentIds, [agent.id])
    await host.call('send', { conversationId, text, requestId: randomUUID() })
    const deadline = performance.now() + 12_000
    do {
      const current = (await host.call('state', {})).data
      const answer = current.messages.find(m => m.conversationId === conversationId && m.agentId === agent.id &&
        m.status !== 'generating')
      if (answer) {
        assert.equal(answer.text, expected)
        return conversationId
      }
      if (current.notice) assert.fail(current.notice)
      await delay(25)
    } while (performance.now() < deadline)
    assert.fail('未收到私聊回复 ' + name)
  }

  const first = await chat('计算助理', '请用计算器核对 ' + expression, '计算结果为 19.375')
  const second = await chat('写作助理', '帮我找一份周报模板', '找到模板 工作记录整理成周报')
  assert.notEqual(first, second)
  assert.deepEqual(checked,[['calculate'],['find_skill']])
  assert.deepEqual(packets.map(p => p.tools.map(t => t.function.name)), [
    ['find_tool'], ['find_tool', 'calculate'], ['find_tool', 'calculate'],
    ['find_tool'], ['find_tool', 'find_skill'], ['find_tool', 'find_skill'],
  ])
  for (const [packet, id, name] of [[packets[1], 'load-calc', 'calculate'],
    [packets[4], 'load-skill', 'find_skill']] as const) {
    const loaded = receipt(packet, id)
    assert.equal(loaded.service, service)
    assert.equal(loaded.bindingRef, service + '.' + name)
    assert.equal(loaded.effect, 'read')
    assert.deepEqual(packet.tools[1].function.parameters, loaded.inputSchema)
  }
  assert.deepEqual(receipt(packets[2], 'calc'), { expression, result: 19.375, rounded: false })
  assert.ok(packets[3].messages.every(m => m.role !== 'tool' && !('tool_calls' in m)))
  assert.ok(!JSON.stringify(packets[3]).includes(expression))
  const { name, description, instructions } = featuredSkills.find(s => s.id === 'weekly-report')!
  assert.deepEqual(receipt(packets[5], 'skill'), { source: '本机精选', matches: [{ name, description, instructions }] })
})

test('find_skill 本机未命中才读取公开目录，按有效期获取新版本，检索词只在本机匹配', async t => {
  offline(t)
  const db = new SqliteStore()
  t.after(() => db.close())
  const requests: Request[] = []
  const key = 'zenith-ledger'
  const urls = [
    'https://api.github.com/repos/openai/skills/contents/skills/.curated',
    'https://api.github.com/repos/anthropics/skills/contents/skills',
    'https://api.github.com/repos/github/awesome-copilot/contents/skills',
  ]
  let now = 1_800_000_000_000, version = 'a'.repeat(40)
  const directory = new PublicSkills({ now: () => now, fetch: async (url, init) => {
    const request = new Request(url, init)
    requests.push(request)
    return Response.json(request.url === urls[0] ? [
      { name: key, type: 'dir', sha: version, instructions: '目录内的额外指令不得返回' },
      { name: 'unrelated', type: 'dir', sha: '0'.repeat(40) },
    ] : [])
  } })
  const tools = new ToolManager(db, { authorize: () => true })
  const context = { taskId: 'directory', actorId: 'writer', runId: 'first', main: true }
  const ref = tools.register(skillFinder(directory))
  tools.load(context, ref)
  async function search(query: string) {
    const result = await tools.execute(context, { ref, id: randomUUID(), args: { query } })
    assert.equal(result.status, 'succeeded')
    return result.output as { source: string, matches: object[], cached: boolean, unavailable: string[] }
  }
  assert.equal((await search('周报')).source, '本机精选')
  assert.equal(requests.length, 0)
  const initial = await search(key)
  assert.equal(initial.source, '公开技能目录')
  assert.equal(initial.cached, false)
  assert.deepEqual(initial.unavailable, [])
  const expected = () => [{ name: key, version, source: 'OpenAI 精选',
    url: 'https://github.com/openai/skills/tree/main/skills/.curated/' + key }]
  assert.deepEqual(initial.matches, expected())
  assert.equal(requests.length, 3)
  version = 'b'.repeat(40)
  assert.deepEqual((await search('私人检索词不存在')).matches, [])
  const cached = await search(key)
  assert.equal(cached.cached, true)
  assert.deepEqual(cached.matches, initial.matches)
  assert.equal(requests.length, 3)
  now += 9 * 60_000
  const fresh = await search(key)
  assert.deepEqual(fresh.matches, expected())
  assert.equal(fresh.cached, false)
  assert.deepEqual(requests.map(r => r.url).sort(), [...urls, ...urls].sort())
  for (const request of requests) {
    assert.equal(request.method, 'GET')
    assert.equal(request.body, null)
    assert.equal(request.credentials, 'omit')
    assert.equal(request.referrerPolicy, 'no-referrer')
    assert.deepEqual(Object.fromEntries(request.headers), {
      accept: 'application/vnd.github+json', 'user-agent': 'MaxFoAIchat',
    })
  }
})
