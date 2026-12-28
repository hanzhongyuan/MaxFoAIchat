import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { request } from 'playwright-core'
import { createCloud } from '../../src/cloud/index.ts'
import { ToolManager } from '../../src/harness/tools/index.ts'
import { installation } from '../../src/host/config.ts'
import { HostConnectors } from '../../src/host/connectors.ts'
import { listenHost } from '../../src/host/http.ts'
import { Session } from '../../src/host/session.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { description, respond, startServer } from '../../tests/fixtures/mcp/network.ts'
import { createUiTestDirectory } from '../checks/test-directory.mjs'

// Two independent HTTP window contexts and one running task on the same
// installation. They share the persisted directory, never a bridge instance.
test('P36 / HX16 · 两窗口刷新同一目录，新清单下线的工具退出在途任务，旧窗口不覆盖新页', { timeout: 45_000 }, async t => {
  const tmp = createUiTestDirectory(t)
  const prior = process.env.MAXFO_VECTORS_FILE
  delete process.env.MAXFO_VECTORS_FILE
  tmp.defer(() => { if (prior !== undefined) process.env.MAXFO_VECTORS_FILE = prior })
  const db = new SqliteStore()
  tmp.defer(() => db.close())
  const cloud = createCloud(db, { files: { objectRoot: join(tmp.path, 'objects') } })
  const config = installation(join(tmp.path, 'client'), 'embedded')
  const host = await listenHost({ webRoot: resolve(import.meta.dirname, '..'), open: () => new Session(config, cloud) })
  tmp.defer(() => host.close())
  // Only the API is under test here. No JavaScript is executed from the index.
  const window = async () => {
    const context = await request.newContext({ baseURL: host.url })
    tmp.defer(() => context.dispose())
    assert.equal((await context.get('/')).status(), 200)
    return async (action, input = {}) => {
      const response = await context.post('/api', { data: { action, input } })
      const body = await response.json()
      assert.equal(response.status(), 200, body.error ?? action)
      return body
    }
  }
  const first = await window(), second = await window()
  const credentials = { username: '双窗口核对', password: randomUUID() }
  const { data } = await first('register', credentials)
  const accountId = data.session.accountId
  const actorId = (await first('agent.create', { name: '小程', role: '复核' })).data.agents[0].id
  const held = Promise.withResolvers(), release = Promise.withResolvers()
  const names = ['alpha', 'beta', 'gamma']
  let batch = 'initial'
  const api = await startServer(async (rpc, response) => {
    if (rpc.method !== 'tools/list') return false
    const [series, n] = String(rpc.params.cursor ?? batch + '-0').split('-')
    const index = Number(n)
    if (series === 'prior' && index === 1) {
      held.resolve()
      await release.promise
    }
    const tools = series === 'current' && index === 1 ? [] : [description(names[index], names[index])]
    respond(response, rpc, { tools, ...(index < 2 && { nextCursor: series + '-' + (index + 1) }) })
    return true
  })
  tmp.defer(() => api.close())
  tmp.defer(release.resolve)
  const serviceId = 'reports'
  await first('mcp.configure', {
    services: [{ id: serviceId, url: api.url, serverName: 'fixture', tools: names, actors: [actorId] }],
  })
  const connected = await second('login', credentials)
  assert.equal(connected.data.session.deviceId, data.session.deviceId)
  const refresh = async call => (await call('mcp.refresh', { actorId, serviceId })).result[0]
  assert.deepEqual(await refresh(first), { service: serviceId, count: 3 })
  const account = SqliteStore.forAccount(join(config.home, 'accounts'), accountId)
  tmp.defer(() => account.close())
  const connector = new HostConnectors(account, accountId)
  tmp.defer(() => connector.close())
  const tools = new ToolManager(account, { authorize: () => true, maxRetries: 0 })
  const ctx = { actorId, taskId: 'review', runId: 'audit', main: true }
  const unbind = connector.bind(tools, ctx, () => true)
  tmp.defer(() => unbind?.())
  const [finder] = tools.definitions(ctx)
  const read = await tools.execute(ctx, { id: 'find', ref: finder.ref, args: { service: serviceId, query: 'beta' } })
  assert.equal(read.status, 'succeeded')
  const ref = read.output.find(tool => tool.name === 'beta').ref
  assert.equal(tools.load(ctx, ref).name, 'beta')
  const selected = () => tools.selected(ctx).map(tool => tool.name)
  assert.deepEqual(selected(), ['beta'])
  batch = 'prior'
  const late = refresh(first)
  try {
    await Promise.race([held.promise, late.then(() => assert.fail('旧窗口未等到第二页'))])
    batch = 'current'
    assert.deepEqual(await refresh(second), { service: serviceId, count: 2 })
    const list = () => connector.search(ctx).map(tool => tool.name)
    assert.deepEqual(list(), ['alpha', 'gamma'])
    const during = selected()
    release.resolve()
    const result = await late
    assert.deepEqual({
      result, during, after: selected(), names: list(),
      externalCalls: api.calls.filter(r => r.method === 'tools/call').length,
    }, {
      result: { service: serviceId, error: 'STALE_REFRESH' },
      during: [], after: [], names: ['alpha', 'gamma'], externalCalls: 0,
    })
    assert.throws(() => tools.load(ctx, ref))
  } finally {
    release.resolve()
    await late
  }
})
