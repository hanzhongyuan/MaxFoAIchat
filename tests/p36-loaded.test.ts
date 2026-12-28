import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { McpBridge, type McpOptions, type McpService } from '../src/harness/mcp/index.ts'
import { ToolManager } from '../src/harness/tools/index.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'

const ctx = { actorId: 'reviewer', taskId: 'draft', runId: 'draft-1', main: true }
const service: McpService = {
  id: 'books', expectedServer: 'fixture', bindingRef: 'p36',
  transport: { type: 'http', url: 'http://127.0.0.1:8123/mcp' },
  tools: { inspect: { effect: 'read' } },
}

for (const action of ['撤下', '替换', '保留'] as const) {
  test('P36 / HX16 · 另一桥刷新后' + action + '已选工具，旧引用、临执行复核与重新加载一致', async t => {
    const store = new SqliteStore()
    const calls: string[] = []
    const original = { name: 'inspect', description: '核对原始表格', inputSchema: { type: 'object' } }
    let listed = [original]
    // Both clients use the actual MCP transport with in-memory responses.
    // There is no network listener or external tool.
    const options: McpOptions = {
      directoryScope: 'actor', authorize: subject => subject.actorId === ctx.actorId,
      fetch: async (_, init) => {
        const { method, params, id } = JSON.parse(String(init?.body))
        const reply = (result: object) => Response.json({ jsonrpc: '2.0', id, result })
        switch (method) {
          case 'initialize': return reply({
            protocolVersion: params.protocolVersion, capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1.0' },
          })
          case 'notifications/initialized': return new Response(null, { status: 202 })
          case 'tools/list': return reply({ tools: listed })
          case 'tools/call':
            calls.push(params.name)
            return reply({ content: [{ type: 'text', text: '合成回执' }] })
          default: throw new Error('未知测试请求')
        }
      },
    }
    const running = new McpBridge(store, options), refreshing = new McpBridge(store, options)
    t.after(() => { running.close(); refreshing.close(); store.close() })
    running.register(service)
    refreshing.register(service)
    const manager = new ToolManager(store, { authorize: () => true, maxRetries: 0 })
    const selected = await running.load(ctx, service.id, original.name)
    const ref = manager.register(selected)
    assert.equal(manager.load(ctx, ref).version, selected.version)
    assert.equal(selected.available?.(), true)
    assert.deepEqual(manager.selected(ctx).map(item => item.ref), [ref])

    if (action === '撤下') listed = []
    if (action === '替换') listed = [{ ...original, description: '改为核对本期表格' }]
    const next = await refreshing.refresh({ ...ctx, taskId: 'refresh' }, service.id)
    assert.equal(next.length, listed.length)
    const unchanged = action === '保留'
    assert.equal(next[0]?.version === selected.version, unchanged)
    const available = selected.available?.()
    const inTask = manager.selected(ctx).map(item => item.ref)
    // A caller can retain the old Tool object even after it leaves the task.
    const result = await selected.execute({}, {
      ...ctx, operationId: randomUUID(), requestId: randomUUID(), effectId: randomUUID(),
      attempt: 1, deadline: Date.now() + 15_000, signal: new AbortController().signal,
    })
    assert.deepEqual({ available, inTask, outcome: result.outcome, calls }, {
      available: unchanged, inTask: unchanged ? [ref] : [],
      outcome: unchanged ? 'committed' : 'not_started', calls: unchanged ? ['inspect'] : [],
    })
    if (unchanged) assert.equal(manager.load(ctx, ref).version, selected.version)
    else assert.throws(() => manager.load(ctx, ref))
    if (action === '撤下') {
      await assert.rejects(running.load(ctx, service.id, original.name))
    } else {
      const current = await running.load(ctx, service.id, original.name)
      assert.equal(current.version, next[0].version)
      assert.equal(current.description, listed[0].description)
      assert.equal(current.available?.(), true)
    }
    assert.equal(selected.available?.(), unchanged)
    assert.equal(calls.length, Number(unchanged))
  })
}
