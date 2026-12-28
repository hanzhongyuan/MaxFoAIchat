import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { McpMarket } from '../src/host/mcp-market/index.ts'
import { InstalledMcp } from '../src/host/mcp-market/installed.ts'
import { providers } from '../src/host/mcp-market/providers.ts'
import { remotes } from '../src/host/mcp-market/remotes.ts'
import { McpRequests } from '../src/host/mcp-market/requests.ts'
import { searchOffers, topicFor } from '../src/host/mcp-market/search.ts'
import { skillOffers } from '../src/host/mcp-market/skill-offers.ts'
import { SqliteStore } from '../src/kernel/store/index.ts'
import type { Settings } from '../src/shared/api.ts'
import { mcpWaitMs, type McpInstalled, type McpOffer, type McpSearch } from '../src/shared/mcp-market.ts'

const input = { runId: 'private-run', conversationId: 'room', actorId: 'agent', actorName: '小满', taskId: 'task', query: 'CSV' }
const yes = () => true
const catalog = [...providers, ...remotes, ...skillOffers]
const offer = (id: string, patch: Partial<McpOffer> = {}): McpOffer => ({
  id, name: '同名服务', version: '1', kind: 'bundled', installable: true, automatic: true,
  source: '本机', description: '表格工具', permission: '只读', tools: ['list'], keywords: ['CSV'],
  ...catalog.find(provider => provider.id === id), ...patch,
})
const preview = offer('preview', { kind: 'registry', installable: false, automatic: false })
const result: McpSearch = {
  query: input.query, offers: [offer('world-clock'), offer('date-utils', { automatic: false }), preview],
  recommended: 'world-clock', reason: '适合读取表格', notice: '请核对权限', keyword: 'CSV',
}
const search = async () => result
const receipt = (id: string, actorId: string): McpInstalled => ({
  offer: offer(id), actorId, enabled: true, installedAt: Date.now(), verifiedAt: Date.now(),
})

function setup(t: TestContext, install: ConstructorParameters<typeof McpRequests>[2] = async (id, actorId) => receipt(id, actorId),
  always?: (conversationId: string) => boolean) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1000 })
  const store = new SqliteStore()
  const installer = t.mock.fn(install)
  const managers: McpRequests[] = []
  const open = (partition = 'user-device', timing: { waitMinutes?: () => number, waitMs?: number } = {}) => {
    const requests = new McpRequests(store, partition, installer, { always, ...timing })
    managers.push(requests)
    return requests
  }
  const requests = open()
  t.after(() => {
    managers.forEach(manager => manager.close())
    store.close()
  })
  return { store, installer, requests, open, signal: new AbortController().signal }
}

test('searching and pending are observable, duplicate terms share one wait and a manual alternative wins', async t => {
  const { requests, signal, installer } = setup(t)
  const gate = Promise.withResolvers<McpSearch>()
  const lookup = t.mock.fn(() => gate.promise)
  const waiting = requests.request(input, lookup, yes, signal)
  const duplicate = requests.request({ ...input, query: ' csv ' }, lookup, yes, signal)
  assert.equal(lookup.mock.callCount(), 1)
  const [start] = requests.list()
  assert.equal(start.status, 'searching')
  assert.equal(start.deadline, undefined)
  await assert.rejects(requests.respond(start.id, true))
  t.mock.timers.tick(5000)
  gate.resolve(result)
  await Promise.resolve()
  const [pending] = requests.list()
  assert.equal(pending.status, 'pending')
  assert.equal(pending.autoInstall, true)
  assert.equal(pending.deadline, Date.now() + mcpWaitMs)
  assert.equal(pending.id, start.id)
  pending.offers[2].installable = true
  await assert.rejects(requests.respond(start.id, true, preview.id))
  await assert.rejects(requests.respond(start.id, true, 'unknown'))
  assert.equal(installer.mock.callCount(), 0)
  const response = requests.respond(start.id, true, 'date-utils')
  assert.equal(requests.list()[0].status, 'installing')
  const repeat = requests.respond(start.id, true)
  t.mock.timers.tick(mcpWaitMs)
  const installed = await waiting
  assert.deepEqual(await response, installed)
  assert.deepEqual(await repeat, installed)
  assert.deepEqual(await duplicate, installed)
  assert.equal(installed.status, 'installed')
  assert.equal(installed.selected, 'date-utils')
  assert.equal(installed.decision, 'manual')
  assert.equal(installer.mock.callCount(), 1)
  assert.deepEqual(installer.mock.calls[0].arguments.slice(0, 2), ['date-utils', input.actorId])
})

