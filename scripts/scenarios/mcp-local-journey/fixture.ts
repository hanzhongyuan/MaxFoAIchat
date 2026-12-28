import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'

export const samples = {
  A17: { bin: 'A17', count: 18, next: 'R42' },
  R42: { bin: 'R42', count: 27 },
  Z08: { bin: 'Z08', count: 61 },
  K56: { bin: 'K56', count: 32 },
  Q35: { bin: 'Q35', count: 86 },
}

export const name = 'lookup_bin'
export const service = 'ledger'
export const serverName = 'warehouse-reader'
type Event = Record<string, unknown>

/** Only the directory and transport change. No RPC can mutate the synthetic stock. */
export class Warehouse {
  #server = createServer((req, res) => {
    void this.#handle(req, res).catch(error => {
      this.#record({ kind: 'serverError', message: String(error) })
      res.destroy()
    })
  })
  #port = 0
  #epoch = 0
  #sessions = new Set<string>()
  #stopping?: Promise<void>
  #record: (item: Event) => void
  revision = 1
  dropHandshake = false
  constructor(record: (item: Event) => void) { this.#record = record }
  get url() { return 'http://127.0.0.1:' + this.#port + '/mcp' }
  get live() { return this.#server.listening }

  async start() {
    await this.#stopping
    if (this.live) return
    this.#server.listen(this.#port, '127.0.0.1')
    await once(this.#server, 'listening')
    const address = this.#server.address()
    if (!address || typeof address === 'string') throw new Error('Local listener unavailable')
    this.#port = address.port
    this.#record({ kind: 'listen', url: this.url, epoch: ++this.#epoch })
  }

  async stop() {
    if (!this.live) return this.#stopping
    this.#sessions.clear()
    this.#record({ kind: 'close', epoch: this.#epoch })
    this.#stopping = new Promise<void>((resolve, reject) => {
      this.#server.close(error => error ? reject(error) : resolve())
      this.#server.closeAllConnections()
    })
    return this.#stopping
  }

  async #handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(405).end(); return }
    const pieces: Buffer[] = []
    for await (const chunk of req) pieces.push(chunk)
    const rpc = JSON.parse(Buffer.concat(pieces).toString('utf8'))
    const session = req.headers['mcp-session-id']
    const request = { kind: 'rpc', epoch: this.#epoch, revision: this.revision, rpc, session,
      credential: !!(req.headers.authorization || req.headers.cookie), protocol: req.headers['mcp-protocol-version'] }
    const reply = (result: object, extra: Event = {}) => {
      const response = { jsonrpc: '2.0', id: rpc.id, result }
      this.#record({ ...request, response, ...extra })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response))
    }
    if (rpc.method === 'initialize') {
      if (this.dropHandshake) {
        this.dropHandshake = false
        this.#record({ ...request, response: 'socket closed during initialize' })
        res.destroy()
        await this.stop()
        return
      }
      const issued = 'warehouse-' + this.#epoch + '-' + (this.#sessions.size + 1)
      this.#sessions.add(issued)
      res.setHeader('Mcp-Session-Id', issued)
      reply({ protocolVersion: '2025-11-25', serverInfo: { name: serverName, version: '1.0' },
        capabilities: { tools: { listChanged: true } } }, { issued })
      return
    }
    if (typeof session !== 'string' || !this.#sessions.has(session)) {
      this.#record({ ...request, response: 404 })
      res.writeHead(404).end()
      return
    }
    if (rpc.method === 'notifications/initialized') {
      this.#record({ ...request, response: 202 })
      res.writeHead(202).end()
      return
    }
    const field = this.revision === 1 ? 'bin' : 'location'
    if (rpc.method === 'tools/list') {
      reply({ tools: [{
        name, description: '按货位编号读取东库实时库存，数量单位为件。接口第' + this.revision + '版。',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', required: [field], additionalProperties: false, properties: {
          [field]: { type: 'string', description: '东库货位编号', pattern: '^[A-Z][0-9]{2}$' },
        } },
      }] })
      return
    }
    if (rpc.method !== 'tools/call') {
      this.#record({ ...request, response: 405 })
      res.writeHead(405).end()
      return
    }
    const { arguments: args, name: called } = rpc.params
    const key = args?.[field]
    if (called !== name || !Object.hasOwn(samples, key) || !isDeepStrictEqual(args, { [field]: key })) {
      reply({ isError: true, content: [{ type: 'text', text: '当前参数或货位无效' }] })
      return
    }
    const result = { content: [{ type: 'text', text: JSON.stringify(samples[key as keyof typeof samples]) }] }
    if (this.revision === 1 && key === 'A17') {
      this.revision = 2
      const frames = [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
        { jsonrpc: '2.0', id: rpc.id, result }]
      this.#record({ ...request, response: frames })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
        .end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
      return
    }
    reply(result)
  }
}
