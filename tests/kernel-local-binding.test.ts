import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { AssemblyHost, preflight } from '../src/kernel/assembly/index.ts'
import type { AssemblySpec, Loader, Manifest, Selection } from '../src/kernel/assembly/index.ts'

const service = 'org.example.text'
const slot = service + '@1'
const parent = 'org.example.parent'
const local = 'org.example.local'
const parentKey = parent + '#main'
const localKey = local + '#main'
const version = '1.0.0'

function spec(): AssemblySpec {
  const plugins: Manifest[] = [parent, local].map(id => ({
    id, version, modes: ['A'],
    provides: [{ name: 'main', contract: service + '@' + version, lifetime: 'scoped', exportToChildren: true }],
  }))
  const selected: Selection = { enabled: true, mode: 'A', phase: 2, start: 'auto' }
  return {
    profileId: 'local-bindings', planRev: 1,
    contracts: [{ id: service, version, kind: 'single', methods: { read: { input: true, output: true } } }],
    bundles: [{ bundle: 'org.example.test', publisher: 'org.example', version, digest: 'a'.repeat(64), plugins }],
    plugins: { [parent]: selected, [local]: selected },
    bindings: { [slot]: parentKey },
  }
}

function templates() {
  return {
    inherited: {},
    local: { bindings: { [slot]: localKey }, deny: [] },
    restricted: { bindings: { [slot]: localKey }, deny: [localKey] },
    blocked: { deny: [slot] },
  }
}

async function start(t: TestContext) {
  const calls: string[] = []
  const scopes = templates()
  const load: Loader = activation => ({ services: { main: instance => ({
    read: (_, call) => {
      calls.push(activation.plugin + '/' + call.scopeId)
      return { provider: activation.plugin, owner: instance.scopeId, activation: activation.activationId }
    },
  }) } })
  const host = new AssemblyHost({ ...spec(), scopes }, { [parent]: load, [local]: load }, { trust: () => true })
  t.after(() => host.stop())
  await host.start()
  assert.equal(host.status, 'SERVING')
  const expected = (provider: string, owner: string) => {
    const activation = host.inspect().plugins.find(plugin => plugin.id === provider)?.activationId
    assert.ok(activation)
    return { provider, owner, activation }
  }
  return { host, scopes, calls, expected }
}

test('T20 a preflighted local binding shadows the same single slot only in its own branch', async t => {
  const base = preflight(spec())
  assert.deepEqual(base.bindings[slot], [parentKey])
  const { host, scopes, expected } = await start(t)
  assert.deepEqual(host.plan.bindings[slot], [parentKey])
  const digest = host.plan.digest
  scopes.local.bindings[slot] = parentKey
  assert.notEqual(preflight({ ...spec(), scopes }).digest, digest)
  const template = host.plan.scopes.local
  assert.ok('bindings' in template && template.bindings && typeof template.bindings === 'object')
  assert.equal(Reflect.set(template.bindings, slot, parentKey), false)
  assert.equal(Reflect.set(host.plan.bindings[slot], '0', localKey), false)

  host.openScope('left', 'local')
  host.openScope('leaf', 'inherited', 'left')
  host.openScope('right', 'inherited')
  host.openScope('other', 'local')
  const branches = ['root', 'left', 'leaf', 'right', 'other']
  assert.deepEqual(await Promise.all(branches.map(scope => host.invoke(service, 'read', null, { scope }))), [
    expected(parent, 'root'), expected(local, 'left'), expected(local, 'leaf'), expected(parent, 'right'),
    expected(local, 'other'),
  ])
  await host.closeScope('left')
  assert.deepEqual(await host.invoke(slot, 'read', null, { scope: 'other' }), expected(local, 'other'))
  assert.deepEqual(await host.invoke(slot, 'read', null, { scope: 'right' }), expected(parent, 'right'))
  assert.equal(host.plan.digest, digest)
})

