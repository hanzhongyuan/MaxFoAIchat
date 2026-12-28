import semver from 'semver'
import { AssemblyError, canonical, check, createContractValidator, digest, fields, freeze,
  identifier, isObject, localKey, ordered, positive, version } from './validation.ts'
import type { AssemblySpec, Bundle, Contract, Group, Manifest, NodePlan, Plan, PlanOptions,
  Provide, ScopeTemplate, Selection } from './types.ts'

function index<T>(): Record<string, T> { return Object.create(null) }
function names(list: readonly string[] | undefined): readonly string[] {
  if (list === undefined) return []
  check(Array.isArray(list) && list.every(v => typeof v === 'string'), 'INVALID_MANIFEST')
  return [...new Set(list)].sort()
}

export function validateBundle(bundle: Bundle, kernel: string): void {
  fields(bundle, 'bundle version digest publisher engines plugins')
  canonical(bundle, 'INVALID_MANIFEST', 32, 256 * 1024)
  identifier(bundle.bundle)
  identifier(bundle.publisher)
  version(bundle.version)
  check(bundle.bundle === bundle.publisher || bundle.bundle.startsWith(bundle.publisher + '.'),
    'UNTRUSTED_PACKAGE', bundle.bundle)
  check(typeof bundle.digest === 'string' && /^[a-f0-9]{64}$/.test(bundle.digest) && Array.isArray(bundle.plugins) &&
    bundle.plugins.length > 0, 'INVALID_MANIFEST')
  if (bundle.engines !== undefined) check(typeof bundle.engines === 'string' && !!bundle.engines.trim()
    && semver.satisfies(kernel, bundle.engines), 'INCOMPATIBLE', bundle.bundle)
  for (const manifest of bundle.plugins) {
    fields(manifest, 'id version modes engines platforms provides requires permissions')
    identifier(manifest.id)
    version(manifest.version)
    check(manifest.id === bundle.publisher || manifest.id.startsWith(bundle.publisher + '.'),
      'UNTRUSTED_PACKAGE', manifest.id)
    const modes = names(manifest.modes)
    check(modes.length && modes.length === manifest.modes.length && modes.every(v => v === 'A' || v === 'B'),
      'INVALID_MANIFEST', manifest.id)
    if (manifest.engines !== undefined) check(typeof manifest.engines === 'string' && !!manifest.engines.trim()
      && semver.validRange(manifest.engines), 'INVALID_MANIFEST')
    names(manifest.permissions).forEach(identifier)
    names(manifest.platforms)
    const provided = new Set<string>()
    check((manifest.provides === undefined || Array.isArray(manifest.provides)) &&
      (manifest.requires === undefined || Array.isArray(manifest.requires)), 'INVALID_MANIFEST')
    for (const service of manifest.provides ?? []) {
      fields(service, 'name contract lifetime exportToChildren optional securityCritical maxConcurrent')
      localKey(service.name)
      check(!provided.has(service.name), 'INVALID_MANIFEST', manifest.id)
      provided.add(service.name)
      check(typeof service.contract === 'string' && (service.lifetime === undefined ||
        ['singleton', 'scoped', 'transient'].includes(service.lifetime)),
        'INVALID_MANIFEST', manifest.id)
      for (const flag of [service.exportToChildren, service.optional, service.securityCritical]) {
        if (flag !== undefined) check(typeof flag === 'boolean', 'INVALID_MANIFEST')
      }
      if (service.maxConcurrent !== undefined) positive(service.maxConcurrent, 16)
    }
    const aliases = new Set<string>()
    for (const dep of manifest.requires ?? []) {
      fields(dep, 'alias contract range required requiredKeys minCount access')
      localKey(dep.alias)
      identifier(dep.contract)
      check(!aliases.has(dep.alias) && typeof dep.range === 'string' && !!dep.range.trim() &&
        semver.validRange(dep.range) && typeof dep.required === 'boolean', 'INVALID_MANIFEST', manifest.id)
      aliases.add(dep.alias)
      if (dep.minCount !== undefined) positive(dep.minCount)
      if (dep.access !== undefined) check(dep.access === 'call' || dep.access === 'capture', 'INVALID_MANIFEST')
      names(dep.requiredKeys)
    }
  }
}