test('比较结束时读取等待分钟数，后续调整不改旧申请截止时间或计时器', async t => {
  const { open, signal, installer } = setup(t)
  let minutes = 3
  const read = t.mock.fn(() => minutes)
  const requests = open('custom', { waitMinutes: read })
  const gate = Promise.withResolvers<McpSearch>()
  const original = requests.request(input, () => gate.promise, yes, signal)
  assert.equal(read.mock.callCount(), 0)
  t.mock.timers.tick(5000)
  minutes = 15
  gate.resolve(result)
  await Promise.resolve()
  const start = Date.now()
  const old = requests.list()[0]
  assert.equal(old.deadline, start + 15 * 60_000)
  minutes = 1
  const next = requests.request({ ...input, runId: 'second' }, search, yes, signal)
  await Promise.resolve()
  assert.equal(requests.list()[0].deadline, start + 60_000)
  minutes = 12
  t.mock.timers.tick(59_999)
  assert.equal(installer.mock.callCount(), 0)
  t.mock.timers.tick(1)
  assert.equal((await next).decision, 'timeout')
  assert.equal(installer.mock.callCount(), 1)
  assert.deepEqual(requests.list().find(r => r.id === old.id), old)
  t.mock.timers.tick(14 * 60_000 - 1)
  assert.equal(installer.mock.callCount(), 1)
  t.mock.timers.tick(1)
  assert.equal((await original).decision, 'timeout')
  assert.equal(installer.mock.callCount(), 2)
  assert.equal(read.mock.callCount(), 2)
})

test('显式注入的毫秒优先，任务提早结束时不安装，异常配置不触发即时安装', async t => {
  const { open, installer, signal } = setup(t)
  const fixed = open('fixed', { waitMs: 33, waitMinutes: () => assert.fail('不应读取偏好') })
  const direct = fixed.request(input, search, yes, signal)
  await Promise.resolve()
  assert.equal(fixed.list()[0].deadline, Date.now() + 33)
  t.mock.timers.tick(33)
  assert.equal((await direct).status, 'installed')
  const stop = new AbortController()
  const custom = open('short-window', { waitMinutes: () => 15 })
  const cancelled = custom.request(input, search, yes, stop.signal)
  await Promise.resolve()
  t.mock.timers.tick(45_000)
  stop.abort()
  t.mock.timers.tick(15 * 60_000)
  assert.equal((await cancelled).status, 'cancelled')
  for (const value of [0, 16, 2.5, Number.NaN]) {
    const fallback = open('invalid-' + value, { waitMinutes: () => value })
    const pending = fallback.request(input, search, yes, signal)
    await Promise.resolve()
    assert.equal(fallback.list()[0].deadline, Date.now() + mcpWaitMs)
    fallback.close()
    assert.equal((await pending).status, 'cancelled')
  }
  assert.equal(installer.mock.callCount(), 1)
})

