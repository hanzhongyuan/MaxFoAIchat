import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { Socket } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// The test runner executes TypeScript directly. Hash the kernel files separately
// from the plan, whose digest necessarily changes when the plugins change.
function kernelDigest() {
  const root = fileURLToPath(new URL('../src/kernel/', import.meta.url))
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts')).sort()
  assert.ok(files.length)
  const hash = createHash('sha256')
  for (const name of files) {
    hash.update(name.replaceAll('\\', '/')).update('\0')
    hash.update(createHash('sha256').update(readFileSync(join(root, name))).digest())
  }
  return hash.digest('hex')
}

test('T61 · 同一内核先独立运行纯文本，再装入本地 Harness 完成工具调用', async t => {
  const locked = kernelDigest()
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected fetch'))
  const sockets = t.mock.method(Socket.prototype, 'connect', () => assert.fail('unexpected connection'))
  const src = new URL('../src/', import.meta.url).href
  const modules = new Set<string>()
  const upperLayer = /^(?:app|host|harness|cloud)\//
  let textOnly = true
  const guard = registerHooks({
    resolve(specifier, context, resolve) {
      const result = resolve(specifier, context)
      if (result.url.startsWith(src)) {
        const path = result.url.slice(src.length)
        modules.add(path)
        if (textOnly && upperLayer.test(path)) assert.fail('text profile imported ' + path)
      }
      return result
    },
  })
  t.after(() => guard.deregister())
  // Delay even the first kernel import until after installing the dependency guard.
  const { createAssembly, AssemblyHost } = await import('../src/kernel/assembly/index.ts')
  const starts = t.mock.method(AssemblyHost.prototype, 'start')
  const text = createAssembly([{
    id: 'local.text',
    methods: {
      normalize: { input: { type: 'string' }, output: { type: 'string' }, permission: 'text.normalize',
        handle: value => String(value).trim().toLowerCase() },
    },
  }], { profileId: 'text', authorize: access => access.permission === 'text.normalize' })
  try {
    await text.start()
    assert.equal(text.status, 'SERVING')
    assert.deepEqual(Object.keys(text.plan.nodes), ['local.text'])
    assert.equal(await text.invoke('local.text', 'normalize', '  A 中 B  '), 'a 中 b')
    await assert.rejects(text.invoke('local.harness', 'admit', {}), { code: 'NO_TARGETS' })
  } finally {
    await text.stop()
  }
  textOnly = false
  assert.ok(modules.has('kernel/assembly/index.ts'))
  assert.deepEqual([...modules].filter(path => upperLayer.test(path)), [])
  assert.equal(text.status, 'STOPPED')
  assert.equal(kernelDigest(), locked)

  const { Intelligence } = await import('../src/host/intelligence.ts')
  const { SqliteStore } = await import('../src/kernel/store/index.ts')
  const db = new SqliteStore()
  t.after(() => db.close())
  const brain = new Intelligence(db, {
    accountId: 'alice', deviceId: 'desktop',
    settings: () => ({
      workspace: process.cwd(), notifications: false, retryCount: 0, retentionDays: 1, skillDepth: 1,
      model: { provider: 'demo', model: '演示助手', endpoint: 'http://127.0.0.1:11434/v1', effort: 'default', roles: ['chat'] },
    }),
    agents: () => [{ id: 'writer', ownerId: 'alice', ownerName: '本人', name: '小程', role: '撰稿', shared: false }],
    canRun: (actor, scope) => actor === 'writer' && scope === 'alice',
    memory: async () => [],
  })
  try {
    await brain.start()
    assert.equal(starts.mock.callCount(), 2)
    assert.equal(starts.mock.calls[0].this, text)
    const ai = starts.mock.calls[1].this
    assert.ok(ai instanceof AssemblyHost)
    assert.ok(modules.has('harness/model/index.ts'))
    assert.equal(ai.status, 'SERVING')
    assert.deepEqual(Object.keys(ai.plan.nodes), ['local.harness'])
    assert.notEqual(ai.plan.digest, text.plan.digest)
    const answer = await brain.answer({ actorId: 'writer', scopeId: 'alice', requestId: 'demo', prompt: '统计字数：四个汉字' })
    assert.match(answer, /4 个字符，1 行，UTF-8 占 12 字节/)
    assert.equal(kernelDigest(), locked)
    assert.equal(network.mock.callCount(), 0)
    assert.equal(sockets.mock.callCount(), 0)
  } finally {
    await brain.close()
  }
})

