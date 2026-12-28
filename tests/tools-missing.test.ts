import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { SqliteStore } from '../src/kernel/store/index.ts'
import {
  ToolManager, createTextStats, type ToolArgs, type ToolContext, type ToolManagerOptions,
} from '../src/harness/tools/index.ts'

const ctx: ToolContext = { taskId: 'report', actorId: 'writer', runId: 'draft', main: true }
const query = 'check_inventory'

function fixture(t: TestContext, options: ToolManagerOptions = {}) {
  const store = new SqliteStore()
  t.after(() => store.close())
  const tools = new ToolManager(store, { authorize: () => true, ...options })
  const ref = tools.definitions(ctx)[0].ref
  const lookup = (id: string, args: ToolArgs = { query }, actual: ToolContext = ctx) =>
    tools.execute(actual, { id, args, ref })
  return { tools, lookup, store }
}

test('只有普通非空查询在发现完成后仍无结果才咨询一次，精确选择、目录和同步查询不触发', async t => {
  const events: string[] = []
  const { tools, lookup } = fixture(t, { exactNameLookup: true,
    onMissing: async (actual, q) => { events.push(actual.operationId + '/' + q) },
  })
  tools.setDiscoveryHook(async (actual, input) => {
    await Promise.resolve()
    events.push('discover/' + actual.operationId)
    if ('query' in input && input.query === 'text_stats') tools.register(createTextStats())
  })
  assert.deepEqual(tools.find(ctx, { query }), [])
  assert.deepEqual((await lookup('empty', { query: '   ' })).output, [])
  assert.deepEqual((await lookup('scoped', { query, service: '' })).output, [])
  assert.deepEqual((await lookup('other', { query, service: 'warehouse' })).output, [])
  assert.equal((await lookup('named', { name: query, service: 'warehouse' })).reason, 'UNAVAILABLE')
  assert.equal((await lookup('mixed', { query, ref: 'anything' })).reason, 'INVALID_ARGUMENTS')
  const found = await lookup('lazy', { query: 'text_stats' })
  assert.ok(Array.isArray(found.output) && found.output.length === 1)
  assert.equal((await lookup('ref', { ref: found.output[0].ref })).status, 'succeeded')
  const first = await lookup('miss')
  assert.equal(first.status, 'succeeded')
  assert.deepEqual(first.output, [])
  assert.deepEqual(await lookup('miss'), first)
  assert.deepEqual(events, [
    'discover/empty', 'discover/scoped', 'discover/other', 'discover/named', 'discover/lazy',
    'discover/ref', 'discover/miss', 'miss/' + query,
  ])
})

test('建议的服务优先返回已授权摘要，不自动加载、执行或广播查询', async t => {
  let dispatched = 0, discoveries = 0, consultations = 0
  const base = { ...createTextStats(), service: 'inventory', execute: () => { dispatched++; return { output: 1 } } }
  const { tools, lookup } = fixture(t, {
    authorize: (_, tool) => tool.bindingRef !== 'private',
    onMissing: async (actual, q) => {
      consultations++
      assert.equal(q, query)
      assert.equal(actual.actorId, ctx.actorId)
      assert.equal(actual.taskId, ctx.taskId)
      assert.equal(actual.attempt, 1)
      assert.equal(actual.signal.aborted, false)
      tools.register({ ...base, name: 'available_stock' })
      tools.register({ ...base, name: 'incoming_orders' })
      tools.register({ ...base, name: 'private_tool', bindingRef: 'private' })
      tools.register({ ...base, name: query, service: 'unrelated' })
      return { service: 'inventory', notice: '已找到工具' }
    },
  })
  tools.setDiscoveryHook(async () => { discoveries++ })
  const result = await lookup('miss')
  assert.equal(result.status, 'succeeded')
  assert.ok(Array.isArray(result.output))
  assert.deepEqual(result.output.map(row => row.name), ['available_stock', 'incoming_orders'])
  assert.ok(result.output.every(row => row.service === 'inventory' && !('inputSchema' in row)))
  assert.deepEqual(tools.selected(ctx), [])
  assert.deepEqual([discoveries, consultations, dispatched], [1, 1, 0])
  const ref = result.output[0].ref
  assert.equal((await lookup('pick', { ref })).status, 'succeeded')
  assert.deepEqual(tools.selected(ctx).map(row => row.ref), [ref])
  assert.deepEqual([discoveries, consultations, dispatched], [2, 1, 0])
})