test('市场读取当前设备的新设置，调整后旧申请继续沿用原期限', async t => {
  const { store, signal } = setup(t)
  const settings: Settings = {
    workspace: '.', notifications: false, retryCount: 0, skillDepth: 8, retentionDays: 7,
    model: { provider: 'demo', model: '', endpoint: '', effort: 'default', roles: [] },
    customization: { mcpWaitMinutes: 4 },
  }
  const market = new McpMarket(store, {
    accountId:'one', deviceId:'test', settings:() => settings, online:yes,
    agents:() => [{ id:'agent', name:'小满', ownerId:'one', ownerName:'我', role:'写作', shared:false }],
    fetch:async () => { throw new Error('不能联网') },
  })
  try {
    await market.command('mcp.market.settings', { onlineSearch:false, automatic:true, weatherAccess:false })
    const ask = (requestId: string) => market.missing({ requestId, actorId:'agent', conversationId:'chat' },'单位换算',yes,signal)
    const first = ask('first')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(market.list()[0].deadline, Date.now() + 4 * 60_000)
    settings.customization = { mcpWaitMinutes: 12 }
    const second = ask('second')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(market.list().map(row => row.deadline), [Date.now() + 12 * 60_000, Date.now() + 4 * 60_000])
    market.close()
    await Promise.all([first,second])
  } finally { market.close() }
})

test('only a still-authorized automatic recommendation installs at ten minutes, once', async t => {
  const gate = Promise.withResolvers<McpInstalled>()
  const { requests, signal, installer } = setup(t, () => gate.promise)
  const waiting = requests.request(input, search, yes, signal)
  await Promise.resolve()
  t.mock.timers.tick(599999)
  assert.equal(installer.mock.callCount(), 0)
  t.mock.timers.tick(1)
  assert.equal(installer.mock.callCount(), 1)
  const [installing] = requests.list()
  assert.equal(installing.status, 'installing')
  assert.equal(installing.selected, 'world-clock')
  assert.equal(installing.decision, 'timeout')
  const late = requests.respond(installing.id, true, 'date-utils')
  gate.resolve(receipt('world-clock', input.actorId))
  assert.equal((await waiting).status, 'installed')
  assert.equal((await late).selected, 'world-clock')
  assert.equal(installer.mock.callCount(), 1)
  await assert.rejects(requests.respond(installing.id, true))
})

test('no recommendation allows manual selection, manual-only, invalid and disabled suggestions expire safely', async t => {
  const { requests, signal, installer } = setup(t)
  const ask = (query: string, recommended?: string) => requests.request({ ...input, query },
    async () => ({ ...result, recommended }), yes, signal)
  const manual = ask('选择')
  await Promise.resolve()
  const [pending] = requests.list()
  assert.equal(pending.status, 'pending')
  await assert.rejects(requests.respond(pending.id, true))
  await requests.respond(pending.id, true, 'world-clock')
  assert.equal((await manual).decision, 'manual')
  const waits = [ask('未推荐'), ask('人工确认', 'date-utils'), ask('不存在', 'unknown'), ask('官方目录', 'preview')]
  await Promise.resolve()
  assert.ok(requests.list().every(row => row.autoInstall === false))
  t.mock.timers.tick(mcpWaitMs)
  assert.ok((await Promise.all(waits)).every(row => row.status === 'cancelled'))
  const disabled = ask('停用', 'world-clock')
  await Promise.resolve()
  assert.equal(requests.list()[0].autoInstall, true)
  requests.configure(false)
  requests.configure(true)
  assert.equal(requests.list()[0].autoInstall, false)
  t.mock.timers.tick(mcpWaitMs)
  assert.equal((await disabled).status, 'cancelled')
  assert.equal(installer.mock.callCount(), 1)
})

