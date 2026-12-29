import type { McpOptions, McpService } from '../../../mcp/index.ts'

export const context = { actorId: 'author', taskId: 'task', runId: 'r1', main: true }
export const service: McpService = {
  id: 'catalog', bindingRef: 'test', protocol: '2025-11-25',
  transport: { type: 'http', url: 'https://fixture.invalid/mcp' },
  tools: { price: { effect: 'read' } },
}

/** Local JSON-RPC responses. The fixture never opens a socket. */
export function fixture(): McpOptions {
  return {
    authorize: () => true,
    fetch: async (_url, init) => {
      const { id, method, params } = JSON.parse(String(init?.body))
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
      switch (method) {
        case 'initialize':
          return reply({ protocolVersion: service.protocol, capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'catalog', version: '1.2' } })
        case 'notifications/initialized':
          return new Response(null, { status: 202 })
        case 'tools/list':
          return reply({ tools: [{ name: 'price', description: '单价查询', inputSchema: { type: 'object' } }] })
        case 'tools/call':
          if (params.name === 'price' && params.arguments.id === 'B3') {
            return reply({ content: [{ type: 'text', text: '27 元' }] })
          }
          break
        case 'resources/read':
          return reply({ contents: [{ uri: params.uri, text: '三月价目表' }] })
      }
      return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } })
    },
  }
}
