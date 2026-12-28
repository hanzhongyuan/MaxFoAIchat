// A single trusted fixture. No credentials, user data, network access, or file reads.
import { createInterface } from 'node:readline'

const stream = createInterface({ input: process.stdin, crlfDelay: Infinity })
let cancelled = 0
const received = new Set()
function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}
const schema = { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false }
stream.on('line', line => {
  const { id, method, params } = JSON.parse(line)
  switch (method) {
    case 'initialize':
      send({ id, result: {
        protocolVersion: params.protocolVersion,
        serverInfo: { name: 'fixture', version: '1' },
        capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
      } })
      break
    case 'notifications/initialized': break
    case 'tools/list':
      send({ id, result: { tools: ['inspect', 'unapproved'].map(name =>
        ({ name, description: '读取摘要', inputSchema: schema })) } })
      break
    case 'tools/call': {
      const query = params.arguments.query
      received.add(id)
      if (query === 'wait') break
      if (query === 'offline') { process.exitCode = 0; process.stdin.destroy(); break }
      if (query === 'changed') send({ method: 'notifications/tools/list_changed' })
      const result = { content: [{ type: 'text', text: query + ':' + cancelled }] }
      // Force the response to span multiple reads containing split UTF-8 code points.
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
      for (const b of bytes) process.stdout.write(Buffer.from([b]))
      break
    }
    case 'resources/read':
      send({ id, result: { contents: [{ uri: params.uri, text: '材料' }] } })
      break
    case 'prompts/get':
      send({ id, result: { messages: [{ role: 'user', content: { type: 'text', text: '材料模板' } }] } })
      break
    case 'notifications/cancelled':
      if (received.has(params.requestId)) cancelled++
      break
    default:
      send({ id, error: { code: -32601, message: 'unsupported' } })
  }
})