test('only curated local or remote services are eligible, regardless of registry claims', async t => {
  const { requests, signal, installer } = setup(t)
  const ask = (item: McpOffer) => requests.request({ ...input, query: item.name, taskId: item.id },
    async () => ({ ...result, offers: [item], recommended: item.id }), yes, signal)
  const unknown = offer('not-in-catalog', { kind: 'registry', name: '公开目录' })
  const forged = offer('world-clock', { kind: 'registry', name: '时钟' })
  for (const item of [unknown, forged, offer('unknown')]) {
    const row = await ask(item)
    assert.equal(row.status, 'unavailable')
    assert.equal(row.offers[0].installable, false)
    assert.equal(row.offers[0].automatic, false)
  }
  assert.deepEqual(remotes.map(item => item.id).sort(), ['context7', 'microsoft-learn'])
  const remoteJobs = remotes.map(ask)
  await Promise.resolve()
  t.mock.timers.tick(mcpWaitMs)
  assert.deepEqual((await Promise.all(remoteJobs)).map(row => row.status), ['installed', 'installed'])
  assert.deepEqual(installer.mock.calls.map(call => call.arguments[0]).sort(), ['context7', 'microsoft-learn'])
})

test('curated skills pass an isolated approval snapshot and expose trial failures without raw errors', async t => {
  const { requests, signal, installer } = setup(t, async (id, actor, _can, _signal, snapshot) => {
    if (snapshot.taskId === 'failed') throw new Error('private-trial-feedback')
    return receipt(id, actor)
  })
  const skill = skillOffers.find(item => item.installable)
  assert.ok(skill)
  const ask = (taskId: string, candidate: McpOffer) => requests.request({ ...input, taskId },
    async () => ({ query: input.query, offers: [candidate], recommended: candidate.id, reason: '精选文本技能' }), yes, signal)
  const missing = await ask('untrusted', { ...skill, id: 'unknown-skill' })
  assert.equal(missing.status, 'unavailable')
  const waiting = ask('approved', skill)
  await Promise.resolve()
  const installed = await requests.respond(requests.list()[0].id, true)
  assert.deepEqual(installed, await waiting)
  assert.equal(installed.status, 'installed')
  assert.match(installed.message!, /技能.*试跑/)
  const snapshot = installer.mock.calls[0].arguments[4]
  assert.equal(snapshot.status, 'installing')
  assert.equal(snapshot.id, installed.id)
  assert.equal(snapshot.conversationId, input.conversationId)
  assert.equal(snapshot.taskId, 'approved')
  assert.equal(snapshot.decision, 'manual')
  assert.equal(snapshot.selected, skill.id)
  assert.ok(Object.isFrozen(snapshot))
  assert.throws(() => { snapshot.offers[0].name = 'changed copy' }, TypeError)
  assert.throws(() => snapshot.offers[0].tools.push('other-tool'), TypeError)
  assert.equal(requests.list()[0].offers[0].name, skill.name)
  const trial = ask('failed', skill)
  await Promise.resolve()
  await requests.respond(requests.list()[0].id, true)
  const failed = await trial
  assert.equal(failed.status, 'failed')
  assert.match(failed.message!, /技能库.*草稿.*试跑模型/)
  assert.doesNotMatch(JSON.stringify(failed), /private-trial-feedback/)
})

test('a conversation grant skips only its own countdown, independently of global timeout settings', async t => {
  const grants = new Set(['room'])
  const { requests, signal, installer } = setup(t, undefined, id => grants.has(id))
  requests.configure(false)
  const immediate = await requests.request(input, search, yes, signal)
  assert.equal(immediate.status, 'installed')
  assert.equal(immediate.decision, 'scope')
  assert.equal(immediate.deadline, undefined)
  assert.equal(immediate.createdAt, immediate.updatedAt)
  const pending = requests.request({ ...input, conversationId: 'project' }, search, yes, signal)
  const manual = requests.request({ ...input, conversationId: 'private' }, search, yes, signal)
  await Promise.resolve()
  assert.equal(installer.mock.callCount(), 1)
  grants.add('project')
  requests.applyPolicy()
  requests.applyPolicy()
  assert.equal((await pending).decision, 'scope')
  assert.equal(installer.mock.callCount(), 2)
  assert.equal(requests.list()[0].status, 'pending')
  t.mock.timers.tick(mcpWaitMs)
  assert.equal((await manual).status, 'cancelled')
  assert.equal(installer.mock.callCount(), 2)
})

