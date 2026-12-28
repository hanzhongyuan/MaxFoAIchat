// Exercise the desktop host and its tool packets with fixed model decisions.
// Never invoke a business tool or contact a model provider.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'

delete process.env.MAXFO_VECTORS_FILE
const mode = process.argv[2] ?? '--live'
const url = new URL('../../src/harness/tools/retrieval.ts', import.meta.url)
const sha = text => createHash('sha256').update(text).digest('hex')
let text = readFileSync(url, 'utf8')
const hash = {
  '--wordwise': 'd0330f4da9cb6ac2a342403f06a40cca93007e2d08f19ff574d84147e4bc5a47',
  '--intent': 'bfce041f418aa6c7563aa7533837e7cf116549cdc506305a289aa8f5b613be00',
  '--live': sha(text),
}[mode]
assert.ok(hash)
if (hash !== sha(text)) {
  const snapshot = new URL('../../artifacts/verification/discovery-QyHxYP/' + hash + '.source', import.meta.url)
  text = readFileSync(snapshot, 'utf8')
}
assert.equal(sha(text), hash)
let loaded = false
const hooks = registerHooks({
  load(id, ctx, next) {
    if (id !== url.href) return next(id, ctx)
    loaded = true
    return { format: 'module-typescript', source: text, shortCircuit: true }
  },
})
const { Intelligence } = await import('../../src/host/intelligence.ts')
const { SqliteStore } = await import('../../src/kernel/store/index.ts')
hooks.deregister()
assert.ok(loaded)

async function check(query) {
  const db = new SqliteStore(':memory:')
  const packets = []
  const brain = new Intelligence(db, {
    accountId: 'owner', deviceId: 'desk', memory: async () => [],
    settings: () => ({ workspace: '', notifications: false, retryCount: 0, retentionDays: 1, skillDepth: 5,
      model: { provider: 'local', model: 'fixed', endpoint: 'http://127.0.0.1:1/v1', effort: 'default', roles: ['chat'] } }),
    agents: () => [{ id: 'writer', ownerId: 'owner', ownerName: 'owner', name: 'writer', role: 'assistant',
      manager: false, shared: false }],
    canRun: () => true,
    modelPort: { fetch: async (_, init) => {
      const { messages, tools = [] } = JSON.parse(init.body)
      const last = messages.at(-1)
      const names = tools.map(t => t.function.name)
      const result = last.role === 'tool' ? JSON.parse(last.content) : undefined
      packets.push({ names, result })
      const target = Array.isArray(result?.output) && result.output.find(t => t.name === 'text_stats')
      const args = packets.length === 1 ? { query } : packets.length === 2 && target ? { ref: target.ref } : null
      const message = args ? { role: 'assistant', content: null, tool_calls: [{
        id: 'step-' + packets.length, type: 'function', function: { name: 'find_tool', arguments: JSON.stringify(args) },
      }] } : { role: 'assistant', content: 'done' }
      return Response.json({ choices: [{ message, finish_reason: args ? 'tool_calls' : 'stop' }] })
    } },
  })
  try {
    await brain.start()
    const response = await brain.answer({ actorId: 'writer', scopeId: 'owner', prompt: query, requestId: 'probe' })
    assert.equal(response, 'done')
    assert.deepEqual(packets[0].names, ['find_tool'])
    assert.deepEqual(packets[1].names, ['find_tool'])
    const { status, output } = packets[1].result
    assert.equal(status, 'succeeded')
    assert.ok(Array.isArray(output) && output.every(t => !('inputSchema' in t)))
    const found = output.some(t => t.name === 'text_stats')
    assert.equal(packets.length, found ? 3 : 2)
    if (found) {
      assert.equal(packets[2].result.status, 'succeeded')
      assert.ok('inputSchema' in packets[2].result.output)
      assert.deepEqual(packets[2].names, ['find_tool', 'text_stats'])
    }
    return { query, hits: output.map(t => t.name), loaded: found }
  } finally { await brain.close(); db.close() }
}

const rows = []
for (const query of ['数一下字数', '算一下字数', '数一下行数', '多少字', '多少行', 'Count characters in a string',
  '统计一下字数', 'text_stats', '查询星座 搜索', 'count earthquakes in a city']) rows.push(await check(query))
console.log(JSON.stringify({ mode, hash, rows }, null, 2))
