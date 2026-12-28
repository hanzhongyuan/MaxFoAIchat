import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createCloud } from '../src/cloud/index.ts'
import { createTextStats, toolRef } from '../src/harness/tools/index.ts'
import { installation } from '../src/host/config.ts'
import { Session } from '../src/host/session.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import { description, respond, startServer } from './fixtures/mcp/network.ts'

interface Packet {
  tools: { function: { name: string, parameters: { oneOf?: { required: string[] }[] } } }[]
  messages: { role: string, content: string, tool_call_id?: string }[]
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
  return JSON.parse(last.content)
}

test('Session 协议 · find_tool 按服务和名称加载本机工具，隔离未授权同名工具与新任务', async t => {
  const privateDescription = '仅另一位智能体可用的统计服务'
  const api = await startServer((rpc, res) => {
    if (rpc.method !== 'tools/list') return false
    respond(res, rpc, { tools: [description('text_stats', privateDescription)] })
    return true
  })
  t.after(() => api.close())
  const root = process.platform === 'win32' && realpathSync.native(tmpdir()).length > 100
    ? join(process.cwd(), '.cache') : tmpdir()
  mkdirSync(root, { recursive: true })
  const dir = mkdtempDisposableSync(join(root, 'maxfo-exact-'))
  const config = installation(realpathSync.native(dir.path), 'embedded')
  const db = new SqliteStore()
  const packets: Packet[] = []
  const reviews: Packet[] = []
  const sample = '甲🌱\nAB'
  // Script only the provider protocol. The host must produce every tool receipt.
  config.modelPort = { fetch: async (_, init) => {
    const packet: Packet = JSON.parse(String(init?.body))
    if (packet.messages[0].content.includes('本轮只核验工具适用性')) {
      reviews.push(packet)
      const {tools}: {tools:{id:number,service:string,name:string}[]} = JSON.parse(packet.messages.at(-1)!.content)
      const allowed = tools.filter(t => t.service === 'local.text' && t.name === 'text_stats').map(t => t.id)
      const content = JSON.stringify({allowed,reason:'本地统计可核对样本文字。'})
      return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] })
    }
    packets.push(packet)
    switch (packets.length) {
      case 1: return call('blocked', 'find_tool', { service: 'reports', name: 'text_stats' })
      case 2: return call('local', 'find_tool', { service: 'local.text', name: 'text_stats' })
      case 3: return call('count', 'text_stats', { text: sample })
      default: return Response.json({ choices: [{ finish_reason: 'stop', message: {
        role: 'assistant', content: packets.length === 4 ? '统计回执已收到' : '独立任务完成',
      } }] })
    }
  } }
  const host = new Session(config, createCloud(db))
  t.after(async () => { await host.close(); db.close(); dir.remove() })
  const { data } = await host.call('register', { username: 'exact-tools', password: randomUUID() })
  const settings = data.settings!
  await host.call('settings.save', { settings: { ...settings,
    model: { ...settings.model, provider: 'local', model: 'fixture', roles: ['chat'] } } })
  const createAgent = async (name: string) => {
    const { data } = await host.call('agent.create', { name, role: '统计', requestId: randomUUID() })
    return data.agents.find(a => a.name === name)!.id
  }
  const agentId = await createAgent('小晨')
  const other = await createAgent('小林')
  await host.call('mcp.configure', { services: [
    { id: 'reports', url: api.url, serverName: 'fixture', tools: ['text_stats'], actors: [other] },
  ] })
  // Populate a real directory for the other actor before trying the same name.
  assert.deepEqual((await host.call('mcp.refresh', { actorId: other })).result, [{ service: 'reports', count: 1 }])
  const refreshed = api.calls.length
  const project = await host.call('create', {
    kind: 'project', title: '核对统计', agentIds: [agentId], requestId: randomUUID(),
  })
  const conversationId = project.data.activeId!
  async function assign(text: string) {
    await host.call('send', { conversationId, agentId, text, requestId: randomUUID() })
    const deadline = performance.now() + 12_000
    do {
      const { data } = await host.call('state', {})
      const task = data.projects.find(p => p.conversationId === conversationId)?.tasks.find(t => t.title === text)
      if (task?.status === 'failed') assert.fail(task.reason ?? data.notice)
      if (task?.status === 'submitted') return task
      await delay(25)
    } while (performance.now() < deadline)
    assert.fail('未收到候选稿 ' + text)
  }

  const first = await assign('请统计样本')
  assert.equal(first.text, '统计回执已收到')
  assert.equal(first.assigneeId, agentId)
  const finder = 'find_tool'
  const stats = createTextStats()
  assert.equal(reviews.length, 1)
  assert.ok(!JSON.stringify(reviews).includes(privateDescription), '未授权工具不得进入核验候选')
  assert.deepEqual(packets.map(p => p.tools.map(t => t.function.name)), [
    [finder], [finder], [finder, stats.name], [finder, stats.name],
  ])
  assert.ok(packets[0].tools[0].function.parameters.oneOf?.some(branch =>
    branch.required.includes('service') && branch.required.includes('name')))
  assert.deepEqual(receipt(packets[1], 'blocked'), { status: 'failed', reason: 'UNAVAILABLE' })
  const loaded = receipt(packets[2], 'local')
  assert.equal(loaded.status, 'succeeded')
  assert.equal(loaded.output.ref, toolRef(stats))
  assert.equal(loaded.output.service, stats.service)
  assert.deepEqual(loaded.output.inputSchema, stats.inputSchema)
  assert.deepEqual(packets[2].tools[1].function.parameters, stats.inputSchema)
  assert.deepEqual(receipt(packets[3], 'count'), {
    status: 'succeeded', output: { characters: 5, lines: 2, bytes: 10 },
  })

  const next = await assign('另一个独立任务')
  assert.notEqual(next.id, first.id)
  assert.equal(next.assigneeId, agentId)
  assert.equal(next.text, '独立任务完成')
  assert.equal(packets.length, 5)
  assert.deepEqual(packets[4].tools, packets[0].tools)
  assert.ok(packets[4].messages.every(m => m.role !== 'tool' && !('tool_calls' in m)))
  const fresh = JSON.stringify(packets[4])
  for (const marker of [toolRef(stats), stats.bindingRef, '甲🌱', 'characters']) {
    assert.ok(!fresh.includes(marker), '新任务混入旧工具数据 ' + marker)
  }
  assert.ok(!JSON.stringify(packets).includes(privateDescription))
  assert.equal(api.calls.length, refreshed)
})
