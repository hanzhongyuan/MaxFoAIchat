import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'

type RpcRequest = { method: string, id?: string, params: Record<string, unknown> }
type Manual = (rpc: RpcRequest, res: ServerResponse, req: IncomingMessage) => Promise<boolean> | boolean

export function description(name: string, title = '读取本机清单') {
  return { name, description: title, inputSchema: {
    type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false,
  } }
}

export function respond(response: ServerResponse, request: RpcRequest, result: object) {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
}

export async function startServer(manual?: Manual) {
  const calls: { method: string, rpc: RpcRequest, headers: IncomingMessage['headers'] }[] = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(405).end(); return }
    const pieces: Buffer[] = []
    for await (const chunk of req) pieces.push(chunk)
    const rpc: RpcRequest = JSON.parse(Buffer.concat(pieces).toString('utf8'))
    calls.push({ method: rpc.method, rpc, headers: req.headers })
    if (await manual?.(rpc, res, req)) return
    const serverInfo = { name: 'fixture', version: '1.0' }
    const capabilities = { tools: { listChanged: true }, resources: {}, prompts: {} }
    switch (rpc.method) {
      case 'initialize':
        res.setHeader('Mcp-Session-Id', 'fixture-session')
        respond(res, rpc, { protocolVersion: rpc.params.protocolVersion, serverInfo, capabilities })
        break
      case 'server/discover':
        respond(res, rpc, { supportedVersions: ['2026-07-28'], capabilities, ttlMs: 30_000, cacheScope: 'private',
          _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } })
        break
      case 'tools/list':
        respond(res, rpc, { tools: [description('inspect'), description('erase')] })
        break
      case 'tools/call':
        respond(res, rpc, { content: [{ type: 'text', text: '已检索' }] })
        break
      case 'resources/read':
        respond(res, rpc, { contents: [{ uri: rpc.params.uri, text: '材料' }] })
        break
      case 'prompts/get':
        respond(res, rpc, { messages: [{ role: 'user', content: { type: 'text', text: '模板' } }] })
        break
      default:
        res.writeHead(202).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No local port')
  return {
    calls, url: 'http://127.0.0.1:' + address.port + '/mcp',
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections()
    }),
  }
}