test('服务未装或回调没有返回值时重查原问题，仍无匹配才附上提示，未启用时保留空数组', async t => {
  assert.deepEqual((await fixture(t).lookup('legacy')).output, [])
  for (const hint of [undefined, { notice: '没有这个服务', service: 'absent' }]) {
    const { tools, lookup } = fixture(t, {
      onMissing: async () => {
        tools.register({ ...createTextStats(), name: query })
        return hint
      },
    })
    const result = await lookup('added')
    assert.ok(Array.isArray(result.output))
    assert.deepEqual(result.output.map(row => row.name), [query])
    assert.deepEqual(tools.selected(ctx), [])
  }
  const notice = '当前没有可用工具，请先确认所需权限。'
  const { tools, lookup } = fixture(t, {
    authorize: (_, tool) => tool.service !== 'hidden',
    onMissing: async () => {
      tools.register({ ...createTextStats(), name: query, service: 'hidden' })
      return { notice, service: 'hidden', privateField: 'omitted' }
    },
  })
  assert.deepEqual((await lookup('none')).output, { matches: [], notice })
  assert.deepEqual(tools.selected(ctx), [])
})

test('发现或咨询期间收回查询权限后不再继续，也不返回迟到的候选和提示', async t => {
  for (const stage of ['discovery', 'consultation']) {
    let granted = true, consulted = 0, ranked = 0
    const { tools, lookup } = fixture(t, {
      authorize: (_, tool, action) => tool.name !== 'find_tool' || action !== 'execute' || granted,
      rank: () => { ranked++; return [] },
      onMissing: async () => {
        consulted++
        tools.register(createTextStats())
        granted = false
        return { notice: 'should not be disclosed' }
      },
    })
    tools.setDiscoveryHook(async () => { if (stage === 'discovery') granted = false })
    const result = await lookup('revoked')
    assert.equal(result.status, 'failed')
    assert.equal(result.reason, 'AUTHORIZATION_CHANGED')
    assert.equal(result.output, undefined)
    assert.equal(consulted, stage === 'discovery' ? 0 : 1)
    assert.equal(ranked, 0)
    assert.deepEqual(tools.selected(ctx), [])
  }
})

test('回调收到独立的权限快照，不能让子任务从服务提示中取得写工具或额外授权', async t => {
  const actual = { ...ctx, main: false, grantRevisions: { reports: 'read' } }
  const { tools, lookup } = fixture(t, {
    authorize: (caller, tool) => tool.name !== 'private' || caller.grantRevisions?.reports === 'admin',
    onMissing: async context => {
      context.main = true
      context.grantRevisions!.reports = 'admin'
      tools.register({ ...createTextStats(), name: 'write', effect: 'write' })
      tools.register({ ...createTextStats(), name: 'private' })
      return { notice: '查无授权', service: 'local.text' }
    },
  })
  assert.deepEqual((await lookup('isolation', { query }, actual)).output, { matches: [], notice: '查无授权' })
  assert.deepEqual(tools.selected(actual), [])
  assert.equal(actual.grantRevisions.reports, 'read')
})

test('回调异常只失败一次，不泄露错误正文。取消后即使回调返回也不改写回执', async t => {
  let calls = 0
  const failed = fixture(t, { maxRetries: 5, onMissing: async () => {
    calls++
    throw new Error('private-error')
  } })
  const result = await failed.lookup('error')
  assert.equal(result.status, 'failed')
  assert.equal(result.attempts, 1)
  assert.doesNotMatch(JSON.stringify(result), /private-error/)
  assert.deepEqual(await failed.lookup('error'), result)
  assert.equal(calls, 1)

  const started = Promise.withResolvers<AbortSignal>()
  const pending = Promise.withResolvers<{ notice: string }>()
  const delivered: unknown[] = []
  const { tools, lookup } = fixture(t, {
    onResult: (_, row) => delivered.push(row),
    onMissing: async actual => { started.resolve(actual.signal); return pending.promise },
  })
  const operation = lookup('stop')
  const signal = await started.promise
  tools.cancel(ctx, 'stop')
  assert.equal(signal.aborted, true)
  assert.equal((await operation).status, 'cancelled')
  pending.resolve({ notice: 'late notice' })
  await setImmediate()
  assert.equal(tools.inspect(ctx, 'stop')?.status, 'cancelled')
  assert.equal(tools.inspect(ctx, 'stop')?.output, undefined)
  assert.deepEqual(delivered, [])
})