function selectable(manifest: Manifest, selected: Selection, options: PlanOptions): void {
  fields(selected, 'enabled mode start phase critical config')
  check(typeof selected.enabled === 'boolean' && (selected.phase === 1 || selected.phase === 2)
    && ['auto', 'manual', 'lazy'].includes(selected.start)
    && (selected.critical === undefined || typeof selected.critical === 'boolean')
    && (selected.config === undefined || isObject(selected.config)), 'INVALID_MANIFEST', manifest.id)
  if (!selected.enabled) return
  check(!selected.critical || selected.start === 'auto', 'INVALID_MANIFEST', 'critical startup')
  check(manifest.modes.includes(selected.mode) && (!manifest.engines ||
    semver.satisfies(options.kernelVersion ?? '1.1.0', manifest.engines)) &&
    (!manifest.platforms || manifest.platforms.includes(options.platform ?? process.platform)), 'INCOMPATIBLE', manifest.id)
  if (selected.mode === 'B') check(options.allowIsolated, 'SANDBOX_UNAVAILABLE', manifest.id)
}

export function witness(group: Group, ready: (key: string) => boolean): string[] | undefined {
  if (!group.requiredKeys.every(key => group.candidates.includes(key) && ready(key))) return
  const needed = new Set(group.requiredKeys)
  for (const key of group.candidates) {
    if (needed.size >= group.minCount) break
    if (ready(key)) needed.add(key)
  }
  if (needed.size >= group.minCount) return [...needed]
}

function pipeline(keys: readonly string[], providers: Plan['providers'], contracts: Plan['contracts']): void {
  check(keys.length && keys.some(key => !providers[key].optional), 'MISSING_REQUIRED', 'pipeline')
  let prev: Contract | undefined
  for (const key of keys) {
    const provider = providers[key]
    const step = contracts[provider.contract]
    if (prev) check(canonical(Object.keys(step.methods).sort()) === canonical(Object.keys(prev.methods).sort()),
      'INCOMPATIBLE', key)
    for (const [methodName, method] of ordered(step.methods)) {
      if (prev) check(canonical(prev.methods[methodName].output) === canonical(method.input), 'INCOMPATIBLE', key)
      if (provider.optional) {
        check(!provider.securityCritical && method.effect === 'pure' &&
          canonical(method.input) === canonical(method.output) && !method.permission, 'INVALID_BYPASS', key)
      }
    }
    prev = step
  }
}

function callCandidates(group: Group): readonly string[] {
  return group.scopedCandidates ? [...group.candidates, ...group.scopedCandidates] : group.candidates
}

function checkLifetimes(providers: Plan['providers'], nodes: Plan['nodes']): void {
  const checked = new Set<string>()
  function visit(key: string, path: string[]): void {
    if (checked.has(key)) return
    checked.add(key)
    const provider = providers[key]
    const chain = [...path, key]
    check(provider.lifetime !== 'scoped', 'CAPTIVE_DEPENDENCY', chain.join(' -> '))
    for (const group of nodes[provider.plugin].dependencies) {
      if (group.access !== 'call') for (const next of callCandidates(group)) visit(next, chain)
    }
  }
  for (const [key, item] of ordered(providers)) if (item.lifetime === 'singleton') visit(key, [])
}

/** Start the smallest witness set for each threshold. Eagerly adding all edges
 * would invent cycles when an alternative provider depends on its consumer. */