test('a grant does not override refusals, manual-only offers, or missing recommendations', async t => {
  let granted = false
  const { requests, signal, installer } = setup(t, undefined, () => granted)
  const denied = requests.request(input, search, yes, signal)
  await Promise.resolve()
  await requests.respond(requests.list()[0].id, false)
  assert.equal((await denied).status, 'rejected')
  granted = true
  requests.applyPolicy()
  const renamed = await requests.request({ ...input, query: '其他名称' }, search, yes, signal)
  assert.equal(renamed.status, 'rejected')
  for (const recommended of [undefined, 'date-utils', 'unknown']) {
    const ask = requests.request({ ...input, taskId: 'manual-' + recommended },
      async () => ({ ...result, recommended }), yes, signal)
    await Promise.resolve()
    requests.applyPolicy()
    const row = requests.list()[0]
    assert.equal(row.status, 'pending')
    assert.equal(row.autoInstall, false)
    await requests.respond(row.id, true, 'date-utils')
    assert.equal((await ask).decision, 'manual')
  }
  assert.equal(installer.mock.callCount(), 3)
})

test('revoking a grant interrupts live verification and discards a late success', async t => {
  let granted = true
  const gate = Promise.withResolvers<McpInstalled>()
  const { requests, signal, installer } = setup(t, () => gate.promise, () => granted)
  const asking = requests.request(input, search, yes, signal)
  await Promise.resolve()
  const [, , can, stop] = installer.mock.calls[0].arguments
  assert.equal(requests.list()[0].decision, 'scope')
  requests.configure(false)
  assert.equal(can(), true)
  granted = false
  assert.equal(can(), false)
  requests.applyPolicy()
  assert.equal((await asking).status, 'cancelled')
  assert.ok(stop.aborted)
  gate.resolve(receipt('world-clock', 'agent'))
  await Promise.resolve()
  granted = true
  requests.applyPolicy()
  assert.equal(requests.list()[0].status, 'cancelled')
  assert.equal(installer.mock.callCount(), 1)
})

test('rejecting an offer prevents a new countdown under a different keyword for that same run', async t => {
  const { requests, signal, installer } = setup(t)
  const denied = requests.request(input, search, yes, signal)
  await Promise.resolve()
  const first = await requests.respond(requests.list()[0].id, false)
  assert.equal(first.status, 'rejected')
  assert.deepEqual(await denied, first)
  assert.deepEqual(await requests.request(input, search, yes, signal), first)
  const changed = await requests.request({ ...input, query: '表格' }, search, yes, signal)
  assert.equal(changed.status, 'rejected')
  assert.equal(changed.deadline, undefined)
  const alias = offer('world-clock', { name: '同一工具别名' })
  const renamed = await requests.request({ ...input, query: '解析' },
    async () => ({ ...result, offers: [alias], recommended: alias.id }), yes, signal)
  assert.equal(renamed.status, 'rejected')
  t.mock.timers.tick(mcpWaitMs)
  assert.equal(installer.mock.callCount(), 0)
  assert.equal(requests.list()[0].id, renamed.id)
})

test('two tasks requesting an identically named service keep independent approval and authority', async t => {
  const { requests, signal, installer } = setup(t)
  let authorized = true
  const first = requests.request(input, search, () => authorized, signal)
  const second = requests.request({ ...input, taskId: 'other', actorId: 'second' }, search, yes, signal)
  const third = requests.request({ ...input, taskId: 'third' }, search, yes, signal)
  await Promise.resolve()
  const rows = requests.list()
  assert.deepEqual(rows.map(row => row.taskId), ['third', 'other', 'task'])
  await requests.respond(rows[0].id, false)
  authorized = false
  t.mock.timers.tick(mcpWaitMs)
  assert.equal((await third).status, 'rejected')
  assert.equal((await first).status, 'cancelled')
  assert.equal((await second).status, 'installed')
  assert.equal(installer.mock.callCount(), 1)
  assert.deepEqual(installer.mock.calls[0].arguments.slice(0, 2), ['world-clock', 'second'])
})

