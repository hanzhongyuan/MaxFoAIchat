import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { cpus, release, totalmem } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import {
  AssemblyError, AssemblyHost, PackageCatalog, packageBytes, preflight, type AssemblySpec,
  type Bundle, type ConfigReadback, type Contract, type Loader, type Mode, type PackageManifest, type Selection,
} from '../../src/kernel/assembly/index.ts'
import { createRpcAdapter, RpcSupervisor } from '../../src/kernel/rpc/index.ts'
import { SqliteStore } from '../../src/kernel/store/index.ts'
import { Metrics, now, parallel, verify } from './metrics.ts'

const base = resolve(import.meta.dirname, '../../artifacts/bench')
const fixture = resolve(import.meta.dirname, '../../tests/fixtures/rpc/plugin.mjs')
const publisher = 'org.t59'
const version = '1.0.0'
const selection: Selection = { enabled: true, mode: 'A', phase: 2, start: 'auto' }
const permission = publisher + '.call'
const text = { type: 'string', minLength: 1024, maxLength: 1024 }
const method = { input: text, output: text, permission, effect: 'pure' as const }
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const name = (i: number) => publisher + '.plugin' + i
const errorCode = (code: string) => (error: unknown) => error instanceof AssemblyError && error.code === code
const cases = ['projected', 'signed', 'host'] as const
type Case = typeof cases[number]

function setup(dir: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const db = new SqliteStore(join(dir, 'catalog.sqlite'))
  try {
    const catalog = new PackageCatalog(db, who => who === publisher ? { key: publicKey, modes: ['A'] } : undefined)
    const bundles: Bundle[] = []
    const contracts: Contract[] = []
    const plugins: Record<string, Selection> = {}
    for (let i = 0; i < 100; i++) {
      const id = name(i)
      const requires = i < 50 ? [] : Array.from({ length: 10 }, (_, j) => ({
        alias: 'dep' + j, contract: name((i + j) % 50), range: '^1.0.0', required: true,
      }))
      const file = Buffer.from('export const id = ' + JSON.stringify(id))
      const manifest: PackageManifest = {
        format: 1, publisher, version, bundle: id, validFrom: 0, expiresAt: Date.UTC(2100, 0, 1),
        plugins: [{ id, version, modes: ['A'], requires, provides: [{ name: 'svc', contract: id + '@' + version }] }],
        entries: { [id]: { A: 'entry.mjs' } }, files: { 'entry.mjs': { size: file.length, sha256: hash(file) } },
      }
      const signature = sign(null, packageBytes(manifest), privateKey)
      bundles.push(catalog.install({ manifest, signature, files: { 'entry.mjs': file } }))
      contracts.push({ id, version, kind: 'single', methods: { echo: method } })
      plugins[id] = selection
    }
    const spec: AssemblySpec = { profileId: 't59', planRev: 1, bundles, contracts, plugins }
    const { digest, profileId, planRev } = preflight(spec, { trust: catalog.trust })
    db.transaction(() => {
      db.set('bench', 'spec', spec)
      db.set('bench', 'active', { digest, profileId, planRev })
      db.set('bench', 'key', publicKey.export({ format: 'pem', type: 'spki' }).toString())
    })
    let loads = 0
    const invalid = { ...spec, contracts: [{ ...contracts[0], version: 'wrong' }, ...contracts.slice(1)] }
    assert.throws(() => new AssemblyHost(invalid, { [name(0)]: () => {
      loads++
      return { services: {} }
    } }, { trust: catalog.trust }), errorCode('INVALID_MANIFEST'))
    verify(!loads, 'LOADED_BEFORE_PREFLIGHT')
    return digest
  } finally { db.close() }
}