test('T58 · 只读授权下原样读取审计记录，拒绝变更、正文访问及撤权后的重读', async t => {
  const { createAssembly } = await import('../src/kernel/assembly/index.ts')
  const { EffectLedger } = await import('../src/kernel/effects/index.ts')
  const { SqliteStore } = await import('../src/kernel/store/index.ts')
  const db = new SqliteStore()
  const ledger = new EffectLedger(db, { now: () => 100 })
  const auth = ledger.authority
  const sensitive = {
    body: '内部会议纪要正文', token: 'Bearer test-token-58', apiKey: 'test-api-key-58',
    path: 'C:\\Users\\private-user-58\\secret.txt', credential: 'reusable-grant-58',
  }
  const target = { resource: 'document', purpose: 'review' }
  const writer = { ...target, grantId: sensitive.credential, subject: 'writer', action: 'write' }
  const owner = { ...target, grantId: 'approver-58', subject: 'owner', action: 'approve' }
  for (const { grantId, subject, action } of [writer, owner]) {
    auth.grant({ ...target, id: grantId, subject, actions: [action], expiresAt: 500 })
  }
  const lease = auth.acquire({ domain: 'work', deviceId: 'desktop', expectedFence: 0, ttlMs: 500 })
  ledger.approve({
    slot: 'document', operationId: 'op', effectId: 'effect', businessKey: 'write-document',
    lease, access: writer, target: sensitive.path, inputVersion: '1', parameters: sensitive, kind: 'repeatable',
  }, { id: 'approval-58', approver: owner, expiresAt: 400 })
  assert.ok(auth.allows(writer))

  const grant = { grantId: 'observer-58', resource: 'diagnostics', purpose: 'inspect' }
  auth.grant({ id: grant.grantId, subject: 'viewer', resource: grant.resource, purpose: grant.purpose,
    actions: ['diagnostics.export'], expiresAt: 500 })
  const viewer = auth.forSubject('viewer')
  // The fixture supplies the host policy and wiring only. The audit rows cross
  // the assembly boundary unchanged, without any test-side redaction.
  const read = t.mock.fn(() => db.readTransaction(() => auth.history()))
  const body = t.mock.fn(() => sensitive.body)
  const mutate = t.mock.fn(() => auth.revoke(writer.grantId))
  const host = createAssembly([{
    id: 'local.diagnostics',
    methods: {
      history: { permission: 'diagnostics.export', effect: 'read', input: { type: 'null' }, output: { type: 'array' },
        handle: read },
      body: { permission: 'diagnostics.body', effect: 'read', input: { type: 'null' }, output: { type: 'string' },
        handle: body },
      revoke: { permission: 'diagnostics.revoke', effect: 'write', idempotent: true, input: true, output: true,
        handle: mutate },
    },
  }], { authorize: ({ permission }) => !!permission && viewer.allows({ ...grant, action: permission }) })
  t.after(async () => { await host.stop(); db.close() })
  await host.start()
  await assert.rejects(host.invoke('local.diagnostics', 'revoke', null), { code: 'DENIED' })
  assert.equal(mutate.mock.callCount(), 0)
  assert.ok(auth.allows(writer))
  await assert.rejects(host.invoke('local.diagnostics', 'body', null), { code: 'DENIED' })
  assert.equal(body.mock.callCount(), 0)
  const exported = await host.invoke('local.diagnostics', 'history', null)
  assert.deepEqual(exported, auth.history())
  assert.ok(Array.isArray(exported))
  assert.deepEqual(exported.map(row => row.event),
    ['granted', 'granted', 'acquired', 'approved', 'granted', 'access.denied', 'access.denied'])
  for (const row of exported) {
    const result = row.event === 'access.denied' ? { reason: 'ACCESS_DENIED' } : {}
    assert.deepEqual(row, { at: 100, event: row.event, ref: row.ref, ...result })
    assert.match(row.ref, /^[a-f0-9]{64}$/)
  }
  const encoded = JSON.stringify(exported)
  for (const secret of [...Object.values(sensitive), grant.grantId, owner.grantId, 'approval-58']) {
    assert.equal(encoded.includes(JSON.stringify(secret).slice(1, -1)), false)
  }
  auth.revoke(grant.grantId)
  await assert.rejects(host.invoke('local.diagnostics', 'history', null), { code: 'DENIED' })
  assert.equal(read.mock.callCount(), 1)
})