test('超时仅覆盖保留的本机查找工具，非本机同名、普通工具、调用者期限和重试次数不变', async t => {
  for (const lookupTimeoutMs of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
    assert.throws(() => fixture(t, { lookupTimeoutMs }), /INVALID_OPTIONS/)
  }
  for (const exactNameLookup of [false, true]) {
    const deadlines: number[] = []
    let now = 500
    const { tools, lookup } = fixture(t, {
      exactNameLookup, lookupTimeoutMs: 180_000, maxRetries: 0, now: () => now,
      onMissing: async actual => {
        deadlines.push(actual.deadline)
        if (actual.operationId === 'expired') now = actual.deadline
        return { notice: '未找到工具' }
      },
    })
    assert.equal((await lookup('long')).status, 'succeeded')
    assert.equal((await lookup('short', { query }, { ...ctx, deadline: 2_500 })).status, 'succeeded')
    for (const name of ['find_tool', 'text_stats']) {
      const ref = tools.register({ ...createTextStats(), name, service: 'another.service',
        execute: (_, actual) => {
          deadlines.push(actual.deadline)
          return { outcome: 'not_started', code: 'BUSY', retryable: true }
        },
      })
      const result = await tools.execute(ctx, { ref, id: name, args: { text: '' } })
      assert.equal(result.status, 'failed')
      assert.equal(result.attempts, 1)
    }
    assert.deepEqual(deadlines, [180_500, 2_500, 30_500, 30_500])
    const expired = await lookup('expired')
    assert.equal(expired.reason, 'DEADLINE')
    assert.equal(expired.output, undefined)
  }
})

test('咨询沿用本次调用剩余时间，前置发现不重置时钟，超时后的返回值不会覆盖取消状态', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  const started = Promise.withResolvers<AbortSignal>()
  const answer = Promise.withResolvers<{ notice: string }>()
  const { tools, lookup } = fixture(t, {
    timeoutMs: 100, lookupTimeoutMs: 500,
    onMissing: async actual => { started.resolve(actual.signal); return answer.promise },
  })
  tools.setDiscoveryHook(async () => { t.mock.timers.tick(250) })
  const result = lookup('waiting')
  const signal = await started.promise
  t.mock.timers.tick(249)
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(signal.aborted, true)
  assert.equal((await result).status, 'cancelled')
  answer.resolve({ notice: '已经过期' })
  await setImmediate()
  assert.equal(tools.inspect(ctx, 'waiting')?.status, 'cancelled')
  assert.equal(tools.inspect(ctx, 'waiting')?.output, undefined)
})

test('普通查询只核验可加载的授权定义，服务范围、原始排名和参数结构不被回调改写', async t => {
  const reviews: unknown[] = []
  const { tools, lookup } = fixture(t, {
    exactNameLookup: true,
    rank: (_, rows) => rows.map(row => row.ref),
    authorize: (_, tool, action) => !(tool.name === 'hidden' && action === 'discover') &&
      !(tool.name === 'summary' && action === 'load'),
    checkLookup: async (actual, input, candidates) => {
      reviews.push([actual.operationId, input, candidates.map(row => row.name)])
      for (const row of candidates) assert.deepEqual(row.inputSchema, createTextStats().inputSchema)
      const [first, second] = candidates
      first.name = 'forged'
      first.inputSchema.type = 'forged'
      actual.taskId = 'other'
      return { allowed: [second.ref, first.ref, second.ref, hidden, unrelated, 'unknown'] }
    },
  })
  const base = { ...createTextStats(), service: 'stock' }
  const add = (name: string) => tools.register({ ...base, name })
  const hidden = add('hidden')
  add('summary')
  tools.register({ ...base, name: 'offline', available: () => false })
  const first = add('first')
  add('second')
  const unrelated = tools.register(createTextStats())
  const input = { query, service: 'stock' }
  const result = await lookup('find', input)
  assert.ok(Array.isArray(result.output))
  assert.deepEqual(result.output.map(row => row.name), ['first', 'second'])
  assert.ok(result.output.every(row => !('inputSchema' in row)))
  assert.deepEqual(tools.selected(ctx), [])
  assert.deepEqual(await lookup('find', input), result)
  assert.ok(Array.isArray(tools.find(ctx, input)))
  assert.equal(tools.search(ctx, '').length, 5)
  assert.equal(tools.load(ctx, first).inputSchema.type, 'object')
  assert.deepEqual(reviews, [['find', input, ['first', 'second']]])
})