test('unavailable, failed and aborted searches settle without retaining private fields or raw errors', async t => {
  const { requests, installer, signal, store } = setup(t)
  const writes = t.mock.method(store, 'set')
  const source = { ...input, text: 'private-chat' }
  const unavailable = await requests.request(source,
    async () => ({ ...result, query: 'private-user-message', offers: [{ ...preview, command: 'private-command' }], token: 'private-value' }),
    yes, signal)
  assert.equal(unavailable.status, 'unavailable')
  assert.equal(unavailable.query, 'CSV')
  const failed = await requests.request({ ...input, query: '失败' }, async () => { throw new Error('private-secret') }, yes, signal)
  assert.equal(failed.status, 'failed')
  const lookup = t.mock.fn(search)
  const denied = await requests.request({ ...input, query: '已撤权' }, lookup, () => false, signal)
  assert.equal(denied.status, 'cancelled')
  const stopped = await requests.request({ ...input, query: '已终止' }, lookup, yes, AbortSignal.abort())
  assert.equal(stopped.status, 'cancelled')
  for (const term of ['https://example.test', 'sk-test_example_12345', 'word\nword', '字'.repeat(81)]) {
    await assert.rejects(requests.request({ ...input, query: term }, lookup, yes, signal))
  }
  assert.equal(lookup.mock.callCount(), 0)
  assert.equal(installer.mock.callCount(), 0)
  assert.doesNotMatch(JSON.stringify(writes.mock.calls.map(c => c.arguments)), /private-|user-device/)
  assert.doesNotMatch(JSON.stringify(requests.list()), /private-|scope|sequence|runId/)
})

test('abort, revocation and session close settle even if a search or installer ignores its signal', async t => {
  const installGate = Promise.withResolvers<McpInstalled>()
  const { requests, signal, installer } = setup(t, () => installGate.promise)
  const controller = new AbortController()
  const lookup = t.mock.fn((_signal: AbortSignal) => new Promise<McpSearch>(() => {}))
  const one = requests.request(input, lookup, yes, controller.signal)
  controller.abort()
  assert.equal((await one).status, 'cancelled')
  assert.ok(lookup.mock.calls[0].arguments[0].aborted)
  let live = true
  const two = requests.request({ ...input, query: '离线' }, lookup, () => live, signal)
  live = false
  t.mock.timers.tick(1000)
  assert.equal((await two).status, 'cancelled')
  const three = requests.request({ ...input, query: '等待安装' }, search, yes, signal)
  await Promise.resolve()
  const response = requests.respond(requests.list()[0].id, true)
  const [, , can, installSignal] = installer.mock.calls[0].arguments
  assert.equal(can(), true)
  requests.close()
  assert.equal(can(), false)
  assert.ok(installSignal.aborted)
  assert.equal((await three).status, 'cancelled')
  assert.equal((await response).status, 'cancelled')
  installGate.resolve(receipt('world-clock', input.actorId))
  await Promise.resolve()
  assert.equal(requests.list()[0].status, 'cancelled')
  await assert.rejects(requests.request(input, search, yes, signal))
})

test('automatic cancellation and verification failure never publish a false install', async t => {
  let released = false
  const { requests, signal, installer } = setup(t, async (id, actor) => {
    if (!released) return await new Promise<McpInstalled>(() => {})
    if (actor === 'throws') throw new Error('private-provider-message')
    return receipt(id, 'different-actor')
  })
  const auto = requests.request(input, search, yes, signal)
  await Promise.resolve()
  t.mock.timers.tick(mcpWaitMs)
  const [, , can, stop] = installer.mock.calls[0].arguments
  requests.configure(false)
  assert.equal((await auto).status, 'cancelled')
  assert.equal(can(), false)
  assert.ok(stop.aborted)
  released = true
  for (const actorId of ['throws', 'mismatch']) {
    const pending = requests.request({ ...input, actorId }, search, yes, signal)
    await Promise.resolve()
    const row = await requests.respond(requests.list()[0].id, true)
    assert.equal((await pending).status, 'failed')
    assert.doesNotMatch(JSON.stringify(row), /private-provider-message/)
  }
})