// Each child runs exactly one cold/warm pair. No plug-in bytes are imported.
async function pair(mode: Case) {
  const dir = process.cwd()
  verify(cases.includes(mode) && dirname(dir) === base && /^kernel-startup-[a-zA-Z0-9]{6}$/.test(basename(dir))
    && lstatSync(dir).isDirectory() && lstatSync('catalog.sqlite').isFile(), 'CHILD_INPUT')
  const db = new SqliteStore('catalog.sqlite')
  try {
    const spec = db.get<AssemblySpec>('bench', 'spec')!
    const digest = db.get<{ digest: string }>('bench', 'active')!.digest
    const publicKey = createPublicKey(db.get<string>('bench', 'key')!)
    const catalog = new PackageCatalog(db, who => who === publisher ? { key: publicKey, modes: ['A'] } : undefined)
    const result: Record<string, number> = {}
    const loaders: Record<string, Loader> = {}
    for (const id of Object.keys(spec.plugins)) {
      loaders[id] = () => ({ services: { svc: () => ({ echo: value => value }) } })
    }
    for (const label of ['cold', 'warm']) {
      const start = now()
      if (mode === 'host') {
        const host = new AssemblyHost(spec, loaders, {
          trust: catalog.trust,
          restore() { db.verify(); return db.get<ConfigReadback>('bench', 'active')! },
        })
        try {
          await host.start()
          const ready = now()
          result[label + 'Host'] = ready - start
          if (label === 'cold') result.processToServing = ready
          const state = host.inspect()
          verify(state.status === 'SERVING' && state.digest === digest &&
            state.plugins.length === 100 && state.plugins.every(plugin => plugin.ready), 'HOST_STARTUP')
        } finally { await host.stop() }
        verify(!host.inspect().unclean.length, 'HOST_STOP')
      } else {
        // Only immutable data are processed in the projection-only control. No executable loader is attached.
        const plan = preflight(spec, mode === 'signed' ? { trust: catalog.trust } : {})
        result[label + (mode === 'signed' ? 'Signed' : 'Projected')] = now() - start
        verify(plan.digest === digest && plan.batches.flat().length === 100 &&
          Object.values(plan.nodes).reduce((n, node) => n + node.dependencies.length, 0) === 500, 'PLAN_MISMATCH')
      }
    }
    return { digest, result }
  } finally { db.close() }
}

function measureStartup(dir: string, rounds: number, metrics: Metrics) {
  const digest = setup(dir)
  for (let i = 0; i < rounds; i++) {
    for (let j = 0; j < cases.length; j++) {
      const mode = cases[(i + j) % cases.length]
      const probe = spawnSync(process.execPath, [import.meta.filename, '--worker', mode], {
        cwd: dir, encoding: 'utf8', timeout: 120_000, windowsHide: true,
      })
      if (probe.error) throw probe.error
      if (probe.status !== 0) throw new Error(probe.stderr || 'Startup worker failed')
      const sample: Awaited<ReturnType<typeof pair>> = JSON.parse(probe.stdout)
      verify(sample.digest === digest, 'WORKER_PLAN')
      for (const [key, ms] of Object.entries(sample.result)) metrics.sample(key, ms)
    }
    if ((i + 1) % 5 === 0) console.log(JSON.stringify({ rounds: i + 1, at: new Date().toISOString() }))
  }
  return { digest, rounds, plugins: 100, dependencies: 500, invalidPlanBlockedBeforeLoad: true }
}

const service = publisher + '.echo'
const payload = 'x'.repeat(1024)
function oneService(mode: Mode, digest: string, scoped: boolean): AssemblySpec {
  return {
    profileId: 't59', planRev: 1, plugins: { [service]: { ...selection, mode } },
    bundles: [{ bundle: service, publisher, digest, version, plugins: [{
      id: service, version, modes: [mode], provides: [{
        name: 'svc', contract: service + '@' + version, lifetime: scoped ? 'scoped' : 'singleton', exportToChildren: true,
      }],
    }] }],
    contracts: [{ id: service, version, kind: 'single', methods: { echo: method } }],
    scopes: { child: {} },
  }
}

