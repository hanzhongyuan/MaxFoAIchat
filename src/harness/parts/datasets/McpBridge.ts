import assert from 'node:assert/strict'
import { SqliteStore } from '../../../kernel/store/index.ts'
import { McpBridge } from '../../mcp/index.ts'
import { context, fixture, service } from './helpers/mcp.ts'

async function withCatalog(run: (bridge: McpBridge) => Promise<void>) {
  const db = new SqliteStore()
  try {
    const bridge = new McpBridge(db, fixture())
    try {
      bridge.register(structuredClone(service))
      await run(bridge)
    } finally { bridge.close() }
  } finally { db.close() }
}

export const cases = {
  '刷新目录后加载并执行只读查询': () => withCatalog(async bridge => {
    const tools = await bridge.refresh(context, service.id)
    assert.deepEqual(tools.map(tool => tool.name), ['price'])
    const price = await bridge.load(context, service.id, 'price')
    const result = await price.execute({ id: 'B3' }, {
      ...context, operationId: 'o1', requestId: 'q1', effectId: 'e1', attempt: 1,
      signal: new AbortController().signal, deadline: Date.now() + 5000,
    })
    assert.equal(result.outcome, 'committed')
    assert.deepEqual((result.output as { content: unknown }).content, [{ type: 'text', text: '27 元' }])
  }),
  '读取资源并返回可核对的来源': () => withCatalog(async bridge => {
    const uri = 'catalog://prices/march'
    const result = await bridge.readResource(context, service.id, uri)
    assert.equal(result.source.service, service.id)
    assert.equal(result.source.name, uri)
    assert.deepEqual(result.payload, [{ uri, text: '三月价目表' }])
  }),
}