test('适用性拒绝优先返回提示，无提示只允许一次补查，新增候选也必须通过核验', async t => {
  for (const outcome of ['notice', 'unchanged', 'accepted', 'refused', 'empty']) {
    const reviewed: string[][] = []
    let missing = 0
    const { tools, lookup } = fixture(t, {
      rank: (_, rows) => rows.map(row => row.ref),
      checkLookup: async (_, input, candidates) => {
        assert.deepEqual(input, { query })
        reviewed.push(candidates.map(row => row.name))
        if (candidates[0].name === 'old') return { allowed: [], notice: outcome === 'notice' ? '不适用' : undefined }
        if (outcome === 'accepted') return { allowed: [candidates[0].ref] }
        return { allowed: [], notice: outcome === 'refused' ? '新工具也不适用' : undefined }
      },
      onMissing: async () => {
        missing++
        if (outcome === 'unchanged') return
        tools.register({ ...createTextStats(), name: 'new' })
        return { notice: '补查说明', service: 'local.text' }
      },
    })
    tools.register({ ...createTextStats(), name: 'old' })
    const result = await lookup(outcome)
    assert.equal(result.status, 'succeeded')
    assert.equal(missing, outcome === 'notice' ? 0 : 1)
    assert.deepEqual(reviewed, ['notice', 'unchanged'].includes(outcome) ? [['old']] : [['old'], ['new']])
    if (outcome === 'accepted') {
      assert.ok(Array.isArray(result.output))
      assert.deepEqual(result.output.map(row => row.name), ['new'])
    } else if (outcome === 'unchanged') assert.deepEqual(result.output, [])
    else assert.deepEqual(result.output, { matches: [],
      notice: outcome === 'notice' ? '不适用' : outcome === 'refused' ? '新工具也不适用' : '补查说明' })
    assert.deepEqual(tools.selected(ctx), [])
  }
})

test('原有候选占满首页时，补查也能核验同一服务新加入的工具，不把前八项再送一遍', async t => {
  const checks: string[][] = []
  const { tools, lookup } = fixture(t, {
    rank: (_, rows) => rows.map(row => row.ref),
    checkLookup: async (_, input, candidates) => {
      assert.deepEqual(input, { query })
      checks.push(candidates.map(row => row.name))
      return { allowed: candidates.filter(row => row.name === 'new').map(row => row.ref) }
    },
    onMissing: async () => {
      tools.register({ ...createTextStats(), name: 'new' })
      return { notice: '已补查', service: 'local.text' }
    },
  })
  const old = Array.from({ length: 8 }, (_, i) => 'old_' + i)
  for (const name of old) tools.register({ ...createTextStats(), name })
  const result = await lookup('new')
  assert.deepEqual(checks, [old, ['new']])
  assert.ok(Array.isArray(result.output))
  assert.deepEqual(result.output.map(row => row.name), ['new'])
})

test('普通查询核验中部分候选撤权或被同名版本替换，仅返回仍有效的原始候选', async t => {
  let enabled = true
  const { tools, lookup } = fixture(t, {
    rank: (_, rows) => rows.map(row => row.ref),
    authorize: (_, tool, action) => enabled || action !== 'load' || tool.name !== 'revoked',
    checkLookup: async (_, __, candidates) => {
      enabled = false
      tools.unregister(old)
      const replacement = tools.register({ ...createTextStats(), version: '2' })
      return { allowed: [replacement, ...candidates.map(item => item.ref)] }
    },
  })
  const old = tools.register(createTextStats())
  tools.register({ ...createTextStats(), name: 'revoked' })
  tools.register({ ...createTextStats(), name: 'retained' })
  const result = await lookup('changed')
  assert.ok(Array.isArray(result.output))
  assert.deepEqual(result.output.map(row => row.name), ['retained'])
  assert.deepEqual(tools.selected(ctx), [])
})