async function measureCalls(dir: string, mode: Mode, count: number, metrics: Metrics) {
  const entry = join(dir, 'worker.mjs')
  // Reuse the trusted local RPC handshake and framing, advertising only the benchmark's pure echo contract.
  const worker = readFileSync(fixture, 'utf8').replace(/const services = [\s\S]+?\r?\n\r?\nfunction frame/,
    "const services = [{ slot: 'org.t59.echo@1', method: 'echo', version: '1.0.0', effect: 'pure' }]\n\nfunction frame")
  const digest = hash(mode === 'B' ? worker : 'builtin.echo')
  if (mode === 'B') writeFileSync(entry, worker, { flag: 'wx' })
  let rpcChecks = 0
  let checks = 0
  let allow = true
  const faults: string[] = []
  const pool = new RpcSupervisor({
    allowed: mode === 'B' ? [{ entry, sha256: digest }] : [],
    authorize(request) {
      rpcChecks++
      return request.identity.pluginId === service && request.identity.partitionId === 't59' &&
        request.direction === 'forward' && request.service.method === 'echo' && request.service.effect === 'pure'
    },
  })
  const host = new AssemblyHost(oneService(mode, digest, false), {
    [service]: () => ({ services: { svc: () => ({ echo: input => input }) } }),
  }, {
    trust: (bundle, plugin, chosen) => bundle.digest === digest && plugin.id === service && chosen === mode,
    isolated: mode === 'B' ? createRpcAdapter(pool,
      [{ pluginId: service, bundleDigest: digest, entry, trust: 'trusted' }],
      (_identity, fault) => faults.push(fault)) : undefined,
    authorize(request) {
      checks++
      return allow && request.partitionId === 't59' && request.scopeId === 'root' && request.source === 'host' &&
        request.provider === service + '#svc' && request.method === 'echo' && request.permission === permission
    },
  })
  let measuredChecks = 0
  let measuredRpcChecks = 0
  try {
    await host.start()
    verify(host.status === 'SERVING' && pool.usage.hosts === (mode === 'B' ? 1 : 0), 'SERVICE_START')
    allow = false
    await assert.rejects(host.invoke(service, 'echo', payload), errorCode('DENIED'))
    allow = true
    await assert.rejects(host.invoke(service, 'echo', ''), errorCode('INVALID_ARGUMENT'))
    const invoke = async (index: number, record: boolean) => {
      const data = index.toString().padEnd(1024, 'x')
      const start = now()
      const output = await host.invoke(service, 'echo', data)
      if (record) metrics.sample('service' + mode, now() - start)
      verify(output === data, 'WRONG_ECHO')
    }
    await parallel(80, 8, i => invoke(i, false))
    const initial = { checks, rpcChecks }
    await parallel(count, 8, i => invoke(i, true))
    measuredChecks = checks - initial.checks
    measuredRpcChecks = rpcChecks - initial.rpcChecks
    verify(measuredChecks >= count && (mode !== 'B' || measuredRpcChecks >= count * 2), 'MISSING_ACCESS_CHECK')
  } finally {
    try { await host.stop() } finally { await pool.close() }
  }
  verify(!pool.usage.total && !faults.length && !host.inspect().unclean.length, 'RESIDUAL_WORKER')
  return { count, concurrency: 8, warmup: 80, digest, measuredChecks, measuredRpcChecks, remainingProcesses: pool.usage.total }
}

async function measureScopes(count: number, metrics: Metrics) {
  const events = new EventEmitter()
  const leases = new Set<string>()
  const timers = new Set<NodeJS.Timeout>()
  let released = 0
  const digest = hash('builtin.scoped')
  const host = new AssemblyHost(oneService('A', digest, true), {
    [service]: () => ({ services: { svc(context) {
      const lease = context.scopeId
      const timer = setTimeout(() => assert.fail('scope timer was not cancelled'), 60_000)
      const listener = () => lease
      events.on('test', listener)
      leases.add(lease)
      timers.add(timer)
      context.defer(() => {
        clearTimeout(timer)
        timers.delete(timer)
        events.off('test', listener)
        verify(leases.delete(lease) && context.signal.aborted, 'SCOPE_RELEASE')
        released++
      })
      return { echo: input => input }
    } } }),
  }, {
    trust: (bundle, plugin, mode) => bundle.digest === digest && plugin.id === service && mode === 'A',
    authorize: access => access.permission === permission && access.scopeId.startsWith('short-'),
  })
  try {
    await host.start()
    for (let i = 0; i < count; i++) {
      const scope = 'short-' + i
      const start = now()
      host.openScope(scope, 'child')
      const handle = await host.resolve(service, { scope })
      verify(await handle.invoke('echo', payload) === payload && leases.has(scope), 'SCOPE_LIVE')
      await host.closeScope(scope)
      metrics.sample('scopeCycle', now() - start)
      await assert.rejects(handle.invoke('echo', payload), errorCode('SCOPE_CLOSED'))
      await handle.release()
      verify(!timers.size && !leases.size && !events.listenerCount('test'), 'SCOPE_LEAK')
    }
    await tick()
    const state = host.inspect()
    verify(state.scopes === 1 && !state.instances && !state.unclean.length &&
      !state.activeCalls && !state.activeJobs && !state.queued && released === count, 'HOST_LEAK')
    return { count, released, leases: leases.size, timers: timers.size, listeners: events.listenerCount('test'),
      scopesIncludingRoot: state.scopes, instances: state.instances, calls: state.activeCalls, jobs: state.activeJobs }
  } finally { await host.stop() }
}