test('T20 a denied nearest binding never falls back, including under an inherited slot restriction', async t => {
  const { host, calls, expected } = await start(t)
  host.openScope('restricted', 'restricted')
  host.openScope('child', 'inherited', 'restricted')
  host.openScope('blocked', 'blocked')
  host.openScope('nested', 'local', 'blocked')
  for (const scope of ['restricted', 'child', 'nested']) {
    await assert.rejects(host.invoke(service, 'read', null, { scope }), { code: 'DENIED' })
    await assert.rejects(host.resolve(slot, { scope }), { code: 'DENIED' })
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(await host.invoke(service, 'read', null), expected(parent, 'root'))
})

test('T20 disabling and reloading the local provider preserves its binding and invalidates only its old handles', async t => {
  const { host, calls, expected } = await start(t)
  host.openScope('left', 'local')
  host.openScope('right', 'inherited')
  const args = { scope: 'left', key: localKey }
  const left = await host.resolve(service, args)
  const right = await host.resolve(service, { scope: 'right' })
  t.after(async () => { await left.release(); await right.release() })
  const original = expected(local, 'left')
  const sibling = expected(parent, 'right')
  args.scope = 'right'
  args.key = parentKey
  assert.deepEqual(await left.invoke('read', null), original)
  assert.deepEqual(await right.invoke('read', null), sibling)
  calls.length = 0
  await host.disable(local)
  await assert.rejects(host.invoke(service, 'read', null, { scope: 'left' }), { code: 'UNAVAILABLE' })
  await assert.rejects(host.resolve(slot, { scope: 'left' }), { code: 'UNAVAILABLE' })
  await assert.rejects(host.invoke(slot, 'read', null, { scope: 'left', key: parentKey }), { code: 'NO_TARGETS' })
  assert.deepEqual(calls, [])
  assert.deepEqual(await right.invoke('read', null), sibling)
  await host.enable(local)
  await assert.rejects(left.invoke('read', null), { code: 'STALE_HANDLE' })
  const fresh = await host.resolve(service, { scope: 'left' })
  t.after(() => fresh.release())
  const replacement = expected(local, 'left')
  assert.notEqual(replacement.activation, original.activation)
  assert.deepEqual(await fresh.invoke('read', null), replacement)
  assert.deepEqual(await right.invoke('read', null), sibling)
  assert.deepEqual(calls, [parent + '/right', local + '/left', parent + '/right'])
})

test('T20 preflight binds only a declared single slot to an exported matching provider', () => {
  const input = spec()
  const [bundle] = input.bundles
  const [root, child] = bundle.plugins
  const scoped = (key: string, target = slot) => ({ local: { bindings: { [target]: key } } })
  const alias = preflight({ ...input, aliases: { nearby: localKey }, scopes: scoped('nearby') })
  assert.equal(alias.scopes.local.bindings?.[slot], localKey)
  assert.throws(() => preflight({ ...input, scopes: scoped(localKey, service + '@2') }), { code: 'MISSING_REQUIRED' })
  assert.throws(() => preflight({ ...input, scopes: scoped('missing') }), { code: 'MISSING_REQUIRED' })
  const hidden = { ...child, provides: [{ ...child.provides![0], exportToChildren: false }] }
  assert.throws(() => preflight({ ...input, bundles: [{ ...bundle, plugins: [root, hidden] }],
    scopes: scoped(localKey) }), { code: 'INCOMPATIBLE' })
  const unrelated = { ...child, provides: [{ ...child.provides![0], contract: local + '@' + version }] }
  assert.throws(() => preflight({ ...input, bundles: [{ ...bundle, plugins: [root, unrelated] }],
    contracts: [...input.contracts, { ...input.contracts[0], id: local }],
    scopes: scoped(localKey) }), { code: 'MISSING_REQUIRED' })
  const newer = { ...child, provides: [{ ...child.provides![0], contract: service + '@1.1.0' }] }
  const contract = input.contracts[0]
  const read = { ...contract.methods.read, permission: 'org.example.read', effect: 'read' } as const
  for (const changed of [{ ...contract.methods.read, effect: 'read' as const }, { ...read, effect: 'pure' as const }]) {
    assert.throws(() => preflight({ ...input, bundles: [{ ...bundle, plugins: [root, newer] }],
      contracts: [{ ...contract, methods: { read } }, { ...contract, version: '1.1.0', methods: { read: changed } }],
      scopes: scoped(localKey) }), { code: 'INCOMPATIBLE' })
  }
  for (const kind of ['multiple', 'pipeline'] as const) {
    assert.throws(() => preflight({ ...input, contracts: [{ ...input.contracts[0], kind }],
      bindings: { [slot]: [parentKey, localKey] }, scopes: scoped(localKey) }), { code: 'INCOMPATIBLE' })
  }
})

test('T20 dependency calls obey the nearest provider, version range, pinned key and current grant', async t => {
  const input = spec()
  const [bundle] = input.bundles
  const [root, child] = bundle.plugins
  const reader = 'org.example.reader'
  const newer = { ...child, provides: [{ ...child.provides![0], contract: service + '@1.1.0' }] }
  const requirement = { contract: service, range: '^1.0.0', required: true, access: 'call' } as const
  const consumer: Manifest = {
    id: reader, version, modes: ['A'],
    provides: [{ name: 'main', contract: reader + '@' + version, exportToChildren: true }],
    requires: [
      { ...requirement, alias: 'text' },
      { ...requirement, alias: 'pinned', requiredKeys: [parentKey] },
      { ...requirement, alias: 'exact', range: version },
    ],
  }
  const calls: string[] = []
  const load: Loader = ctx => ({ services: { main: () => ({
    read: (_, call) => {
      calls.push(ctx.plugin + '/' + call.scopeId)
      return ctx.plugin
    },
  }) } })
  let granted = true
  const host = new AssemblyHost({
    ...input, scopes: templates(),
    contracts: [...input.contracts, { ...input.contracts[0], version: '1.1.0' }, { ...input.contracts[0], id: reader }],
    bundles: [{ ...bundle, plugins: [root, newer, consumer] }],
    plugins: { ...input.plugins, [reader]: input.plugins[parent] },
  }, {
    [parent]: load, [local]: load,
    [reader]: () => ({ services: { main: () => ({ read: (alias, call) => call.invoke(String(alias), 'read', null) }) } }),
  }, { trust: () => true, authorize: access => granted || access.provider !== localKey })
  t.after(() => host.stop())
  await host.start()
  host.openScope('left', 'local')
  host.openScope('right', 'inherited')
  const left = { scope: 'left' }
  const right = { scope: 'right' }
  assert.deepEqual(host.plan.witnesses[reader], [parent])
  assert.deepEqual(host.previewDisable(local).changed, [reader])
  const handle = await host.resolve(service, left)
  t.after(() => handle.release())
  assert.equal(await host.invoke(reader, 'read', 'text', left), local)
  assert.equal(await host.invoke(reader, 'read', 'exact', right), parent)
  assert.equal(await host.invoke(reader, 'read', 'pinned', right), parent)
  for (const alias of ['pinned', 'exact']) {
    await assert.rejects(host.invoke(reader, 'read', alias, left), { code: 'INCOMPATIBLE' })
  }
  granted = false
  await assert.rejects(host.invoke(reader, 'read', 'text', left), { code: 'DENIED' })
  await assert.rejects(handle.invoke('read', null), { code: 'DENIED' })
  await assert.rejects(host.resolve(service, left), { code: 'DENIED' })
  assert.deepEqual(calls, [local + '/left', parent + '/right', parent + '/right'])
  granted = true
  await host.disable(parent)
  await assert.rejects(host.invoke(service, 'read', null, right), { code: 'UNAVAILABLE' })
  assert.equal(await handle.invoke('read', null), local)
})