test('reopening interrupts searching, waiting and installing requests without reviving timers', async t => {
  const { requests, open, signal, installer } = setup(t, async () => new Promise<McpInstalled>(() => {}))
  const installing = requests.request(input, search, yes, signal)
  await Promise.resolve()
  const approving = requests.respond(requests.list()[0].id, true)
  const waiting = requests.request({ ...input, taskId: 'pending' }, search, yes, signal)
  const searching = requests.request({ ...input, taskId: 'searching' }, () => new Promise(() => {}), yes, signal)
  await Promise.resolve()
  assert.deepEqual(requests.list().map(row => row.status), ['searching', 'pending', 'installing'])
  assert.deepEqual(open('other-device').list(), [])
  const restored = open()
  assert.ok(restored.list().every(row => row.status === 'cancelled' && row.message?.includes('中断')))
  t.mock.timers.tick(mcpWaitMs)
  const settled = await Promise.all([installing, approving, waiting, searching])
  assert.ok(settled.every(row => row.status === 'cancelled'))
  assert.equal(installer.mock.callCount(), 1)
  assert.equal(installer.mock.calls[0].arguments[2](), false)
  assert.deepEqual(open().list(), restored.list())
})

test('bounded newest-first history keeps pending work and remembers a live run refusal after eviction', async t => {
  const { requests, open, signal } = setup(t)
  const other = { ...input, taskId: 'denied' }
  const blocked = requests.request(other, search, yes, signal)
  await Promise.resolve()
  const prior = await requests.respond(requests.list()[0].id, false)
  assert.equal((await blocked).status, 'rejected')
  const pending = requests.request(input, search, yes, signal)
  await Promise.resolve()
  const [{ id }] = requests.list()
  for (let n = 0; n < 110; n++) {
    await requests.request({ ...input, query: '能力' + n }, async () => ({ ...result, offers: [] }), yes, signal)
  }
  assert.equal(requests.list().length, 100)
  assert.equal(requests.list()[0].query, '能力109')
  assert.ok(requests.list().every(row => row.id !== prior.id))
  assert.equal((await requests.request({ ...other, query: '改名' }, search, yes, signal)).status, 'rejected')
  await requests.respond(id, false)
  assert.equal((await pending).status, 'rejected')
  assert.deepEqual(open().list(), requests.list())
})

test('a local catalog search and real tool verification install for the requesting actor only', async t => {
  const store = new SqliteStore()
  const installed = new InstalledMcp(store, 'local', async () => { throw new Error('unexpected network call') })
  const requests = new McpRequests(store, 'local', installed.install.bind(installed))
  t.after(() => { requests.close(); installed.close(); store.close() })
  const topic = topicFor('请推算内部订单的日期', providers)
  const wait = requests.request({ ...input, query: topic.query },
    signal => searchOffers(topic, { online: false, signal }), yes, new AbortController().signal)
  await Promise.resolve()
  const [pending] = requests.list()
  assert.equal(pending.autoInstall, false)
  assert.doesNotMatch(JSON.stringify(pending), /内部订单/)
  assert.deepEqual(installed.list(), [])
  const final = await requests.respond(pending.id, true, 'date-utils')
  assert.deepEqual(await wait, final)
  assert.equal(final.status, 'installed')
  assert.deepEqual(installed.list().map(row => [row.offer.id, row.actorId, row.enabled]), [['date-utils', 'agent', true]])
})