async function run(smoke: boolean) {
  for (const path of [dirname(base), base]) {
    if (!lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path)
    verify(lstatSync(path).isDirectory(), 'REPORT_DIR')
  }
  const space = statfsSync(base)
  verify(space.bavail * space.bsize >= 2 * 1024 ** 3, 'DISK_LIMIT')
  const dir = mkdtempSync(join(base, 'kernel-startup-'))
  const report = join(dir, 'report.json')
  const started = new Date().toISOString()
  const files = ['package-lock.json', 'scripts/bench/kernel-startup.ts', 'scripts/bench/metrics.ts',
    'src/kernel/store/index.ts', 'tests/fixtures/rpc/plugin.mjs',
    ...['catalog', 'host', 'lifecycle', 'plan', 'validation', 'instances', 'resources'].map(n => 'src/kernel/assembly/' + n + '.ts'),
    ...['adapter', 'connection', 'framing', 'launcher', 'policy', 'supervisor'].map(n => 'src/kernel/rpc/' + n + '.ts')]
  const environment = {
    platform: process.platform, osRelease: release(), arch: process.arch, node: process.version,
    sqlite: process.versions.sqlite, logicalCpus: cpus().length, cpu: cpus()[0]?.model, ramBytes: totalmem(),
    sha256: Object.fromEntries(files.map(file => [file, hash(readFileSync(resolve(base, '../..', file)))])),
  }
  console.log(JSON.stringify({ report, smoke, started }))
  const metrics = new Metrics()
  try {
    const a = await measureCalls(dir, 'A', smoke ? 80 : 10_000, metrics)
    const b = await measureCalls(dir, 'B', smoke ? 80 : 10_000, metrics)
    const scopes = await measureScopes(smoke ? 10 : 1000, metrics)
    const startup = measureStartup(dir, smoke ? 1 : 30, metrics)
    const { latencyMs } = metrics.report()
    const targetsMs = { coldProjected: 500, warmProjected: 500, coldSigned: 500, warmSigned: 500,
      serviceA: 2, serviceB: 20 }
    const missedP95 = Object.entries(targetsMs).filter(([name, limit]) => latencyMs[name].p95 > limit)
      .map(([name]) => name)
    const data = { kind: 'kernel-startup', started, finished: new Date().toISOString(), smoke, environment,
      checksPassed: true, startup, a, b, scopes, latencyMs, targetsMs, missedP95 }
    writeFileSync(report, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
    console.log(JSON.stringify({ checksPassed: true, latencyMs, missedP95 }))
    if (!smoke && missedP95.length) process.exitCode = 1
  } finally {
    for (const name of ['catalog.sqlite', 'catalog.sqlite-shm', 'catalog.sqlite-wal', 'catalog.sqlite-journal', 'worker.mjs']) {
      const path = join(dir, name)
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path)
    }
  }
}

if (import.meta.main) {
  const [mode, worker] = process.argv.slice(2)
  if (mode === '--worker') console.log(JSON.stringify(await pair(worker as Case)))
  else {
    verify(process.argv.length === 3 && ['--smoke', '--full'].includes(mode), 'USAGE_SMOKE_FULL')
    await run(mode === '--smoke')
  }
}