test('目录浏览、限定服务和精确选择也须核验，拒绝时不调用补查、不写选择、不返回参数结构', async t => {
  for (const kind of ['ref', 'name', 'directory', 'service']) {
    const inputs: unknown[] = []
    let missing = 0, accepted = false
    const { tools, lookup, store } = fixture(t, {
      exactNameLookup: true,
      onMissing: async () => { missing++ },
      checkLookup: async (_, input, candidates) => {
        inputs.push(input)
        assert.deepEqual(tools.selected(ctx), [])
        assert.equal(candidates.length, 1)
        assert.equal(candidates[0].ref, ref)
        assert.equal(candidates[0].inputSchema.type, 'object')
        return { allowed: accepted ? [ref] : [], notice: kind === 'ref' ? undefined : '核验未通过' }
      },
    })
    const { name, service } = createTextStats()
    const ref = tools.register(createTextStats())
    const args = kind === 'ref' ? { ref } : kind === 'name' ? { name, service } :
      kind === 'directory' ? { query: '' } : { query: name, service }
    const expected = kind === 'name' ? { query: name, service, exact: true } : args
    const refused = await lookup('refused', args)
    assert.equal(refused.status, 'succeeded')
    assert.deepEqual(refused.output, { matches: [], notice: kind === 'ref' ? '该工具不适用于本次请求。' : '核验未通过' })
    assert.equal(store.get('harness.tools.selected.v1', ctx.taskId), undefined)
    accepted = true
    const granted = await lookup('accepted', args)
    assert.deepEqual(inputs, [expected, expected])
    assert.equal(missing, 0)
    if (kind === 'ref' || kind === 'name') {
      assert.equal(tools.selected(ctx)[0].ref, ref)
      assert.deepEqual(granted.output, tools.selected(ctx)[0])
    } else {
      assert.ok(Array.isArray(granted.output) && !('inputSchema' in granted.output[0]))
      assert.deepEqual(tools.selected(ctx), [])
    }
  }
})

test('未授权、不可加载、重名和已锁定旧版本不能把候选结构交给核验方', async t => {
  let calls = 0
  let deny = 'load'
  const { tools, lookup } = fixture(t, {
    exactNameLookup: true,
    authorize: (_, tool, action) => tool.name === 'find_tool' || action !== deny,
    checkLookup: async () => { calls++; return { allowed: [] } },
  })
  const stats = createTextStats()
  const ref = tools.register(stats)
  const pair = { name: stats.name, service: stats.service }
  for (deny of ['load', 'discover']) {
    assert.equal((await lookup('ref-' + deny, { ref })).reason, 'UNAVAILABLE')
    assert.equal((await lookup('pair-' + deny, pair)).reason, 'UNAVAILABLE')
    assert.deepEqual((await lookup('query-' + deny, { query: stats.name })).output, [])
  }
  deny = ''
  tools.register({ ...stats, version: '2' })
  assert.equal((await lookup('ambiguous', pair)).reason, 'AMBIGUOUS_TOOL')
  tools.load(ctx, ref)
  tools.unregister(ref)
  assert.equal((await lookup('pinned', pair)).reason, 'OFFLINE_OR_IDENTITY_CHANGED')
  assert.equal(calls, 0)
})

test('核验期间取消、撤权、换绑定、重名或核验失败时不保留选择，也不泄露定义', async t => {
  for (const change of ['cancel', 'discover', 'load', 'execute', 'replace', 'duplicate', 'exception', 'malformed']) {
    let deny = '', missing = 0
    const stats = createTextStats()
    const { tools, lookup, store } = fixture(t, {
      exactNameLookup: true,
      authorize: (_, tool, action) => !(action === deny && (tool.name === 'find_tool') === (deny === 'execute')),
      onMissing: async () => { missing++ },
      checkLookup: async () => {
        if (change === 'cancel') tools.cancel(ctx, change)
        if (change === 'replace') {
          tools.unregister(ref)
          tools.register({ ...stats, bindingRef: 'another' })
        }
        if (change === 'duplicate') tools.register({ ...stats, version: '2' })
        if (change === 'exception') throw new Error('private-error')
        if (change === 'malformed') return { allowed: ref as unknown as string[] }
        deny = change
        return { allowed: [ref] }
      },
    })
    const ref = tools.register(stats)
    const selector = ['duplicate', 'replace'].includes(change) ? { name: stats.name, service: stats.service } : { ref }
    const result = await lookup(change, selector)
    assert.equal(result.status, change === 'cancel' ? 'cancelled' : 'failed', change)
    assert.equal(result.output, undefined)
    assert.doesNotMatch(JSON.stringify(result), /private-error/)
    assert.equal(store.get('harness.tools.selected.v1', ctx.taskId), undefined)
    assert.equal(missing, 0)
  }
})