function schedule(nodes: Plan['nodes'], providers: Plan['providers']): Pick<Plan, 'batches' | 'witnesses' | 'blocked'> {
  const witnesses = index<string[]>()
  const blocked = index<string>()
  const batches: string[][] = []
  const launched = new Set<string>()
  const owner = (key: string) => providers[key].plugin
  for (const phase of [1, 2]) {
    const rest = new Set(Object.keys(nodes).sort().filter(id => nodes[id].phase === phase))
    while (rest.size) {
      const batch: string[] = []
      const reject: string[] = []
      const pending = index<string[]>()
      for (const id of rest) {
        const node = nodes[id]
        const need = new Set<string>()
        const waits = new Set<string>()
        for (const group of node.dependencies.filter(dep => dep.required)) {
          const healthy = (key: string) => !blocked[owner(key)]
          const earlier = (key: string) => healthy(key) && nodes[owner(key)].phase <= phase
          const allowed = (key: string) => earlier(key) && (node.start === 'manual' || nodes[owner(key)].start !== 'manual')
          const context = id + ' -> ' + group.alias + ' (' + group.contract + ' ' + group.range + ')'
          if (!witness(group, healthy)) {
            blocked[id] = 'MISSING_REQUIRED ' + context
            reject.push(id)
            break
          }
          check(witness(group, earlier), 'REVERSE_PHASE', context)
          check(witness(group, allowed), 'MANUAL_DEPENDENCY', context)
          const selected = witness(group, key => allowed(key) && launched.has(owner(key)))
          if (selected) selected.forEach(key => need.add(owner(key)))
          else group.candidates.filter(key => allowed(key) && !launched.has(owner(key))).forEach(key => waits.add(owner(key)))
        }
        if (blocked[id]) continue
        if (waits.size) pending[id] = [...waits].sort()
        else {
          batch.push(id)
          witnesses[id] = [...need].sort()
        }
      }
      for (const id of reject) rest.delete(id)
      if (batch.length) {
        batch.forEach(id => { rest.delete(id); launched.add(id) })
        batches.push(batch)
      } else if (!reject.length) {
        const path: string[] = []
        let id = Object.keys(pending).sort()[0]
        while (!path.includes(id)) {
          path.push(id)
          id = pending[id][0]
        }
        throw new AssemblyError('DEPENDENCY_CYCLE', [...path.slice(path.indexOf(id)), id].join(' -> '))
      }
    }
  }
  return {batches, witnesses, blocked}
}

/** Compute a frozen plan exclusively from a trusted manifest projection. This routine
 * never imports the plugins, contacts the network or reads the operational database. */
export function preflight(input: AssemblySpec, options: PlanOptions = {}): Plan {
  const spec: AssemblySpec = JSON.parse(canonical(input))
  fields(spec, 'profileId planRev contracts bundles plugins bindings aliases scopes')
  positive(spec.planRev)
  check(typeof spec.profileId === 'string' && spec.profileId.length > 0 && spec.profileId.length <= 128 &&
    Array.isArray(spec.contracts) && Array.isArray(spec.bundles) && isObject(spec.plugins), 'INVALID_MANIFEST')
  for (const obj of [spec.bindings, spec.aliases, spec.scopes]) if (obj !== undefined) check(isObject(obj), 'INVALID_MANIFEST')
  const kernelVersion = options.kernelVersion ?? '1.1.0'
  version(kernelVersion)
  const contracts = index<Contract>()
  const kinds = index<Contract['kind']>()
  const validate = createContractValidator()
  for (const contract of spec.contracts) {
    validate(contract)
    const name = contract.id + '@' + contract.version
    const slot = contract.id + '@' + semver.major(contract.version)
    check(!contracts[name] || digest(contracts[name]) === digest(contract), 'CONTRACT_CONFLICT', name)
    check(!kinds[slot] || kinds[slot] === contract.kind, 'CONTRACT_CONFLICT', slot)
    contracts[name] = contract
    kinds[slot] = contract.kind
  }
  const catalog = new Map<string, { manifest: Manifest, bundle: Bundle }>()
  const lockedBundles = new Map<string, Bundle>()
  for (const bundle of spec.bundles) {
    validateBundle(bundle, kernelVersion)
    const seen = lockedBundles.get(bundle.bundle)
    if (seen) {
      check(seen.version === bundle.version && seen.digest === bundle.digest && digest(seen) === digest(bundle),
        'PACKAGE_CONFLICT', bundle.bundle)
      continue
    }
    lockedBundles.set(bundle.bundle, bundle)
    for (const manifest of bundle.plugins) {
      check(!catalog.has(manifest.id), 'PACKAGE_CONFLICT', manifest.id)
      catalog.set(manifest.id, {manifest, bundle})
    }
  }

  const nodes = index<NodePlan>()
  const providers = index<Provide>()
  const choices = index<string[]>()
  const notes: string[] = []
  for (const [id, selected] of ordered(spec.plugins)) {
    const entry = catalog.get(id)
    check(entry, 'MISSING_REQUIRED', id)
    const {manifest, bundle} = entry
    selectable(manifest, selected, options)
    if (!selected.enabled) continue
    if (options.trust) check(options.trust(freeze(bundle), manifest, selected.mode) === true, 'UNTRUSTED_PACKAGE', id)
    nodes[id] = {
      ...selected, manifest, bundle: bundle.bundle + '@' + bundle.version, digest: bundle.digest, dependencies: []
    }
    for (const declaration of manifest.provides ?? []) {
      const contract = contracts[declaration.contract]
      check(contract, 'INCOMPATIBLE', declaration.contract)
      const key = id + '#' + declaration.name
      const slot = contract.id + '@' + semver.major(contract.version)
      check(!declaration.optional || contract.kind === 'pipeline', 'INVALID_MANIFEST', key)
      providers[key] = { ...declaration, lifetime: declaration.lifetime ?? 'singleton', plugin: id, key, slot }
      ;(choices[slot] ??= []).push(key)
    }
  }
  const resolve = (alias: string): string => {
    check(typeof alias === 'string', 'INVALID_MANIFEST')
    const chain = new Set<string>()
    let key = alias
    while (spec.aliases && Object.hasOwn(spec.aliases, key)) {
      check(!chain.has(key), 'DEPENDENCY_CYCLE', alias)
      chain.add(key)
      key = spec.aliases[key]
      check(typeof key === 'string', 'INVALID_MANIFEST')
    }
    return key
  }
  for (const alias of Object.keys(spec.aliases ?? {})) {
    localKey(alias)
    const key = resolve(alias)
    check(providers[key], 'MISSING_REQUIRED', alias)
    notes.push(alias + ' -> ' + key)
  }
  for (const [slot, binding] of Object.entries(spec.bindings ?? {})) {
    check(choices[slot], 'MISSING_REQUIRED', slot)
    check(typeof binding === 'string' || Array.isArray(binding), 'INVALID_MANIFEST', slot)
  }
  const bindings = index<string[]>()
  for (const [slot, candidates] of ordered(choices)) {
    const kind = kinds[slot]
    const explicit = spec.bindings?.[slot] ?? options.locked?.[slot]
    if (kind === 'pipeline') check(Array.isArray(explicit), 'MISSING_REQUIRED', slot)
    const values = explicit === undefined ? candidates : typeof explicit === 'string' ? [explicit] : explicit
    check(Array.isArray(values) && values.length, 'MISSING_REQUIRED', slot)
    const keys = [...new Set(values.map(resolve))]
    check(keys.every(key => candidates.includes(key)), 'MISSING_REQUIRED', slot)
    if (kind === 'single') check(keys.length === 1, 'AMBIGUOUS', slot)
    if (kind === 'pipeline') {
      check(keys.length === values.length, 'INVALID_MANIFEST', slot)
      pipeline(keys, providers, contracts)
    } else keys.sort()
    bindings[slot] = keys
  }
  const scopes = index<ScopeTemplate>()
  const scopedChoices = index<Set<string>>()
  for (const [name, scope] of ordered(spec.scopes ?? {})) {
    localKey(name)
    fields(scope, 'deny bindings')
    for (const denied of names(scope.deny)) check(bindings[denied] || providers[denied], 'INVALID_MANIFEST', denied)
    if (scope.bindings === undefined) {
      scopes[name] = scope
      continue
    }
    check(isObject(scope.bindings), 'INVALID_MANIFEST', name)
    const local = index<string>()
    for (const [slot, binding] of ordered(scope.bindings)) {
      check(bindings[slot], 'MISSING_REQUIRED', slot)
      check(kinds[slot] === 'single', 'INCOMPATIBLE', slot)
      const key = resolve(binding)
      check(providers[key]?.slot === slot, 'MISSING_REQUIRED', slot)
      check(providers[key].exportToChildren === true, 'INCOMPATIBLE', key)
      const root = contracts[providers[bindings[slot][0]].contract]
      const target = contracts[providers[key].contract]
      // Sharing a major version alone does not preserve a method's admission rules.
      if (target !== root) for (const [method, expected] of Object.entries(root.methods)) {
        const actual = target.methods[method]
        check(actual && actual.permission === expected.permission &&
          (actual.effect ?? 'pure') === (expected.effect ?? 'pure'), 'INCOMPATIBLE', key + '.' + method)
      }
      local[slot] = key
      ;(scopedChoices[slot] ??= new Set()).add(key)
    }
    scopes[name] = { ...scope, bindings: local }
  }
  for (const [slot, candidates] of ordered(choices)) {
    for (const key of candidates) {
      if (!bindings[slot].includes(key) && !scopedChoices[slot]?.has(key)) notes.push(slot + ' excluded ' + key)
    }
  }
  for (const [id, node] of ordered(nodes)) {
    const dependencies: Group[] = []
    for (const req of node.manifest.requires ?? []) {
      const slots = Object.keys(bindings).filter(slot => slot.startsWith(req.contract + '@') &&
        bindings[slot].some(key => semver.satisfies(contracts[providers[key].contract].version, req.range)))
      check(slots.length <= 1, 'AMBIGUOUS', id + '#' + req.alias)
      const slot = slots[0] ?? ''
      const candidates = (bindings[slot] ?? []).filter(key =>
        semver.satisfies(contracts[providers[key].contract].version, req.range))
      const requiredKeys = new Set(names(req.requiredKeys).map(resolve))
      if (kinds[slot] === 'pipeline') {
        for (const key of bindings[slot]) if (!providers[key].optional) requiredKeys.add(key)
      }
      const dep: Group = { ...req, slot, candidates, requiredKeys: [...requiredKeys].sort(), minCount: req.minCount ?? 1 }
      // A child may use only a compatible alternative for this exact dependency.
      // Keep the root candidates independent so a local service cannot satisfy a missing root binding.
      if (scopedChoices[slot] && dep.minCount === 1) {
        const alternatives = [...scopedChoices[slot]].filter(key => !candidates.includes(key) &&
          dep.requiredKeys.every(required => required === key) &&
          semver.satisfies(contracts[providers[key].contract].version, req.range))
        if (alternatives.length) dep.scopedCandidates = alternatives.sort()
      }
      dependencies.push(dep)
      if (!req.required && !witness(dep, () => true)) notes.push(id + ' weak unavailable ' + req.alias)
    }
    nodes[id] = { ...node, dependencies }
  }
  checkLifetimes(providers, nodes)
  const order = schedule(nodes, providers)
  const auto = new Set<string>()
  function wake(id: string): void {
    if (auto.has(id) || order.blocked[id]) return
    auto.add(id)
    for (const dep of order.witnesses[id]) wake(dep)
  }
  for (const [id, node] of ordered(nodes)) if (node.start === 'auto') wake(id)
  if (options.maxIsolated !== undefined) positive(options.maxIsolated, 4)
  check([...auto].filter(id => nodes[id].mode === 'B').length <= (options.maxIsolated ?? 4),
    'BUSY', 'isolated startup capacity')
  const plan = { profileId: spec.profileId, planRev: spec.planRev, contracts, nodes, providers, bindings,
    scopes, ...order, notes: notes.sort() }
  return freeze({ ...plan, digest: digest({ ...plan, kernelVersion, platform: options.platform ?? process.platform }) })
}

/** Include indirect users even when a service was reached through an alias or is optional. */
export function affectedBy(plan: Plan, changed: readonly string[]): string[] {
  const set = new Set(changed)
  for (;;) {
    const previous = set.size
    for (const [id, node] of ordered(plan.nodes)) {
      if (node.dependencies.some(group => callCandidates(group).some(key => set.has(plan.providers[key].plugin)))) set.add(id)
    }
    if (set.size === previous) return [...set].sort()
  }
}
